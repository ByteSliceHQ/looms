---
'@swirls/looms': patch
---

A run on a Durable Object no longer loses its next wake when an alarm fires on the exact millisecond
it was set for. The platform takes an alarm set from inside a handler for that handler's own time as
no change, so the wake never came, or came up to a minute late: a step's retry, a timer or projector
delivery waited for it. The alarm is now always set later than the one that is running.
