---
'@swirls/looms': minor
---

Rename the agent session primitive to inbox. An inbox is a durable queue in front of an agent: it admits one message at a time and runs each in a fresh agent thread with no memory of earlier turns, so "session" suggested a continuity it does not have. A conversational agent is still the way to keep one thread across messages.

**Breaking:** these names change, with no aliases:

- `defineAgentSession` → `defineInbox`, `AgentSessionDefinition` → `InboxDefinition`.
- `createAgentSessionThread` → `createInboxThread`, and the module `agent-session.ts` → `inbox.ts`.
- `sendAgentSessionMessage` → `sendInboxMessage`, `agentSessionMessageEvents` → `inboxMessageEvents`, `AgentSessionMessageOptions` → `InboxMessageOptions`.
- `agentSessionSnapshot` → `inboxSnapshot`.
- Types: `AgentSessionState` → `InboxState`, `AgentSessionMessage` → `InboxMessage`, `AgentSessionActiveTurn` → `InboxActiveTurn`, `AgentSessionClosure` → `InboxClosure`, `AgentSessionTurnStatus` → `InboxTurnStatus`, `AgentSessionSnapshot` → `InboxSnapshot`.
- Schemas: `AgentSessionDeliverySchema` → `InboxDeliverySchema`, and `AgentSession{MessageSubmitted,SteerDelivered,TurnStarted,TurnClosed,CancelRequested}PayloadSchema` → `Inbox…PayloadSchema`.
- The thread and definition kind `'agent-session'` → `'inbox'`.
- Events `agent.session.message.submitted`, `agent.session.steer.delivered`, `agent.session.turn.started`, `agent.session.turn.closed` and `agent.session.cancel.requested` → `agent.inbox.*`.
- Wait tags `agent-session-turn`, `agent-session-mailbox` and `agent-session-idle` → `inbox-turn`, `inbox-mailbox` and `inbox-idle`; the message idempotency key prefix `agent-session-message:` → `inbox-message:`.

`submitAgentMessage` and `cancelAgentTurn` keep their names. Runs stored under the old kind and event types are not read as inboxes.
