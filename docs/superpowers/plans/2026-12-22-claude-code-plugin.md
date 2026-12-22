# Claude Code Smart Compaction Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an installable Claude Code plugin that lets Claude compact at a milestone and resume automatically.

**Architecture:** One hooks module registers one tool and runs a single in-memory request through scheduled, compacting and submit. User input, Stop and session switches cancel the request. The repository root becomes a plugin marketplace.

**Tech Stack:** Claude Code mods API (TypeScript, no build step), `claude plugin test`, `claude plugin validate`, npm scripts.

**Spec:** `docs/superpowers/specs/2026-12-22-claude-code-plugin-design.md`

## Global Constraints

- Plugin `smart-compaction`, version `0.1.0`, marketplace `celaeno`, source `./claude-code`.
- `engines`: `{ "claude-code": ">=2.1.356" }`.
- Tool `compact`, full name `mcp__smart-compaction__compact`, `isDeferred: false`.
- Settle delay 250 ms, interactive sessions only.
- No settings, flags, environment variables or commands.
- `extensions/`, `test/`, `tsconfig.json` and the npm package contents do not change.
- `npm run check` must not need the `claude` binary.

## Review Focus

- `continuationPrompt` missing or not a string: refused like a blank one, turn continues. (Task 1)
- `$.prompt.submit` rejects instead of answering `{ drop }`: logged, state cleared. (Task 1)
- A slow `/resume` or `/clear`: the continuation never lands in the new session. (Task 2)
- An unread message read by a later step of the same turn: the next tool call is accepted. (Task 2)
- A subagent's model request while the user's message is unread: it does not clear the flag. (Task 2)

---

### Task 1: Compact and resume

**Files:**
- Create: `claude-code/.claude-plugin/plugin.json`, `claude-code/hooks/hooks.json`, `claude-code/hooks/register.ts`
- Test: `claude-code/tests/register.test.ts`

**Interfaces:**
- Produces: `export const register: Register`; module state `activeRequest: CompactionRequest | undefined`, `isInteractive: boolean`; `compact($): Promise<string | undefined>` and `submit($, text): Promise<string | undefined>`, each resolving to a failure reason; `compactAndResume($, request): Promise<void>`.

- [ ] **Step 1: Write failing tests**
  - `registers one tool that needs only a continuation prompt`: name `compact`, `isDeferred` false, `required` `['continuationPrompt']`, `additionalProperties` false
  - `compacts after the turn, then submits the trimmed prompt as the plugin`: order `compact`, `submit:next step`; nothing submitted before 250 ms; no `asUser`
  - `runs /compact and submits at once in a headless session`: `command:compact`, then submit with the clock at 0
  - `refuses a blank prompt and lets the turn continue`: for `'   '`, a missing value and `42`
  - `keeps the first prompt when the tool is called twice`
  - `sends the recovery prompt when compaction is rejected`, `... is vetoed`, `... fails headless`: recovery text, one log line with the reason
  - `reports a dropped continuation and accepts a later request`, and the same for a rejected one
  - `ignores a subagent's turn`; `drops the request when the turn does not end with an answer` for `aborted` and `error`
- [ ] **Step 2:** `claude plugin test ./claude-code`. Expected: every test fails, none for a typo.
- [ ] **Step 3:** Implement the module to pass them, with the spec's tool description.
- [ ] **Step 4:** Same command. Expected: all pass.
- [ ] **Step 5:** Commit `feat: add Claude Code smart-compaction plugin`.

### Task 2: The user wins, and permissions

**Files:** Modify `claude-code/hooks/register.ts`, `claude-code/tests/register.test.ts`

**Interfaces:**
- Consumes: `activeRequest`, `compactAndResume` from Task 1.
- Produces: `hasUnreadUserMessage: boolean`; hooks on `prompt.submit`, `turn.step`, `session.stop`, `session.load`, `tool.offer`, `tool.check`.

- [ ] **Step 1: Write failing tests**
  - `declines while a user message is unread`: no `isEnd`, nothing compacted
  - `accepts once the next model request has read the message`; `a subagent's request does not mark it read`
  - `a user message cancels the continuation` while scheduled, compacting and settling, with one log line
  - `other input leaves the request alone`: `task-notification`, `scheduled-trigger`, `peer`, `unclassified`, and `composer` with `wait: true`
  - `Stop cancels without a recovery prompt`
  - `a session switch cancels before the new session is bound`
  - `a cancelled flow does not disturb its replacement`
  - `is offered to the main conversation only`
  - `allows itself only when no rule decided`: `ask` becomes `allow`; `ask` with a `rule`, and `deny`, unchanged
- [ ] **Step 2:** Run. Expected: the new tests fail, Task 1's pass.
- [ ] **Step 3:** Implement the six hooks.
- [ ] **Step 4:** Run. Expected: all pass.
- [ ] **Step 5:** Commit `feat: let user input and Stop override smart compaction`.

### Task 3: Packaging, scripts and docs

**Files:**
- Create: `.claude-plugin/marketplace.json`, `claude-code/README.md`
- Modify: `package.json` (`test`, `check:claude`, `verify`), `README.md`, `CLAUDE.md`

- [ ] **Step 1:** Run `npm test`. Expected: it fails, because Vitest collects the plugin's test.
- [ ] **Step 2:** Make the changes listed in the spec's "Changes to existing files".
- [ ] **Step 3:** `npm run verify`. Expected: exit 0; 54 Vitest tests; all plugin tests; both strict validations pass; the npm tarball lists no `claude-code/` file.
- [ ] **Step 4:** Commit `docs: document and package the Claude Code plugin`.

### Task 4: Prove it live

- [ ] Run the finished plugin against real sessions: success (terminal and headless), typed message during compaction, unread message, Esc, `/clear`, vetoed compaction. Expected: the spec's Evidence table.
- [ ] One multi-milestone task in the terminal. Expected: Claude calls the tool on its own after a milestone and finishes the task.
