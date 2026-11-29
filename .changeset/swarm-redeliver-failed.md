---
'@swirls/looms': minor
---

A swarm member whose run failed is woken again for the same board activity.

- Before, a member run that failed, such as one that reached its agent's `maxTurns`, used up the board activity it was woken for. The member stayed idle until something new reached the board for it, however much it had left to do.
- Now those events go back to the front of the member's inbox and wake it again, after its `restMs` when it has one. The new run's prompt says its last run ended early and why, and that what it already wrote and did still stands.
- New `retries` on a swarm member: how many times in a row this happens for the same activity. It defaults to `DEFAULT_ACTIVATION_RETRIES` (2), and `0` never wakes the member again. After that many, the activity is dropped and counted, and the member waits for something new.
- A cancelled member run is not delivered again, and neither is one that fails after its swarm was stopped.

**Breaking:** `SwarmMemberState` has the new required `delivered` and `failures` fields. A member that used to stay idle after a failed run now runs up to `retries` more times.
