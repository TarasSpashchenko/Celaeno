import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import activateSmartCompaction, {
  type SmartCompactionDetails,
} from "../extensions/smart-compaction.ts";
import {
  CONTINUATION_PROMPT_ENV,
  CONTINUATION_PROMPT_FLAG,
  DEFAULT_CONTINUATION_PROMPT,
  RECOVERY_PROMPT,
  resolveContinuationPrompt,
} from "../extensions/smart-compaction.ts";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>;

function setup(
  options: {
    flagValue?: string;
    environmentPrompt?: string;
    hasPendingMessages?: boolean;
  } = {},
) {
  const handlers = new Map<string, EventHandler>();
  let tool: ToolDefinition<any, SmartCompactionDetails> | undefined;
  let hasPendingMessages = options.hasPendingMessages ?? false;
  const compact = vi.fn<ExtensionContext["compact"]>();
  const notify = vi.fn();
  const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();

  const api = {
    getFlag: vi.fn((name: string) =>
      name === CONTINUATION_PROMPT_FLAG ? options.flagValue : undefined,
    ),
    on(event: string, handler: EventHandler) {
      handlers.set(event, handler);
    },
    registerFlag: vi.fn(),
    registerTool(definition: ToolDefinition<any, SmartCompactionDetails>) {
      tool = definition;
    },
    sendUserMessage,
  } as unknown as ExtensionAPI;

  activateSmartCompaction(api, {
    [CONTINUATION_PROMPT_ENV]: options.environmentPrompt,
  });

  function createContext(sessionId = "session-a"): ExtensionContext {
    return {
      compact,
      hasPendingMessages: () => hasPendingMessages,
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify },
    } as unknown as ExtensionContext;
  }

  function getTool(): ToolDefinition<any, SmartCompactionDetails> {
    if (!tool) throw new Error("smart-compaction tool was not registered");
    return tool;
  }

  async function executeTool(ctx = createContext()) {
    return getTool().execute("tool-call-1", {}, undefined, undefined, ctx);
  }

  async function emit(
    event: string,
    ctx = createContext(),
    payload: Record<string, unknown> = { type: event },
  ): Promise<void> {
    const handler = handlers.get(event);
    if (!handler) throw new Error(`Missing handler for ${event}`);
    await handler(payload, ctx);
  }

  async function emitIfRegistered(
    event: string,
    ctx = createContext(),
    payload: Record<string, unknown> = { type: event },
  ): Promise<void> {
    await handlers.get(event)?.(payload, ctx);
  }

  return {
    api,
    compact,
    createContext,
    emit,
    emitIfRegistered,
    executeTool,
    getTool,
    handlers,
    notify,
    sendUserMessage,
    setPendingMessages(value: boolean) {
      hasPendingMessages = value;
    },
  };
}

function sessionCompactEvent(reason: "manual" | "threshold" | "overflow") {
  return {
    type: "session_compact",
    compactionEntry: {
      type: "compaction",
      id: "compaction-1",
      parentId: "entry-1",
      timestamp: "2026-08-09T12:00:00.000Z",
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    },
    fromExtension: false,
    reason,
    willRetry: reason === "overflow",
  };
}

describe("smart-compaction configuration", () => {
  it("exports the approved configuration names and default", () => {
    expect(CONTINUATION_PROMPT_FLAG).toBe("smart-compaction-continuation-prompt");
    expect(CONTINUATION_PROMPT_ENV).toBe("PI_SMART_COMPACTION_CONTINUATION_PROMPT");
    expect(DEFAULT_CONTINUATION_PROMPT).toBe(
      "The compaction has been completed. Please continue. Work completely autonomously. Use subagents and workflows wherever it makes sense.",
    );
  });

  it("uses CLI, then environment, then default precedence", () => {
    expect(resolveContinuationPrompt(" CLI prompt ", "environment prompt")).toBe("CLI prompt");
    expect(resolveContinuationPrompt(undefined, " environment prompt ")).toBe("environment prompt");
    expect(resolveContinuationPrompt(undefined, undefined)).toBe(DEFAULT_CONTINUATION_PROMPT);
  });

  it("treats non-string and blank values as unset", () => {
    expect(resolveContinuationPrompt(false, "environment prompt")).toBe("environment prompt");
    expect(resolveContinuationPrompt("   ", " environment prompt ")).toBe("environment prompt");
    expect(resolveContinuationPrompt("\n", "\t")).toBe(DEFAULT_CONTINUATION_PROMPT);
  });
});

describe("smart-compaction tool", () => {
  it("registers the approved flag and LLM-facing contract", () => {
    const harness = setup();
    const tool = harness.getTool();

    expect(harness.api.registerFlag).toHaveBeenCalledWith(CONTINUATION_PROMPT_FLAG, {
      description: "Continuation prompt sent after smart compaction completes",
      type: "string",
    });
    expect(tool.name).toBe("smart-compaction");
    expect(tool.label).toBe("Smart Compaction");
    expect(tool.description).toBe(
      "Schedule Pi's native context compaction for the end of the current turn and automatically resume the task afterward. Use this during long-running work when the context has grown substantially and you have reached a safe semantic checkpoint—after completing a coherent step, saving important artifacts or results, and leaving a clear next action. Do not call it at task start, during an edit or unresolved operation, while awaiting critical results, or repeatedly. After calling this tool, stop the current turn. The extension will run native compaction and then send a configured continuation prompt to begin a new turn. Pi's automatic threshold compaction remains available as an emergency fallback.",
    );
    expect(tool.promptSnippet).toBe(
      "smart-compaction: compact at a coherent checkpoint and automatically resume",
    );
    expect(tool.promptGuidelines).toEqual([
      "Use smart-compaction proactively during long autonomous tasks at a stable checkpoint before context pressure becomes critical.",
      "Before calling smart-compaction, complete the current coherent step, persist important state, and leave a clear next action; call it alone and do not begin new work afterward.",
      "Do not call smart-compaction at task start, in the middle of an operation, or repeatedly.",
    ]);
    expect(tool.parameters).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(tool.executionMode).toBe("sequential");
  });

  it("schedules without compacting inside tool execution", async () => {
    const harness = setup();

    const result = await harness.executeTool();

    expect(result.terminate).toBe(true);
    expect(result.details).toEqual({ status: "scheduled" });
    expect(result.content).toEqual([
      {
        type: "text",
        text: "Smart compaction is scheduled for the end of this turn. Stop here; the task will resume automatically after compaction.",
      },
    ]);
    expect(harness.compact).not.toHaveBeenCalled();
  });

  it("handles duplicate scheduling idempotently", async () => {
    const harness = setup();
    const ctx = harness.createContext();

    const first = await harness.executeTool(ctx);
    const duplicate = await harness.executeTool(ctx);

    expect(first.details).toEqual({ status: "scheduled" });
    expect(duplicate.details).toEqual({ status: "already-scheduled" });
    expect(duplicate.terminate).toBe(true);
    expect(harness.compact).not.toHaveBeenCalled();
  });

  it("does nothing at turn_end without a scheduled request", async () => {
    const harness = setup();

    await harness.emit("turn_end");

    expect(harness.compact).not.toHaveBeenCalled();
  });

  it("calls native compaction once at turn_end", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);

    await harness.emit("turn_end", ctx);
    await harness.emit("turn_end", ctx);

    expect(harness.compact).toHaveBeenCalledTimes(1);
    expect(harness.compact).toHaveBeenCalledWith(
      expect.objectContaining({
        onComplete: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
    expect(harness.compact.mock.calls[0]?.[0]).not.toHaveProperty("customInstructions");
  });

  it("defers compaction while messages are pending and retries at a later turn_end", async () => {
    const harness = setup({ hasPendingMessages: true });
    const ctx = harness.createContext();
    await harness.executeTool(ctx);

    await harness.emit("turn_end", ctx);

    expect(harness.compact).not.toHaveBeenCalled();
    await expect(harness.executeTool(ctx)).resolves.toMatchObject({
      details: { status: "already-scheduled" },
    });

    harness.setPendingMessages(false);
    await harness.emit("turn_end", ctx);

    expect(harness.compact).toHaveBeenCalledTimes(1);
  });

  it("reports compacting without creating a second request", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);

    const duplicate = await harness.executeTool(ctx);

    expect(duplicate.details).toEqual({ status: "compacting" });
    expect(duplicate.terminate).toBe(true);
    expect(harness.compact).toHaveBeenCalledTimes(1);
  });

  it("starts a new turn with the configured prompt after successful compaction", async () => {
    const harness = setup({ flagValue: " Resume from the saved next action. " });
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const options = harness.compact.mock.calls[0]?.[0];

    options?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });
    options?.onComplete?.({
      summary: "duplicate callback",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(harness.notify).toHaveBeenCalledWith("Smart compaction completed", "info");
    expect(harness.sendUserMessage).toHaveBeenCalledWith(
      "Resume from the saved next action.",
      { deliverAs: "followUp" },
    );
    expect(harness.sendUserMessage).toHaveBeenCalledTimes(1);
    await expect(harness.executeTool(ctx)).resolves.toMatchObject({
      details: { status: "scheduled" },
    });
  });

  it("continues truthfully after native compaction fails", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const options = harness.compact.mock.calls[0]?.[0];

    options?.onError?.(new Error("Nothing to compact"));

    expect(harness.notify).toHaveBeenCalledWith(
      "Smart compaction failed: Nothing to compact",
      "error",
    );
    expect(harness.sendUserMessage).toHaveBeenCalledWith(RECOVERY_PROMPT, {
      deliverAs: "followUp",
    });
  });

  it.each(["threshold", "overflow"] as const)(
    "reconciles %s compaction that completes before the pending manual callback",
    async (reason) => {
      const harness = setup({ flagValue: "Resume after automatic compaction." });
      const ctx = harness.createContext();
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);
      const options = harness.compact.mock.calls[0]?.[0];

      await harness.emit("session_compact", ctx, sessionCompactEvent(reason));
      options?.onError?.(new Error("manual compaction lost the race"));
      options?.onComplete?.({
        summary: "late manual callback",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });

      expect(harness.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.sendUserMessage).toHaveBeenCalledWith(
        "Resume after automatic compaction.",
        { deliverAs: "followUp" },
      );
      expect(harness.sendUserMessage).not.toHaveBeenCalledWith(
        RECOVERY_PROMPT,
        expect.anything(),
      );
      expect(harness.notify).not.toHaveBeenCalledWith(
        expect.stringContaining("failed"),
        "error",
      );
    },
  );

  it("leaves manual session_compact success to the ctx.compact callback", async () => {
    const harness = setup({ flagValue: "Resume after manual compaction." });
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const options = harness.compact.mock.calls[0]?.[0];

    await harness.emit("session_compact", ctx, sessionCompactEvent("manual"));

    expect(harness.sendUserMessage).not.toHaveBeenCalled();

    options?.onComplete?.({
      summary: "manual summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(harness.sendUserMessage).toHaveBeenCalledOnce();
    expect(harness.sendUserMessage).toHaveBeenCalledWith(
      "Resume after manual compaction.",
      { deliverAs: "followUp" },
    );
  });

  it("continues after successful compaction even when UI notification throws", async () => {
    const harness = setup({ flagValue: "Resume despite UI failure." });
    const ctx = harness.createContext();
    harness.notify.mockImplementation(() => {
      throw new Error("UI unavailable");
    });
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const options = harness.compact.mock.calls[0]?.[0];

    expect(() =>
      options?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      }),
    ).not.toThrow();
    expect(harness.sendUserMessage).toHaveBeenCalledWith("Resume despite UI failure.", {
      deliverAs: "followUp",
    });
  });

  it("recovers after failed compaction even when UI notification throws", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    harness.notify.mockImplementation(() => {
      throw new Error("UI unavailable");
    });
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const options = harness.compact.mock.calls[0]?.[0];

    expect(() => options?.onError?.(new Error("Nothing to compact"))).not.toThrow();
    expect(harness.sendUserMessage).toHaveBeenCalledWith(RECOVERY_PROMPT, {
      deliverAs: "followUp",
    });
  });

  it("clears failed state so a later request can be scheduled", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    harness.compact.mock.calls[0]?.[0]?.onError?.(new Error("failed"));

    const retry = await harness.executeTool(ctx);

    expect(retry.details).toEqual({ status: "scheduled" });
  });

  it("does not compact a replacement session", async () => {
    const harness = setup();
    await harness.executeTool(harness.createContext("session-a"));

    await harness.emit("turn_end", harness.createContext("session-b"));

    expect(harness.compact).not.toHaveBeenCalled();
  });

  it("keeps a scheduled request across cancellable switch and fork events", async () => {
    const harness = setup();
    const ctx = harness.createContext("session-a");
    await harness.executeTool(ctx);

    await harness.emitIfRegistered("session_before_switch", ctx, {
      type: "session_before_switch",
      reason: "resume",
      targetSessionFile: "/tmp/other-session.jsonl",
    });
    await harness.emitIfRegistered("session_before_fork", ctx, {
      type: "session_before_fork",
      entryId: "entry-1",
      position: "at",
    });
    await harness.emit("turn_end", ctx);

    expect(harness.compact).toHaveBeenCalledTimes(1);
  });

  it("keeps a scheduled request across cancellable tree navigation", async () => {
    const harness = setup();
    const ctx = harness.createContext("session-a");
    await harness.executeTool(ctx);

    await harness.emitIfRegistered("session_before_tree", ctx, {
      type: "session_before_tree",
      preparation: {
        targetId: "entry-1",
        oldLeafId: "entry-2",
        commonAncestorId: "entry-1",
        entriesToSummarize: [],
        userWantsSummary: false,
      },
      signal: new AbortController().signal,
    });
    await harness.emit("turn_end", ctx);

    expect(harness.compact).toHaveBeenCalledTimes(1);
  });

  it("invalidates a scheduled request after committed tree navigation", async () => {
    const harness = setup();
    const ctx = harness.createContext("session-a");
    await harness.executeTool(ctx);

    await harness.emit("session_tree", ctx, {
      type: "session_tree",
      newLeafId: "entry-1",
      oldLeafId: "entry-2",
      fromExtension: false,
    });
    await harness.emit("turn_end", ctx);

    expect(harness.compact).not.toHaveBeenCalled();
  });

  it("ignores compacting callbacks after committed tree navigation", async () => {
    const harness = setup();
    const ctx = harness.createContext("session-a");
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const options = harness.compact.mock.calls[0]?.[0];

    await harness.emit("session_tree", ctx, {
      type: "session_tree",
      newLeafId: "entry-1",
      oldLeafId: "entry-2",
      fromExtension: false,
    });
    options?.onComplete?.({
      summary: "stale",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });
    options?.onError?.(new Error("stale"));

    expect(harness.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["session_start", { type: "session_start", reason: "reload" }],
    ["session_shutdown", { type: "session_shutdown", reason: "reload" }],
  ])(
    "invalidates a scheduled request on %s",
    async (eventName, event) => {
      const harness = setup();
      const ctx = harness.createContext();
      await harness.executeTool(ctx);

      await harness.emit(eventName, ctx, event);
      await harness.emit("turn_end", ctx);

      expect(harness.compact).not.toHaveBeenCalled();
    },
  );

  it("does not let an obsolete callback disturb a replacement request", async () => {
    const harness = setup({ flagValue: "Resume the current request." });
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const obsolete = harness.compact.mock.calls[0]?.[0];

    await harness.emit("session_tree", ctx, {
      type: "session_tree",
      newLeafId: "entry-1",
      oldLeafId: "entry-2",
      fromExtension: false,
    });
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    const current = harness.compact.mock.calls[1]?.[0];

    obsolete?.onComplete?.({
      summary: "obsolete",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });
    obsolete?.onError?.(new Error("obsolete"));

    await expect(harness.executeTool(ctx)).resolves.toMatchObject({
      details: { status: "compacting" },
    });
    expect(harness.sendUserMessage).not.toHaveBeenCalled();

    current?.onComplete?.({
      summary: "current",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(harness.sendUserMessage).toHaveBeenCalledOnce();
  });

  it("does not intercept cancellable pre-compaction events", () => {
    const harness = setup();

    expect(harness.handlers.has("session_before_compact")).toBe(false);
  });
});
