# Tool-Provided Continuation Prompt Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:test-driven-development` while implementing this plan task by task.

**Goal:** Make `continuationPrompt` a required `smart-compaction` tool argument and use the first accepted call's trimmed value to resume after successful native compaction.

**Architecture:** Keep deferred native compaction and lifecycle handling in `SmartCompactionController`. Move success-continuation ownership into `ActiveRequest`, remove all process-level continuation configuration, and leave failure recovery fixed and truthful.

**Tech stack:** TypeScript, Pi extension API, TypeBox, Vitest, npm

---

## Task 1: Drive the new tool contract and state ownership with failing tests

**Files:**

- Modify: `test/smart-compaction.test.ts`

**Step 1: Replace the configuration harness**

- Remove imports and tests for the flag, environment variable, default prompt, and resolver.
- Remove `flagValue` and `environmentPrompt` from `setup()`.
- Do not mock or expect `getFlag`/`registerFlag` behavior.
- Call `activateSmartCompaction(api)` with no environment argument.
- Change `executeTool` to accept a prompt and pass `{ continuationPrompt }` to the registered tool.

**Step 2: Specify the required schema**

Assert that `tool.parameters` is a closed object containing exactly:

```ts
{
  type: "object",
  properties: {
    continuationPrompt: {
      type: "string",
      minLength: 1,
      pattern: "\\S",
      description: expect.any(String),
    },
  },
  required: ["continuationPrompt"],
  additionalProperties: false,
}
```

Also assert that no continuation flag is registered. Preserve the existing LLM guidance checks, updating their expected text to explain that this required value is the exact post-compaction prompt and should include the objective, checkpoint, next action, and constraints.

**Step 3: Specify prompt storage and delivery**

- Update the successful-compaction test to execute with `"  Resume from the saved next action.  "` and expect the trimmed prompt.
- Add a duplicate-call regression test: schedule with `"First accepted prompt."`, call again with `"Replacement prompt."`, complete compaction, and expect only the first prompt.
- Pass an explicit continuation prompt through the threshold and overflow reconciliation tests and expect that value.
- In the failure test, pass a distinct success prompt and assert that only `RECOVERY_PROMPT` is sent.

**Step 4: Run the focused suite and capture RED**

Run `npm test -- --run test/smart-compaction.test.ts`.

Expected: failures showing that the old empty schema, flag registration, default/configured prompt resolution, and parameter-ignoring execution do not satisfy the new contract.

## Task 2: Implement the minimal production change

**Files:**

- Modify: `extensions/smart-compaction.ts`

**Step 1: Remove obsolete configuration**

Delete the flag/environment/default exports, `nonBlankString`, `resolveContinuationPrompt`, the controller's environment dependency, and `pi.registerFlag(...)`. Change `activateSmartCompaction` to accept only `pi`.

**Step 2: Define and register the new parameter**

Add:

```ts
interface SmartCompactionParams {
  continuationPrompt: string;
}
```

Register a closed TypeBox object with required `continuationPrompt`, `minLength: 1`, `pattern: "\\S"`, and a precise LLM-facing description.

Update the tool description and guidelines so the LLM knows why and when to call the tool, how the prompt is used, what information it should preserve, and that it must stop after the call.

**Step 3: Store the prompt on the accepted request**

Extend `ActiveRequest` with `continuationPrompt`. Change `execute(ctx, continuationPrompt)` to trim and store it only when creating a new request. Existing scheduled/compacting branches must return without mutating the active request.

Change tool execution to call `controller.execute(ctx, params.continuationPrompt)`.

**Step 4: Deliver the request-owned prompt**

On successful completion, invalidate the active request and send `request.continuationPrompt` with `{ deliverAs: "followUp" }`. Keep `failRequest` unchanged apart from any required typing; it must send `RECOVERY_PROMPT`.

**Step 5: Run focused GREEN checks**

Run `npm test -- --run test/smart-compaction.test.ts`, then `npm run check`.

Expected: all smart-compaction tests, TypeScript compilation, and the full unit suite pass.

## Task 3: Update public documentation and package smoke verification

**Files:**

- Modify: `README.md`
- Modify: `package.json`
- Modify if regenerated: `package-lock.json`

**Step 1: Replace process-level configuration docs**

Remove the flag/environment/default precedence section. Document `continuationPrompt` as required and include a realistic tool-call example. Explain that successful compaction sends this exact trimmed value, while failed compaction sends the extension's recovery instruction.

**Step 2: Remove the obsolete smoke-test flag**

Change the real Pi load portion of `verify` to `pi -e ./extensions/smart-compaction.ts --list-models`. Update README development text to match.

**Step 3: Check obsolete names are gone**

Run `rg -n 'smart-compaction-continuation-prompt|PI_SMART_COMPACTION_CONTINUATION_PROMPT|DEFAULT_CONTINUATION_PROMPT|resolveContinuationPrompt' README.md package.json extensions test`.

Expected: no matches.

## Task 4: Verify and review the complete change

**Files:**

- Review: all changed files

**Step 1: Run full package verification**

Run `npm run verify`.

Expected: typecheck passes, all tests pass, npm pack dry-run succeeds, and real Pi extension loading exits successfully.

**Step 2: Inspect quality and requirements**

Run `git diff --check`, `git diff --stat`, and `git diff`. Review every acceptance criterion from the design. Pay particular attention to first-call-wins semantics, success/failure prompt separation, automatic compaction races, the required nonblank schema, and removal of obsolete public configuration.

**Step 3: Commit**

After fresh verification, stage the changed source, tests, README, package manifest, and lockfile if changed. Commit as `feat: accept continuation prompt from smart-compaction`.

## Task 5: Integrate and publish

**Files:**

- Verify: merged `master`

**Step 1: Merge the feature branch locally**

Use the repository's normal non-destructive fast-forward or merge workflow. Preserve the design and implementation-plan commits.

**Step 2: Verify the integrated branch**

Run `npm run verify` and `git status --short --branch` on `master`.

Expected: verification succeeds and the worktree is clean.

**Step 3: Push and confirm**

Push `master`, query `gh api repos/TarasSpashchenko/Celaeno/commits/master --jq .sha`, and compare it with `git rev-parse HEAD`.

Expected: the remote and local commit SHAs match.
