import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const CONTINUATION_PROMPT_FLAG = "smart-compaction-continuation-prompt";
export const CONTINUATION_PROMPT_ENV = "PI_SMART_COMPACTION_CONTINUATION_PROMPT";
export const DEFAULT_CONTINUATION_PROMPT =
  "The compaction has been completed. Please continue. Work completely autonomously. Use subagents and workflows wherever it makes sense.";

export type SmartCompactionStatus = "scheduled" | "already-scheduled" | "compacting";

export interface SmartCompactionDetails {
  status: SmartCompactionStatus;
}

interface ActiveRequest {
  phase: "scheduled" | "compacting";
  sessionId: string;
}

const TOOL_DESCRIPTION =
  "Schedule Pi's native context compaction for the end of the current turn and automatically resume the task afterward. Use this during long-running work when the context has grown substantially and you have reached a safe semantic checkpoint—after completing a coherent step, saving important artifacts or results, and leaving a clear next action. Do not call it at task start, during an edit or unresolved operation, while awaiting critical results, or repeatedly. After calling this tool, stop the current turn. The extension will run native compaction and then send a configured continuation prompt to begin a new turn. Pi's automatic threshold compaction remains available as an emergency fallback.";

const SCHEDULED_MESSAGE =
  "Smart compaction is scheduled for the end of this turn. Stop here; the task will resume automatically after compaction.";

export const RECOVERY_PROMPT =
  "Smart compaction did not complete. Continue the current task autonomously without assuming the context was compacted. Retry smart-compaction later at a safe checkpoint if appropriate.";

function toolResult(status: SmartCompactionStatus, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: { status },
    terminate: true,
  };
}

function nonBlankString(value: boolean | string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveContinuationPrompt(
  flagValue: boolean | string | undefined,
  environmentValue: string | undefined,
): string {
  return nonBlankString(flagValue) ?? nonBlankString(environmentValue) ?? DEFAULT_CONTINUATION_PROMPT;
}

class SmartCompactionController {
  private activeRequest: ActiveRequest | undefined;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly environment: NodeJS.ProcessEnv,
  ) {}

  execute(ctx: ExtensionContext) {
    if (this.activeRequest) {
      if (this.activeRequest.phase === "compacting") {
        return toolResult(
          "compacting",
          "Smart compaction is already in progress. The task will resume automatically when it finishes.",
        );
      }
      return toolResult(
        "already-scheduled",
        "Smart compaction is already scheduled for the end of this turn. Stop here; the task will resume automatically.",
      );
    }

    this.activeRequest = {
      phase: "scheduled",
      sessionId: ctx.sessionManager.getSessionId(),
    };
    return toolResult("scheduled", SCHEDULED_MESSAGE);
  }

  onTurnEnd(ctx: ExtensionContext): void {
    if (!this.activeRequest || this.activeRequest.phase !== "scheduled") return;

    if (ctx.sessionManager.getSessionId() !== this.activeRequest.sessionId) {
      this.invalidate();
      return;
    }

    if (ctx.hasPendingMessages()) return;

    const request = this.activeRequest;
    request.phase = "compacting";
    ctx.compact({
      onComplete: () => this.completeRequest(request, ctx),
      onError: (error) => this.failRequest(request, ctx, error),
    });
  }

  onSessionCompact(
    reason: "manual" | "threshold" | "overflow",
    ctx: ExtensionContext,
  ): void {
    if (!this.activeRequest || reason === "manual") return;
    this.completeRequest(this.activeRequest, ctx);
  }

  invalidate(): void {
    this.activeRequest = undefined;
  }

  private isCurrentRequest(request: ActiveRequest, ctx: ExtensionContext): boolean {
    try {
      return (
        this.activeRequest === request &&
        ctx.sessionManager.getSessionId() === request.sessionId
      );
    } catch {
      return false;
    }
  }

  private notify(
    ctx: ExtensionContext,
    message: string,
    level: "info" | "error",
  ): void {
    try {
      ctx.ui.notify(message, level);
    } catch {
      // UI feedback is nonessential; continuation must still be delivered.
    }
  }

  private completeRequest(request: ActiveRequest, ctx: ExtensionContext): void {
    if (!this.isCurrentRequest(request, ctx)) return;
    this.invalidate();
    this.notify(ctx, "Smart compaction completed", "info");
    this.pi.sendUserMessage(
      resolveContinuationPrompt(
        this.pi.getFlag(CONTINUATION_PROMPT_FLAG),
        this.environment[CONTINUATION_PROMPT_ENV],
      ),
      { deliverAs: "followUp" },
    );
  }

  private failRequest(
    request: ActiveRequest,
    ctx: ExtensionContext,
    error: Error,
  ): void {
    if (!this.isCurrentRequest(request, ctx)) return;
    this.invalidate();
    this.notify(ctx, `Smart compaction failed: ${error.message}`, "error");
    this.pi.sendUserMessage(RECOVERY_PROMPT, { deliverAs: "followUp" });
  }
}

export function activateSmartCompaction(
  pi: ExtensionAPI,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const controller = new SmartCompactionController(pi, environment);

  pi.registerFlag(CONTINUATION_PROMPT_FLAG, {
    description: "Continuation prompt sent after smart compaction completes",
    type: "string",
  });

  pi.registerTool({
    name: "smart-compaction",
    label: "Smart Compaction",
    description: TOOL_DESCRIPTION,
    promptSnippet: "smart-compaction: compact at a coherent checkpoint and automatically resume",
    promptGuidelines: [
      "Use smart-compaction proactively during long autonomous tasks at a stable checkpoint before context pressure becomes critical.",
      "Before calling smart-compaction, complete the current coherent step, persist important state, and leave a clear next action; call it alone and do not begin new work afterward.",
      "Do not call smart-compaction at task start, in the middle of an operation, or repeatedly.",
    ],
    parameters: Type.Object({}, { additionalProperties: false }),
    executionMode: "sequential",
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      return controller.execute(ctx);
    },
  });

  pi.on("turn_end", (_event, ctx) => controller.onTurnEnd(ctx));
  pi.on("session_compact", (event, ctx) =>
    controller.onSessionCompact(event.reason, ctx),
  );
  pi.on("session_start", () => controller.invalidate());
  pi.on("session_shutdown", () => controller.invalidate());
  pi.on("session_tree", () => controller.invalidate());
}

export default activateSmartCompaction;
