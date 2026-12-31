---
'@swirls/looms': patch
---

A conversation whose turns are stopped, or restarted and then stopped, no longer ends for good.

A turn that was stopped and the turn after it run as the same effect, so each stop used up one of the
three attempts a turn is allowed when its process keeps being lost. Once they were used up, the next
message failed the thread with `attempt 3 was lost before it finished, and no attempts remain`.

- Attempts are now counted from when a thread last asked for the effect, or from when a signal last
  interrupted it. This covers `stopAgentTurn()`, interrupting steers, and any module with
  `interruptsOnSignal`, and it applies to an effect's `maxAttempts` as well.
- Attempts lost with their process still count, a deployment's included, so an effect that takes its
  process down every time still fails.
- A run saved by an earlier version loads as before, and one stopped with its attempts used up answers
  its next message. A run that has already failed stays failed.
