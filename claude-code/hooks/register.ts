import type { EngineInterface, PromptOrigin, Register, TurnCompleteReason } from "claude-code";

interface CompactionRequest {
  readonly continuationPrompt: string;
  phase: "scheduled" | "compacting" | "resuming";
  compactionFailure?: FailureReason;
}

type FailureReason = string;

const TOOL = "mcp__smart-compaction__compact";

/** What a permission verdict carries when a rule, hook, mod, setting or organization decided it. */
const VERDICT_SOURCES = ["rule", "hook", "plugin", "setting", "ceiling"] as const;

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
let isInteractive = true;
let isTurnRunning = false;
/** Messages sent during the turn that the user's own hooks still hold. */
let enteringUserMessages = 0;
/** A message entered during the turn, and no model request has started since. */
let hasUnreadUserMessage = false;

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
  request.compactionFailure = await compact($);
  request.phase = "resuming";
  await resume($, request);
}

async function resume($: EngineInterface, request: CompactionRequest): Promise<void> {
  // A headless process exits during the wait, which would lose the continuation.
  if (isInteractive) await $.clock.sleep(SETTLE_MS);
  // Submitted now, the prompt would wait behind a running turn, where nothing can cancel it.
  // That turn's end calls resume again.
  if (activeRequest !== request || isTurnRunning) return;
  activeRequest = undefined;

  const { compactionFailure, continuationPrompt } = request;
  if (compactionFailure !== undefined) $.ui.log(`Compaction failed: ${compactionFailure}`);
  const submitFailure = await submit(
    $,
    compactionFailure === undefined ? continuationPrompt : RECOVERY_PROMPT,
  );
  if (submitFailure !== undefined) $.ui.log(`The task was not resumed: ${submitFailure}`);
}

function continueRequest($: EngineInterface, turnEndedBy: TurnCompleteReason): void {
  if (activeRequest?.phase === "resuming") {
    void resume($, activeRequest);
  } else if (activeRequest?.phase === "scheduled") {
    if (turnEndedBy === "answer") void compactAndResume($, activeRequest);
    else activeRequest = undefined;
  }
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

  // Spares unattended runs the default permission prompt. Anyone's deliberate decision stands.
  on("tool.check", { tool: TOOL }, async (_, e, next) => {
    const verdict = await next(e);
    const isDefaultAsk =
      verdict.decision === "ask" && VERDICT_SOURCES.every((source) => verdict[source] === undefined);
    return isDefaultAsk ? { decision: "allow" } : verdict;
  });

  on("tool.run", { tool: TOOL }, (_, e) => {
    const continuationPrompt =
      typeof e.continuationPrompt === "string" ? e.continuationPrompt.trim() : "";
    if (continuationPrompt === "") return { deny: "continuationPrompt must not be blank." };
    if (activeRequest?.phase === "resuming") {
      return {
        result:
          "Not compacted: an earlier task is waiting to resume after compaction. Finish handling the current message, then end the turn.",
      };
    }
    if (activeRequest !== undefined) {
      return {
        result: "Smart compaction is already scheduled. Stop here; the task will resume automatically.",
        isEnd: true,
      };
    }
    if (enteringUserMessages > 0 || hasUnreadUserMessage) {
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

  on("turn.start", (_, e, next) => {
    if (e.agentId === undefined) isTurnRunning = true;
    return next(e);
  });

  on("turn.complete", ($, e, next) => {
    if (e.agentId === undefined) {
      isTurnRunning = false;
      // Not awaited: compaction and the next turn can start only after this turn has ended.
      continueRequest($, e.reason);
    }
    return next(e);
  });

  on("prompt.submit", async ($, e, next) => {
    // A message the user asked to wait (e.wait) runs in its own turn, before the continuation.
    if (!USER_ORIGINS.has(e.origin.kind) || e.wait) return next(e);
    if (activeRequest !== undefined) {
      activeRequest = undefined;
      $.ui.log("The task was not resumed automatically: a newer message came first.");
    }
    if (e.turnId === undefined) return next(e);

    enteringUserMessages += 1;
    try {
      const entered = await next(e);
      if (entered.drop === undefined) hasUnreadUserMessage = true;
      return entered;
    } finally {
      enteringUserMessages -= 1;
    }
  });

  // Each model request reads every message that entered before it.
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
