# @swirls/looms

## 0.45.1

### Patch Changes

- cbd34a9: A conversation whose turns are stopped, or restarted and then stopped, no longer ends for good.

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

## 0.45.0

### Minor Changes

- 99412d4: Views of a run, live thinking, and one fewer call before a worker's handler.

  - A `view` grant (`issueRunGrant` with `access: 'view'`) lets a subscriber see part of a run without
    reading its log. Say what each view shows with `views` on a `LoomsDurableObject`. It opens over a
    WebSocket, resumes where it left off, and every other read is refused. An `authorize` of your own
    opens one with `authView`.
  - What a model thinks streams as `agent.turn.thinking_delta`, where the adapter reports it, and
    `foldAgentConversation` shows it as `thinking`.
  - A worker can ask for its secrets with its `started` callback (`withSecrets`), and the queue
    consumer does, so an attempt makes one call to the host before it runs instead of two. A worker on
    this version works against an older host, which it asks for the secrets separately.

## 0.44.1

### Patch Changes

- b838750: A queue send that never answers no longer holds up its run.

  `cloudflareQueueWorker` waited for a send with no limit, so one that Cloudflare never answered left the
  run standing until the platform ended the alarm, after 15 minutes. A send is now given 15 seconds, and
  the same attempt is then sent again. Set `sendTimeoutMs` to change it.

## 0.44.0

### Minor Changes

- b1c37a6: Runs survive an outage of what they depend on.

  - A send the effect transport refuses costs the effect none of its attempts. The same attempt is sent
    again with backoff for about an hour, for acknowledged transports such as Cloudflare Queues too.
    Before, three refused sends a second or two apart failed the run. Reject a dispatch with
    `EffectDispatchRefused` for a task the transport can never take, which fails the effect at once.
  - Projectors are tried until they succeed, up to five minutes apart. Before, a run's projector gave
    up for good after eight failures, about two minutes. Runs given up on by an earlier version are
    delivered the next time their object wakes. Set `maxAttempts` to keep a limit.
  - `LoomsDurableObject` takes a `projectorObserver`, told of each projector failure.
  - A queue consumer keeps reporting a finished attempt for ten minutes, not half a second, so work that
    is done is not run again after a short outage. It also waits up to 30 seconds for an attempt's
    secrets, where one failed request used to fail the effect.
  - `createQueuePullConsumer` takes `share: { key, max }`, which keeps one tenant from holding every
    slot of a queue that many share.

## 0.43.6

### Patch Changes

- 4e6b904: A run that is canceled or finishes no longer calls its finished children over and over. A snapshot
  saved by 0.43.2 or earlier could still list a child that had settled before its launch was recorded.
  Closing the run then asked that child to stop, the child reported back, and the report made the run
  ask again, until the host refused the calls ("Subrequest depth limit exceeded" on Cloudflare) and
  the wake failed. A run that waits for its children to close never finished canceling. Such children
  are now dropped when the snapshot is loaded, and a wake asks each child to stop at most once.

## 0.43.5

### Patch Changes

- d0f67e2: A run on a Durable Object no longer loses its next wake when an alarm fires on the exact millisecond
  it was set for. The platform takes an alarm set from inside a handler for that handler's own time as
  no change, so the wake never came, or came up to a minute late: a step's retry, a timer or projector
  delivery waited for it. The alarm is now always set later than the one that is running.

## 0.43.4

### Patch Changes

- e08de0c: A worker that takes a task before the host has heard that its send went through is no longer turned
  away. The host answered `stale` to a `started` that arrived while the send was still being answered,
  so the worker dropped the message and the attempt waited out its whole schedule-to-start timeout
  before it was sent again. `started` and `heartbeat` are now accepted from that moment. What the
  worker or a cancel recorded in the meantime also stands: the outcome of the send, whether it went
  through or failed, no longer puts a started, settled or canceled attempt back to waiting.

## 0.43.3

### Patch Changes

- de57b91: Canceling a run now also cancels a run it was in the middle of launching. The cancel aborted the
  launching effect while the target was still accepting the launch, so the child started and the
  parent had no record of it: nothing closed the child, and canceling the parent again did not reach
  it. An attempt that is aborted or times out now waits up to ten seconds for the targets of the
  launches it sent, and records them.
- 89656c7: A run no longer waits forever for a child run that finished very quickly. A launch and the wait for
  its child reach the log together, once every launch of the step has been answered, so a quick child
  could settle before the wait existed and nothing looked back at it. The run now keeps such a
  settlement and satisfies the wait with it as soon as the wait is registered. A child that settled
  before its launch was recorded is also no longer counted as running, which could hold up canceling
  a run that waits for its children to close.

## 0.43.2

### Patch Changes

- ee842be: A Durable Object recovers when the platform has lost its alarm. Storage can still report an alarm
  the platform no longer holds, and an alarm already set for the right time was left alone, so nothing
  fired, projectors were not delivered to, and a finished run could read as running for good. An alarm
  that is past due is now set again the next time the object is called or its run is written to.

## 0.43.1

### Patch Changes

- 5ed4902: A Durable Object delivers its projectors while an alarm is still running a wake. A Durable Object
  runs one alarm at a time, and delivery waited for the next one, so nothing committed during a long
  in-process effect, such as an agent's model call, reached a projector until the effect was over.
  An effect that waited on what a projector passes on never finished. Many deliveries asked for while
  a projector is busy are now one delivery after it.

## 0.43.0

### Minor Changes

- f9591df: Compaction no longer loses what an agent was asked to do. A model asked for a summary sometimes
  carried on with the work instead, and its stray tool call was kept as the summary. The summary is
  now asked for after the transcript, between `<summary>` tags, and an answer without one is asked for
  once more. If that fails too, the user's messages and any earlier summary are kept as they were. An
  earlier summary is no longer cut to 2,000 characters when the next one is made. A user message with
  `report: true`, such as another agent's findings, does not take the place of the latest request.
- f9591df: A long run no longer runs its process out of memory. Building a projection (`project`,
  `GET /runs/:runId/projections/:name`) and opening a live event stream read the run's log 64 events
  at a time instead of all at once. `loadSubscriptionOpening` now returns `fromSeq` in place of
  `events`, and `openSubscription` only greets the subscriber: send the retained events after it with
  `pushSubscriptionEvents`.

## 0.42.0

### Minor Changes

- fe4bf3c: `boundedThinking(llm, { maxChars })` stops a model that thinks in circles. A call that has thought
  that long without starting to reply is ended, and the model is given its thinking back and asked to
  answer from what it had already settled. `LlmCompleteArgs` has two new optional fields for it:
  `onThinkingDelta`, which hears the thinking as it streams, and `thinking: 'off'`, which asks for a
  reply without thinking first. `vercelLlm` supports both.
- 825ada0: A model's thinking is kept with its reply and sent back on the next call. `Message` has an optional
  `reasoning` list, each part with its `text` and the `metadata` its provider sent beside it (a
  signature, for one). `vercelLlm` fills it in and `toModelMessages` replays it. A custom adapter does
  the same with `toLoomsReasoning(step.reasoning)`. Before this, a model that thinks between tool
  calls was never shown its own earlier thinking, so it worked the same things out again each turn.

## 0.41.0

### Minor Changes

- 138ebce: `decodeEvent(catalogs, event)` decodes an envelope read from a log, a pull or a stream into the typed event its catalog declares: the payload is decoded by its catalog entry's schema, and the result says when the type is `unknown` to the catalogs or the payload `invalid`. `eventDecoder(catalogs)` returns a decoder that remembers each envelope's decoding, for folds that see the same events again. Reducers and views then switch on `event.type` and read typed payloads, with no digging in JSON and no assertion of their own. `decodeEventInput(catalogs, { type, payload })` does the same for an event with no envelope of its own, such as the one `runtime.wait.satisfied` carries, and `EventInputsOfCatalog` is its typed union.

  A steer can be taken back before the agent's model reads it. `steer` takes a `messageId`, and the steer's line in the conversation carries it. `withdrawSteer({ messageId })` removes a steer no model call has been asked to read yet and records `agent.steer.withdrawn`; once a call was asked to read it, or for an id the agent never had, it records `agent.steer.withdraw_refused` with the reason. `agent.steer.sent` names the steers each model call was asked to read, so a host can show a message as waiting until then. To edit a waiting message, withdraw it and steer again. An interrupting steer is sent at once.

  An adapter that passes messages into a model call already running, such as an agent CLI, names the steers it delivered in `AgentTurnResult.deliveredMessageIds`. `agent.turn.settled` carries them, and the agent takes no further turn for a steer the model already read.

  A tool result that comes in after an interruption or a stop closed its call is no longer read. It used to be added after the agent's last reply and wake the agent, whose next model call then failed on a conversation that does not end with a user message. A command in a sandbox that runs to the end after the agent was interrupted no longer stalls the agent.

- 50351f1: `vercelLlm` sends an agent's `settings` to the model and reports the usage the provider gave.

  - `settings: { temperature, maxTokens }` used to be dropped, so every call ran on the provider's defaults. Both now reach the model on streamed and non-streamed calls, `maxTokens` as the AI SDK's `maxOutputTokens`.
  - A streamed call used to report no input tokens and the length of its text as output. It now reports the provider's token counts, so `agent.turn.usage` and the `tokenUsage` projection are right, and `compactAt` takes effect for streamed calls.
  - Usage also has `cacheRead`, `cacheWrite` and `reasoning` where the provider reports them, and `model`, the model that served the call.
  - A call whose provider reports no token counts has no `usage` and records no `agent.turn.usage`, where its output used to be counted from the length of its text.

  Check the `maxTokens` of your agents before you upgrade, since it now takes effect. A low value can cut replies off. A reply cut off before it calls a tool continues for up to two more turns, and the third cut-off reply in a row fails the exchange. Agents that stream and set `compactAt` will start to compact.

## 0.40.3

### Patch Changes

- 7822f6b: A step's waits are registered before its worker attempts are dispatched.

  Since 0.40.1 a worker's callbacks no longer wait for the run's running wake. A step that invokes a worker effect and waits for the event its worker signals (`[invoke(remote), wait(...)]`) used to have its wait registered before the worker's `started` callback was answered. A fast worker could now signal before the wait existed, and the run waited forever.

  Now, before a wake dispatches worker attempts, it registers every `runtime.wait` that leads its (thread, causing event) group, in process and in order. The rest of each group, such as a slow local effect, still runs after the dispatch, so a worker attempt does not wait for it.

## 0.40.2

### Patch Changes

- 850a768: A started run now holds what its start supplied before anything can wake it. A start decided and sealed the run's secrets only after it appended the run, and sealing awaits. On a Durable Object with projectors, the append arms the alarm to fire at once, so the run could wake in that gap. Its first attempt then found nothing held, and a host that minted a credential ahead minted a second one. The start now decides and seals while it plans, and stores the result right after the append, with nothing that awaits in between. `RunSecrets` gains `prepareProvision`, which returns that write.

## 0.40.1

### Patch Changes

- d9df102: A worker's callback is answered as soon as its events are committed, even while the run's wake is running local effects.

  A `started`, `heartbeat`, `complete` or `failed` callback used to join the run's running wake, and so waited until every local effect that wake had in flight settled. A worker attempt scheduled beside a slow local effect in the same step (a remote node beside a shell step run in the run's own object) could not start until that local effect finished: the queued message waited in the consumer's `started` callback, and the attempt's queue wait grew to the local effect's length.

  Now a callback that finds a wake running asks it to plan again, which picks up the callback's events, and answers at once. With no wake running, the callback drives one as before.

## 0.40.0

### Minor Changes

- 5765ead: Every effect attempt has a span of its own in its run's trace, and every transport carries it to the code that runs the attempt.

  - The attempt's span is a child of the run's span (the parent the run's `traceparent` names). Its id is derived from the trace, run, effect and attempt, so a redelivered attempt keeps it and a retry gets a new one.
  - `EffectWorkerTask` and the Cloudflare Queue message (and so any transport that sends it, such as a JetStream stream) carry the run's `trace`, the attempt's `spanId` and the effect's invoke `tag`.
  - Effect handlers, local and on the queue consumer, get `ctx.attempt`: `runId`, `effectId`, `attempt`, `type`, `tag`, and `span` with `traceId`, `spanId`, `parentSpanId`, `sampled`, the handler `context` and the `run` context. `span` is null when the run has no trace context.
  - New in `@swirls/looms` core: `effectAttempt`, `effectAttemptSpan`, `attemptSpanId`, `childTraceContext`, `traceIdOf`, `parentSpanIdOf`, `isSpanId`, `effectAttemptAttributes` (span attributes `looms.run_id`, `looms.effect_id`, `looms.attempt`, `looms.effect_type`, `looms.effect_tag`) and `effectTag`. W3C strings only; Looms still exports no spans.

  Breaking: `ctx.trace` in an effect handler is now the attempt's context, whose parent is the attempt's span, not the run's context; the run's is `ctx.attempt.span.run`. A run an effect launches inherits the launching attempt's context, so it nests under that attempt instead of beside it. A host that wants the attempt span in its trace records it with `ctx.attempt.span.spanId`; otherwise the handler's spans name a parent that is never exported. Code that builds an `EffectContext` by hand must add `attempt`.

- e3c94bb: An agent whose model reply is cut off at the output limit goes on instead of ending its work.

  - Before, a reply that reached the model's output limit with no complete tool call was taken for the agent's final answer: the run completed, or the conversation got an `answered` reply, with half a text or none. Now the agent keeps the text and takes another turn. That call ends with a note that tells the model its reply was cut off, that an unfinished tool call was not run and would be cut off again, and to do less in one reply. The note is not added to the conversation.
  - The reply and the thread's output hold the whole text, from the first cut-off reply to the one that finished it.
  - Three cut-off replies in a row end the exchange with a `failed` reply that says the model reached its output limit. A one-task agent's thread fails. These turns count toward `maxTurns`, and `stopWhen` still ends the exchange where it says to.
  - `AgentTurnResult` has an optional `finishReason`, which `vercelLlm` fills in for streamed and non-streamed calls. `vercelLlm` also leaves out a tool call the limit cut off partway, which used to be requested with its unfinished input. A custom `LlmAdapter` or `runTurn` gets the new behavior by returning `finishReason: 'length'`.
  - Each cut-off reply is recorded as the new durable event `agent.turn.cut_off`, with `turn`, `count` and `continues`.

  An agent that relied on a low output limit to shorten its answers now gets up to two more turns, and fails if none of them finishes. Ask for a short answer in its instructions, or end the exchange with `stopWhen`.

- 9b4778b: A queued effect attempt says when it was sent, so a consumer can measure how long it waited.

  - `QueueEffectMessage` has an optional `sentAt`, in epoch milliseconds, which `cloudflareQueueWorker` sets from the Effect clock when it builds the message. Any transport that sends this message, such as a JetStream stream, carries it.
  - A queue consumer's `QueueTask` has the same `sentAt`. Its gap to the handler's start is the attempt's time in the queue.
  - Messages from an older host have no `sentAt`, and the consumer reads them as before.

  A run's record says when it started: `RunState.startIdentity.startedAt` is the `ts` of its `runtime.run.started` event, in epoch milliseconds. With `startIdentity.trace`, a host can record the run's own span when it ends. A snapshot written before this reads it as null. Code that builds a `RunStartIdentity` by hand must add `startedAt`.

## 0.39.0

### Minor Changes

- 956edf0: Add MessageBoard channel physics (`threads`, `knowledge`, `human_only`, `log` modes) and augmented board primitives to `@looms/swarm`: decoupled explicit `wake` vs. prose `@mentions`, living `knowledge` documents with `slug` upserts and optimistic-concurrency `board_update`, non-waking `board_react` acknowledgments, thread lifecycle locks (`board_set_thread_status`: `open` | `waiting_on_human` | `resolved`), per-thread `peerHops` caps with human auto-reopen/reset, activation prompt channel directory + knowledge index injection, HTTP RPC support in `remoteBoard`/`boardHandler`, and `boardChannelPhysicsConformance`.

## 0.38.0

### Minor Changes

- 4fcab48: Validate persisted snapshot thread states against each thread's declared `shape` schema on cold load, adding `StaleSnapshotError` and a configurable `onStaleSnapshot` policy (`'replay'` by default to log a warning, discard the stale snapshot, and rebuild from the event log, or `'fail'` to raise `StaleSnapshotError` immediately; trimmed logs that cannot replay also fail with `StaleSnapshotError`). Attach `shape` schemas to the built-in `swarm`, `schedule`, `agent`, and `inbox` threads.

## 0.37.0

### Minor Changes

- 6ce230e: Add event-sourced dynamic roster reconfiguration (`reconfigure` signal and `swarm.reconfigured` event) to `@looms/swarm`, storing active member routing, instructions, poll cadence, and revision in `SwarmState` for replay-deterministic updates without resetting the board or interrupting in-flight activations.

## 0.36.0

### Minor Changes

- 2f4058f: Add `'revise'` approval outcome and `'revised'` projection status so approval workflows can steer iterative revision loops in addition to approving or rejecting.

## 0.35.3

### Patch Changes

- 211e5fb: A stopped turn's open tool calls are answered directly after the call, so the agent's next turn reaches the model.

  - Before, when `agent.turn.stopped` reached an agent whose turn waited on a tool (or on a child agent a tool started) and a message had arrived meanwhile (a non-interrupt steer, or a message sent to a conversation), the result that closes the call ("Stopped before the tool returned a result.") was appended after that message. The Anthropic and OpenAI APIs refuse a conversation in which anything sits between a tool call and its result, so every later turn of that agent failed at once with "Model call failed", and the agent never worked again. A stop with no message waiting was not affected.
  - Now the closing result goes directly after its call, ahead of any message that came while the call ran, as a tool result that arrives in time already did. The next turn sees the call, its stopped result, then the waiting message and whatever was sent after the stop.
  - A conversation an earlier release already left in that order stays refused: send it to a new conversation.

## 0.35.2

### Patch Changes

- b17ec23: The reply a stopped turn owes is emitted once.

  - Before, when `agent.turn.stopped` reached an agent that had messages waiting for an answer, the agent queued an `agent.reply` with `status: 'stopped'` for them and never took it off its queue after it was emitted. Every later event for the agent emitted that reply again, and each reply was itself such an event, so the run's log filled with copies of it, the run never came to rest and the agent never answered another message. A stop with no message waiting was not affected.
  - Now the stopped reply leaves the queue when it lands, the way a tool result does, so the run rests and the next message is answered.
  - A host that stopped turns in a careful order to avoid this (replying to the waiting messages itself before sending `agent.turn.stopped`) can send `stopAgentTurn()` alone.

## 0.35.1

### Patch Changes

- 3cc49c6: A workflow node failed by its effect is settled once, by its `workflow.node.finished`, so its failure policy acts on it once.

  - Before, `runtime.effect.failed` marked the node failed in the thread's state at once and queued its `workflow.node.finished` to follow. When a schedule was due at that moment, which is common when other nodes run beside it, the failure policy could read the failure and act before that event landed. The late `workflow.node.finished` then failed the node again over what the policy had done. A host saw, by policy:
    - `skip`: the node skipped, then failed, then skipped a second time; a step after it started while it read as failed, so `ctx.steps` said `failed` where the policy had skipped it.
    - `fallback`: the node skipped, failed and skipped again, and the fallback ran twice; while the node read as failed, its results gave null instead of the fallback's value.
    - `retry`: the late event failed the next attempt while it was running, and the policy started yet another attempt, so an attempt was used up and its result ignored.
  - Now the node reads as running until its `workflow.node.finished` lands, and the policy acts only after it, once.
  - A node whose outcome is decided and whose `workflow.node.finished` is queued can no longer be settled a second time before that event lands. Before, a wait satisfied in that window replaced the queued outcome: for example, a map item that finished after another item had failed its map, under `onItemFailure: 'stop'`, could turn the map's failure into a success holding that one item's output.

## 0.35.0

### Minor Changes

- d8035ea: Workflow failures say what failed as data, a failed map keeps what each item did, a later step can tell a skipped step from a null, and a node can poll inside one run.

  - **Failures as data.** A failed workflow node records a `WorkflowFailure` beside its error text: the node, its attempt, the message, the child it ran when the child's failure failed it (`via` spawn, map or loop, the item or iteration `index`, the child's `threadId` and `runId`, `status`, and the child's own failure as `cause`), and for a map or fan-out its item outcomes. It is on `workflow.node.finished` and `workflow.node.skipped` (a policy skip) as `failure`, and on `runtime.thread.failed`, `runtime.child.settled` and `runtime.run.completed` as `cause`, so a parent's failure holds its children's through runs of their own and nested workflows, and a retried node keeps the failure of its last attempt. `readWorkflowFailure(cause)` reads one; `workflowRunFold` gives it per node and for the run, and the `nodes` projection keeps it. In `@swirls/looms/core`, `fail(error, cause?)` and `ThreadRecord.cause` carry any kind's structured cause, `waitOutcome` returns it, and `withCause` adds one to a payload.
  - **Per-item results on a failed map.** A map or fan-out that fails records how every item ended: totals of completed, failed, cancelled and not started items, the outputs of completed items up to 64,000 bytes and the first 20 item failures (each with its thread, run, message and cause), with counts of what was left out. `ctx.map` and `ctx.fanout` take `{ onItemFailure: 'continue' }` to run every item and fail once all have reported, instead of stopping at the first failure.
  - **Step statuses.** A node's context has `ctx.steps`, each node's status (`pending`, `running`, `waiting`, `completed`, `failed`, `skipped`), skip cause, attempts and failure, so a node that did not run is no longer read as one that returned null; and `ctx.attempt`. `WorkflowViewNode.status` and the `nodes` projection mark a running node parked on a child, map, sleep, poll or wait as `waiting`.
  - **Polling in one run.** A node returns `ctx.poll({ intervalMs, timeoutMs })` to run again after a durable timer, in the same run, until it returns a value. Each re-run reads `ctx.polling` (checks before this one, first and latest check, deadline, `expired`). The check at the deadline sees `expired: true`; asking to poll again then fails the node. The node's state keeps the first and latest check and a count, and each check adds a `workflow.poll.requested` event and its timer, not a run.
  - **Turn limit wording.** An agent that reaches `maxTurns` now fails with "The agent stopped after N turns without finishing: its limit is maxTurns: N" (a conversational agent's reply says "without answering this message" and "per message"), instead of "Max turns exceeded (N)". `turnLimitReached` builds the text.

  **Breaking:**

  - `waitOutcome` returns null for a payload whose `output` is null, where it returned the whole payload. A child run or worker event that returns null now gives the waiting node null.
  - `WaitOutcome` has a required `cause` field.
  - `WorkflowNodeContext` has required `attempt`, `steps`, `polling` and `poll`, and `NodeResult` has a `poll` case: code that builds a context or switches over every result type must add them.
  - `WorkflowViewNode.status` can be `waiting`, and `WorkflowViewNode` has `failure` and `poll`; `WorkflowRunView` has `failure`.
  - The `nodes` projection records `skipCause` on a skipped node.
  - The turn-limit error text changed; code matching "Max turns exceeded" must match the new text.

## 0.34.0

### Minor Changes

- 344ba8d: Rename the agent session primitive to inbox. An inbox is a durable queue in front of an agent: it admits one message at a time and runs each in a fresh agent thread with no memory of earlier turns, so "session" suggested a continuity it does not have. A conversational agent is still the way to keep one thread across messages.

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

- 31c50cf: Live subscriptions hold up on WebSockets, and a workflow run has a live view.

  - **Heartbeat.** `createLoomsStore` and `subscribeEvents` ping an open WebSocket every 30 seconds (`heartbeatMs`, `0` turns it off). The Durable Object already answers `ping` with `pong`. A socket that hears nothing for two intervals is closed with code 4001 and reopened from the last sequence it delivered, so a connection that died without closing is noticed. `socketHeartbeat` is exported for hosts that open their own sockets.
  - **Grants on sockets.** A read grant now rides as the WebSocket's subprotocol, which the Durable Object's `grantAuth` already accepts and echoes, instead of the `grant` query parameter, so it stays out of URLs and logs. SSE and HTTP reads still send `grant`. `subscribeEvents` takes `grant` per subscription as a string or a function, sync or async, asked again on every connection so a short-lived grant can be renewed.
  - **Workflow run view.** `workflowRunFold()` (from `@swirls/looms/workflow`) is a live fold over a workflow run: its input, each node as it starts and ends with its result, error, branch, skip cause, attempts and timing, the run a node launched, and how the run ended. `foldWorkflowRun(events)` folds a list for servers and tests, and `useWorkflowRun(store)` from the new `@swirls/looms/workflow/react` reads it from a run store.

  **Breaking:** a WebSocket subscription with a grant no longer sends `grant` in its URL. A host that authorizes sockets by reading the query parameter itself, rather than through `grantAuth`, must read `Sec-WebSocket-Protocol` too. `SubscriptionSocketConstructor` now takes `(url, protocols?)`.

## 0.33.0

### Minor Changes

- 038a827: Agents that a host can run as durable, streamed conversations, with tools that start runs of their own.

  - **Replies.** `userMessage` takes an `id`. A message sent again under the same id is appended once. Every exchange now ends with a durable `agent.reply` event (`status` `answered`, `stopped` or `failed`, `text`, `answered`: the message ids it covers, `replyTo`: the latest of them, and the structured `output` when there is one), so a caller can wait for the answer to its own message. The new `agentReplies` projection keeps the root agent's latest reply and each reply by the message it answered. A run started on `{ text, messageId }` awaits the reply to that message too.
  - **Instructions and settings.** `instructions` can be a function of the run's input, attributes and turn, built before every turn. New `settings` (`temperature`, `maxTokens`) and `provider` reach the adapter as `LlmCompleteArgs.settings` and `LlmCompleteArgs.provider`.
  - **Text output.** `outputText: true` completes an agent with its reply's text as the output instead of `{ text }`.
  - **Model retries.** A model call that fails for a transient reason is made again within the turn, as `agent({ llmRetry })` allows (`DEFAULT_LLM_RETRY`: three calls, backing off from one second). Each retry emits an ephemeral `agent.turn.retrying`. Adapters throw the new `LlmCallError` with `retryable: false` for a request the provider always refuses, or `retryAfterMs`.
  - **Conversations outlive a failed reply.** A conversational agent whose model cannot be reached, or that reaches `maxTurns` on one message, ends the exchange with a `failed` reply and waits for the next message instead of failing its thread. A one-task agent still fails, now with `Model call failed: …` for a model error.
  - **Tool context.** A function tool's context has `toolCallId`, `effectId` and `ids`, and `progress({ message, data })` emits an ephemeral `agent.tool.progress`. An effects tool's `effects(input, ctx)` and `waitOn(ctx)` see the call.
  - **Run tools.** `asRunTool`, and `execution: 'run'` on `asThreadTool`, `asAgentTool` and `asWorkflowTool`, launch the child as a run of its own under an id derived from the agent's run and the tool call (`childRunIdFor`), answered by `runtime.child.settled`. The depth limit carries across runs in the `agentDepth` run attribute (a host that declares its attributes declares this one). A turn that is stopped cancels those runs.
  - **Usage.** `TokenUsage`, `agent.message.usage` and `agent.turn.usage` carry optional `cacheRead`, `cacheWrite`, `reasoning` and `model`. The `tokenUsage` projection sums the token parts (`TokenTotalsSchema`).
  - **Rendering.** `agentConversationFold` (and `foldAgentConversation` for a list of events) folds one agent thread into what a page shows: messages, streamed text, tool calls with progress, result and child run, replies, usage. `useAgentConversation` is at the new `@swirls/looms/agent/react`.
  - **Workflows.** `ctx.spawn(child, input, { execution: 'run' })` runs one child as a run of its own, whatever the workflow's `childExecution`.
  - **Durable Object host.** `durableObjectScheduleHost` also answers a run's `status` and a registered `projection`, for a Worker that reads runs it does not hold.
  - **A refused launch fails its effect.** A `launch` the child run refuses (an unknown definition, an undeclared attribute) is now a `runtime.effect.failed` for the thread that asked instead of an error that ended its wake. An agent answers the tool call that launched it with the reason.
  - **Compaction.** `compactAt: { inputTokens }` compacts before a turn once the previous call's input reached it, instead of waiting for the model to refuse an overflow. `defaultAgentCompactor` now keeps the request being answered as well as the task and the six most recent messages, and replaces the rest with a summary the agent's own model writes (a note when it cannot), through the new `summarize` on `AgentCompactionContext`. A compaction that would keep as much as there was is not recorded.
  - **Conversations that close.** `idleTimeoutMs` on a conversational agent completes the run (output `{ closed: 'idle' }`) when that long passes after a reply with no new message; each reply carries `closesAt`. An input's `history` (messages) is where the agent starts, before the input's own message, so a host can carry a closed conversation into a new run; the `conversation` projection includes it.
  - **Launch attributes.** `launch({ attributes })` lays attributes over those the child run inherits.

  **Breaking:**

  - The `conversation` projection follows the run's root agent only and starts with its first message, from the thread's input.
  - `ToolContext` has the new required `toolCallId`, `effectId`, `ids` and `progress`, so code that builds one by hand must supply them.
  - `EffectsTool.effects` receives a second argument.
  - The `tokenUsage` projection's shape is `TokenTotalsSchema`.
  - `defaultAgentCompactor` returns a promise, and `AgentCompactionContext` has the required `summarize`.

## 0.32.0

### Minor Changes

- 7096e14: A run store stops following a run when the host refuses its log with 401, because a request that carries no session is refused again however often it is sent. Its connection status is now `unauthorized`, and a new `onUnauthorized` option tells the host, which is where a page asks the person to sign in. The store follows the run again when something subscribes to it after the sign-in.
- cf4e5d1: A swarm member whose run failed is woken again for the same board activity.

  - Before, a member run that failed, such as one that reached its agent's `maxTurns`, used up the board activity it was woken for. The member stayed idle until something new reached the board for it, however much it had left to do.
  - Now those events go back to the front of the member's inbox and wake it again, after its `restMs` when it has one. The new run's prompt says its last run ended early and why, and that what it already wrote and did still stands.
  - New `retries` on a swarm member: how many times in a row this happens for the same activity. It defaults to `DEFAULT_ACTIVATION_RETRIES` (2), and `0` never wakes the member again. After that many, the activity is dropped and counted, and the member waits for something new.
  - A cancelled member run is not delivered again, and neither is one that fails after its swarm was stopped.

  **Breaking:** `SwarmMemberState` has the new required `delivered` and `failures` fields. A member that used to stay idle after a failed run now runs up to `retries` more times.

## 0.31.1

### Patch Changes

- ec434ee: The debugger draws no platform scrollbars. Its panes no longer scroll themselves (react-resizable-panels set `overflow: auto`), the signal form's preview scrolls in a ScrollArea, ScrollArea's thumb takes the theme's border color as shadcn/ui's does, and a list that still scrolls natively (a command or menu list) draws a thin bar in that color.

## 0.31.0

### Minor Changes

- c42368a: A member activation that cannot start no longer ends its swarm's run.

  - New `handlesEffectFailures` on `defineThread` and `m.thread`. Without it, a `runtime.effect.failed` that the thread answers with no new effect fails the thread. With it, the thread's reducer decides what each failed effect means, and the thread keeps running as the reducer left it.
  - The swarm thread declares it. When an activation fails after its retries, such as for a member whose agent is not registered, the swarm drops that batch, keeps running, and wakes the member again for what reaches the board next. Before, the run failed and every later `nudge` and `ensureSwarm` for that run id threw.
  - `swarmStatus` shows the failure: a member's `status` can be `failed`, and each member has `lastError`, why its latest activation could not start or its latest run failed. The debugger's Members pane shows it.
  - A nudge, a finished member run or a `resume()` that arrives while a scheduled pull may already be reading the board now reads the board again once that pull lands. Before, the request was lost until the next poll, or for good when polling was off.

  **Breaking:** `SwarmMemberStatus` has the new required `lastError` field and the new `failed` status.

### Patch Changes

- d790151: Swarm debugger: replaying a long board no longer stalls the page. `applyEvents` copies each collection at most once per page instead of once per event, so folding 20,000 board events in pages of 1,000 takes about 13 ms instead of about 4.7 s. It returns the same state when a page adds nothing. `boardThreads` is linear too, and the Threads pane shows the newest 200 threads of each channel, with a button to show older ones.

## 0.30.0

### Minor Changes

- 6df1f8c: The swarm debugger can show a swarm's whole board, read live from the board itself.

  - New `createSwarmDebugger(options)` at `@swirls/looms/swarm/debugger`. Pass `board: (boardId) => reader` to read each swarm's board directly, and `pollMs` (default 2000) for how long to wait once the board has nothing new. A reader is anything with the board's `events` method (`BoardReader`, which `remoteBoard` satisfies as is). `swarmDebugger` is `createSwarmDebugger()` and behaves as before.
  - With a reader, the Threads, Tasks and Timeline panes show every event on the board, including posts from before the run, and follow it while the page is visible. A `cursor_unknown` refusal reads the board again from the start. While the reader fails, the panes fall back to the board as the run pulled it and the header shows the error. Members still comes from the run's events.
  - The header says which board is showing: "whole board · live" or "as this run pulled it".
  - Also exported: `useLiveBoard` and `followBoard` for reading a board outside the plugin, and `applyEvents`, the reducer the `swarmBoard` fold and the live reader share.

## 0.29.0

### Minor Changes

- 80dbcbd: New `swarmDebugger` plugin at `@swirls/looms/swarm/debugger`, and the hosted debugger app includes it.

  - A swarm run opens on a workspace with four panes: **Members** (status, activations, last outcome, and a link to each member's latest run), **Threads** (messages by channel, each root followed by its replies, with labels and mentions), **Tasks** (grouped waiting, ready, claimed, blocked, completed, failed, canceled, with holder, lease, assignee, needs and note) and **Timeline** (the board's events in order, followed live).
  - The board is read only from the run's own `swarm.board.pulled` events through the new `swarmBoard` live fold, so it needs nothing beyond the standard run API. It skips pages the swarm ignored and starts over when the board log was reset or the swarm moved to another board.
  - Every `swarm.` event has a summary in the event stream.
  - `DebuggerShell` fills in the kind and name of a run opened by id alone, such as a member run followed from another view, so the workspace shows that run's own view instead of the run type picker.
  - `agentDebugger` opens every agent run as a transcript, including agents whose input is not one message, such as swarm members. With no run selected, such an agent starts from its input form.
  - `StatusBadge` and `StatusDot` colour module statuses such as `active`, `claimed`, `blocked`, `paused`, `stopping` and `halted` instead of showing them grey.

- 7bbf33e: Swarms can be paused, resumed and started again under the same run id, and survive a board whose log was reset. `mcpTools` binds arguments only to the tools that declare them, scripted models see which agent, run and model they serve, and a Durable Object can read a projection of its run directly.

  **Swarms**

  - New signals `pause()`, `resume()` and `restart({ board?, after? })`. A paused swarm keeps its cursor and inboxes and wakes nobody until resumed. A restart starts a new generation in the same run: clean member state, a new cursor (kept, given, or `null` for the start of the log), and activation run ids that include the generation, so they never collide with an earlier generation's. The first generation's run ids are unchanged.
  - `ensureSwarm` restarts a stopped or halted swarm and answers `'restarted'`, leaves a paused swarm paused and answers `'paused'`, and takes `{ restart: { after } | false }`. Concurrent ensures start one generation.
  - A board refuses a cursor its current log did not issue with the new `cursor_unknown` code, and the swarm reads the new log from its start instead of waiting forever.
  - `swarmStatus` gains `generation`, `error` and `resets`, and its `status` is now `running | paused | stopping | stopped | halted | failed | cancelled`.

  **Breaking for hosts**

  - `stop()` no longer completes the swarm's run: the run stays open, `swarmStatus.status` becomes `stopped`, and `restart()` or `ensureSwarm` starts it again. Cancel the run to end a swarm for good. `swarmStatus.status` is never `completed`.
  - A swarm whose board refuses it, or whose definition is unknown, halts (`swarm.halted`, `swarmStatus.status: 'halted'`) instead of failing its run.
  - `SwarmHost` (what `ensureSwarm` takes) now needs `signal` and `project`, which `createLooms` already has.
  - `activationRunId` takes `{ swarmRunId, member, activation, generation? }` and then `ids`.
  - `LlmCompleteArgs` has new required fields `agent`, `turn` and `input`; an adapter called by hand must pass them.

  **Breaking for board implementers**

  - `events({ after })` must reject with `BoardError` code `cursor_unknown` when its current log did not issue `after` (past the end, another board's, or from before a reset), never answer it with an empty page. Put a log id or epoch in cursors if the log can start again. `createMemoryBoard` cursors now carry a log id (option `logId`).
  - `boardConformance` checks this, and may call the factory a second time per check: boards from separate calls must be separate logs.

  **Agents**

  - `mcpTools` `bind` sends a bound field only to tools whose input schema declares it, and still hides it from those tools. A field bound to `undefined` stays hidden and unsent, and tools that require it are left out of the run's tools.
  - `llmPolicy.toolCallsFor` receives a `StubLlmContext`: the real thread id, turn and input, plus `run`, `agent` and `model`. A real `llm.complete` receives the same `agent`, `turn` and `input`.

  **Hosts**

  - `LoomsDurableObject.project(definition)` folds a registered projection over the object's run; `projection(name)` does it by name over RPC, and `readProjection(stub, definition)` types the answer. Actor cells and `createLocalActorHost` gain `project` too. An unregistered name rejects with `UnknownProjectionError`.

## 0.28.1

### Patch Changes

- e0b650d: Fold a log replay in bounded pages so a cold start's memory does not grow with the length of the run log.

## 0.28.0

### Minor Changes

- d75f2fd: Swarms can now run where the board lives in another process.

  - `remoteBoard` and `boardHandler` (with `answerBoardCall`) serve a `MessageBoard` over HTTP and use it from a host that can only reach it over the network, such as a run in a Durable Object. The pair passes `boardConformance`.
  - Members get three more tools: `board_renew_task`, `board_reopen_task` and `board_cancel_task`.
  - A swarm member can set `restMs`, the least time between its activations. Board activity that arrives while it rests wakes it once when the rest ends.
  - `mcpTools` in the agent module turns the tools of an MCP server into agent tools, with per-run headers and bound arguments.
  - `BoardErrorCodeSchema` is exported, and `BoardErrorCode` is derived from it.

## 0.27.1

### Patch Changes

- 45d2f08: Deliver Durable Object projectors from the alarm instead of under the appending request's `waitUntil`, which kept `stub.fetch` open for seconds of Hyperdrive/Postgres I/O after the handler returned. Add `ProjectorDelivery.nextDueAt(runId)`, which the alarm deadline now includes, so delivery still owed when a run finishes is not dropped by a later rearm.

## 0.27.0

### Minor Changes

- a72ee36: Board messages and tasks can carry files, so swarm members can send each other screenshots, recordings, and documents.

  `post`, `reply`, and `createTask` on `MessageBoard` take `attachments`, a list of the agent module's `Attachment` references, and every `BoardMessage` now has an `attachments` list. The board keeps the references and never the bytes. A member that is woken by a message with files gets them on its first message, the new `board_view` tool shows it the files on any other message, and `board_post`, `board_reply`, and `board_create_task` accept `attachments`.

  A tool result with an `attachments` list at its top level now shows those files to the model: the agent keeps them on the tool message, and the Vercel AI adapter sends them beside the result.

  Breaking for board implementations: `BoardMessage.attachments` is required, `MessageQuery` gains `id`, and `boardConformance` checks both.

- a72ee36: Swarms, agent tools, and the model adapter now know which run they work for, so a host with many tenants can keep each tenant's boards and files apart.

  - `resolveAttachment(attachment, run)` receives the run the model call is made for: `runId`, `threadId`, `attributes`, and `secrets`. `LlmCompleteArgs` carries it as `run`.
  - A tool's `handler(input, ctx)` and an agent's `resolveTools(ctx)` receive the same values.
  - The swarm `boards` resolver is called as `boards(boardId, caller)`. Throw `BoardError` with the new code `board_denied` for a board the caller's tenant does not own. A swarm whose own board is refused fails.
  - `ensureSwarm` takes `{ attributes }` as a fifth argument. Member runs inherit them.
  - A member's run id is now derived in the host's id format, so it is a valid id under a custom format. It was `<swarm run id>:<member>:<n>`. `activationRunId` returns it.
  - A board write's idempotency key now names the run as well as the effect, so two runs that share a board cannot collide.
  - A swarm that cannot read its board tries again with a growing delay, up to 15 minutes. It used to stop reading after five attempts.

  Breaking: `LlmCompleteArgs.run` is required, and `resolveAttachments` takes the run as a third argument.

## 0.26.0

### Minor Changes

- 8795ca9: Ids are TypeIDs by default, and a host can supply its own id format.

  Every run, thread, event, and wait id is now a [TypeID](https://github.com/jetify-com/typeid): `run_`, `thr_`, `evt_`, or `wait_` followed by 26 characters. Ids Looms draws carry a UUIDv7 and sort by creation time within a process. Ids a reducer derives for a child carry a UUIDv8 whose bits are SHA-256 over the parts.

  Pass `ids` to use another format, for example UUIDs that match the tables run data is replicated into. A format is a `LoomsIds` object: `create(kind)` draws an id and `derive(kind, parts)` names a child. The option is accepted by `createLooms`, `createRuntime`, `createActorCell`, `createLocalActorHost`, the Durable Object config, `routeToDurableObject`, the queue consumer, `createLoomsClient`, `LoomsProvider`, `createLoomsStore`, `preloadRunStore`, and `DebuggerShell`. Reducers and effect handlers read the configured format as `ctx.ids`. An id must be a non-empty string with no `:`; a format that breaks either rule throws `InvalidIdFormatError`. `derive` must be a pure function of its arguments.

  Breaking changes:

  - Every id Looms draws or derives has a new shape. Derived thread ids were bare UUID-shaped strings and now start with `thr_`. Derived ids come from SHA-256 instead of FNV-1a, so every derived child has a new name: a run in flight across the upgrade will not replay. Let in-flight runs finish, or cancel them, before upgrading.
  - `ThreadContext`, `StartContext`, `LocalEffectContext`, `WorkerEffectContext`, and `AgentToolResolutionContext` have a required `ids` field. Code that builds one by hand must add it.
  - A workflow's `pendingCancels` state holds `{ target, execution }` records instead of id strings. The workflow no longer reads a child's kind from a `run_` prefix.
  - `deterministicThreadId` and `deterministicRunId` hash their parts as JSON, so `('a:b', 'c')` and `('a', 'b:c')` no longer collide, and `1` and `'1'` differ.
  - `gate`, `evaluate`, `post`, `createTask`, and `boardTools` draw their call ids as `wait_<26 characters>` without the `approval`, `evaluator`, or `swarm` label.

## 0.25.0

### Minor Changes

- 98a8000: Raise the optional `drizzle-orm` peer range to `^0.45.2`, so the Postgres replica adapter and its consumers no longer accept the versions affected by CVE-2026-39356.

  This is a minor release because the narrowed peer range drops compatibility with `drizzle-orm` 0.44.x, which has no fixed release and carries the SQL injection advisory. Applications that install `drizzle-orm` should upgrade it to 0.45.2 or later before they take this version.

- 6326a3c: Add `@swirls/looms/swarm`: agent swarms that coordinate through a shared message board.

  `defineSwarm` names the members, and the swarm runs as one long-lived run that follows a board's event log. It starts a member's agent run when a message mentions the member, when a task assigned to it becomes ready, or when something is posted in a channel it listens to. `memberTools` gives each member the board as agent tools: read, post, reply, label, and create, claim, and settle tasks. Every call is an effect recorded on the member's run, and a call the board refuses reaches the agent as a tool error.

  The board is the `MessageBoard` interface, so a host can keep it in its own store. Tasks are claimed under a lease, and a claim whose lease has passed can no longer settle its task. `createMemoryBoard` is the reference implementation and `boardConformance` checks any other.

  A tool built with `asEffectsTool` now reports its own name on `agent.tool.result` when it waits for an event. It reported `child` before.

## 0.24.0

### Minor Changes

- 162825e: The NATS projector can leave ephemeral events out of the stream: `natsProjector({ ephemeral: 'skip' })`. Ephemeral events take sequence numbers in a run's log, so a batch whose newest event is ephemeral ends with one cursor message on `<run's subjects>.looms.cursor`, carrying that sequence in `Looms-Seq` and `Looms-Cursor: true`. It replaces the run's earlier cursor, so a run holds at most one, and `position` and the hole check work as before. A reader of the stream skips it. The stream has to set `allow_rollup_hdrs`; a host transport is told which message replaces the earlier ones on its subject by `replaces` on the message. The default is unchanged: ephemeral events are stored, marked by `Looms-Ephemeral`.

## 0.23.0

### Minor Changes

- e8e38fd: Let the NATS projector reach a stream without a NATS connection, and file a run's subjects under its attributes. `natsProjector` takes a `transport` with two operations, the last message on a subject filter and an atomic commit that expects a stream sequence, so a host behind an HTTP bridge supplies its own; `natsConnectionTransport` is the one over a connection and is still what `connection` or `connect` gives you. `subjectAttributes` puts the named run attributes before the run id, `<prefix>.run.<attributes>.<runId>.<type>`, so a consumer filters one tenant's events on the server. `NatsProjectorSettings` no longer holds `stream`, `createStream` and `timeoutMs`: they are `NatsStreamSettings`.

## 0.22.1

### Patch Changes

- 9277d5f: A rebuilt Durable Object no longer drops a wake its alarm was holding. When an object was evicted with its alarm set for a wake owed now (from `launch` or a signal sent with `wake: 'schedule'`) or for a liveness deadline, and a request rebuilt it before that alarm fired, the new object replaced the alarm with the later deadline read back from run state, and the run sat until then. The alarm an object starts with is now kept until the runtime asks for a wake at or before it, or an alarm fires.

## 0.22.0

### Minor Changes

- a651e3b: `LoomsProvider`, `preloadRunStore` and `createLoomsStore` take `fetch`, `webSocket` and `grant`, so a page on another origin than its host can read a run: `fetch` adds the host's credentials to every HTTP request, and `grant` puts a run's read grant on the requests that read the log, the WebSocket included.

## 0.21.0

### Minor Changes

- cc734ac: Add `@swirls/looms/nats`, a projector that replicates committed events to a NATS JetStream stream. Each event goes to `<prefix>.run.<runId>.<type>` with the JSON envelope as the body and `Looms-*` headers. Batches are JetStream atomic batches fenced on the run's last stream sequence, so a batch lands whole or not at all, redelivery is a no-op, and `position` lets durable delivery rewind and refill a stream that fell behind. Requires nats-server 2.12 or newer.

## 0.20.0

### Minor Changes

- 8d7538f: Carry declared run attributes on every `looms_run_events` row. `postgresEventLog`, `postgresReplica`, and `sqliteReplica` now give the event table one text column per attribute passed as `additionalFields`, with the same name and `fieldName` rules as `looms_run_index`, so a host can put row-level security on both tables without a join. Each column comes with versioned migrations, `event_column_<name>` (which backfills existing event rows from `looms_run_index`) and, for `index: true`, `event_index_<name>` creating `looms_run_event_<name>`. `loomsRunEvents` from `loomsReplicaTables` and `looms replica generate --config` include them. Nothing changes when no attributes are declared.

  Breaking: hosts that declare attributes and run with `migrate: 'verify'` must generate and apply the new migrations before upgrading. Attribute columns may no longer use an event-table column name (`seq`, `event_id`, `ts`, `type`, `payload`, `thread_id`, `parent_thread_id`, `causation_id`, `effect_id`, `origin`, `idempotency_key`, `ephemeral`); set `fieldName` for those.

## 0.19.1

### Patch Changes

- 9f78e55: Keep `runSecrets` (and `readStream`) on event stores wrapped by `withProjectors`, `withBlobOffload`, and the testing fault injector, so a Durable Object configured with projectors can still provision and hand secrets to attempts instead of failing with "secrets are unavailable".

## 0.19.0

### Minor Changes

- eeebb6d: Move to Effect 4.1 and make `effect` a peer dependency (`^4.1.4`) instead of an exact dependency. Apps that use Effect themselves now share one copy with Looms instead of being forced onto Looms' exact version. Bun, npm, and pnpm install it automatically; Yarn users add `effect` themselves. `@effect/platform-bun` is now a caret range and `@effect/platform-node-shared` is no longer listed.

## 0.18.1

### Patch Changes

- 14bfc23: A wake that reaches `maxWakeIterations` no longer fails and leaves its run with nothing driving
  it. It starts nothing new, waits for the effects it already started, parks, and asks its
  scheduler to wake the run again at once, as the hosting guide describes. A long agent session
  whose workers kept calling tools could reach the limit inside one wake and then sit idle until
  an unrelated request woke it. `MaxWakeIterationsError` is no longer raised and is deprecated.

## 0.18.0

### Minor Changes

- e9f8f73: Decide what a run holds and what each attempt receives with a secret provider. Pass `secretProvider` to `createLooms`, `createRuntime`, an actor host, or the Cloudflare Durable Object. `provision` decides what a run holds when it starts, `forAttempt` decides what one attempt receives and can replace what the run holds, `forChild` decides what a launched or forked run is supplied with, and `revoke` is called when the run finishes. A `forAttempt` failure fails the attempt under its retry policy, and a worker that asks for its secrets is told `unavailable`. The observer is told `secrets.issued` and `secrets.failed`.

  `secretSealer({ key })` encrypts what a run holds before it is stored. Pass it as `secretSealer`.

  Breaking changes:

  - What a run holds is deleted when the run finishes.
  - A run launched from an effect, and a fork, no longer inherit the parent's secrets. Pass `secrets` on the launch or the fork, or return them from `forChild`. To keep the old behavior for launches, use `secretProvider: { forChild: ({ held }) => held }`.
  - `RunSecretStore` needs a `delete` method.
  - `EffectAdmissionContext.secrets` and `ctx.secrets` are the attempt's secrets, which differ from what the run holds when a provider has `forAttempt`.

## 0.17.0

### Minor Changes

- 00073ce: Open a run's store before its page renders. `preloadRunStore(runId, options)` from `@swirls/looms/react` works outside React, such as in a route loader, and resolves with the store once it has caught up to the log. Components that then call `useRunStore` for the same run get that store, already filled, so a page appears whole instead of connecting and replaying the log on screen. Pass it the same options the provider is given; `RunStoreOptions` names them. A `signal` stops the wait.

## 0.16.0

### Minor Changes

- 8775cea: `@swirls/looms/react` can keep a run's events on the device. Pass `cache={indexedDbEventCache()}` to `LoomsProvider`, or `cache` to `createLoomsStore`: the store keeps the run's durable events, starts from them the next time it opens, and downloads only what was appended since. Ephemeral events are never kept, and a cache that turns out to be ahead of the host's log is dropped. `EventCache` is the interface to implement for other storage, and `memoryEventCache()` is one for tests.

  The store also reports timings. Pass an `observer` to `LoomsProvider` or `createLoomsStore` to be told when a store has caught up (`store.synced`, with how long it took and how many events came from the cache), when its connection status changes, and how long each commit took to be acknowledged, confirmed, or to fail.

  Actor hosts and `LoomsDurableObject` accept the runtime's `observer`, so a run hosted in a cell or a Durable Object can report its wakes, appends, snapshots and effect attempts.

## 0.15.0

### Minor Changes

- 890bacc: `store.commit` in `@swirls/looms/react` can show its events before the host confirms them. Pass `{ optimistic: true }`, or set `optimistic` on `createLoomsStore`: the events are folded into projections and live folds at once, after every confirmed event, replaced by the host's copies when those arrive, and removed if the commit fails, in which case `commit` rejects. `store.pending()` lists the events still waiting and `isPendingEvent` identifies one. `commit` also takes an `idempotencyKey` and a `send` function for writes that go through a route of your own. Events decoded from the wire now keep their `idempotencyKey`, which is how a pending event is matched to its confirmed one.

  The store also reports when it has caught up: `store.synced()` and `useRunSummary(store).synced` are false until it holds everything the log had when it connected. `LoomsProvider` and `useRunStore` take `retainMs`, how long a store stays connected after its last component unmounts, and `useRunStore` and `createLoomsStore` take `fromSeq` to follow a run from a later point in its log.

- 890bacc: A signal can be answered as soon as its events are committed, without waiting for the run to finish acting on them. Pass `{ wake: 'schedule' }` to `signal` on the runtime, `createLooms`, an actor host or a Durable Object stub: it resolves once the events are on the log and leaves the wake to the scheduler, as `launchRun` does. Over HTTP, `POST /runs/:id/events` and `POST /runs/:id/signals/:namespace/:name` do the same when sent with `Prefer: respond-async` or `?respond=async`, and answer `202`. The `state` in that answer is the one the events were committed against; follow the event stream for what the run does next. `store.commit` in `@swirls/looms/react` now asks for this, so it resolves when the event is committed and no longer stays open for the length of an agent turn.

## 0.14.0

### Minor Changes

- 9e870dc: Agent messages can carry attachments: images, recordings, documents and other files. A message's `attachments` is a list of references (`id`, `mediaType`, and optionally `name`, `size` and `url`), so the event log never holds the bytes. `userMessage`, `steer` and agent session messages accept `attachments`, and an agent started with input shaped `{ text, attachments }` begins on a message that has them. `vercelLlm` takes a `resolveAttachment` option that reads an attachment's bytes for a model call; images are sent as image parts and everything else as file parts. An attachment the resolver returns `null` for is sent by its `url` when it has one and is named in the message text otherwise. Adapters that build their own model call can use `resolveAttachments` with `toModelMessages(messages, { attachments })`.

## 0.13.2

### Patch Changes

- 06942de: An in-process effect whose attempts keep being lost now fails instead of being re-attempted without limit. When a wake finds an attempt that an earlier wake started and never finished, because its process was lost or the wake failed, it still starts the next attempt, but only while attempts remain: up to the effect's `maxAttempts`, or three attempts when the effect has no retry policy. After that the effect fails with `attempt N was lost before it finished, and no attempts remain`. Attempts ended by a signal in the same wake, such as steering an agent, are not treated as lost.

## 0.13.1

### Patch Changes

- ab05943: A run on a Durable Object now recovers by itself when its isolate is lost while an in-process effect is running. Until now such a run had no alarm, so after an eviction, deploy, or crash mid-effect it stayed `running` until something signalled it. While a wake waits on in-process effects it now keeps the object's alarm about 30 seconds ahead and renews it; if the isolate goes away the alarm fires in a new one, the run wakes, and the effect is re-attempted as it already is on any later wake. `WakeScheduler` gains an optional `keepAlive` for hosts whose wakes outlive the process, and `livenessLeaseMs` sets the interval. Schedulers without `keepAlive`, including the default in-process one, behave as before.

## 0.13.0

### Minor Changes

- 70b0f88: Let `authorize` say who a request acts as, and decide in a Cloudflare Worker.

  - An allowed `AuthDecision` may carry `actorId` (`authAllowedAs(actorId)`). Events sent through
    `POST /runs/:runId/events` and named signals are then recorded with
    `origin: { type: 'external', actorId }`, replacing any origin the request claimed.
  - `RouteInfo` has `signal` (`namespace/name`) for named signal requests, so a policy can allow
    specific signals.
  - `describeRoute(method, pathname)` describes a request's Looms route without a runtime.
  - `routeToDurableObject` takes `authorize`, checked in the Worker before a request is forwarded. The
    actor it names reaches the Durable Object in a header clients cannot set; `forwardedActorAuth()`
    on the object records it.

## 0.12.4

### Patch Changes

- b8b1759: Count `maxTurns` per user message for conversational agents. The turn counter ran over the whole conversation, so a chat with `maxTurns: 3` failed with "Max turns exceeded" on its fourth reply. A conversational agent now counts model turns from its latest user message (or steer), so the limit bounds the work spent on one reply. Agents that are not conversational still count every turn of the run.
- b8b1759: Make `stopAgentTurn()` and an interrupting `steer()` abort the in-flight model call when sent without a thread id. The signal was recorded on the root thread, but the interrupt lookup only matched an explicit `threadId`, so the adapter's `signal` never aborted and the full reply was appended after the stop. A signal without a thread id now interrupts the root thread and its children, for conversational agents and agent sessions alike.
- b8b1759: Count `stopWhen` steps per user message for conversational agents. `stopWhen` received the thread's lifetime turn number, so `stepCountIs(8)` on a conversational agent stopped every turn after the eighth and dropped its tool calls. The `turn` passed to `stopWhen` now counts from the latest user message for a conversational agent, the same way `maxTurns` does. Other agents are unchanged.
- b8b1759: Keep text deltas that were streamed just before a turn was stopped. Live events are written in the background, and a wake whose only attempt was aborted released the run without flushing them, so a delta emitted moments before `stopAgentTurn()` could be missing from the log. The wake now flushes pending live events before it parks.
- b8b1759: Keep a run alive when a message follows a stopped agent turn. A model call that was stopped mid-stream could emit one more text delta after its turn was abandoned. That late write failed, and the failure stuck to the run, so the next turn's first `onTextDelta` threw "Cannot append live events without a store" and the run failed. Live events from an attempt that has been aborted or has finished are now dropped.

## 0.12.3

### Patch Changes

- 04d546e: `onEffect` and `onAdmit` accept an effect definition that requires host services. Wrapping `callLlmEffect` in middleware, as in `onEffect(callLlmEffect, handler)`, was a type error because the definition's service requirements did not match the parameter's default. The functions now infer those requirements from the definition.

## 0.12.2

### Patch Changes

- 19c5f76: Keep agent tool results next to their tool calls when a message arrives mid-call. A non-interrupt steer sent while a tool call was open was stored between the call and its result, and the next LLM turn failed with "Tool result is missing for tool call". Results are now inserted directly after the call, so the steer follows them.

## 0.12.1

### Patch Changes

- 4609a95: Keep handling signals while local effects are in flight. The wake loop forks each `(thread, causingSeq)` effect group and replans when a joined or coalesced signal arrives, so a long tool call on one thread no longer blocks intake, narration, or steers aimed at other threads.

## 0.12.0

### Minor Changes

- 76fd14d: Add commit-only start APIs parallel to the existing wake-waiting ones:

  |                            | Waits for first wake | Returns after commit |
  | -------------------------- | -------------------- | -------------------- |
  | Definition object          | `start`              | `launch`             |
  | `{ kind, definitionName }` | `startRun`           | `launchRun`          |
  | HTTP                       | `POST /runs`         | `POST /runs/launch`  |

  `launch` / `launchRun` / `POST /runs/launch` leave the first wake to the host's scheduler (the Durable Object alarm on Cloudflare). The runtime method stays `launchRun`; actor `cell.launch` is unchanged (cross-run launcher, returns void).

## 0.11.3

### Patch Changes

- 733514a: Cut cold Durable Object start-run latency: defer projector recover/deliver with `waitUntil`, skip `projector.init` when the log is empty or caught up, and add `migrate: 'auto' | 'verify' | 'skip'` so hosts that own Postgres DDL avoid per-run table locks.

## 0.11.2

### Patch Changes

- 58c214c: Rerun a conversational agent turn when a steer or user message arrives while the LLM call is in flight, so the late message is not lost after a final reply.

## 0.11.1

### Patch Changes

- 2ff6701: Wake idle agents on a non-interrupt steer. Queued steers still wait for open tool calls to finish, so in-flight work is not abandoned.

## 0.11.0

### Minor Changes

- 7f412db: Declare your own run attributes and give them replica columns, and clear Durable Object storage for terminal runs.

  **Breaking:** the replica and `postgresEventLog` no longer have built-in `tenant`, `project`, and `org` columns. Declare the attributes you need with `defineRunAttributes` and pass them as `additionalFields`:

  ```ts
  const attributes = defineRunAttributes({
    tenantId: { required: true, index: true },
  })

  createLooms({ modules, attributes })
  postgresReplica({ url, additionalFields: attributes })
  loomsReplicaTables({ additionalFields: attributes })
  ```

  - Each attribute is a text column named in snake_case unless `fieldName` is set. `index: true` adds an index. Each column and index is its own migration, and a new column is backfilled from the `attributes` JSON. `postgresEventLog` records these migrations in `looms_schema_migrations` and applies each one once.
  - Once attributes are declared, `start`, `startRun`, `launchRun`, and the client only accept declared keys, and `required` keys must be passed. The host refuses other starts with `InvalidRunAttributesError`, which `POST /runs` reports as 400.
  - `replica.purge({ finishedBefore, where })` filters on declared attributes.
  - `looms replica generate`, `migrate`, and `status` take `--config <module>` to read the declaration.
  - `deleteTerminalRunStorage` deletes a terminal run's Durable Object storage once the listed projectors attached to the object have caught up.

  Replicas created by an earlier version keep their `tenant`, `project`, and `org` columns, and Looms stops writing them. On Postgres, declaring an attribute with one of those column names reuses the column. On SQLite, use another `fieldName` or drop the old column first.

## 0.10.0

### Minor Changes

- ddcb70f: Schema-first signals: declare builders with `m.signal` / `defineSignal`, publish and run them over HTTP, and use a schema-aware debugger signal picker. Built-in signal helpers take object input. Modules also publish a description and keep signals, steps, and example traces as first-class members.

## 0.9.0

### Minor Changes

- f6e2758: Add `sqliteReplica` for a shared SQLite or Cloudflare D1 copy of every run. `looms replica` takes `--dialect sqlite`.

## 0.8.0

### Minor Changes

- ef94314: A Postgres replica copies every run into a database you own. `postgresReplica` stores the full event envelope, folds the run summary in the same transaction, and records `replicated_seq` only through a contiguous prefix, so a restored database or a replica attached mid-run catches up instead of leaving a hole. `status` reports whether that copy is complete. `purge` deletes event copies for finished runs and later deliveries skip them.

  `looms replica generate` writes the versioned SQL into your migration folder (and a Drizzle journal, when you ask). `looms replica migrate` applies it. `@swirls/looms/replica/drizzle` exports the tables, and `loomsReplicaTables` adds columns your application owns.

## 0.7.0

### Minor Changes

- f2bef2f: Effects declare `placement: 'local' | 'worker'` on `m.effect`, `scope.effect`, or `defineEffect`. Local effects require `execute`; worker effects forbid it and implement the handler with `workerHandlers`. Queue routes take worker definitions, local and worker handlers get distinct context types, and `defineModule` rejects effects built outside the module's catalog. `GET /definitions/effects` publishes each declared effect, including placement, retry policy, and input schema.

## Unreleased

### Minor Changes

- **Breaking:** Effect placement is explicit. `m.effect`, `scope.effect`, and `defineEffect` require `placement: 'local' | 'worker'`. Local effects must define `execute`; worker effects must not, and their handlers go in `workerHandlers`. Worker definitions no longer carry a no-op `execute`, and `hasHandler` is removed; branch on `placement` instead. The old inferred `execution` / handler-less / string-`handles` overlap model is removed. `cloudflareQueueWorker` routes take `{ effects: [definition], queue }` instead of `handles` type strings. `onEffect` only accepts local definitions; `workerHandlers` only accepts worker definitions. Handlers receive `LocalEffectContext` or `WorkerEffectContext` (`placement` discriminant); worker `emit` stays buffered until complete.
- **Breaking:** `defineModule` rejects effects whose events fall outside the module's catalog and `observes`, such as an effect built with another module's scope or an unscoped `defineEffect` that returns untyped events. Build effects that live in their own file with `createModuleScope(...).effect`.
- Effect admission hooks (`admission` / `onAdmit`) run in the host before every local attempt and before every worker dispatch, so credit checks and feature flags cover both paths. `failEffect` from admission becomes `runtime.effect.failed`; a rejected worker admission never queues. Execution middleware remains local-only.
- `onAdmit` and `onEffect` decode the input with the definition's schema before the hook runs, so hooks see defaults and transforms. An input that fails to decode fails the attempt.
- Queue tasks carry `threadId`, `causingEventId`, and `attributes`. Secrets load through the worker callback before the handler runs. `GET /definitions/effects` lists declared effects, including placement, retry policy, and input schema. `runtime.effectPlacements` lists placements; `inspectRun` / effect status includes each outstanding effect's `placement`.
- Creating a runtime fails when worker-placed effects have no `EffectWorker`, or when a worker claims a local-placed effect type.
- Unacknowledged worker dispatch failures no longer park as `ambiguous` on the first push. The attempt enters `dispatch_wait` via `runtime.effect.dispatch.deferred`, and the wake engine retries the same attempt with dedicated outbox backoff. `ambiguous` remains for missing workers, cancellation timeouts, and exhausted relays. Acknowledged transports (Cloudflare Queues) are unchanged. `retryEffect` can target `dispatch_wait`.

## 0.6.1

### Patch Changes

- 979055d: Fix a wake-loop spin that failed a run with `MaxWakeIterationsError` whenever a workflow node finished while a sibling node was still busy (an effect in `retry_wait`, a sleep, or a child wait) and nothing else was runnable. The workflow scheduler legitimately returned no events in that situation, but the local executor recorded the empty result as a failed attempt (`empty-outcome`), and because an untagged effect takes its id from the event that caused it, the failure event re-derived an identical scheduler effect under a new id, over and over. An effect handler that returns no events is now recorded as `runtime.effect.completed`, matching the worker path, and the fold no longer re-issues an untagged effect that the completion event itself would reproduce unchanged; any later event for the thread still re-derives it with a fresh id. Parallel root nodes no longer need to be serialised into a dependency chain to survive a retry.

## 0.6.0

### Minor Changes

- 1b27d12: Effect middleware can call `failEffect` and have it become `runtime.effect.failed` instead of failing the wake. `onEffect` wraps middleware for one effect definition with a typed input. Docs cover middleware scope (local effects only) and the `tokenUsage` / `agent.turn.usage` projection path for billing.

### Patch Changes

- 5d0b988: Fix 0.5.x durability gaps: cancel launched children before recording close.requested; prime definition resolvers from snapshots; resolve relative WebSocket bases; filter SSE by threadId/includeEphemeral; write filesystem blobs atomically and repair corrupt digests; require start-to-close or heartbeat timeouts for acknowledged workers and retry lost terminal queue callbacks; clear workflow wait-child pending state on node finish.

## 0.5.2

### Patch Changes

- a51bc1a: Allow Durable Object hosts to pass an `EffectWorker` through `LoomsDurableObjectConfig.worker` so queue-routed effects can leave the cell.

## 0.5.1

### Patch Changes

- 86280a0: Export `@swirls/looms/cloudflare/queues` so Bun/Node pull consumers can load queue helpers without importing `cloudflare:workers`.

## 0.5.0

### Minor Changes

- edd3c5c: Agents gain structured output through a `submit_output` tool, one compaction-and-retry when the model reports a context overflow, `resolveTools` for tools that depend on the agent input, an `assertCredits` gate before each model call, and `trackUsage` beside a new `agent.turn.usage` event. Team members spawned with `asAgentTool` stop at `TEAM_MEMBER_MAX_DEPTH` (3); the parent sends the child its depth with a new `agent.lineage` event.
- 0ac83ab: `createLooms({ blobStore })` and `LoomsDurableObject` `blobs` store strings over 64 KiB by SHA-256 and keep a reference in the event or snapshot. A payload that is still over the 1 MiB event limit is stored as one blob. Reads, subscribers, folds, projections, and snapshot loads resolve the reference, so a run can complete with a payload larger than that limit. Trim removes a blob body once nothing retained still points at it. `memoryBlobStore`, `filesystemBlobStore`, and `r2BlobStore` are the included stores. Without a blob store, events over 1 MiB and snapshots over 8 MiB are still rejected.
- 0ac83ab: feat(runtime)!: launch workflow children as their own runs

  A workflow can set `childExecution: 'run'` so spawn, map, fanout, and loop start a child run instead of a thread. The child run id is stable across retries. When the child finishes it signals `runtime.child.settled`, which completes the parent's wait. `childClose` is `terminate` or `wait`. The default remains in-process threads.

  BREAKING CHANGE: `RunLauncher` implementations must provide `signal` and `cancel`.

- 0ac83ab: Definitions can be loaded at start, spawn, and recovery through `definitionResolver`, with registered definitions checked first and an LRU cache in front. A missing definition fails the start before any event is written, and the accepted version stays pinned on the run. Evaluator definitions now include `version`, defaulting to `v1`, and lookup takes the name and version.

  BREAKING CHANGE: `EvaluatorDefinition` requires `version`, and evaluator lookup is `(name, version)` instead of `(name)`. `defineEvaluator` still defaults the version to `v1`.

- 2436516: Worker callbacks now answer `{ status: 'accepted' | 'stale' | 'cancelled', cancelRequested }` instead of the run state. `createLooms().workerCallback` and `createLoomsClient().workerCallback` return that result. `cancelRequested` tells an attempt that is already running to stop, because a dispatch that has left the host cannot be recalled. A stale report records nothing.

  `failEffect({ error, nonRetryable, retryAfterMs })` fails the current attempt. `nonRetryable` ends the effect even when the retry policy has attempts left. `retryAfterMs` waits at least that long before the next attempt and never shortens the policy backoff. Worker `fail` callbacks take the same two fields.

  A heartbeat may include `details`. The latest details are kept across retries and included on the next `EffectWorkerTask`, so a resumed attempt can continue from the recorded progress.

- 0ac83ab: Durable Objects accept a hibernating WebSocket on `GET /runs/:id/events`. The socket replays the retained log, then receives later events without a subscription held in memory. SSE sends the same `hello` and `resync` frames. A cursor below the retained head is told to resume from `head` instead of silently skipping trimmed events. `subscribeEvents` and the React store take `transport: "websocket" | "sse" | "auto"`; the default remains SSE, and a numeric reconnect delay still works.
- c01d046: A run started from an effect through `RunLauncher` now records its source on `runtime.run.started`. The payload's `launchedBy` holds the launching run, thread, and effect, plus the id and seq of the event that requested the effect. The event's origin is `{ type: 'run', runId }`, and its `correlationId` names the root run of the launch chain. The runtime sets these fields itself and replaces any value a handler passes. `RunState.startIdentity` exposes both fields, and a later start of the same run id that does not match them rejects with `StartRunConflictError`.

  The launching run's log gets a new `runtime.run.launched` event for each start the target accepts. It carries the started run's id and definition plus the effect id, so listing what a run launched reads that run's log alone.

  The index projectors store `launchedByRunId`, `launchedByEffectId`, and `correlationId` on run rows, and `listLaunched(runId)` returns the runs a run launched. Their version is now 3, so delivery replays history to fill the new columns, and `init` adds the columns to existing SQLite and Postgres tables.

  `useRunSummary` returns `launchedBy`. The debugger shows a Launched by link above the thread tree that opens the launching run at the requesting event, the event inspector links `runtime.run.launched` and `runtime.run.started` to the run on the other side, and `openRun` accepts a `{ seq }` target.

- 0ac83ab: Runs carry the caller's W3C trace context. `POST /runs` reads the `traceparent` and `tracestate` headers, and `start`, `startRun`, and `client.startRun` accept `trace`. A valid context is recorded on `runtime.run.started` and `startIdentity.trace`, then passed unchanged to effect handlers (`ctx.trace`), worker tasks (`task.trace`), and every launched or child run unless the launch sets its own.
- a1fa2c3: feat(projectors): project runs into a Postgres event log without blocking append

  Durable Object projectors are scheduled with `waitUntil` after the log commits. `postgresEventLog` stores each non-ephemeral envelope and a run index with status, launch links, and tenant attributes, and can rebuild that sink from the log.

- 0ac83ab: feat(cloudflare): run worker effects over Cloudflare Queues

  `cloudflareQueueWorker` sends each attempt to a queue as JSON, with the run's trace context and the attempt's deadlines; inputs over 100 KB travel as a blob reference and secrets stay off the queue. `queueConsumer` (push) and `createQueuePullConsumer` with `cloudflareQueuePullSource` (HTTP pull) run handlers that heartbeat, read secrets through the worker callback API, and stop when the run is cancelled. The consumer acks after `started`, so Looms owns retries; duplicate and stale deliveries are dropped, and dead-lettered messages are recovered by the schedule-to-start timeout. The pull consumer batches acks, backs off when idle, reports the backlog, and drains on `stop()`. `createMemoryQueue` gives tests the same lease and dead-letter behavior.

  In the runtime, `EffectWorker.dispatchSemantics: 'acknowledged'` fails a rejected dispatch under the retry policy instead of parking it as ambiguous, and creating a runtime fails if such a worker claims an effect without `retry.scheduleToStartTimeoutMs`. Worker tasks carry `deadlines`, and `maxInFlightWorkerEffects` caps the worker attempts one run has in flight.

- 0ac83ab: Runs accept immutable `attributes` and a `secrets` context. Attributes are recorded on `runtime.run.started`, the run state, and the run summary, and are passed to `authorize` when present. Secrets stay in a side store: they are available to effect handlers and in-process worker dispatch, and they are not written to events, snapshots, or run responses. A worker whose transport persists tasks reads them with `POST /runs/:runId/effects/:effectId/:attempt/secrets` (`client.workerSecrets`), which only answers the attempt that is currently running.
- 0ac83ab: feat(runtime): authorize browser event streams with a signed run grant

  `grantAuth` checks a short-lived HMAC grant from the `grant` query parameter or a `v1.` WebSocket subprotocol. The grant allows one principal to read one run, which is the credential a browser can send on EventSource or WebSocket. The Durable Object socket echoes a subprotocol grant on the upgrade, and `grantSubprotocol` gives other hosts the value to echo.

- c01d046: Add a schedule module so a cron, interval, or one-shot time can start a run, and so a deploy can update, pause, or retire that schedule without a new run id.
- 0ac83ab: feat(testing): replay recorded run logs in CI and document effect contracts

  Adds a production-shaped event-log corpus under `packages/testing/corpus`, folded
  deterministically in CI with `assertCorpusEntry`. Documents versioning effect
  types (`payments.charge@v2`) and worker `handles` so fleets can roll out beside
  each other without Temporal-style patches.

## 0.4.0

### Minor Changes

- 46be9ee: `LoomsRegister`, `RegisteredEvent`, and `AnyEventEnvelope` now live in `@swirls/looms/core`; `@swirls/looms/react` re-exports them, so existing `declare module '@swirls/looms/react'` registrations keep working. Standalone `defineProjection` reducers receive the registered event union, so client-only projections are typed without annotations. Registered event payloads were previously typed as `any`; they now carry their catalog types, so code that relied on `any` may need to narrow on `event.type` first.
- 46be9ee: `createFold`, `useEventFold`, `EventFoldDefinition`, and `foldEvents` in `@swirls/looms/react` are now `defineLiveFold`, `useLiveFold`, `LiveFoldDefinition`, and `foldLive(fold, events)`. A live fold always sees ephemeral events, so the `includeEphemeral` option is gone; use a projection for anything that does not need them. Live folds take an optional `shape` schema that infers their state type, and passing a projection where a live fold is expected is a type error.

  Live folds no longer see ephemeral events from an effect attempt that the runtime retried, so streamed text from a failed attempt disappears without reducer code. `@swirls/looms/core` exports the rule as `dropSupersededAttempts(events)`, with `retriedEffectId(event)`.

## 0.3.0

### Minor Changes

- 331ff55: `stopAgentTurn()` builds an `agent.turn.stopped` signal that ends the turn in progress without ending the run. A conversational agent aborts its in-flight model call or tool, cancels child threads its tool calls started, answers open tool calls with a stopped result, and waits for the next message. An agent session cancels its active turn and stays open. The debugger chat shows a Stop button while a turn is running.

  An interrupting `steer` now ends the turn the same way before it starts the next one, so it no longer leaves tool calls unanswered or tool children running.

  Cancelling a thread now cancels every live thread below it, and a signal interrupt also aborts in-flight work in the named thread's descendants.

  The new `turnActivity` projection reports whether the root agent thread has a turn in progress.

- 8da450e: `POST /runs/:id/cancel` and `client.cancel(runId, threadId?)` cancel a run or thread over HTTP. The debugger's Cancel button now uses it, so cancelling an in-flight agent turn stops the run instead of retrying the turn. Cancel stays available while a wake is running. `POST /runs/:id/wake` and `client.wake()` return `appended`, the number of events the run gained during the wake, and the debugger's Wake button reports it. Client run tables, the debugger, and projector indexes now mark a cancelled run as `cancelled` instead of `running`, and projector indexes mark a run that completed with an error as `failed` instead of `completed`. `RunRow.status` and `RunSummary.status` are typed as `RunStatus`, and `completedRunStatus()` reads the outcome of a `runtime.run.completed` payload.

  Signals sent to a completed, failed, or cancelled run now reject with `RunTerminalError` (HTTP 409) instead of being appended and ignored. Retrying a signal whose `idempotencyKey` was already accepted still succeeds. `useRunSummary` exposes `finished`, and the debugger disables the agent follow-up composer and approval decisions on finished runs.

- 6230fe1: `looms.fork(runId)`, `POST /runs/:id/fork`, and `client.fork()` start a new run that continues where a failed or cancelled run stopped. The fork copies the source's history up to the point it finished, keeping thread ids and sequence numbers, records `runtime.run.forked`, and re-issues the effects outstanding there. A cancelled agent re-runs the model call the cancel cut off; a failed run retries the effect whose failure ended it. Effects can declare `deterministic: true` so a fork retries the work behind them instead; workflow scheduling does. Forking a missing run rejects with `RunNotFoundError` (404 over HTTP). Actor and Durable Object hosts return 501. The debugger shows Continue on failed and cancelled runs, and `useRunSummary` reports `resumable` for them.

  `runtime.thread.cancelled` records `resumeSeq` on the thread a cancel targeted: the run's last seq before the cancellation began.

- 275e6a8: The projector index is keyed by run, so runs that share thread or approval ids stay apart. `getActor(runId, actorId?)` returns the run row by default or one of its threads, review rows carry `runId` instead of `actorId`, and the tables are now `looms_run_actors` and `looms_run_reviews`. The built-in index projectors moved to version 2, so delivery rebuilds them; the old `looms_actors` and `looms_reviews` tables are no longer written.

## 0.2.0

### Minor Changes

- 6ed3a5f: `vercelEvaluator({ provider, model })` resolves model ids through an AI SDK provider such as `createTypeSafeAi({ apiKey })`, so callers can use their own TypeSafe key instead of the AI Gateway.
- 6ed3a5f: Serve a debugger UI from `createLooms` with `debuggerUi()` from `@swirls/looms/debugger/server`. Modules ship their own debugger views from `@swirls/looms/agent/debugger`, `@swirls/looms/workflow/debugger`, and `@swirls/looms/approval/debugger`. `GET /definitions` lists the definitions and projections that UI can start and inspect, and `GET /runs/summaries` returns each run's status and definition.

  `@swirls/looms/debugger` also exports the building blocks the hosted UI uses, so module views can match it: `JsonTree` (collapsible JSON that expands JSON held in strings), `FollowList` (a virtualized list that follows new items), `Composer`, `Button`, `Input`, `Textarea`, `Select`, `PanelHeader`, `PanelTitle`, `EmptyState`, `Kbd`, and `StatusBadge`. To render `DebuggerShell` in your own app, import `@swirls/looms/debugger/styles.css` after Tailwind CSS v4. The stylesheet brings its theme and scans the kit and the built-in module views.

  Breaking changes:

  - Tool helpers and tool definitions no longer accept `inputSchema`. Pass `input` and the JSON Schema is derived from it.
  - `@swirls/looms/debugger` no longer exports `EventFamily`, `DEFAULT_FAMILIES`, `familyClass`, `familyFromPrefix`, `summarizeDomainEvent`, `summarizeEvent`, `searchText`, or `createDefaultCatalog`. Build a catalog with `createEventCatalog(plugins)` or use `defaultEventCatalog`.
  - `EventStreamCatalog.familyClass` is now `familyColor`, which returns a CSS color, and `searchText` is required.

## 0.1.0

### Minor Changes

- 2176eac: Add `defineKind` and `createKind` so custom startable types share the same `{ kind, name }` builder as `defineAgent` and `defineWorkflow`.
- a879e8b: Add `@swirls/looms/evaluator` so typed questions can score a run and branch a workflow. Pass a model id such as `typesafe-ai/jev`; the thread kind stays `evaluator`.

## 0.0.2

### Patch Changes

- 9f3fd62: Include the package changelog in published npm artifacts.

## 0.0.1

### Patch Changes

- e83496a: **BREAKING**: Modules own their definitions. Pass `workflow({ definitions: [checkout] })` / `agent({ definitions: [...] })` instead of a top-level `definitions` list on `createLooms`, `createRuntime`, actor cells/hosts, or Durable Objects. Omitting `modules` installs none (no longer defaults to agent/workflow/approval).

  **BREAKING**: `defineModule(options, setup)` returns the finished module. Returned `effects` / `threads` / `projections` / `definitions` are registered and exposed (e.g. `payments.effects.charge`). The old scope-only + `.build()` form is replaced by `createModuleScope` for multi-file authoring.

  Compose rejects duplicate definitions and definitions whose owning module does not implement the thread kind. Starting or spawning an unsupported kind fails before run events are written; folding an unsupported kind marks the thread failed instead of inventing empty state.

- ee5f92f: Initial 0.0.1 OSS release: durable Effect runtime for agents and workflows, S2 adapter, HTTP client, React bindings, CLI, optional projectors, and demo app.
- 4c8410e: Looms DX overhaul:

  - Add Standard Schema `input` typing and runtime validation for `defineAgent`, `defineWorkflow`, and `defineTool`.
  - Provide Promise-based `createLooms()` facade with lazy init, typed start overloads, and universal `fetch(req) -> Response | null`.
  - Add Looms-native event streaming directly against EventStore and `/runs/:id/events` (eliminating the dual-log S2 bridge).
  - Add `s2Lite()` / `startS2Lite()` auto-starting dev process manager.
  - Typed client generics for `createLoomsClient<typeof definitions>()`.
  - Single server setup for dev and prod in demo app with no `effect` dependency.

- 4c8410e: Introduce the generic `@swirls/looms/projectors` module. Implement `Projector` or use `memory()`,
  `postgres({ url })`, and `sqlite({ path })`. `createLooms({ projectors })` initializes projectors,
  wraps append, and disposes them. S2 helpers now take an explicit environment bag; `serveHttp` no
  longer reads `PORT`.
- f1cceb0: Optimize React SDK and Debugger for high-velocity event streaming:

  - **BREAKING (`@swirls/looms/react`)**: `useRunStore(runId, options)` is now a non-subscribing handle. Subscribe via fine-grained hooks (`useProjection`, `useRunEvents`, `useRunSummary`, `useThreadTree`, `useEventCounts`, `useEventBySeq`, `useLatestEvent`, `useEventFold`, `useRunSelector`). Removed `createLoomsHooks` and `pollIntervalMs` — use `LoomsRegister` or explicit `EventsOf<…>` generics instead.
  - **BREAKING (`@swirls/looms/react`)**: Materialized tables no longer include `events_log`; the event log lives only in `store.events()` / `EventIndex`. `StoreListener` is now `() => void` (re-read via store APIs).
  - **Incremental Projection Caching (`@swirls/looms/react`)**: `store.project(def)` and `useProjection` fold newly arrived events from cached state (O(batch)), preserving references when unchanged.
  - **Adaptive Coalescing (`@swirls/looms/react`)**: Default `coalesce: 'adaptive'` (macrotask when quiet, animation-frame under burst); also `frame`, `immediate`, `{ delayMs }`. Notify scheduling lives in `createNotifyScheduler`. Added `store.flush()`.
  - **Shared `EventIndex` (`@swirls/looms/core`)**: Append-only thread/seq/count/latest indexes with lazy snapshots; used by the React client store and the debugger.
  - **Debugger (`@swirls/looms/debugger`)**: Virtualized `EventStream` with stable default catalog, catalog-aware meta cache, and `useMemo` visibility filtering.

- e398380: Publish the React integration at `@swirls/looms/react` and drop the former LiveStore protocol names.

  - Package and React provider are now `@swirls/looms/react` / `LoomsProvider`.
  - Live event HTTP is `GET /runs/:id/events` with SSE content negotiation. Wire batches are Looms event envelopes.
  - `LiveStoreGlobalEncoded` is now `EncodedLoomsEvent`.
