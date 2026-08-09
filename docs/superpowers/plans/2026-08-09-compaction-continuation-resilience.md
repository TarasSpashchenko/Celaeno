# Compaction Continuation Resilience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent stale post-compaction prompts from overriding newer queued input and retry observable continuation-dispatch failures without losing request state.

**Architecture:** Extend the in-memory request state machine with a `delivering` phase that owns the selected message, attempt count, and retry timer. Recheck Pi's pending-message queue before every delivery attempt, let newer input supersede the stored prompt, and retry only synchronous exceptions observable through Pi's void `sendUserMessage` API.

**Tech Stack:** TypeScript, Pi extension API 0.84.1, TypeBox, Vitest fake timers, npm

## Global Constraints

- Work only on branch `fix/compaction-continuation-resilience`; never commit directly to `master`.
- Preserve Pi's native `ctx.compact()` implementation and existing threshold/overflow reconciliation.
- Preserve the first accepted `continuationPrompt` and fixed `RECOVERY_PROMPT` contracts.
- Newer queued steering or follow-up messages always supersede extension-authored continuation or recovery delivery.
- Retry only synchronous `pi.sendUserMessage()` exceptions; Pi exposes no asynchronous acknowledgement to extensions.
- Use exactly three total delivery attempts: immediate, then retries after 250 ms and 1,000 ms.
- Clear retry timers on every request invalidation.

---

### Task 1: Delivery-aware request state machine

**Files:**
- Modify: `test/smart-compaction.test.ts`
- Modify: `extensions/smart-compaction.ts`

**Interfaces:**
- Consumes: `ExtensionContext.hasPendingMessages(): boolean`, `ExtensionAPI.sendUserMessage(...): void`, Pi `input` events, and existing native compaction callbacks.
- Produces: internal `DeliveryRequest` state, bounded `attemptDelivery(request, ctx)` behavior, and phase-aware `onInput` handling with a controller-owned self-dispatch guard; no new public exports.

- [x] **Step 1: Add failing steering-precedence tests**

Add a test in `test/smart-compaction.test.ts` that schedules and starts compaction, sets pending messages before `onComplete`, and proves the stored prompt is skipped and the request clears:

```ts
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
});
```

Add an equivalent failure-path test proving pending input suppresses `RECOVERY_PROMPT` after `onError`.

- [x] **Step 2: Add failing retry and identity tests**

Use `vi.useFakeTimers()` with `try/finally { vi.useRealTimers(); }`. Add literal tests for:

```ts
harness.sendUserMessage
  .mockImplementationOnce(() => {
    throw new Error("dispatch unavailable");
  })
  .mockImplementationOnce(() => undefined);
```

After compaction completion, assert one immediate call, an idempotent duplicate tool call with `{ status: "compacting" }`, no second call before 250 ms, then successful second delivery after `await vi.advanceTimersByTimeAsync(250)`. Assert the original prompt is used, state clears, and `"Smart compaction completed"` is notified only after acceptance.

Add separate tests proving:

- two failures use delays of 250 ms then 1,000 ms before the third successful attempt;
- pending messages added between attempts cancel the timer-path delivery;
- three failures make exactly three calls, emit the final error, and allow a fresh request;
- `session_shutdown` cancels a scheduled retry;
- the fixed recovery prompt retries after a transient synchronous exception; and
- threshold/overflow completion followed by a late manual callback cannot duplicate a retry or delivery.

- [x] **Step 3: Run the focused suite and capture RED**

Run `npm test -- test/smart-compaction.test.ts`.

Expected: the new tests fail because completion currently sends despite pending messages, invalidates before dispatch, and has no delivery retry state.

- [x] **Step 4: Add the delivery request types and constants**

In `extensions/smart-compaction.ts`, replace the single request interface with:

```ts
interface RequestBase {
  sessionId: string;
  continuationPrompt: string;
}

interface CompactionRequest extends RequestBase {
  phase: "scheduled" | "compacting";
}

interface DeliveryRequest extends RequestBase {
  phase: "delivering";
  deliveryPrompt: string;
  deliveryAttempts: number;
  acceptedNotification?: string;
  retryTimer?: ReturnType<typeof setTimeout>;
}

type ActiveRequest = CompactionRequest | DeliveryRequest;

const DELIVERY_RETRY_DELAYS_MS = [250, 1_000] as const;
```

Treat both `compacting` and `delivering` as the existing public `compacting` status in `execute()`.

- [x] **Step 5: Implement pending-state validation and timer-safe invalidation**

Add a helper that returns `"clear"`, `"pending"`, or `"stale"` and catches stale-context errors:

```ts
private pendingState(ctx: ExtensionContext): "clear" | "pending" | "stale" {
  try {
    return ctx.hasPendingMessages() ? "pending" : "clear";
  } catch {
    return "stale";
  }
}
```

Update `invalidate()` to clear `retryTimer` only when the active request is in `delivering`, then clear `activeRequest`.

- [x] **Step 6: Implement delivery transition and bounded retries**

Replace direct success/failure sends with a transition that creates a new delivery object, making late callbacks obsolete:

```ts
private beginDelivery(
  request: CompactionRequest,
  ctx: ExtensionContext,
  deliveryPrompt: string,
  acceptedNotification?: string,
): void {
  if (!this.isCurrentRequest(request, ctx)) return;
  const deliveryRequest: DeliveryRequest = {
    ...request,
    phase: "delivering",
    deliveryPrompt,
    deliveryAttempts: 0,
    acceptedNotification,
  };
  this.activeRequest = deliveryRequest;
  this.attemptDelivery(deliveryRequest, ctx);
}
```

Implement `attemptDelivery` with this order:

1. identity/session guard;
2. pending-state check—on `pending`, invalidate and notify `Smart compaction continuation skipped because newer messages are pending`; on `stale`, invalidate silently;
3. call `pi.sendUserMessage(deliveryPrompt, { deliverAs: "followUp" })`;
4. on normal return, invalidate and emit `acceptedNotification` if present;
5. on synchronous throw, increment `deliveryAttempts`; schedule the corresponding delay from `DELIVERY_RETRY_DELAYS_MS`; or, when no delay remains, invalidate and notify `Smart compaction continuation delivery failed after 3 attempts: ${message}`.

Set `retryTimer` before returning. In its callback, clear that field and re-enter `attemptDelivery`. Notify transient failures with `Smart compaction continuation delivery failed: ${message}. Retrying automatically.`.

Use `beginDelivery(request, ctx, request.continuationPrompt, "Smart compaction completed")` for success. For native compaction failure, retain the existing failure notification and call `beginDelivery(request, ctx, RECOVERY_PROMPT)`.

- [x] **Step 7: Run focused GREEN and typecheck**

Run `npm test -- test/smart-compaction.test.ts`, then `npm run typecheck`.

Expected: all focused tests pass with no leaked fake timers, and TypeScript accepts the discriminated request state.

- [x] **Step 8: Commit the state-machine change**

Stage `extensions/smart-compaction.ts` and `test/smart-compaction.test.ts`, then commit as `fix: harden compaction continuation delivery`.

### Task 2: Public behavior documentation and deferred-ledger cleanup

**Files:**
- Modify: `README.md`
- Delete: `_bmad-output/implementation-artifacts/deferred-work.md`

**Interfaces:**
- Consumes: the delivery policy implemented in Task 1.
- Produces: public documentation matching observable package behavior and an empty deferred-work backlog.

- [x] **Step 1: Document steering precedence and retries**

Add concise README behavior stating:

```markdown
The extension checks Pi's queued steering and follow-up messages again before
every continuation attempt. Newer queued input takes precedence, so the stored
continuation or recovery prompt is skipped instead of competing with it.

If Pi rejects continuation dispatch synchronously, the extension retains the
request and retries after 250 ms and 1,000 ms (three total attempts). Pi's
extension API does not expose later asynchronous delivery failures, so those
cannot be detected or retried by this package.
```

- [x] **Step 2: Remove resolved deferred work**

Delete `_bmad-output/implementation-artifacts/deferred-work.md`; both entries are addressed by this change and no entries remain.

- [x] **Step 3: Verify documentation consistency**

Run `rg -n "250 ms|1,000 ms|newer queued|asynchronous" README.md` and `git diff --check`.

Expected: README contains all four concepts and the diff has no whitespace errors.

- [x] **Step 4: Commit documentation and ledger cleanup**

Stage `README.md` and the ledger deletion, then commit as `docs: explain resilient continuation delivery`.

### Task 3: Complete verification and publication review

**Files:**
- Review: `extensions/smart-compaction.ts`
- Review: `test/smart-compaction.test.ts`
- Review: `README.md`
- Review: `_bmad-output/implementation-artifacts/deferred-work.md` deletion

**Interfaces:**
- Consumes: Tasks 1–2 commits.
- Produces: reviewed feature branch and pull request against protected `master`.

- [x] **Step 1: Run full verification**

Run `npm run verify`.

Expected: typecheck, all tests, npm package dry-run, and real no-LLM Pi extension loading pass.

- [x] **Step 2: Verify requirements and repository state**

Run `git diff --check master...HEAD`, `git status --short --branch`, and `git log --oneline master..HEAD`.

Expected: clean feature branch with design, implementation, and documentation commits only.

- [x] **Step 3: Run independent code review**

Use `superpowers:requesting-code-review` and the project's BMad adversarial/edge-case review against `master...HEAD`. Classify findings; fix only concrete in-scope defects with new failing tests.

- [x] **Step 4: Re-run verification after review**

Run `npm run verify` again after any review fixes. Expected: complete success from a clean branch.

- [x] **Step 5: Push the feature branch and open a PR**

Push `fix/compaction-continuation-resilience` to `origin`, then create a pull request with base `master` and that head branch. The PR description must summarize newer-steering precedence, synchronous retry behavior, Pi's asynchronous-observation limitation, test evidence, and deferred-ledger cleanup.
