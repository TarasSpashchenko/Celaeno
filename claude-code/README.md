# Smart Compaction for Claude Code

This plugin gives Claude a tool for compacting its own context. During a long
task, Claude calls the tool at a completed milestone, Claude Code compacts the
conversation, and the task resumes by itself.

Compacting at a milestone drops stale tool output, file contents and dead ends
while the next step is clear, instead of waiting until the context is full.

## Install

Requires Claude Code 2.1.356 or later. At the prompt of a terminal session:

```text
/plugin install smart-compaction --marketplace TarasSpashchenko/Celaeno
```

Or from a shell:

```sh
claude plugin install smart-compaction --marketplace TarasSpashchenko/Celaeno
```

There is nothing to configure. Claude decides when to call the tool, and you can
also ask for it: "use smart compaction between milestones".

## How it works

1. Claude finishes a step, saves its results, and calls
   `mcp__smart-compaction__compact` with a `continuationPrompt`: a self-contained
   instruction for the next turn.
2. The tool ends the turn, and Claude Code runs its normal compaction.
3. The plugin sends `continuationPrompt` as the next message, and Claude goes on.

If compaction fails or is blocked, Claude is told so and continues without
assuming that the context was compacted. The reason stays in the transcript.

## You stay in control

| What you do | What happens |
|---|---|
| Send a message before Claude calls the tool | Claude reads it first and does not compact yet |
| Send a message during compaction | Claude answers it, and the task does not resume by itself |
| Press Esc during compaction | Nothing resumes |
| Run `/clear` or `/resume` during compaction | Nothing resumes in the other session |
| Queue a message with `ctrl+x enter` | It runs in its own turn, and then the task resumes, unless you send another message or press Esc first |

After you cancel a resume, tell Claude to continue when you are ready.

The continuation is shown to Claude as a message from this plugin, not from you,
because Claude wrote it.

## Permissions

The tool only compacts the conversation, so the plugin approves its calls where
Claude Code would ask by default. Anything set on purpose comes first: your permission
rules, a `PreToolUse` hook, another plugin, or your organization. To be asked each
time, add `mcp__smart-compaction__compact` to `permissions.ask` in your settings, or
to `permissions.deny` to block it. In plan mode Claude Code does not let the plugin
approve the call.

Subagents do not get the tool.

## Limits

- Each compaction sends the conversation to the model to be summarized, which uses
  tokens.
- Requests live in memory. Restarting Claude Code or reloading plugins drops them.
- In sessions without a terminal, such as the Agent SDK, a message sent during
  compaction is answered first, and the task may still resume after it. The VS Code
  extension and the desktop app are untested and probably behave the same way.
- An organization can turn off plugins like this one.

## Development

```sh
claude --plugin-dir ./claude-code      # try it in a session
npm run check:claude                   # validate and test, no model calls
```
