# Tool-Provided Continuation Prompt Design

## Purpose

`smart-compaction` currently chooses the prompt that resumes work from a CLI flag, an environment variable, or a built-in default. That configuration is detached from the task state known to the LLM at the moment it selects a safe compaction checkpoint.

Change the tool contract so every call supplies the exact prompt that should start the post-compaction turn. This lets the LLM preserve the current goal, completed checkpoint, next action, and important constraints in a task-specific continuation prompt.

## Tool Contract

The `smart-compaction` tool accepts one required parameter:

```ts
{
  continuationPrompt: string;
}
```

The generated TypeBox schema must:

- require `continuationPrompt`;
- require at least one character;
- reject whitespace-only strings;
- reject unknown properties; and
- describe the value as the exact instruction sent in a new turn after successful compaction.

The controller trims surrounding whitespace before persisting the prompt. The tool description and prompt guidance direct the LLM to include enough durable context to resume autonomously: the current objective, the checkpoint reached, the next concrete action, and any constraints that remain important.

## State and Data Flow

`ActiveRequest` owns the accepted continuation prompt alongside its phase and session identifier:

```ts
interface ActiveRequest {
  phase: "scheduled" | "compacting";
  sessionId: string;
  continuationPrompt: string;
}
```

The first accepted tool call creates the active request and stores the trimmed prompt. If the LLM calls the tool again while that request is scheduled or compacting, the existing idempotent result is returned and the original prompt remains authoritative. A duplicate call must not replace it.

At `turn_end`, the controller invokes Pi's native `ctx.compact()` exactly as before. After a successful callback, or after a threshold/overflow `session_compact` event wins the race, the controller sends the prompt stored on that exact active request with `deliverAs: "followUp"`. Stale callbacks and callbacks from another session remain ignored.

## Failure Behavior

An unsuccessful compaction must not send the requested success prompt because the context was not compacted. The extension continues to send the fixed, truthful `RECOVERY_PROMPT`:

> Smart compaction did not complete. Continue the current task autonomously without assuming the context was compacted. Retry smart-compaction later at a safe checkpoint if appropriate.

The request is cleared after either success or failure so a later tool call can schedule a new attempt with a new prompt.

## Removed Configuration

The continuation prompt is no longer configurable outside the tool call. Remove:

- the `--smart-compaction-continuation-prompt` flag;
- `PI_SMART_COMPACTION_CONTINUATION_PROMPT`;
- the built-in success prompt;
- exported flag/environment/default constants;
- prompt-resolution helpers; and
- the environment argument to `activateSmartCompaction`.

The package verification smoke command must load the extension without the removed CLI flag. The README must replace configuration precedence documentation with the required tool parameter and a representative task-specific example.

## Scope Boundaries

This feature does not add a token threshold preflight or suppress Pi's `Nothing to compact` error. Pi remains the authority on whether native compaction can run. It also does not change deferred execution, session lifecycle invalidation, pending-message handling, UI notifications, or automatic threshold/overflow reconciliation.

## Test Strategy and Acceptance Criteria

Implementation follows test-driven development. Tests must first demonstrate failure against the old contract, then verify that:

1. the registered schema contains one required, nonblank `continuationPrompt` and no continuation flag is registered;
2. a successful native compaction sends the trimmed prompt from the tool call as a follow-up;
3. the first accepted prompt survives duplicate calls while scheduled and compacting;
4. threshold and overflow race completion send the prompt stored on the active request;
5. failed compaction sends `RECOVERY_PROMPT`, never the success prompt;
6. all existing scheduling, pending-message, lifecycle, session, callback-idempotency, and notification guarantees still pass;
7. documentation and the real Pi load smoke command reflect the new interface; and
8. type checking, unit tests, package dry-run, and real Pi extension loading all pass.
