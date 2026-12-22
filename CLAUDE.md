# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`pi-smart-compaction` — a package for the [Pi coding agent](https://pi.dev) that registers one LLM-callable tool, `smart-compaction`. The model calls it at a safe checkpoint with a `continuationPrompt`; the extension defers to `turn_end`, invokes Pi's native `ctx.compact()`, then re-injects the prompt as a follow-up user message so the task resumes.

The Pi product is `extensions/smart-compaction.ts` (~370 lines). There is no build step — Pi loads the TypeScript directly. `package.json:pi.extensions` is the manifest Pi reads.

`claude-code/` is a second, independent product: a Claude Code plugin (a "mod") with the same purpose. See [Claude Code plugin](#claude-code-plugin). Everything between here and that section is about the Pi extension.

## Commands

```sh
npm run check       # typecheck + vitest --run — the fast loop
npm test            # vitest --run --dir test (Vitest cannot load the plugin's tests)
npm test -- -t "substring of test name"   # single test
npm run typecheck   # tsc --noEmit
npm run check:claude  # validate + test the Claude Code plugin (needs `claude`, no LLM)
npm run verify      # check + check:claude + npm pack --dry-run + real `pi` load smoke (no LLM)
pi -e .             # load this package into a live Pi session
claude --plugin-dir ./claude-code   # load the plugin into a live Claude Code session
```

Run `npm run verify` before handing off a change. It shells out to the real `claude` and `pi` binaries, so it fails if either isn't installed.

## Architecture

One class, `SmartCompactionController`, holds all state in memory as a single `activeRequest` moving through three phases:

```
(none) --tool call--> scheduled --turn_end--> compacting --onComplete--> delivering --> (none)
                                                         --onError----> delivering (RECOVERY_PROMPT)
```

`activateSmartCompaction(pi)` is the only wiring: it registers the tool and binds `turn_end`, `session_compact`, `input`, `session_start`, `session_shutdown`, `session_tree` to controller methods. Adding behavior almost always means adding a phase transition, not a new module.

### Invariants that the tests enforce

These are load-bearing; breaking one silently breaks resilience. Read the matching tests before touching them.

- **Request identity + session guard.** Every async callback (compact completion, retry timer, delivery) re-checks `this.activeRequest === request && ctx.sessionManager.getSessionId() === request.sessionId` via `validateCurrentRequest`. Obsolete callbacks from a superseded request must be no-ops, never disturb a replacement request.
- **Defensive `try/catch` around every `ctx` read.** `getSessionId()`, `hasPendingMessages()`, and `ui.notify()` can all throw on a torn-down session. A throw from a pending-state read means *stale* (invalidate silently); a throw from `notify` is ignored — continuation delivery must still happen.
- **Self-input exemption is one-shot.** `deliveryInputMarker` lets the controller's own synchronous `sendUserMessage` pass through the `input` handler without cancelling itself. It is cleared in the `finally` of the dispatch, so any *later* extension input still supersedes the request.
- **`scheduled` is not cancellable by new input.** Only `compacting` and `delivering` are superseded by newer interactive/RPC/extension input. A scheduled request keeps deferring across `turn_end`s while messages are pending.
- **First prompt wins.** A duplicate tool call while a request is active returns `already-scheduled`/`compacting` and cannot replace the stored `continuationPrompt`.
- **Native compaction can adopt the request.** A `threshold`/`overflow` `session_compact` completes an active request (one continuation, obsolete manual callback ignored). `reason === "manual"` is ignored — that path belongs to the `ctx.compact()` callback.
- **Bounded delivery retry.** `DELIVERY_RETRY_DELAYS_MS = [250, 1000]`, three attempts total; the timer is cleared on invalidation. Only *synchronous* dispatch failures are detectable — Pi exposes no async delivery failure.
- **`terminate: true`** on every tool result ends the turn.
- **No config surface.** No flags, env vars, or built-in success prompt. A test asserts no flag is registered; keep it that way unless asked.

### Tests

`test/smart-compaction.test.ts` drives the extension through a hand-rolled fake `ExtensionAPI`/`ExtensionContext` (`setup()` at the top): handlers are captured into a map, `emit()` fires them, and `vi.fn()` stands in for `compact`, `notify`, `sendUserMessage`. No real Pi. Session changes are simulated by swapping the id `createContext()` returns; hostile hosts are simulated by making the mocks throw. New behavior gets a test in this file — there is nowhere else.

## Claude Code plugin

`claude-code/hooks/register.ts` is the whole plugin; `.claude-plugin/marketplace.json` at the repository root makes it installable. Design and evidence: `docs/superpowers/specs/2026-12-22-claude-code-plugin-design.md`.

It is deliberately not a port of the Pi controller: no delivery retries, no self-input marker, no deferral across turns, no adoption of automatic compaction. Claude Code makes each unnecessary; the design doc says why. Do not add them back for symmetry.

Load-bearing rules. `claude-code/tests/register.test.ts` protects all but the last:

- **The user wins.** A user message, Stop, or a session switch cancels the active request. Machine origins (task notices, schedules, peers) and messages the user asked to wait do not.
- **An unread message blocks compaction.** The tool then answers without `isEnd`, so the turn goes on and Claude reads the message. A message counts as unread from Enter, while the user's own `UserPromptSubmit` hooks still hold it, until a model request starts after it entered.
- **Never submit behind a running turn.** A queued continuation cannot be cancelled. `resume` returns while a turn runs, and that turn's `turn.complete` calls it again.
- **The settle delay is interactive only.** It catches messages typed during compaction. In a headless session the process exits during the wait and the continuation is lost.
- **`session.load` cancels before `next(e)`.** Afterwards is too late for a slow `/resume`.
- **The continuation is never sent `asUser`.** Claude wrote it, so it must not read as the user's approval.
- **Self-approval covers the default prompt only.** `tool.check` turns `ask` into `allow` only when nothing in `VERDICT_SOURCES` decided it.
- **No `session.compact` hook.** Claude Code skips it for user-installed mods on Team and Enterprise logins.

The plugin is installed from `claude-code/` alone, so it cannot import from the rest of the repository. API types for the installed version: `claude-code/.claude-plugin/types/`, written by Claude Code once it has loaded the plugin with `--plugin-dir`.

## Pi API reference

Query the local sources rather than recalling the API:

- Type definitions: `node_modules/@earendil-works/pi-coding-agent/` (dev-pinned `1.10.0`; peer range `*`, as Pi requires for host-provided packages)
- `docs/pi-custom-package-guide.md` — packaging, manifest, extension/skill/theme authoring, validation workflow
- Pi source checkout at `/home/taras_spashchenko/TS/github/pi` (additional working directory)

## Conventions

- Commit subjects: `feat:`, `fix:`, `docs:`. Work lands on a branch and merges via PR to `master`.
- `README.md` documents the Pi runtime contract (supersession rules, retry counts, cancellation triggers) in prose, and `claude-code/README.md` the Claude Code one. Behavior changes to those rules need a README update in the same change.
