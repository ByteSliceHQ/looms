---
'@swirls/looms': minor
---

Every effect attempt has a span of its own in its run's trace, and every transport carries it to the code that runs the attempt.

- The attempt's span is a child of the run's span (the parent the run's `traceparent` names). Its id is derived from the trace, run, effect and attempt, so a redelivered attempt keeps it and a retry gets a new one.
- `EffectWorkerTask` and the Cloudflare Queue message (and so any transport that sends it, such as a JetStream stream) carry the run's `trace`, the attempt's `spanId` and the effect's invoke `tag`.
- Effect handlers, local and on the queue consumer, get `ctx.attempt`: `runId`, `effectId`, `attempt`, `type`, `tag`, and `span` with `traceId`, `spanId`, `parentSpanId`, `sampled`, the handler `context` and the `run` context. `span` is null when the run has no trace context.
- New in `@swirls/looms` core: `effectAttempt`, `effectAttemptSpan`, `attemptSpanId`, `childTraceContext`, `traceIdOf`, `parentSpanIdOf`, `isSpanId`, `effectAttemptAttributes` (span attributes `looms.run_id`, `looms.effect_id`, `looms.attempt`, `looms.effect_type`, `looms.effect_tag`) and `effectTag`. W3C strings only; Looms still exports no spans.

Breaking: `ctx.trace` in an effect handler is now the attempt's context, whose parent is the attempt's span, not the run's context; the run's is `ctx.attempt.span.run`. A run an effect launches inherits the launching attempt's context, so it nests under that attempt instead of beside it. A host that wants the attempt span in its trace records it with `ctx.attempt.span.spanId`; otherwise the handler's spans name a parent that is never exported. Code that builds an `EffectContext` by hand must add `attempt`.
