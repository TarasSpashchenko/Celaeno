- source_spec: `_bmad-output/implementation-artifacts/spec-tool-provided-continuation-prompt.md`
  summary: Define how an active smart-compaction request should react when new steering arrives after native compaction has started.
  evidence: The extension checks pending messages only before `ctx.compact()`; a later steering message could make the stored continuation stale, but changing that established lifecycle behavior is outside this prompt-source feature.
- source_spec: `_bmad-output/implementation-artifacts/spec-tool-provided-continuation-prompt.md`
  summary: Make post-compaction continuation delivery resilient to `sendUserMessage` failures.
  evidence: The existing success path invalidates the active request before calling `sendUserMessage`, so a thrown delivery error can leave a successfully compacted task unresumed; this predates the current prompt-source change.
