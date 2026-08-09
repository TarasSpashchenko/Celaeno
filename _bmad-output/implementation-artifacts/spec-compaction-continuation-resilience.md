---
title: 'Compaction Continuation Resilience'
type: 'bugfix'
created: '2026-08-09'
status: 'done'
review_loop_iteration: 0
baseline_commit: '1209389f47d2b6644badf6c2748df545d69c6f69'
context:
  - '{project-root}/docs/superpowers/specs/2026-08-09-compaction-continuation-resilience-design.md'
  - '{project-root}/docs/superpowers/plans/2026-08-09-compaction-continuation-resilience.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** A queued user message can make the stored post-compaction continuation stale, while a synchronous continuation-dispatch exception currently loses the request before retry is possible.

**Approach:** Add a delivery phase that rechecks Pi's pending-message queue before every attempt, lets newer input supersede extension prompts, and retains request state for two bounded retries after observable synchronous dispatch failures.

## Boundaries & Constraints

**Always:** Work on `fix/compaction-continuation-resilience`; preserve native `ctx.compact()`, first-call-wins prompt ownership, fixed `RECOVERY_PROMPT`, session identity guards, and threshold/overflow reconciliation; check pending messages before every delivery; use exactly three total attempts with retries after 250 ms and 1,000 ms; cancel timers on invalidation; apply the policy to success and recovery prompts.

**Ask First:** Any change to the public tool schema/status values, recovery text, retry count/delays, native compaction mechanism, or policy that newer queued input wins.

**Never:** Inject a stored continuation or recovery prompt while newer messages are pending; replace the first accepted continuation prompt; persist delivery state outside memory; claim to detect asynchronous delivery rejection that Pi's void extension API does not expose; retry indefinitely.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Normal success | Compaction completes, queue clear, dispatch accepted | Send stored prompt once and clear request | Notify completion after acceptance |
| Newer steering | Queue becomes nonempty during compaction or retry | Skip extension prompt and clear request | Inform that newer messages superseded it |
| Transient dispatch failure | First or second synchronous send throws | Retain identity and retry after 250 ms, then 1,000 ms | Notify each retry |
| Exhausted dispatch | Three synchronous sends throw | Stop, clear request, allow later scheduling | Final error names three attempts |
| Native failure | Compaction fails | Deliver fixed recovery prompt with the same queue/retry policy | Preserve native failure notification |
| Lifecycle change | Retry pending during shutdown/start/tree change/session mismatch | Cancel timer and invalidate | Never deliver into stale context |
| Late callback | Automatic compaction already entered delivery | Ignore obsolete manual callbacks | Never duplicate send or retry |

</frozen-after-approval>

## Code Map

- `extensions/smart-compaction.ts` -- active request state, compaction reconciliation, pending-state check, delivery retries, and lifecycle invalidation.
- `test/smart-compaction.test.ts` -- fake-timer regression coverage for steering precedence, retry boundaries, races, and lifecycle cleanup.
- `README.md` -- public behavior and Pi API limitation.
- `_bmad-output/implementation-artifacts/deferred-work.md` -- deleted after this spec resolved its two deferred issues.

## Tasks & Acceptance

**Execution:**
- [x] `test/smart-compaction.test.ts` and `extensions/smart-compaction.ts` -- drive and implement the delivery-aware request state machine with RED/GREEN TDD -- prevent stale or lost continuation.
- [x] `README.md` -- document queue precedence, bounded synchronous retries, and Pi's asynchronous-observation boundary -- keep public expectations truthful.
- [x] `_bmad-output/implementation-artifacts/deferred-work.md` -- remove the now-resolved two-entry ledger -- leave no completed work marked deferred.

**Acceptance Criteria:**
- Given newer queued input appears after native compaction starts, when completion or a retry attempts delivery, then no stored extension prompt is sent and the newer input wins.
- Given the first or second synchronous dispatch throws, when its delay elapses, then the same request and prompt retry without duplicate delivery.
- Given all three synchronous attempts throw, when the last attempt ends, then retry stops, an error is reported, and a later request can be scheduled.
- Given any lifecycle invalidation while a retry timer exists, when the timer's deadline passes, then no stale delivery occurs.
- Given native compaction fails, when recovery dispatch transiently throws, then `RECOVERY_PROMPT` receives the same bounded retry behavior.
- Given threshold or overflow wins a race, when late callbacks arrive, then at most one delivery sequence exists.
- Given the completed branch, when `npm run verify` runs, then typecheck, all tests, package dry-run, and real Pi loading succeed.

## Spec Change Log

## Design Notes

Pi exposes pending queue count synchronously, but `ExtensionAPI.sendUserMessage()` returns `void` and internally consumes later promise rejection. Therefore this package can safely retry only exceptions thrown before that call returns. A new delivery object replaces the compaction request so stale callbacks fail identity comparison.

## Verification

**Commands:**
- `npm test -- test/smart-compaction.test.ts` -- expected: observed feature-specific RED followed by complete GREEN.
- `npm run typecheck` -- expected: discriminated request state compiles.
- `npm run verify` -- expected: tests, package validation, and Pi load smoke pass.
- `git diff --check 1209389f47d2b6644badf6c2748df545d69c6f69...HEAD` -- expected: no whitespace errors.

## Suggested Review Order

**Delivery state and retries**

- Central delivery gate owns identity, queue precedence, attempts, and timer cleanup.
  [`smart-compaction.ts:217`](../../extensions/smart-compaction.ts#L217)

- Delivery state records the selected prompt and bounded retry ownership.
  [`smart-compaction.ts:19`](../../extensions/smart-compaction.ts#L19)

**New input and compaction races**

- External Pi input cancels stale extension delivery without intercepting normal processing.
  [`smart-compaction.ts:309`](../../extensions/smart-compaction.ts#L309)

- Automatic compaction success supersedes a recovery retry while preserving original continuation.
  [`smart-compaction.ts:100`](../../extensions/smart-compaction.ts#L100)

**Behavioral evidence**

- Input consumption and drained-queue behavior prevent stale retry delivery.
  [`smart-compaction.test.ts:504`](../../test/smart-compaction.test.ts#L504)

- Session changes clear delivery state and permit future requests.
  [`smart-compaction.test.ts:584`](../../test/smart-compaction.test.ts#L584)

- Reverse automatic-compaction races cannot release the obsolete recovery retry.
  [`smart-compaction.test.ts:643`](../../test/smart-compaction.test.ts#L643)

- Public documentation states precedence, retry timing, and Pi's asynchronous boundary.
  [`README.md:23`](../../README.md#L23)
