---
'@swirls/looms': minor
---

`decodeEvent(catalogs, event)` decodes an envelope read from a log, a pull or a stream into the typed event its catalog declares: the payload is decoded by its catalog entry's schema, and the result says when the type is `unknown` to the catalogs or the payload `invalid`. `eventDecoder(catalogs)` returns a decoder that remembers each envelope's decoding, for folds that see the same events again. Reducers and views then switch on `event.type` and read typed payloads, with no digging in JSON and no assertion of their own. `decodeEventInput(catalogs, { type, payload })` does the same for an event with no envelope of its own, such as the one `runtime.wait.satisfied` carries, and `EventInputsOfCatalog` is its typed union.

A steer can be taken back before the agent's model reads it. `steer` takes a `messageId`, and the steer's line in the conversation carries it. `withdrawSteer({ messageId })` removes a steer no model call has been asked to read yet and records `agent.steer.withdrawn`; once a call was asked to read it, or for an id the agent never had, it records `agent.steer.withdraw_refused` with the reason. `agent.steer.sent` names the steers each model call was asked to read, so a host can show a message as waiting until then. To edit a waiting message, withdraw it and steer again. An interrupting steer is sent at once.

An adapter that passes messages into a model call already running, such as an agent CLI, names the steers it delivered in `AgentTurnResult.deliveredMessageIds`. `agent.turn.settled` carries them, and the agent takes no further turn for a steer the model already read.

A tool result that comes in after an interruption or a stop closed its call is no longer read. It used to be added after the agent's last reply and wake the agent, whose next model call then failed on a conversation that does not end with a user message. A command in a sandbox that runs to the end after the agent was interrupted no longer stalls the agent.
