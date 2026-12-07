---
'@swirls/looms': patch
---

The reply a stopped turn owes is emitted once.

- Before, when `agent.turn.stopped` reached an agent that had messages waiting for an answer, the agent queued an `agent.reply` with `status: 'stopped'` for them and never took it off its queue after it was emitted. Every later event for the agent emitted that reply again, and each reply was itself such an event, so the run's log filled with copies of it, the run never came to rest and the agent never answered another message. A stop with no message waiting was not affected.
- Now the stopped reply leaves the queue when it lands, the way a tool result does, so the run rests and the next message is answered.
- A host that stopped turns in a careful order to avoid this (replying to the waiting messages itself before sending `agent.turn.stopped`) can send `stopAgentTurn()` alone.
