import type { On, PromptSubmitInput, SessionCompactResult, ToolSpec } from "claude-code";
import { expect, mock, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";

const TOOL = "mcp__smart-compaction__compact";
const SETTLE_MS = 250;
const RECOVERY_PROMPT =
  "Smart compaction did not complete. Continue the current task autonomously without assuming the context was compacted. Retry smart-compaction later at a safe checkpoint if appropriate.";
const COMPACTED: SessionCompactResult = {
  messages: [{ role: "user", text: "summary", toolUses: [] }],
};

interface HostAnswers {
  compact?: () => SessionCompactResult;
  command?: () => { text?: string };
  submit?: () => { drop: string } | undefined;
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
  on("turn.complete", () => ({ text: "" }));
  on("session.compact", () => {
    events.push("compact");
    return (answers.compact ?? (() => COMPACTED))();
  });
  on("command.run", (_, e) => {
    events.push(`command:${e.command}`);
    return (answers.command ?? (() => ({})))();
  });
  on("prompt.submit", (_, e) => {
    if (e.origin.kind !== "plugin") return { text: e.text };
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
