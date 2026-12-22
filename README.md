# pi-smart-compaction

`pi-smart-compaction` adds an LLM-callable `smart-compaction` tool to the
[Pi coding agent](https://pi.dev). It lets the model choose a stable checkpoint
for context compaction during long tasks, then automatically resumes the task
after Pi finishes compacting.

Using Claude Code instead of Pi? This repository also holds a
[Claude Code plugin](claude-code/README.md) with the same purpose. The rest of
this page is about the Pi extension.

## How it works

1. The LLM finishes a coherent step, persists important results, and calls
   `smart-compaction` with the exact prompt that should resume the task.
2. The tool schedules compaction and ends the current turn.
3. At `turn_end`, once Pi has no pending steering or follow-up messages, the
   extension calls Pi's native `ctx.compact()` API. If messages are pending, the
   request stays scheduled for a later `turn_end`.
4. After successful compaction, the extension sends the trimmed
   `continuationPrompt` as a follow-up user message so it starts the next agent
   turn safely.

The extension checks Pi's queued steering and follow-up messages again before
every continuation attempt. Newer queued input takes precedence, so the stored
continuation or recovery prompt is skipped instead of competing with it.

New input does not cancel a request that is still `scheduled`; that request
continues to defer until a later `turn_end` has no pending messages. Once native
compaction is `compacting` or a continuation is `delivering`, newer interactive,
RPC, or unrelated extension input supersedes the request, cancels any retry, and
emits the continuation-skipped notification. The extension input emitted during
this controller's own synchronous continuation delivery is exempt only once
when it matches the active delivery request and dispatched prompt, so it cannot
cancel itself while unrelated extension input still supersedes the request.

If Pi rejects continuation dispatch synchronously, the extension retains the
request and retries after 250 ms and 1,000 ms (three total attempts). Pi's
extension API does not expose later asynchronous delivery failures, so those
cannot be detected or retried by this package.

The extension does not implement its own summarizer and does not disable Pi's
automatic threshold or overflow compaction. Native automatic compaction remains
an emergency fallback. If threshold or overflow compaction finishes while a
smart-compaction request is active, the extension treats that native compaction
as the request's success, sends one continuation, and ignores the obsolete
manual callback. Manual `session_compact` events remain owned by the original
`ctx.compact()` completion callback.

## Install

Test the package directly from its checkout:

```sh
pi -e .
```

Install it as a local Pi package:

```sh
pi install /absolute/path/to/pi-smart-compaction
```

Project-local Pi extensions load only after the project has been trusted.

## Provide the continuation prompt

Every `smart-compaction` call requires one argument:

```json
{
  "continuationPrompt": "Continue implementing the import pipeline. The parser and unit tests are complete; next add malformed-record integration coverage, preserve the existing API, run npm test, and continue autonomously."
}
```

`continuationPrompt` must be a nonblank string. Surrounding whitespace is
trimmed, and the first accepted call's value is stored with the active request.
If a duplicate call arrives while compaction is scheduled or running, it cannot
replace that prompt.

Write the prompt as a self-contained instruction for the post-compaction turn.
Include the current objective, the checkpoint already reached, the next concrete
action, and any important constraints. There is no CLI flag, environment
variable, or built-in success prompt.

## When the LLM should use the tool

Use `smart-compaction` at every completed milestone of a long task, rather than
saving it for the point where context is nearly full. A milestone is finished
work whose details are no longer needed: the step is complete, its results are
persisted, and the next action is clear. Compacting there discards the stale
tool output, file contents, and abandoned approaches that the rest of the task
does not need.

Do not use it at task start, in the middle of an edit or unresolved operation,
while waiting for critical results, or twice for the same milestone.

The LLM must call `smart-compaction` alone in its final tool batch and must not
start more work afterward. Pi's batch-level termination signal cannot enforce
that the tool was the only call in a mixed batch, so this is an LLM-facing usage
constraint rather than a host-enforced invariant.

If native compaction fails, the extension does not send `continuationPrompt`.
It reports the error and starts a truthful recovery turn that continues without
assuming compaction succeeded.

Requests exist only in memory. They are cancelled when Pi commits a session
replacement or reload, shuts down the extension runtime, starts a new runtime,
or commits same-session tree navigation. Cancellable preflight events such as a
before-switch, before-fork, or before-tree event do not discard a request.

## Development

```sh
npm install
npm run check
```

`npm run check` is the fast contributor loop for type-checking and unit tests.
Before handing off a change, run `npm run verify`; it repeats the fast checks,
validates and tests the Claude Code plugin, validates the npm package with a dry
run, and runs the deterministic no-LLM Pi load smoke. It needs both the `claude`
and `pi` commands.

The extension source is TypeScript and is loaded directly by Pi; no build step
is required.
