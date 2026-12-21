import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import activateSmartCompaction, {
  RECOVERY_PROMPT,
  type SmartCompactionDetails,
} from "../extensions/smart-compaction.ts";

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>;

function setup(
  options: {
    hasPendingMessages?: boolean;
  } = {},
) {
  const handlers = new Map<string, EventHandler>();
  let tool: ToolDefinition<any, SmartCompactionDetails> | undefined;
  let hasPendingMessages = options.hasPendingMessages ?? false;
  const compact = vi.fn<ExtensionContext["compact"]>();
  const notify = vi.fn();
  const registerFlag = vi.fn();
  const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();

  const api = {
    on(event: string, handler: EventHandler) {
      handlers.set(event, handler);
    },
    registerFlag,
    registerTool(definition: ToolDefinition<any, SmartCompactionDetails>) {
      tool = definition;
    },
    sendUserMessage,
  } as unknown as ExtensionAPI;

  activateSmartCompaction(api);

  function createContext(sessionId = "session-a"): ExtensionToolContext {
    return {
      compact,
      hasPendingMessages: () => hasPendingMessages,
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify },
    } as unknown as ExtensionToolContext;
  }

  function getTool(): ToolDefinition<any, SmartCompactionDetails> {
    if (!tool) throw new Error("smart-compaction tool was not registered");
    return tool;
  }

  async function executeTool(
    ctx = createContext(),
    continuationPrompt = "Continue from the saved checkpoint.",
  ) {
    return getTool().execute(
      "tool-call-1",
      { continuationPrompt },
      undefined,
      undefined,
      ctx,
    );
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
    registerFlag,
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

describe("smart-compaction tool", () => {
  it("registers a required continuation prompt and no configuration flag", () => {
    const harness = setup();
    const tool = harness.getTool();

    expect(harness.registerFlag).not.toHaveBeenCalled();
    expect(tool.name).toBe("smart-compaction");
    expect(tool.label).toBe("Smart Compaction");
    expect(tool.description).toContain("required continuationPrompt");
    expect(tool.description).toContain("current objective");
    expect(tool.description).toContain("next action");
    expect(tool.promptSnippet).toBe(
      "smart-compaction: at each completed milestone, compact away stale context and resume with your supplied prompt",
    );
    expect(tool.promptGuidelines).toEqual([
      "Call smart-compaction at every completed milestone of a long task — step done, results persisted, next action clear — not only when context is nearly full; discarding stale detail keeps the remaining context relevant.",
      "Set continuationPrompt to a self-contained instruction for the next turn — objective, checkpoint, next action, constraints; unpersisted, unrestated detail is lost.",
      "Never call it at task start, mid-operation, while awaiting needed results, or twice for one milestone; call it alone and start no work afterward.",
    ]);
    expect(tool.parameters).toEqual({
      type: "object",
      properties: {
        continuationPrompt: {
          type: "string",
          minLength: 1,
          description: expect.any(String),
        },
      },
      required: ["continuationPrompt"],
      additionalProperties: false,
    });
    expect(tool.executionMode).toBe("sequential");
  });

  it.each(["", "   ", "\n\t "])("rejects blank continuation prompt %j without scheduling", async (blank) => {
    const harness = setup();
    const ctx = harness.createContext();

    await expect(harness.executeTool(ctx, blank)).rejects.toThrow("must not be blank");

    const result = await harness.executeTool(ctx);
    expect(result.details).toEqual({ status: "scheduled" });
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

  it("keeps the first accepted continuation prompt when duplicate calls race", async () => {
    const harness = setup();
    const ctx = harness.createContext();

    await harness.executeTool(ctx, "  First accepted prompt.  ");
    await harness.executeTool(ctx, "Replacement prompt.");
    await harness.emit("turn_end", ctx);
    const options = harness.compact.mock.calls[0]?.[0];

    options?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(harness.sendUserMessage).toHaveBeenCalledOnce();
    expect(harness.sendUserMessage).toHaveBeenCalledWith("First accepted prompt.", {
      deliverAs: "followUp",
    });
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

  it("invalidates a scheduled request when its pending state cannot be read", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    vi.spyOn(ctx, "hasPendingMessages").mockImplementation(() => {
      throw new Error("context unavailable");
    });

    await expect(harness.emit("turn_end", ctx)).resolves.toBeUndefined();

    expect(harness.compact).not.toHaveBeenCalled();
    await expect(harness.executeTool(harness.createContext())).resolves.toMatchObject({
      details: { status: "scheduled" },
    });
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

  it("starts a new turn with the trimmed tool prompt after successful compaction", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx, "  Resume from the saved next action.  ");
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

  it("lets newer pending messages supersede continuation after compaction", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx, "Stale continuation.");
    await harness.emit("turn_end", ctx);
    harness.setPendingMessages(true);

    harness.compact.mock.calls[0]?.[0]?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(harness.sendUserMessage).not.toHaveBeenCalled();
    expect(harness.notify).toHaveBeenCalledWith(
      "Smart compaction continuation skipped because newer messages are pending",
      "info",
    );
    await expect(harness.executeTool(ctx)).resolves.toMatchObject({
      details: { status: "scheduled" },
    });
  });

  it("lets newer pending messages supersede recovery after compaction fails", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    harness.setPendingMessages(true);

    harness.compact.mock.calls[0]?.[0]?.onError?.(new Error("Nothing to compact"));

    expect(harness.sendUserMessage).not.toHaveBeenCalled();
    expect(harness.notify).toHaveBeenCalledWith(
      "Smart compaction failed: Nothing to compact",
      "error",
    );
    expect(harness.notify).toHaveBeenCalledWith(
      "Smart compaction continuation skipped because newer messages are pending",
      "info",
    );
  });

  it("retries a transient delivery failure without replacing the request", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage
        .mockImplementationOnce(() => {
          throw new Error("dispatch unavailable");
        })
        .mockImplementationOnce(() => undefined);
      await harness.executeTool(ctx, "Original continuation.");
      await harness.emit("turn_end", ctx);

      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });

      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
      await expect(harness.executeTool(ctx)).resolves.toMatchObject({
        details: { status: "compacting" },
      });
      expect(harness.notify).not.toHaveBeenCalledWith(
        "Smart compaction completed",
        "info",
      );

      await vi.advanceTimersByTimeAsync(249);
      expect(harness.sendUserMessage).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
        "Original continuation.",
        { deliverAs: "followUp" },
      );
      expect(harness.notify).toHaveBeenCalledWith("Smart compaction completed", "info");
      await expect(harness.executeTool(ctx)).resolves.toMatchObject({
        details: { status: "scheduled" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses increasing bounded delays before a third successful delivery", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage
        .mockImplementationOnce(() => {
          throw new Error("first unavailable");
        })
        .mockImplementationOnce(() => {
          throw new Error("second unavailable");
        })
        .mockImplementationOnce(() => undefined);
      await harness.executeTool(ctx, "Retry after both failures.");
      await harness.emit("turn_end", ctx);

      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });

      await vi.advanceTimersByTimeAsync(250);
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(3);
      expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
        "Retry after both failures.",
        { deliverAs: "followUp" },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a scheduled retry when newer messages become pending", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage.mockImplementationOnce(() => {
        throw new Error("dispatch unavailable");
      });
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);

      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });
      harness.setPendingMessages(true);

      await vi.advanceTimersByTimeAsync(250);
      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
      expect(harness.notify).toHaveBeenCalledWith(
        "Smart compaction continuation skipped because newer messages are pending",
        "info",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops after three failed deliveries and permits a fresh request", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage.mockImplementation(() => {
        throw new Error("dispatch unavailable");
      });
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);

      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(harness.sendUserMessage).toHaveBeenCalledTimes(3);
      expect(harness.notify).toHaveBeenCalledWith(
        "Smart compaction continuation delivery failed after 3 attempts: dispatch unavailable",
        "error",
      );
      await expect(harness.executeTool(ctx)).resolves.toMatchObject({
        details: { status: "scheduled" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a scheduled retry on session shutdown", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage.mockImplementation(() => {
        throw new Error("dispatch unavailable");
      });
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);

      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });
      await harness.emit("session_shutdown", ctx, {
        type: "session_shutdown",
        reason: "reload",
      });
      await vi.advanceTimersByTimeAsync(250);

      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["interactive", "rpc"] as const)(
    "cancels a delivery retry for unrelated %s input",
    async (source) => {
      vi.useFakeTimers();
      try {
        const harness = setup();
        const ctx = harness.createContext();
        harness.sendUserMessage.mockImplementationOnce(() => {
          throw new Error("dispatch unavailable");
        });
        await harness.executeTool(ctx, "Stale continuation.");
        await harness.emit("turn_end", ctx);
        harness.compact.mock.calls[0]?.[0]?.onComplete?.({
          summary: "summary",
          firstKeptEntryId: "entry-1",
          tokensBefore: 100_000,
        });

        const inputHandler = harness.handlers.get("input");
        expect(inputHandler).toEqual(expect.any(Function));
        expect(
          await inputHandler?.(
            {
              type: "input",
              text: "Take a different direction.",
              source,
            },
            ctx,
          ),
        ).toBeUndefined();
        harness.setPendingMessages(false);
        await vi.advanceTimersByTimeAsync(250);

        expect(harness.sendUserMessage).toHaveBeenCalledOnce();
        expect(harness.notify).toHaveBeenCalledWith(
          "Smart compaction continuation skipped because newer messages are pending",
          "info",
        );
        await expect(harness.executeTool(ctx)).resolves.toMatchObject({
          details: { status: "scheduled" },
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("cancels a delivery retry for unrelated extension input", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage.mockImplementationOnce(() => {
        throw new Error("dispatch unavailable");
      });
      await harness.executeTool(ctx, "Stale continuation.");
      await harness.emit("turn_end", ctx);
      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });

      const inputHandler = harness.handlers.get("input");
      expect(inputHandler).toEqual(expect.any(Function));
      expect(
        await inputHandler?.(
          {
            type: "input",
            text: "Another extension input.",
            source: "extension",
          },
          ctx,
        ),
      ).toBeUndefined();
      await vi.advanceTimersByTimeAsync(250);

      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
      expect(harness.notify).toHaveBeenCalledWith(
        "Smart compaction continuation skipped because newer messages are pending",
        "info",
      );
      await expect(harness.executeTool(ctx)).resolves.toMatchObject({
        details: { status: "scheduled" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the controller's own extension input during synchronous delivery", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    const inputHandler = harness.handlers.get("input");
    let inputResult: unknown;
    harness.sendUserMessage.mockImplementation(() => {
      inputResult = inputHandler?.(
        {
          type: "input",
          text: "Continue after compaction.",
          source: "extension",
        },
        ctx,
      );
    });
    await harness.executeTool(ctx, "Continue after compaction.");
    await harness.emit("turn_end", ctx);

    harness.compact.mock.calls[0]?.[0]?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(inputResult).toBeUndefined();
    expect(harness.notify).toHaveBeenCalledWith("Smart compaction completed", "info");
    expect(harness.notify).not.toHaveBeenCalledWith(
      "Smart compaction continuation skipped because newer messages are pending",
      "info",
    );
  });

  it("supersedes delivery when an unrelated extension input follows its own input", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      const inputHandler = harness.handlers.get("input");
      harness.sendUserMessage.mockImplementation(() => {
        inputHandler?.(
          {
            type: "input",
            text: "Continue after compaction.",
            source: "extension",
          },
          ctx,
        );
        inputHandler?.(
          {
            type: "input",
            text: "Unrelated extension input.",
            source: "extension",
          },
          ctx,
        );
        throw new Error("dispatch unavailable");
      });
      await harness.executeTool(ctx, "Continue after compaction.");
      await harness.emit("turn_end", ctx);

      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
      expect(harness.notify).toHaveBeenCalledWith(
        "Smart compaction continuation skipped because newer messages are pending",
        "info",
      );
      await expect(harness.executeTool(ctx)).resolves.toMatchObject({
        details: { status: "scheduled" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a scheduled first prompt through input and pending deferral", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx, "First scheduled continuation.");

    const inputHandler = harness.handlers.get("input");
    expect(inputHandler).toEqual(expect.any(Function));
    expect(
      await inputHandler?.(
        {
          type: "input",
          text: "Queued follow-up.",
          source: "interactive",
        },
        ctx,
      ),
    ).toBeUndefined();
    harness.setPendingMessages(true);
    await harness.emit("turn_end", ctx);

    expect(harness.compact).not.toHaveBeenCalled();
    await expect(harness.executeTool(ctx, "Replacement continuation.")).resolves.toMatchObject({
      details: { status: "already-scheduled" },
    });

    harness.setPendingMessages(false);
    await harness.emit("turn_end", ctx);
    harness.compact.mock.calls[0]?.[0]?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(harness.sendUserMessage).toHaveBeenCalledWith("First scheduled continuation.", {
      deliverAs: "followUp",
    });
  });

  it("invalidates a compacting request when its completion callback sees another session", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    vi.spyOn(ctx.sessionManager, "getSessionId").mockReturnValue("session-b");

    harness.compact.mock.calls[0]?.[0]?.onComplete?.({
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100_000,
    });

    expect(harness.sendUserMessage).not.toHaveBeenCalled();
    await expect(harness.executeTool(ctx)).resolves.toMatchObject({
      details: { status: "scheduled" },
    });
  });

  it("invalidates a compacting request when its failure callback cannot read the session", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);
    vi.spyOn(ctx.sessionManager, "getSessionId").mockImplementation(() => {
      throw new Error("session unavailable");
    });

    expect(() =>
      harness.compact.mock.calls[0]?.[0]?.onError?.(new Error("native failure")),
    ).not.toThrow();
    await expect(harness.executeTool(harness.createContext("session-b"))).resolves.toMatchObject({
      details: { status: "scheduled" },
    });
  });

  it("invalidates a scheduled request when turn_end cannot read its session", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx);
    vi.spyOn(ctx.sessionManager, "getSessionId").mockImplementation(() => {
      throw new Error("session unavailable");
    });

    await expect(harness.emit("turn_end", ctx)).resolves.toBeUndefined();

    expect(harness.compact).not.toHaveBeenCalled();
    await expect(harness.executeTool(harness.createContext("session-b"))).resolves.toMatchObject({
      details: { status: "scheduled" },
    });
  });

  it("invalidates a retry when its session changes", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage.mockImplementationOnce(() => {
        throw new Error("dispatch unavailable");
      });
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);
      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });
      vi.spyOn(ctx.sessionManager, "getSessionId").mockReturnValue("session-b");

      await vi.advanceTimersByTimeAsync(250);

      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
      await expect(harness.executeTool(ctx)).resolves.toMatchObject({
        details: { status: "scheduled" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates a retry when its session can no longer be read", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage.mockImplementationOnce(() => {
        throw new Error("dispatch unavailable");
      });
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);
      harness.compact.mock.calls[0]?.[0]?.onComplete?.({
        summary: "summary",
        firstKeptEntryId: "entry-1",
        tokensBefore: 100_000,
      });
      vi.spyOn(ctx.sessionManager, "getSessionId").mockImplementation(() => {
        throw new Error("session unavailable");
      });

      await vi.advanceTimersByTimeAsync(250);

      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
      await expect(harness.executeTool(harness.createContext("session-b"))).resolves.toMatchObject({
        details: { status: "scheduled" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the first recovery retry deadline when threshold compaction succeeds", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage
        .mockImplementationOnce(() => {
          throw new Error("recovery unavailable");
        })
        .mockImplementationOnce(() => undefined);
      await harness.executeTool(ctx, "Original successful continuation.");
      await harness.emit("turn_end", ctx);
      const manualOptions = harness.compact.mock.calls[0]?.[0];

      manualOptions?.onError?.(new Error("manual compaction failed"));
      await harness.emit("session_compact", ctx, sessionCompactEvent("threshold"));
      await vi.advanceTimersByTimeAsync(249);

      expect(harness.sendUserMessage).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
        "Original successful continuation.",
        { deliverAs: "followUp" },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the recovery retry budget when overflow compaction succeeds", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage
        .mockImplementationOnce(() => {
          throw new Error("first recovery failure");
        })
        .mockImplementationOnce(() => {
          throw new Error("second recovery failure");
        })
        .mockImplementationOnce(() => {
          throw new Error("continuation unavailable");
        });
      await harness.executeTool(ctx, "Original successful continuation.");
      await harness.emit("turn_end", ctx);
      const manualOptions = harness.compact.mock.calls[0]?.[0];

      manualOptions?.onError?.(new Error("manual compaction failed"));
      await vi.advanceTimersByTimeAsync(250);
      await harness.emit("session_compact", ctx, sessionCompactEvent("overflow"));
      await vi.advanceTimersByTimeAsync(999);

      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);

      expect(harness.sendUserMessage).toHaveBeenCalledTimes(3);
      expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
        "Original successful continuation.",
        { deliverAs: "followUp" },
      );
      expect(harness.notify).toHaveBeenCalledWith(
        "Smart compaction continuation delivery failed after 3 attempts: continuation unavailable",
        "error",
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries after a hostile synchronous delivery error", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      const hostileError = Object.create(Error.prototype, {
        message: {
          configurable: true,
          get() {
            throw new Error("message unavailable");
          },
        },
        toString: {
          configurable: true,
          value() {
            throw new Error("string conversion unavailable");
          },
        },
      }) as Error;
      harness.sendUserMessage
        .mockImplementationOnce(() => {
          throw hostileError;
        })
        .mockImplementationOnce(() => undefined);
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);

      expect(() =>
        harness.compact.mock.calls[0]?.[0]?.onComplete?.({
          summary: "summary",
          firstKeptEntryId: "entry-1",
          tokensBefore: 100_000,
        }),
      ).not.toThrow();
      await vi.advanceTimersByTimeAsync(250);

      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries the fixed recovery prompt after a transient delivery failure", async () => {
    vi.useFakeTimers();
    try {
      const harness = setup();
      const ctx = harness.createContext();
      harness.sendUserMessage
        .mockImplementationOnce(() => {
          throw new Error("dispatch unavailable");
        })
        .mockImplementationOnce(() => undefined);
      await harness.executeTool(ctx);
      await harness.emit("turn_end", ctx);

      harness.compact.mock.calls[0]?.[0]?.onError?.(new Error("Nothing to compact"));
      expect(harness.sendUserMessage).toHaveBeenCalledWith(RECOVERY_PROMPT, {
        deliverAs: "followUp",
      });

      await vi.advanceTimersByTimeAsync(250);
      expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.sendUserMessage).toHaveBeenLastCalledWith(RECOVERY_PROMPT, {
        deliverAs: "followUp",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["threshold", "overflow"] as const)(
    "does not let a late manual callback duplicate retry delivery after %s compaction",
    async (reason) => {
      vi.useFakeTimers();
      try {
        const harness = setup();
        const ctx = harness.createContext();
        harness.sendUserMessage
          .mockImplementationOnce(() => {
            throw new Error("dispatch unavailable");
          })
          .mockImplementationOnce(() => undefined);
        await harness.executeTool(ctx, "Automatic compaction continuation.");
        await harness.emit("turn_end", ctx);
        const manualOptions = harness.compact.mock.calls[0]?.[0];

        await harness.emit("session_compact", ctx, sessionCompactEvent(reason));
        manualOptions?.onComplete?.({
          summary: "late manual callback",
          firstKeptEntryId: "entry-1",
          tokensBefore: 100_000,
        });
        await vi.advanceTimersByTimeAsync(250);

        expect(harness.sendUserMessage).toHaveBeenCalledTimes(2);
        expect(harness.sendUserMessage).toHaveBeenLastCalledWith(
          "Automatic compaction continuation.",
          { deliverAs: "followUp" },
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("continues truthfully after native compaction fails", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx, "Success-only continuation.");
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
    expect(harness.sendUserMessage).not.toHaveBeenCalledWith(
      "Success-only continuation.",
      expect.anything(),
    );
  });

  it("starts recovery delivery after a hostile native compaction error", async () => {
    const harness = setup();
    const ctx = harness.createContext();
    const hostileError = Object.create(Error.prototype, {
      message: {
        configurable: true,
        get() {
          throw new Error("message unavailable");
        },
      },
      toString: {
        configurable: true,
        value() {
          throw new Error("string conversion unavailable");
        },
      },
    }) as Error;
    await harness.executeTool(ctx);
    await harness.emit("turn_end", ctx);

    expect(() => harness.compact.mock.calls[0]?.[0]?.onError?.(hostileError)).not.toThrow();

    expect(harness.notify).toHaveBeenCalledWith(
      "Smart compaction failed: unknown error",
      "error",
    );
    expect(harness.sendUserMessage).toHaveBeenCalledWith(RECOVERY_PROMPT, {
      deliverAs: "followUp",
    });
  });

  it.each(["threshold", "overflow"] as const)(
    "reconciles %s compaction that completes before the pending manual callback",
    async (reason) => {
      const harness = setup();
      const ctx = harness.createContext();
      await harness.executeTool(ctx, "Resume after automatic compaction.");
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
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx, "Resume after manual compaction.");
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
    const harness = setup();
    const ctx = harness.createContext();
    harness.notify.mockImplementation(() => {
      throw new Error("UI unavailable");
    });
    await harness.executeTool(ctx, "Resume despite UI failure.");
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
    const harness = setup();
    const ctx = harness.createContext();
    await harness.executeTool(ctx, "Obsolete request prompt.");
    await harness.emit("turn_end", ctx);
    const obsolete = harness.compact.mock.calls[0]?.[0];

    await harness.emit("session_tree", ctx, {
      type: "session_tree",
      newLeafId: "entry-1",
      oldLeafId: "entry-2",
      fromExtension: false,
    });
    await harness.executeTool(ctx, "Resume the current request.");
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
    expect(harness.sendUserMessage).toHaveBeenCalledWith(
      "Resume the current request.",
      { deliverAs: "followUp" },
    );
  });

  it("does not intercept cancellable pre-compaction events", () => {
    const harness = setup();

    expect(harness.handlers.has("session_before_compact")).toBe(false);
  });
});
