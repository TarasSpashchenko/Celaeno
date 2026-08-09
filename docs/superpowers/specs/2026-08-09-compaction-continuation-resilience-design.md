# Compaction Continuation Resilience Design

## Purpose

Harden `smart-compaction` against two lifecycle failures:

1. a continuation prompt can become stale when a newer steering or follow-up message is queued after native compaction starts; and
2. a synchronous `sendUserMessage()` failure can discard the active request before the extension has any opportunity to retry delivery.

The feature must preserve Pi's native compaction mechanism, first-call-wins prompt ownership, session identity guards, threshold/overflow reconciliation, and fixed recovery prompt.

## Pi API Constraints

Pi binds `ExtensionContext.hasPendingMessages()` to its combined steering and follow-up queue count. The extension can therefore query pending state both before compaction and immediately before continuation delivery.

Pi's public `ExtensionAPI.sendUserMessage()` returns `void`. Its runtime wrapper catches later promise rejections from `AgentSession.sendUserMessage()` and reports them through Pi's extension-error channel. Consequently, an extension can observe and retry only synchronous dispatch exceptions. This design must state that boundary explicitly rather than claiming acknowledgement Pi does not expose.

## Request State

Represent the request as a small state machine:

- `scheduled`: accepted and waiting for a safe `turn_end`;
- `compacting`: native compaction is running;
- `delivering`: compaction has resolved and a specific follow-up message is being dispatched or retried.

The delivery state retains the session identifier, original continuation prompt, message selected for delivery, attempt count, and optional retry timer. Moving from compaction to delivery creates a new request-state object so late native callbacks fail the existing identity guard.

Duplicate tool calls remain idempotent. A request in `delivering` reports the existing `compacting` public status and never replaces the accepted prompt.

## New-Steering Policy

Before starting each delivery attempt, query `ctx.hasPendingMessages()`.

- If it is false, attempt the stored continuation or recovery message.
- If it is true, cancel the active request and its retry timer, do not inject the stored message, and notify that newer queued messages superseded smart-compaction continuation.

This gives newer user direction precedence while allowing Pi's existing queue to continue the task. The same rule applies to successful-compaction continuation and failed-compaction recovery, preventing either extension-authored prompt from competing with newer input.

The Pi `input` event closes the gap where a queued input can be consumed before
the next pending-state probe. Input leaves a `scheduled` request intact so its
first accepted prompt and pending-message deferral remain authoritative. Once a
request is `compacting` or `delivering`, newer interactive, RPC, or unrelated
extension input invalidates it and its retry timer with the same informational
supersession notification. The controller tracks its synchronous
`sendUserMessage()` window with a one-shot marker for the exact active delivery
request and dispatched prompt. It consumes only one matching extension input,
preventing self-cancellation without exempting mismatched or later unrelated
extension input.

If the context is stale and the pending-state query throws, treat the request as no longer deliverable and invalidate it without sending.

## Delivery Retry Policy

The initial delivery attempt remains immediate. If `pi.sendUserMessage()` throws synchronously:

1. retain the active delivery request;
2. notify the user that continuation dispatch failed and will be retried;
3. schedule two additional attempts after 250 ms and 1,000 ms; and
4. revalidate request identity, session identity, and pending-message state before each retry.

After three total failed attempts, invalidate the request, cancel any timer, and emit a final error notification. Do not recursively send another prompt through the same failing API.

Lifecycle invalidation (`session_start`, `session_shutdown`, committed `session_tree`, or session mismatch) clears any retry timer so stale work cannot escape into a replacement context.

A call that returns normally is considered accepted by Pi: invalidate the request and emit the appropriate completion notification. Later asynchronous rejection cannot be detected with Pi's current extension API and is outside what this package can retry.

## Error and Notification Behavior

- Native compaction success selects the LLM-provided continuation prompt.
- Native compaction failure selects the fixed `RECOVERY_PROMPT` and retains the existing compaction-failure notification.
- Threshold or overflow success upgrades a waiting recovery prompt in place to the original continuation, preserving its retry timer and accumulated attempt count without resetting the delivery budget.
- A newer pending message skips selected-message delivery with an informational notification.
- Transient synchronous delivery failures show retry errors but do not clear request state prematurely.
- Exhausted synchronous retries show a final error and clear the request so a later manual attempt is possible.
- UI notification exceptions remain non-fatal and must not interfere with delivery or retry state.

## Documentation and Deferred Work

Update the README to explain that newer queued input supersedes the stored continuation and that synchronous dispatch exceptions receive bounded retries. Document that Pi's void delivery API cannot expose later asynchronous rejection.

Remove the two completed entries from `_bmad-output/implementation-artifacts/deferred-work.md`. Because they are the ledger's only entries, remove the empty ledger file.

## Test Strategy and Acceptance Criteria

Implementation follows RED/GREEN TDD. Tests must prove:

1. pending messages that appear during native compaction suppress the stored continuation;
2. pending messages also suppress a scheduled delivery retry;
3. one or two synchronous dispatch failures retry and eventually deliver exactly once;
4. the active request remains authoritative while delivery is retrying;
5. three synchronous failures stop after the bounded attempt count, report failure, and permit a later request;
6. lifecycle invalidation cancels a pending retry;
7. native-compaction recovery delivery receives the same retry guarantees;
8. late manual callbacks cannot duplicate delivery after a threshold/overflow event moved the request into delivery state;
9. all existing scheduling, failure recovery, automatic compaction, session, callback-idempotency, and UI safeguards still pass; and
10. typecheck, package dry-run, and real Pi extension loading succeed.
