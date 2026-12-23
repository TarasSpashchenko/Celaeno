# Smart compaction for Claude Code: design

Status: approved 2026-12-22.

## Intent

Bring `smart-compaction` to the Claude Code CLI, from this repository. During a
long task, Claude picks a completed milestone, calls one tool with a
self-contained `continuationPrompt`, and the task carries on by itself with a
compacted context.

It should feel the same as the Pi extension. It should not be a line-by-line
port: Claude Code already does several things the Pi controller had to build.

**Goals**

- One tool Claude can call, with one required argument, `continuationPrompt`.
- Native compaction, then an automatic resume, in the terminal and in `claude -p`.
- The user always wins: their newer message or their Esc beats the continuation.
- Never claim that compaction succeeded when it did not.

**Non-goals:** a custom summarizer, settings or flags, a context-size threshold,
replacing auto-compaction, requests that survive a restart, code shared with the
Pi extension, shipping the plugin in the npm package, listing it in Anthropic's
plugin directory.

**It has failed, even if it runs, when** it compacts over a message the user is
waiting to have read, resumes after the user pressed Esc, or lets text Claude
wrote pass as the user's own words.

## Approaches

| Approach | Trade-off | Decision |
|---|---|---|
| **Mod:** a plugin whose hooks module runs inside Claude Code | Native compaction, prompt submission and events. The API is new, so it needs a version floor | **Chosen** |
| Settings hooks, an MCP server and a skill | Stable, but none of them can start a compaction. `/compact` is not available to the Skill tool, and `PreCompact`/`PostCompact` only react | Cannot work |
| A wrapper that drives Claude Code from outside | Full control, but it replaces the CLI instead of extending it | Not a plugin |

Within the mod, the choice was a faithful port of the Pi controller or a smaller
design around Claude Code's behaviour. **The smaller design is chosen.** See
[What the Pi controller needs and this does not](#what-the-pi-controller-needs-and-this-does-not).

## Files

```text
.claude-plugin/marketplace.json    makes this repository installable
claude-code/
├── .claude-plugin/plugin.json     name, version 0.1.0, author, engines
├── hooks/hooks.json               { "modules": ["./register.ts"] }
├── hooks/register.ts              the whole plugin, about 150 lines
├── tests/register.test.ts         run by `claude plugin test`
└── README.md                      install, behaviour, limits
```

- The plugin and the marketplace entry are named `smart-compaction`. The
  marketplace is named `celaeno`, and its entry's source is `./claude-code`.
- The tool registers as `compact`, so Claude sees `mcp__smart-compaction__compact`.
- `engines` is `{ "claude-code": ">=2.1.356" }`, the version all behaviour below was
  observed on. The newest feature used, `isEnd`, arrived in 2.1.333.
- Claude Code copies only `claude-code/` when it installs the plugin, so the module
  cannot import from `extensions/`. The two short prompt texts exist twice.

Install: `/plugin install smart-compaction --marketplace TarasSpashchenko/Celaeno`.
Develop: `claude --plugin-dir ./claude-code`.

## Behaviour

```text
(none) --tool call--> scheduled --turn ends--> compacting --> resuming --submit--> (none)
              any of: newer user message, Esc, session switch -------------------> (none)
```

At most one request is active, held in a module variable. Asynchronous work keeps a
reference to its own request and stops if that is no longer the active one. This one
check replaces the Pi session guard.

### The tool call

Checked in this order, in a `tool.run` hook:

| Condition | Answer to Claude | Turn ends? |
|---|---|---|
| `continuationPrompt` is blank after trimming | Error: must not be blank | No |
| An earlier request is waiting to resume | Not compacted: finish the current message first | No |
| A request is scheduled or compacting | Already scheduled; the first prompt is kept | Yes |
| A user message is waiting unread | Not compacted: handle that message, then call again at the next milestone | No |
| Otherwise | Scheduled; stop here | Yes (`isEnd: true`) |

A user message is **unread** from the moment it is sent during a turn until a model
request starts after it entered. The user's own `UserPromptSubmit` hooks can hold it for
seconds in between, so the plugin counts messages still entering, sets a flag once
`next(e)` resolves, and clears the flag at the main loop's next `turn.step`. If the turn does not end, Claude Code hands the message to
Claude at the next step, so nothing has to be deferred.

### Compaction and resume

When the main loop's `turn.complete` arrives with reason `answer`, the flow starts
without being awaited. With any other reason the request is dropped.

```ts
async function resume($: EngineInterface, request: CompactionRequest) {
  if (isInteractive) await $.clock.sleep(SETTLE_MS); // 250
  if (activeRequest !== request || isTurnRunning) return;
  activeRequest = undefined;
  // log a compaction failure, then submit continuationPrompt or RECOVERY_PROMPT
}
```

- **Another turn may run first**, such as a background-task notice. A continuation
  submitted behind it could no longer be cancelled, so `resume` waits and that turn's end
  calls it again. The request stays cancellable the whole time.

- **Terminal:** `compact` calls `$.session.compact()`. A rejection or a `skip` is a failure.
- **Headless:** that call is refused there, so `compact` runs
  `$.command.run({ command: 'compact', args: '' })`. Returned `text`, or a rejection, is
  a failure. Success returned no text in every run.
- **The settle delay** exists because a message typed during compaction reaches
  `prompt.submit` only after compaction ends (13 to 51 ms later in the live runs). It must not
  run headless: a `-p` process exits during the wait and the continuation is lost.
- **On failure** the recovery prompt is sent, never `continuationPrompt`. The reason is
  logged with `$.ui.log`, which stays in the transcript for a user who was away.

### What cancels a request

| Event | Effect |
|---|---|
| `prompt.submit` from the user (`composer`, `bridge`, `sdk`, `slack-ping`) with `wait: false` | Cancel, and log that the continuation was skipped |
| `session.stop` (Esc or Stop) | Cancel silently; no recovery prompt |
| `session.load` (`/clear`, `/resume`, `/branch`, `/rewind`), as soon as it starts | Cancel silently. Waiting for the switch to finish could let a slow `/resume` receive the continuation |

A compaction that is already running still finishes. Only the continuation is dropped.

Other origins, such as background-task notices and scheduled prompts, do not cancel.
Neither does a message the user chose to queue with `ctrl+x enter`. Both kinds run in
their own turn beside the continuation. Unknown origins are treated the same way:
wrongly ignoring one only changes the order, while wrongly honouring one stalls the task.

### Three deliberate choices

1. **The continuation is sent under the plugin's name**, not with `asUser: true`. Claude
   reads "The smart-compaction plugin sent a message: ...". Claude wrote that text, so
   it must not later read as the user's approval of something.
2. **The tool approves itself, narrowly.** In default permission mode an unattended run
   would stop at a prompt. A `tool.check` hook turns `ask` into `allow` only when
   nothing decided it on purpose: no rule, hook, other mod, setting or organization.
3. **Subagents do not get the tool.** `tool.offer` hides it when `agentId` is set,
   because it would compact the main conversation.

### Tool description

This is the only guidance Claude gets, so it carries the Pi prompt guidelines as well.
The tool sets `isDeferred: false`, so the description is always in view.

> Compact context at a milestone, then resume automatically. Call at every completed
> milestone of a long task (step done, results persisted, next action clear), not just
> when context is nearly full; it drops stale tool output, file contents, and dead
> ends. The required continuationPrompt is trimmed and sent to you as the next turn;
> make it self-contained (current objective, checkpoint reached, next action,
> constraints), because unpersisted, unrestated detail is lost. Call alone, then stop
> the turn. Never at task start, mid-operation, while awaiting needed results, or twice
> for one milestone.

## What the Pi controller needs and this does not

| Pi mechanism | Why it is not needed |
|---|---|
| Deferral across turns while messages are pending | The turn continues instead, and Claude reads the message at the next step (observed) |
| Self-input marker | A mod's own prompt did not reach its own `prompt.submit` hook, and its origin is `plugin` anyway (observed) |
| Delivery retry at 250 and 1,000 ms | Submission reports `{ drop: reason }`. The documented reasons (Stop, turn limit, budget, host closed) do not clear with a short retry |
| Adopting an automatic compaction | `isEnd` ends the turn and compaction starts within a few milliseconds, so no model request can trigger one in between (reasoned, not observed) |

Dropping the last one also means no `session.compact` hook. Claude Code skips that hook
for user-installed mods on Team and Enterprise logins, and no other hook used here is
on its skip list.

## Evidence

Observed on Claude Code 2.1.356, Haiku, small conversations. Rows marked * were seen only with
the throwaway prototype; the rest were repeated with the finished plugin:

| Scenario | Result |
|---|---|
| Full cycle, terminal and headless | Compacted and resumed |
| Message typed before the tool runs | Not compacted; message answered in the same turn |
| Message typed during compaction | Message answered; continuation skipped |
| Esc during compaction | No continuation, no recovery prompt |
| `/clear` typed during compaction | No continuation in the new session |
| Compaction vetoed, terminal and headless | Recovery prompt sent |
| Message queued with `ctrl+x enter` during compaction | Ran in its own turn; the task then resumed |
| Background agent still running * | Compacted and resumed |
| Subagent told to call the tool * | Tool not visible to it |
| Default permission mode, no allow rule | No prompt |
| Default permission mode, the user's own `ask` rule or `PreToolUse` hook | The user's choice decided |
| Message held for 12 s by the user's `UserPromptSubmit` hook | Not compacted while it was held |
| Message sent during a turn that ran before the continuation | Message answered; continuation cancelled |
| Marketplace add and install, isolated configuration | Installed and enabled |

**Not observed:** large contexts, a compaction that fails on an API error, the VS Code
extension, the desktop app, and Team or Enterprise logins.

## Known limits

- **SDK hosts, probably including VS Code and the desktop app:** without the settle
  delay, a message sent during compaction is answered first and the continuation may
  still follow it.
- **Slow machine:** if a typed message takes over 250 ms to surface, the same happens.
- **Mixed tool batch:** Claude Code cannot enforce that the tool was called alone. The
  turn ends once every call in the reply has a result.
- **Organizations** can turn off user-installed mods.

## Testing

`claude plugin test` runs the module against stubs and a mock clock, with no login,
network or model. Tests cover:

1. Registration: one tool, required prompt, not deferred, no commands or settings
2. Success in the terminal: order of events, trimmed prompt, plugin framing
3. Success headless: `/compact` command, no settle delay
4. Each row of the tool-call table, including the unread flag clearing at the next step
5. Each row of the cancellation table, during `scheduled`, `compacting` and settling
6. Machine origins and `wait: true` leaving the request alone
7. Recovery after a rejection, a `skip`, and headless error text
8. A dropped submission being logged, and a later request still working
9. Subagent `turn.complete` ignored; aborted and failed turns dropping the request
10. A cancelled flow not disturbing the request that replaced it
11. Permission: `ask` allowed only when nothing decided it on purpose; `deny` untouched
12. The tool hidden from subagents

Before release, by hand: one real multi-milestone task in the terminal to see whether
Claude calls the tool at sensible points, and one message typed during a compaction.

## Changes to existing files

- **`package.json`**
  - `test` becomes `vitest --run --dir test`. Without it Vitest would collect the
    plugin's test file, whose `claude-code/testing` import exists only inside Claude Code.
  - New `check:claude`: `claude plugin validate --strict` on the repository root and on
    `claude-code/`, then `claude plugin test ./claude-code`. Strict validation also
    type-checks the module.
  - `verify` also runs `check:claude`. `check` stays free of the `claude` binary.
- **`README.md`**: a short Claude Code section that links to `claude-code/README.md`.
- **`CLAUDE.md`**: the second product, its commands, and the rules above that tests protect.
- **Unchanged:** the Pi extension, its tests, `tsconfig.json`, and the npm package contents.

## Left to the builder

Exact wording of tool results and log lines, names inside the module, and how the tests
are grouped.
