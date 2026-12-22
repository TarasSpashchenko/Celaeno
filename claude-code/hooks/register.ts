import type { EngineInterface, Register } from "claude-code";

interface CompactionRequest {
  readonly continuationPrompt: string;
}

type FailureReason = string;

const TOOL = "mcp__smart-compaction__compact";

/** A message typed during compaction reaches `prompt.submit` only shortly after compaction ends. */
const SETTLE_MS = 250;

const TOOL_DESCRIPTION =
  "Compact context at a milestone, then resume automatically. Call at every completed milestone of a long task (step done, results persisted, next action clear), not just when context is nearly full; it drops stale tool output, file contents, and dead ends. The required continuationPrompt is trimmed and sent to you as the next turn; make it self-contained (current objective, checkpoint reached, next action, constraints), because unpersisted, unrestated detail is lost. Call alone, then stop the turn. Never at task start, mid-operation, while awaiting needed results, or twice for one milestone.";

const CONTINUATION_PROMPT_DESCRIPTION =
  "Exact self-contained instruction for the turn after compaction. Include the current objective, completed checkpoint, next action, and important constraints needed to continue autonomously.";

const RECOVERY_PROMPT =
  "Smart compaction did not complete. Continue the current task autonomously without assuming the context was compacted. Retry smart-compaction later at a safe checkpoint if appropriate.";

let activeRequest: CompactionRequest | undefined;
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
    activeRequest = { continuationPrompt };
    return {
      result:
        "Smart compaction is scheduled for the end of this turn. Stop here; the task will resume automatically after compaction.",
      isEnd: true,
    };
  });

  on("turn.complete", ($, e, next) => {
    if (e.agentId === undefined && activeRequest !== undefined) {
      // Not awaited: compaction and the next turn can start only after this turn has ended.
      if (e.reason === "answer") void compactAndResume($, activeRequest);
      else activeRequest = undefined;
    }
    return next(e);
  });
};
