---
'@swirls/looms': minor
---

Validate persisted snapshot thread states against each thread's declared `shape` schema on cold load, adding `StaleSnapshotError` and a configurable `onStaleSnapshot` policy (`'replay'` by default to log a warning, discard the stale snapshot, and rebuild from the event log, or `'fail'` to raise `StaleSnapshotError` immediately; trimmed logs that cannot replay also fail with `StaleSnapshotError`). Attach `shape` schemas to the built-in `swarm`, `schedule`, `agent`, and `inbox` threads.
