---
'@swirls/looms': minor
---

Add event-sourced dynamic roster reconfiguration (`reconfigure` signal and `swarm.reconfigured` event) to `@looms/swarm`, storing active member routing, instructions, poll cadence, and revision in `SwarmState` for replay-deterministic updates without resetting the board or interrupting in-flight activations.
