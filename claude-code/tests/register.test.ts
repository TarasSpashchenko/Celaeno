import type {
  On,
  PromptOrigin,
  PromptSubmitInput,
  PromptSubmitResult,
  SessionCompactResult,
  ToolSpec,
} from "claude-code";
import { expect, mock, test } from "claude-code/testing";
import type { Engine, MockClock } from "claude-code/testing";

const TOOL = "mcp__smart-compaction__compact";
const SETTLE_MS = 250;
const COMPACT_MS = 1_000;
const RECOVERY_PROMPT =
  "Smart compaction did not complete. Continue the current task autonomously without assuming the context was compacted. Retry smart-compaction later at a safe checkpoint if appropriate.";
const COMPACTED: SessionCompactResult = {
  messages: [{ role: "user", text: "summary", toolUses: [] }],
};

type Host = ReturnType<typeof stubHost>;

interface HostAnswers {
  compactMs?: number;
  compact?: () => SessionCompactResult;
  command?: () => { text?: string };
  submit?: () => { drop: string } | undefined;
  /** Stands for the UserPromptSubmit settings hooks a user's message passes before it enters. */
  enter?: (clock: MockClock, text: string) => Promise<PromptSubmitResult>;
}

/** Stands in for Claude Code beneath the plugin and records what the plugin did. */
function stubHost(on: On, answers: HostAnswers = {}) {
  const clock = mock.clock(on);
  const events: string[] = [];
  const logs: string[] = [];
  const tools: ToolSpec[] = [];
  const continuations: PromptSubmitInput[] = [];

  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("tool.register", (_, e) => {
    tools.push(e);
    return { value: { tool: TOOL } };
  });
  on("ui.log", (_, e) => {
    logs.push(e.text);
    return { value: undefined };
  });
  on("turn.start", (_, e) => ({ turnId: e.turnId }));
  on("turn.complete", () => ({ text: "" }));
  on("turn.step", async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: "", toolUses: [], stopReason: null, usage: null };
  });
  on("session.stop", (_, e) => ({ isTurnRunning: e.isTurnRunning }));
  on("tool.offer", () => ({ isOffered: true }));
  on("session.compact", async () => {
    events.push("compact");
    if (answers.compactMs !== undefined) await clock.sleep(answers.compactMs);
    return (answers.compact ?? (() => COMPACTED))();
  });
  on("command.run", (_, e) => {
    events.push(`command:${e.command}`);
    return (answers.command ?? (() => ({})))();
  });
  on("prompt.submit", (_, e) => {
    if (e.origin.kind !== "plugin") return answers.enter?.(clock, e.text) ?? { text: e.text };
    events.push(`submit:${e.text}`);
    continuations.push(e);
    return answers.submit?.() ?? { text: e.text };
  });

  return { clock, continuations, events, logs, tools };
}

const startSession = ($: Engine, isInteractive = true) =>
  $.session.start({ cwd: "/work", surface: isInteractive ? "terminal" : null, isInteractive });

const callTool = ($: Engine, continuationPrompt: unknown) =>
  $.tool.run({ tool: TOOL, tool_use_id: "call", continuationPrompt });

const completeTurn = ($: Engine, reason: "answer" | "aborted" | "error" = "answer", agentId?: string) =>
  $.turn.complete({
    turnId: "turn",
    reason,
    answer: "",
    durationMs: 0,
    isAborted: reason === "aborted",
    ...(agentId === undefined ? {} : { agentId }),
  });

const startTurn = ($: Engine, agentId?: string) =>
  $.turn.start({ turnId: "turn", text: "", ...(agentId === undefined ? {} : { agentId }) });

/** One model request of a running turn, which reads every message queued so far. */
async function requestModel($: Engine, agentId?: string) {
  const stream = $.turn.step({
    turnId: "turn",
    index: 1,
    model: "claude-test",
    messageCount: 1,
    ...(agentId === undefined ? {} : { agentId }),
  });
  while (!(await stream.next()).done);
}

const sendMessage = (
  $: Engine,
  { isMidTurn = false, wait = false, origin = { kind: "composer" } as PromptOrigin } = {},
) => $.prompt.submit({ text: "hello", wait, origin, ...(isMidTurn ? { turnId: "turn" } : {}) });

test("registers one tool that needs only a continuation prompt", async ($, on) => {
  const host = stubHost(on);
  await startSession($);

  expect(host.tools).toHaveLength(1);
  expect(host.tools[0]).toMatchObject({
    name: "compact",
    isDeferred: false,
    inputSchema: {
      type: "object",
      required: ["continuationPrompt"],
      additionalProperties: false,
    },
  });
});

test("compacts after the turn, then submits the trimmed prompt as the plugin", async ($, on) => {
  const host = stubHost(on);
  await startSession($);

  expect(await callTool($, "  next step \n")).toMatchObject({ isEnd: true });
  expect(host.events).toEqual([]);

  await completeTurn($);
  await host.clock.advance(SETTLE_MS - 1);
  expect(host.events).toEqual(["compact"]);

  await host.clock.advance(1);
  expect(host.events).toEqual(["compact", "submit:next step"]);
  expect(host.continuations[0]?.origin).toEqual({ kind: "plugin", name: "smart-compaction" });
  expect(host.logs).toEqual([]);
});

test("runs /compact and submits at once in a headless session", async ($, on) => {
  const host = stubHost(on);
  await startSession($, false);
  await callTool($, "next step");

  await completeTurn($);
  await host.clock.settle();
  expect(host.events).toEqual(["command:compact", "submit:next step"]);
});

test("refuses a missing or blank prompt and lets the turn continue", async ($, on) => {
  const host = stubHost(on);
  await startSession($);

  for (const prompt of ["", "  \n", undefined, 42]) {
    const answer = await callTool($, prompt);
    expect(answer.deny).toMatch(/must not be blank/);
  }

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual([]);
});

test("keeps the first prompt when the tool is called twice", async ($, on) => {
  const host = stubHost(on);
  await startSession($);
  await callTool($, "first");
  expect(await callTool($, "second")).toMatchObject({ isEnd: true });

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:first"]);
});

test("sends the recovery prompt when compaction is vetoed", async ($, on) => {
  const host = stubHost(on, { compact: () => ({ skip: "blocked by a hook" }) });
  await startSession($);
  await callTool($, "next step");

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", `submit:${RECOVERY_PROMPT}`]);
  expect(host.logs).toHaveLength(1);
  expect(host.logs[0]).toContain("blocked by a hook");
});

test("sends the recovery prompt when compaction fails", async ($, on) => {
  const host = stubHost(on, {
    compact: () => {
      throw new Error("overloaded");
    },
  });
  await startSession($);
  await callTool($, "next step");

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", `submit:${RECOVERY_PROMPT}`]);
  expect(host.logs).toHaveLength(1);
});

test("sends the recovery prompt when headless compaction reports a failure", async ($, on) => {
  const host = stubHost(on, { command: () => ({ text: "blocked by a hook" }) });
  await startSession($, false);
  await callTool($, "next step");

  await completeTurn($);
  await host.clock.settle();
  expect(host.events).toEqual(["command:compact", `submit:${RECOVERY_PROMPT}`]);
  expect(host.logs[0]).toContain("blocked by a hook");
});

test("reports a dropped continuation and accepts a later request", async ($, on) => {
  const drops = [{ drop: "the run reached its --max-turns limit" }];
  const host = stubHost(on, { submit: () => drops.pop() });
  await startSession($);
  await callTool($, "first");
  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.logs).toHaveLength(1);
  expect(host.logs[0]).toContain("--max-turns limit");

  await callTool($, "second");
  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:first", "compact", "submit:second"]);
  expect(host.logs).toHaveLength(1);
});

test("reports a continuation the host rejects", async ($, on) => {
  const host = stubHost(on, {
    submit: () => {
      throw new Error("no session");
    },
  });
  await startSession($);
  await callTool($, "next step");
  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.logs).toHaveLength(1);
});

test("ignores a subagent's turn", async ($, on) => {
  const host = stubHost(on);
  await startSession($);
  await callTool($, "next step");

  await completeTurn($, "answer", "agent-1");
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual([]);

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:next step"]);
});

for (const reason of ["aborted", "error"] as const) {
  test(`drops the request when the turn ends as ${reason}`, async ($, on) => {
    const host = stubHost(on);
    await startSession($);
    await callTool($, "next step");
    await completeTurn($, reason);

    await completeTurn($);
    await host.clock.advance(SETTLE_MS);
    expect(host.events).toEqual([]);
  });
}

test("a turn that ends while compaction settles does not compact again", async ($, on) => {
  const host = stubHost(on);
  await startSession($);
  await callTool($, "next step");
  await completeTurn($);
  await host.clock.settle();

  await completeTurn($);
  await completeTurn($, "error");
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:next step"]);
});

test("a turn that ends during compaction does not compact again", async ($, on) => {
  const host = stubHost(on, { compactMs: COMPACT_MS });
  await startSession($);
  await callTool($, "next step");
  await completeTurn($);
  await host.clock.advance(COMPACT_MS / 2);

  await completeTurn($);
  await completeTurn($, "error");
  await host.clock.advance(COMPACT_MS + SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:next step"]);
});

test("declines while a user message is unread and lets the turn continue", async ($, on) => {
  const host = stubHost(on);
  await startSession($);
  await sendMessage($, { isMidTurn: true });

  const answer = await callTool($, "next step");
  expect(answer.deny).toBeUndefined();
  expect(answer.isEnd).toBeUndefined();
  expect(answer.result).toMatch(/newer user message/);

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual([]);
});

test("accepts once the next model request has read the message", async ($, on) => {
  stubHost(on);
  await startSession($);
  await sendMessage($, { isMidTurn: true });
  await requestModel($);

  expect(await callTool($, "next step")).toMatchObject({ isEnd: true });
});

test("a subagent's model request does not mark the message as read", async ($, on) => {
  stubHost(on);
  await startSession($);
  await sendMessage($, { isMidTurn: true });
  await requestModel($, "agent-1");

  expect((await callTool($, "next step")).isEnd).toBeUndefined();
});

test("declines while a hook still holds the user's message", async ($, on) => {
  const host = stubHost(on, {
    enter: async (clock, text) => {
      await clock.sleep(COMPACT_MS);
      return { text };
    },
  });
  await startSession($);
  const sending = sendMessage($, { isMidTurn: true });
  await host.clock.settle();
  await requestModel($);
  expect((await callTool($, "too early")).isEnd).toBeUndefined();

  await host.clock.advance(COMPACT_MS);
  await sending;
  expect((await callTool($, "entered, not read")).isEnd).toBeUndefined();

  await requestModel($);
  expect(await callTool($, "read")).toMatchObject({ isEnd: true });
});

test("a message that a hook blocked is not unread", async ($, on) => {
  stubHost(on, { enter: async () => ({ drop: "blocked" }) });
  await startSession($);
  await sendMessage($, { isMidTurn: true });

  expect(await callTool($, "next step")).toMatchObject({ isEnd: true });
});

test("a message that starts its own turn is not unread", async ($, on) => {
  stubHost(on);
  await startSession($);
  await sendMessage($);

  expect(await callTool($, "next step")).toMatchObject({ isEnd: true });
});

const cancellationMoments: Record<string, { reach: (host: Host) => Promise<void>; events: string[] }> = {
  compacting: { reach: (host) => host.clock.advance(COMPACT_MS - 1), events: ["compact"] },
  settling: { reach: (host) => host.clock.advance(COMPACT_MS + SETTLE_MS - 1), events: ["compact"] },
};

for (const [moment, { reach, events }] of Object.entries(cancellationMoments)) {
  test(`a user message cancels the continuation while ${moment}`, async ($, on) => {
    const host = stubHost(on, { compactMs: COMPACT_MS });
    await startSession($);
    await callTool($, "next step");
    await completeTurn($);
    await reach(host);

    await sendMessage($);
    await host.clock.advance(COMPACT_MS + SETTLE_MS);
    expect(host.events).toEqual(events);
    expect(host.logs).toHaveLength(1);
    expect(host.logs[0]).toMatch(/newer message/);
  });
}

test("Stop during compaction cancels without a recovery prompt", async ($, on) => {
  const host = stubHost(on, { compactMs: COMPACT_MS, compact: () => ({ skip: "Compaction canceled." }) });
  await startSession($);
  await callTool($, "next step");
  await completeTurn($);
  await host.clock.advance(COMPACT_MS / 2);

  await $.session.stop({ isTurnRunning: true });
  await host.clock.advance(COMPACT_MS + SETTLE_MS);
  expect(host.events).toEqual(["compact"]);
  expect(host.logs).toEqual([]);
});

test("a user message cancels a scheduled request before it compacts", async ($, on) => {
  const host = stubHost(on);
  await startSession($);
  await callTool($, "next step");
  await sendMessage($, { isMidTurn: true });

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual([]);
  expect(host.logs).toHaveLength(1);
});

test("a user message without a request is not reported", async ($, on) => {
  const host = stubHost(on);
  await startSession($);
  await sendMessage($);
  expect(host.logs).toEqual([]);
});

const unrelatedMessages: Record<string, { origin?: PromptOrigin; wait?: boolean }> = {
  "a background task notice": { origin: { kind: "task-notification" } },
  "a scheduled prompt": { origin: { kind: "scheduled-trigger" } },
  "a peer session": { origin: { kind: "peer" } },
  "an unclassified source": { origin: { kind: "unclassified" } },
  "a message the user asked to wait": { wait: true },
};

for (const [source, message] of Object.entries(unrelatedMessages)) {
  test(`${source} leaves the request alone`, async ($, on) => {
    const host = stubHost(on);
    await startSession($);
    await sendMessage($, { ...message, isMidTurn: true });
    expect(await callTool($, "next step")).toMatchObject({ isEnd: true });
    await completeTurn($);
    await host.clock.settle();

    await sendMessage($, message);
    await host.clock.advance(SETTLE_MS);
    expect(host.events).toEqual(["compact", "submit:next step"]);
    expect(host.logs).toEqual([]);
  });
}

/** Brings a request to the point where another turn took the slot after compaction. */
async function reachTurnBeforeContinuation($: Engine, host: Host) {
  await startSession($);
  await callTool($, "next step");
  await completeTurn($);
  await host.clock.settle();
  await startTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact"]);
}

test("waits for a turn that runs before the continuation", async ($, on) => {
  const host = stubHost(on);
  await reachTurnBeforeContinuation($, host);

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:next step"]);
});

test("a subagent's turn does not hold the continuation back", async ($, on) => {
  const host = stubHost(on);
  await startSession($);
  await callTool($, "next step");
  await completeTurn($);
  await startTurn($, "agent-1");

  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:next step"]);
});

test("a user message during a turn before the continuation cancels it", async ($, on) => {
  const host = stubHost(on);
  await reachTurnBeforeContinuation($, host);

  await sendMessage($, { isMidTurn: true });
  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact"]);
  expect(host.logs).toHaveLength(1);
});

test("Stop during a turn before the continuation cancels it", async ($, on) => {
  const host = stubHost(on);
  await reachTurnBeforeContinuation($, host);

  await $.session.stop({ isTurnRunning: true });
  await completeTurn($, "aborted");
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact"]);
  expect(host.logs).toEqual([]);
});

test("a call during a turn before the continuation keeps both that turn and the first prompt", async ($, on) => {
  const host = stubHost(on);
  await reachTurnBeforeContinuation($, host);

  const answer = await callTool($, "second");
  expect(answer.isEnd).toBeUndefined();
  expect(answer.result).toMatch(/waiting to resume/);

  await completeTurn($);
  await host.clock.advance(SETTLE_MS);
  expect(host.events).toEqual(["compact", "submit:next step"]);
});

test("a session switch cancels as soon as it starts, however long it takes", async ($, on) => {
  const host = stubHost(on);
  on("session.load", async () => {
    await host.clock.sleep(10 * SETTLE_MS);
    // Only the engine may answer { id }, so this stub ends the switch the other way.
    return { skip: "stubbed" };
  });
  await startSession($);
  await callTool($, "next step");
  await completeTurn($);
  await host.clock.settle();

  const switching = $.session.load({ id: "other-session" });
  await host.clock.advance(20 * SETTLE_MS);
  await switching;
  expect(host.events).toEqual(["compact"]);
  expect(host.logs).toEqual([]);
});

test("a cancelled flow does not disturb the request that replaced it", async ($, on) => {
  const host = stubHost(on, { compactMs: COMPACT_MS });
  await startSession($);
  await callTool($, "old");
  await completeTurn($);
  await host.clock.advance(COMPACT_MS / 2);
  await sendMessage($);

  await callTool($, "new");
  await completeTurn($);
  await host.clock.advance(2 * COMPACT_MS);
  expect(host.events).toEqual(["compact", "compact", "submit:new"]);
});

test("is offered to the main conversation only", async ($, on) => {
  stubHost(on);
  await startSession($);
  const question = { tool: TOOL, provider: { plugin: "smart-compaction", tier: "user" }, for: "list" } as const;

  expect(await $.tool.offer(question)).toMatchObject({ isOffered: true });
  expect(await $.tool.offer({ ...question, agentId: "agent-1" })).toMatchObject({ isOffered: false });
});

const verdicts = [
  { from: { decision: "ask" }, to: "allow" },
  { from: { decision: "ask", rule: TOOL }, to: "ask" },
  { from: { decision: "ask", hook: "PreToolUse" }, to: "ask" },
  { from: { decision: "ask", plugin: "another-mod" }, to: "ask" },
  { from: { decision: "ask", setting: "permissions.someOption" }, to: "ask" },
  { from: { decision: "deny", rule: TOOL }, to: "deny" },
  { from: { decision: "deny" }, to: "deny" },
] as const;

for (const { from, to } of verdicts) {
  test(`permission ${JSON.stringify(from)} becomes ${to}`, async ($, on) => {
    stubHost(on);
    on("tool.check", () => from);
    await startSession($);

    expect(await $.tool.check({ tool: TOOL, input: { continuationPrompt: "next step" } })).toMatchObject({ decision: to });
  });
}

test("permission stays at an organization's ceiling", async ($, on) => {
  stubHost(on);
  on("tool.check", () => ({ decision: "ask" }));
  await startSession($);

  const question = { tool: TOOL, input: { continuationPrompt: "next step" }, ceiling: "ask" } as const;
  expect(await $.tool.check(question)).toMatchObject({ decision: "ask" });
});
