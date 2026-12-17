---
'@swirls/looms': minor
---

A queued effect attempt says when it was sent, so a consumer can measure how long it waited.

- `QueueEffectMessage` has an optional `sentAt`, in epoch milliseconds, which `cloudflareQueueWorker` sets from the Effect clock when it builds the message. Any transport that sends this message, such as a JetStream stream, carries it.
- A queue consumer's `QueueTask` has the same `sentAt`. Its gap to the handler's start is the attempt's time in the queue.
- Messages from an older host have no `sentAt`, and the consumer reads them as before.

A run's record says when it started: `RunState.startIdentity.startedAt` is the `ts` of its `runtime.run.started` event, in epoch milliseconds. With `startIdentity.trace`, a host can record the run's own span when it ends. A snapshot written before this reads it as null. Code that builds a `RunStartIdentity` by hand must add `startedAt`.
