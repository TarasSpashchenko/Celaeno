import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export type SmartCompactionStatus = "scheduled" | "already-scheduled" | "compacting";

export interface SmartCompactionDetails {
  status: SmartCompactionStatus;
}

interface RequestBase {
  sessionId: string;
  continuationPrompt: string;
}

interface CompactionRequest extends RequestBase {
  phase: "scheduled" | "compacting";
}

interface DeliveryRequest extends RequestBase {
  phase: "delivering";
  deliveryPrompt: string;
  deliveryAttempts: number;
  acceptedNotification?: string;
  retryTimer?: ReturnType<typeof setTimeout>;
}

interface DeliveryInputMarker {
  request: DeliveryRequest;
  prompt: string;
}

type ActiveRequest = CompactionRequest | DeliveryRequest;

interface SmartCompactionParams {
  continuationPrompt: string;
}

const DELIVERY_RETRY_DELAYS_MS = [250, 1_000] as const;
const DELIVERY_ATTEMPT_LIMIT = DELIVERY_RETRY_DELAYS_MS.length + 1;

const TOOL_DESCRIPTION =
  "Schedule Pi's native context compaction for the end of the current turn and automatically resume afterward. Use this during long-running work when context has grown substantially and you have reached a safe semantic checkpoint. The required continuationPrompt is trimmed, stored with this request, and sent as the exact instruction for the next turn after successful compaction; make it self-contained by including the current objective, completed checkpoint, next action, and important constraints. Do not call at task start, during an unresolved operation, while awaiting critical results, or repeatedly. After calling, stop the current turn. Pi's automatic threshold compaction remains available as an emergency fallback.";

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

class SmartCompactionController {
  private activeRequest: ActiveRequest | undefined;
  private deliveryInputMarker: DeliveryInputMarker | undefined;

  constructor(private readonly pi: ExtensionAPI) {}

  execute(ctx: ExtensionContext, continuationPrompt: string) {
    if (this.activeRequest) {
      if (
        this.activeRequest.phase === "compacting" ||
        this.activeRequest.phase === "delivering"
      ) {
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
      continuationPrompt: continuationPrompt.trim(),
    };
    return toolResult("scheduled", SCHEDULED_MESSAGE);
  }

  onTurnEnd(ctx: ExtensionContext): void {
    const request = this.activeRequest;
    if (!request || request.phase !== "scheduled") return;

    if (!this.validateCurrentRequest(request, ctx)) return;

    const pendingState = this.pendingState(ctx);
    if (pendingState === "pending") return;
    if (pendingState === "stale") {
      this.invalidate();
      return;
    }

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
    const request = this.activeRequest;
    if (!request || reason === "manual") return;

    if (request.phase === "delivering") {
      if (request.deliveryPrompt !== RECOVERY_PROMPT || request.acceptedNotification) {
        return;
      }
      if (!this.validateCurrentRequest(request, ctx)) return;

      request.deliveryPrompt = request.continuationPrompt;
      request.acceptedNotification = "Smart compaction completed";
      return;
    }

    this.completeRequest(request, ctx);
  }

  invalidate(): void {
    const request = this.activeRequest;
    if (request?.phase === "delivering" && request.retryTimer) {
      clearTimeout(request.retryTimer);
    }
    this.activeRequest = undefined;
    if (this.deliveryInputMarker?.request === request) {
      this.deliveryInputMarker = undefined;
    }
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

  private validateCurrentRequest(request: ActiveRequest, ctx: ExtensionContext): boolean {
    if (this.isCurrentRequest(request, ctx)) return true;
    if (this.activeRequest === request) this.invalidate();
    return false;
  }

  private pendingState(ctx: ExtensionContext): "clear" | "pending" | "stale" {
    try {
      return ctx.hasPendingMessages() ? "pending" : "clear";
    } catch {
      return "stale";
    }
  }

  private safeErrorMessage(error: unknown): string {
    try {
      if (error instanceof Error && typeof error.message === "string") {
        return error.message;
      }
      return String(error);
    } catch {
      return "unknown error";
    }
  }

  onInput(
    source: "interactive" | "rpc" | "extension",
    text: string,
    ctx: ExtensionContext,
  ): void {
    const marker = this.deliveryInputMarker;
    if (
      source === "extension" &&
      marker &&
      marker.request === this.activeRequest &&
      marker.prompt === text
    ) {
      this.deliveryInputMarker = undefined;
      return;
    }
    if (
      !this.activeRequest ||
      this.activeRequest.phase === "scheduled"
    ) {
      return;
    }

    this.invalidate();
    this.notify(
      ctx,
      "Smart compaction continuation skipped because newer messages are pending",
      "info",
    );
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

  private completeRequest(request: CompactionRequest, ctx: ExtensionContext): void {
    if (!this.validateCurrentRequest(request, ctx)) return;
    this.beginDelivery(
      request,
      ctx,
      request.continuationPrompt,
      "Smart compaction completed",
    );
  }

  private failRequest(
    request: CompactionRequest,
    ctx: ExtensionContext,
    error: unknown,
  ): void {
    if (!this.validateCurrentRequest(request, ctx)) return;
    this.notify(ctx, `Smart compaction failed: ${this.safeErrorMessage(error)}`, "error");
    this.beginDelivery(request, ctx, RECOVERY_PROMPT);
  }

  private beginDelivery(
    request: CompactionRequest,
    ctx: ExtensionContext,
    deliveryPrompt: string,
    acceptedNotification?: string,
  ): void {
    if (!this.isCurrentRequest(request, ctx)) return;
    const deliveryRequest: DeliveryRequest = {
      ...request,
      phase: "delivering",
      deliveryPrompt,
      deliveryAttempts: 0,
      acceptedNotification,
    };
    this.activeRequest = deliveryRequest;
    this.attemptDelivery(deliveryRequest, ctx);
  }

  private attemptDelivery(request: DeliveryRequest, ctx: ExtensionContext): void {
    if (!this.validateCurrentRequest(request, ctx)) return;

    const pendingState = this.pendingState(ctx);
    if (pendingState === "pending") {
      this.invalidate();
      this.notify(
        ctx,
        "Smart compaction continuation skipped because newer messages are pending",
        "info",
      );
      return;
    }
    if (pendingState === "stale") {
      this.invalidate();
      return;
    }

    let dispatchFailed = false;
    let dispatchError: unknown;
    const marker: DeliveryInputMarker = {
      request,
      prompt: request.deliveryPrompt,
    };
    this.deliveryInputMarker = marker;
    try {
      this.pi.sendUserMessage(request.deliveryPrompt, { deliverAs: "followUp" });
    } catch (error) {
      dispatchFailed = true;
      dispatchError = error;
    } finally {
      if (this.deliveryInputMarker === marker) {
        this.deliveryInputMarker = undefined;
      }
    }

    if (dispatchFailed) {
      if (!this.validateCurrentRequest(request, ctx)) return;
      request.deliveryAttempts += 1;
      const message = this.safeErrorMessage(dispatchError);
      const retryDelay = DELIVERY_RETRY_DELAYS_MS[request.deliveryAttempts - 1];
      if (retryDelay === undefined) {
        this.invalidate();
        this.notify(
          ctx,
          `Smart compaction continuation delivery failed after ${DELIVERY_ATTEMPT_LIMIT} attempts: ${message}`,
          "error",
        );
        return;
      }

      this.notify(
        ctx,
        `Smart compaction continuation delivery failed: ${message}. Retrying automatically.`,
        "error",
      );
      request.retryTimer = setTimeout(() => {
        request.retryTimer = undefined;
        this.attemptDelivery(request, ctx);
      }, retryDelay);
      return;
    }

    if (!this.validateCurrentRequest(request, ctx)) return;
    this.invalidate();
    if (request.acceptedNotification) {
      this.notify(ctx, request.acceptedNotification, "info");
    }
  }
}

export function activateSmartCompaction(pi: ExtensionAPI): void {
  const controller = new SmartCompactionController(pi);

  pi.registerTool({
    name: "smart-compaction",
    label: "Smart Compaction",
    description: TOOL_DESCRIPTION,
    promptSnippet:
      "smart-compaction: compact at a coherent checkpoint and resume with your supplied prompt",
    promptGuidelines: [
      "Use smart-compaction proactively during long autonomous tasks at a stable checkpoint before context pressure becomes critical.",
      "Set continuationPrompt to the exact self-contained instruction for the next turn, including the current objective, completed checkpoint, next action, and important constraints.",
      "Before calling smart-compaction, complete the current coherent step and persist important state; call it alone and do not begin new work afterward.",
      "Do not call smart-compaction at task start, in the middle of an operation, or repeatedly.",
    ],
    parameters: Type.Object(
      {
        continuationPrompt: Type.String({
          minLength: 1,
          pattern: "\\S",
          description:
            "Exact self-contained instruction to send as the next user turn after successful compaction. Include the current objective, completed checkpoint, next action, and important constraints needed to continue autonomously.",
        }),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params: SmartCompactionParams, _signal, _onUpdate, ctx) {
      return controller.execute(ctx, params.continuationPrompt);
    },
  });

  pi.on("turn_end", (_event, ctx) => controller.onTurnEnd(ctx));
  pi.on("session_compact", (event, ctx) =>
    controller.onSessionCompact(event.reason, ctx),
  );
  pi.on("input", (event, ctx) => controller.onInput(event.source, event.text, ctx));
  pi.on("session_start", () => controller.invalidate());
  pi.on("session_shutdown", () => controller.invalidate());
  pi.on("session_tree", () => controller.invalidate());
}

export default activateSmartCompaction;
