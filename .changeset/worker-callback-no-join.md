---
'@swirls/looms': patch
---

A worker's callback is answered as soon as its events are committed, even while the run's wake is running local effects.

A `started`, `heartbeat`, `complete` or `failed` callback used to join the run's running wake, and so waited until every local effect that wake had in flight settled. A worker attempt scheduled beside a slow local effect in the same step (a remote node beside a shell step run in the run's own object) could not start until that local effect finished: the queued message waited in the consumer's `started` callback, and the attempt's queue wait grew to the local effect's length.

Now a callback that finds a wake running asks it to plan again, which picks up the callback's events, and answers at once. With no wake running, the callback drives one as before.
