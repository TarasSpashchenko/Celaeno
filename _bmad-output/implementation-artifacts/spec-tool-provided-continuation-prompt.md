---
title: 'Tool-Provided Continuation Prompt'
type: 'feature'
created: '2026-08-09'
status: 'done'
review_loop_iteration: 0
baseline_commit: 'd340ae92cbef9cc9f65479dae90152fcfa9aea9d'
context:
  - '{project-root}/docs/superpowers/specs/2026-08-09-tool-provided-continuation-prompt-design.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The continuation after smart compaction is currently chosen from process-level configuration, so it cannot reliably capture the task state known to the LLM at the selected checkpoint.

**Approach:** Require the LLM to provide `continuationPrompt` on each `smart-compaction` call, store the trimmed value on the accepted `ActiveRequest`, and send it only after successful native compaction. Keep the fixed recovery prompt for unsuccessful compaction.

## Boundaries & Constraints

**Always:** Make `continuationPrompt` a required, nonblank string in a closed tool schema; trim it before storing; preserve first-accepted-call ownership during duplicate scheduled or compacting calls; use the stored prompt for callback and threshold/overflow success; use `RECOVERY_PROMPT` after failure; preserve existing deferred execution, pending-message, lifecycle, session, race, UI-notification, and callback-idempotency behavior.

**Ask First:** Any change to the failure recovery text, Pi's native compaction mechanism, lifecycle invalidation policy, or the first-call-wins rule.

**Never:** Retain or replace the removed CLI flag, environment variable, built-in success prompt, or resolver; add a token-threshold preflight; send the requested success prompt after failed compaction; allow duplicate calls to mutate the active request.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Successful compaction | Tool call with padded nonblank prompt | Store trimmed prompt and send it once as `followUp` after success | N/A |
| Duplicate scheduling | Active request plus a different prompt | Return current idempotent status and retain the first prompt | Do not replace active state |
| Automatic compaction race | Threshold/overflow event while request is active | Complete that request with its stored prompt and ignore late callbacks | Never send duplicate or recovery prompt |
| Native failure | Active request's `ctx.compact()` fails | Clear request and send fixed `RECOVERY_PROMPT` | Do not send success prompt |
| Invalid argument | Missing, empty, whitespace-only, or extra property | Pi rejects the call through the registered schema | No request is created |

</frozen-after-approval>

## Code Map

- `extensions/smart-compaction.ts` -- tool schema, active-request state, native compaction callbacks, and continuation delivery.
- `test/smart-compaction.test.ts` -- behavioral harness for tool metadata, scheduling, success/failure, races, and lifecycle invalidation.
- `README.md` -- public usage contract and continuation-prompt example.
- `package.json` -- deterministic package checks and real Pi load smoke command.

## Tasks & Acceptance

**Execution:**
- [x] `test/smart-compaction.test.ts` -- replace configuration tests with required-schema, prompt ownership, trimming, race, and recovery coverage -- prove the new behavior via RED/GREEN TDD while preserving existing safeguards.
- [x] `extensions/smart-compaction.ts` -- remove process configuration and store `continuationPrompt` on `ActiveRequest` -- make continuation task-specific and race-safe.
- [x] `README.md` -- document the required tool parameter, first-call-wins behavior, and failure distinction -- align user-facing guidance with runtime behavior.
- [x] `package.json` -- remove the obsolete flag from the Pi load smoke command -- keep verification representative of the public package.

**Acceptance Criteria:**
- Given Pi registers the extension, when the tool definition is inspected, then it has one required nonblank `continuationPrompt`, rejects additional properties, and registers no continuation flag.
- Given successful native compaction, when completion is reconciled, then the first accepted prompt is trimmed and sent exactly once as a follow-up.
- Given native compaction failure, when the error callback runs, then only `RECOVERY_PROMPT` is sent and a later request can be scheduled.
- Given the existing lifecycle and race suite, when all checks run, then prior scheduling and invalidation guarantees remain intact.
- Given the package checkout, when `npm run verify` runs, then typecheck, tests, package dry-run, and a no-LLM Pi load all succeed without the removed flag.

## Spec Change Log

## Design Notes

Prompt ownership belongs to `ActiveRequest`, not global controller configuration. This binds continuation to the exact request whose session and callbacks are already guarded, while naturally enforcing first-call-wins semantics.

## Verification

**Commands:**
- `npm test -- test/smart-compaction.test.ts` -- expected: all focused tests pass after an observed feature-specific RED run.
- `npm run check` -- expected: TypeScript and all unit tests pass.
- `npm run verify` -- expected: checks, npm pack dry-run, and real Pi loading succeed.
- `rg -n 'smart-compaction-continuation-prompt|PI_SMART_COMPACTION_CONTINUATION_PROMPT|DEFAULT_CONTINUATION_PROMPT|resolveContinuationPrompt' README.md package.json extensions test` -- expected: no matches.

## Suggested Review Order

**LLM-facing contract**

- Start with the required schema, guidance, and tool-to-controller handoff.
  [`smart-compaction.ts:136`](../../extensions/smart-compaction.ts#L136)

- Confirm public usage matches the runtime contract and failure distinction.
  [`README.md:44`](../../README.md#L44)

**Request ownership and delivery**

- See first-call-wins storage of the trimmed request-owned prompt.
  [`smart-compaction.ts:42`](../../extensions/smart-compaction.ts#L42)

- Compare success prompt delivery with fixed failure recovery.
  [`smart-compaction.ts:117`](../../extensions/smart-compaction.ts#L117)

**Regression evidence**

- Verify required nonblank schema and removed flag registration.
  [`smart-compaction.test.ts:121`](../../test/smart-compaction.test.ts#L121)

- Verify duplicate calls preserve the first accepted prompt.
  [`smart-compaction.test.ts:186`](../../test/smart-compaction.test.ts#L186)

- Verify trimmed success, fixed failure, and automatic race behavior.
  [`smart-compaction.test.ts:264`](../../test/smart-compaction.test.ts#L264)

**Package verification**

- End with the real Pi smoke command after obsolete flag removal.
  [`package.json:26`](../../package.json#L26)
