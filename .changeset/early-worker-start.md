---
'@swirls/looms': patch
---

A worker that takes a task before the host has heard that its send went through is no longer turned
away. The host answered `stale` to a `started` that arrived while the send was still being answered,
so the worker dropped the message and the attempt waited out its whole schedule-to-start timeout
before it was sent again. `started` and `heartbeat` are now accepted from that moment. What the
worker or a cancel recorded in the meantime also stands: the outcome of the send, whether it went
through or failed, no longer puts a started, settled or canceled attempt back to waiting.
