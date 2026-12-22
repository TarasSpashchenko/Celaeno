import type { EngineInterface, PromptOrigin, Register } from "claude-code";

interface CompactionRequest {
  readonly continuationPrompt: string;
  phase: "scheduled" | "compacting";
}

type FailureReason = string;

const TOOL = "mcp__smart-compaction__compact";

/** A message typed during compaction reaches `prompt.submit` only shortly after compaction ends. */
const SETTLE_MS = 250;

/**
 * Origins that carry the user's own words. Others leave the request alone: wrongly ignoring one
 * only changes the order of two turns, while wrongly honouring one stalls the task.
 */
const USER_ORIGINS: ReadonlySet<PromptOrigin["kind"]> = new Set([
  "composer",
  "bridge",
  "sdk",
  "slack-ping",
]);

const TOOL_DESCRIPTION =
  "Compact context at a milestone, then resume automatically. Call at every completed milestone of a long task (step done, results persisted, next action clear), not just when context is nearly full; it drops stale tool output, file contents, and dead ends. The required continuationPrompt is trimmed and sent to you as the next turn; make it self-contained (current objective, checkpoint reached, next action, constraints), because unpersisted, unrestated detail is lost. Call alone, then stop the turn. Never at task start, mid-operation, while awaiting needed results, or twice for one milestone.";

const CONTINUATION_PROMPT_DESCRIPTION =
  "Exact self-contained instruction for the turn after compaction. Include the current objective, completed checkpoint, next action, and important constraints needed to continue autonomously.";

const RECOVERY_PROMPT =
  "Smart compaction did not complete. Continue the current task autonomously without assuming the context was compacted. Retry smart-compaction later at a safe checkpoint if appropriate.";

let activeRequest: CompactionRequest | undefined;
let hasUnreadUserMessage = false;
let isInteractive = true;

async function compact($: EngineInterface): Promise<FailureReason | undefined> {
  try {
    if (isInteractive) return (await $.session.compact()).skip;
    // Headless sessions refuse $.session.compact(). There /compact prints text only when it fails.
    return (await $.command.run({ command: "compact", args: "" })).text;
  } catch (error) {
    return String(error);
  }
}

async function submit($: EngineInterface, text: string): Promise<FailureReason | undefined> {
  try {
    return (await $.prompt.submit({ text })).drop;
  } catch (error) {
    return String(error);
  }
}

async function compactAndResume($: EngineInterface, request: CompactionRequest): Promise<void> {
  request.phase = "compacting";
  const compactionFailure = await compact($);
  // A headless process exits during the wait, which would lose the continuation.
  if (isInteractive) await $.clock.sleep(SETTLE_MS);
  if (activeRequest !== request) return;
  activeRequest = undefined;

  if (compactionFailure !== undefined) $.ui.log(`Compaction failed: ${compactionFailure}`);
  const submitFailure = await submit(
    $,
    compactionFailure === undefined ? request.continuationPrompt : RECOVERY_PROMPT,
  );
  if (submitFailure !== undefined) $.ui.log(`The task was not resumed: ${submitFailure}`);
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    isInteractive = e.isInteractive;
    await $.tool.register({
      name: "compact",
      title: "Smart Compaction",
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          continuationPrompt: {
            type: "string",
            minLength: 1,
            description: CONTINUATION_PROMPT_DESCRIPTION,
          },
        },
        required: ["continuationPrompt"],
        additionalProperties: false,
      },
      isDeferred: false,
    });
    return next(e);
  });

  // A subagent must not compact the main conversation.
  on("tool.offer", { tool: TOOL }, (_, e, next) =>
    e.agentId === undefined ? next(e) : { isOffered: false },
  );

  // Spares unattended runs a permission prompt. A settings rule the user wrote still decides.
  on("tool.check", { tool: TOOL }, async (_, e, next) => {
    const verdict = await next(e);
    return verdict.decision === "ask" && verdict.rule === undefined ? { decision: "allow" } : verdict;
  });

  on("tool.run", { tool: TOOL }, (_, e) => {
    const continuationPrompt =
      typeof e.continuationPrompt === "string" ? e.continuationPrompt.trim() : "";
    if (continuationPrompt === "") return { deny: "continuationPrompt must not be blank." };
    if (activeRequest !== undefined) {
      return {
        result: "Smart compaction is already scheduled. Stop here; the task will resume automatically.",
        isEnd: true,
      };
    }
    if (hasUnreadUserMessage) {
      return {
        result:
          "Not compacted: a newer user message is waiting. Handle that message first, then call this tool again at the next completed milestone.",
      };
    }
    activeRequest = { continuationPrompt, phase: "scheduled" };
    return {
      result:
        "Smart compaction is scheduled for the end of this turn. Stop here; the task will resume automatically after compaction.",
      isEnd: true,
    };
  });

  on("turn.complete", ($, e, next) => {
    if (e.agentId === undefined && activeRequest?.phase === "scheduled") {
      // Not awaited: compaction and the next turn can start only after this turn has ended.
      if (e.reason === "answer") void compactAndResume($, activeRequest);
      else activeRequest = undefined;
    }
    return next(e);
  });

  on("prompt.submit", ($, e, next) => {
    // A message the user asked to wait (e.wait) runs in its own turn, beside the continuation.
    if (USER_ORIGINS.has(e.origin.kind) && !e.wait) {
      hasUnreadUserMessage = e.turnId !== undefined;
      if (activeRequest !== undefined) {
        activeRequest = undefined;
        $.ui.log("The task was not resumed automatically: a newer message came first.");
      }
    }
    return next(e);
  });

  // Each model request reads every message queued before it.
  on("turn.step", async function* (_, e, next) {
    if (e.agentId === undefined) hasUnreadUserMessage = false;
    return yield* next(e);
  });

  on("session.stop", (_, e, next) => {
    activeRequest = undefined;
    return next(e);
  });

  // Before next(e): a slow switch must not leave time to resume in the new session.
  on("session.load", (_, e, next) => {
    activeRequest = undefined;
    return next(e);
  });
};
