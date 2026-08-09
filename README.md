# pi-smart-compaction

`pi-smart-compaction` adds an LLM-callable `smart-compaction` tool to the
[Pi coding agent](https://pi.dev). It lets the model choose a stable checkpoint
for context compaction during long tasks, then automatically resumes the task
after Pi finishes compacting.

## How it works

1. The LLM finishes a coherent step, persists important results, and calls
   `smart-compaction`.
2. The tool schedules compaction and ends the current turn.
3. At `turn_end`, once Pi has no pending steering or follow-up messages, the
   extension calls Pi's native `ctx.compact()` API. If messages are pending, the
   request stays scheduled for a later `turn_end`.
4. After successful compaction, the extension sends a continuation user message,
   queued as a follow-up so it starts the next agent turn safely.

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

## Configure the continuation prompt

The prompt is resolved in this order:

1. `--smart-compaction-continuation-prompt`
2. `PI_SMART_COMPACTION_CONTINUATION_PROMPT`
3. the built-in default

CLI example:

```sh
pi --smart-compaction-continuation-prompt \
  "Compaction finished. Resume from the recorded next action and continue autonomously."
```

Environment example:

```sh
export PI_SMART_COMPACTION_CONTINUATION_PROMPT="Compaction finished. Continue autonomously."
pi
```

The built-in default is:

```text
The compaction has been completed. Please continue. Work completely autonomously. Use subagents and workflows wherever it makes sense.
```

Empty or whitespace-only flag and environment values are ignored.

## When the LLM should use the tool

Use `smart-compaction` during a long task after completing a coherent step,
saving important artifacts or results, and leaving a clear next action. Do not
use it at task start, in the middle of an edit or unresolved operation, while
waiting for critical results, or repeatedly.

The LLM must call `smart-compaction` alone in its final tool batch and must not
start more work afterward. Pi's batch-level termination signal cannot enforce
that the tool was the only call in a mixed batch, so this is an LLM-facing usage
constraint rather than a host-enforced invariant.

If native compaction fails, the extension reports the error and starts a
truthful recovery turn that continues without assuming compaction succeeded.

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
validates the npm package with a dry run, and runs the deterministic no-LLM Pi
load smoke with the continuation flag registered.

The extension source is TypeScript and is loaded directly by Pi; no build step
is required.
