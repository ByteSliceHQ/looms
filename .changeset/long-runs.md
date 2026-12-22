---
'@swirls/looms': minor
---

A long run no longer runs its process out of memory. Building a projection (`project`,
`GET /runs/:runId/projections/:name`) and opening a live event stream read the run's log 64 events
at a time instead of all at once. `loadSubscriptionOpening` now returns `fromSeq` in place of
`events`, and `openSubscription` only greets the subscriber: send the retained events after it with
`pushSubscriptionEvents`.
