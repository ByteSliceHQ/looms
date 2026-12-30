import { Effect, Schema } from 'effect'

import { DEFAULT_DEFINITION_VERSION, defineEventCatalog, RuntimeEffectSchema } from '@looms/core'

import { AttachmentSchema, MessageSchema, TokenUsageSchema, ToolCallSchema } from './types'

export const AgentMessageReceivedPayloadSchema = Schema.Struct({
  message: MessageSchema,
  /** The caller's id for the message. The `agent.reply` that answers it names it in `answered`. */
  messageId: Schema.optional(Schema.String),
})

export const AgentTurnStartedPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  /** Snapshot of `lines.length` when the LLM call began. Used to detect mid-call steers. */
  messageCount: Schema.optional(Schema.Finite),
})

export const AgentTurnSettledPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  /**
   * Messages that arrived while the call ran and that the model read before it ended, as an
   * adapter reported them: the agent does not take another turn for them.
   */
  deliveredMessageIds: Schema.optional(Schema.Array(Schema.String)),
})

export const AgentTurnTextDeltaPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  delta: Schema.String,
})

/** Ephemeral: a piece of what the model thinks before it replies, where its provider shows it. */
export const AgentTurnThinkingDeltaPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  delta: Schema.String,
})

/**
 * Ephemeral: the model call failed for a transient reason and is made again after `delayMs`.
 * Text and thinking this turn streamed before it is void.
 */
export const AgentTurnRetryingPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  attempt: Schema.Finite,
  error: Schema.String,
  delayMs: Schema.Finite,
})

export const AgentMessageEventPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  message: MessageSchema,
  usage: Schema.optional(TokenUsageSchema),
})

/**
 * The turn's reply, the `agent.message` before this event, reached the model's output limit with
 * no tool call. `count` is how many replies in a row have. When the agent `continues`, its next
 * turn tells the model it was cut off; otherwise the exchange ends with a `failed` reply.
 */
export const AgentTurnCutOffPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  count: Schema.Finite,
  continues: Schema.Boolean,
})

export const AgentToolCallRequestedPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  toolCall: ToolCallSchema,
})

export const AgentToolResultPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  toolCallId: Schema.String,
  name: Schema.String,
  result: Schema.NullOr(Schema.Json),
  error: Schema.NullOr(Schema.String),
})

/** Ephemeral: what a running tool reports before its result, such as a step or a percentage. */
export const AgentToolProgressPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  toolCallId: Schema.String,
  name: Schema.String,
  message: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Json),
})

export const AgentReplyStatusSchema = Schema.Literals(['answered', 'stopped', 'failed'])

/**
 * The end of one exchange: the agent answered, its turn was stopped, or it could not answer.
 * A conversational agent stays open after any of them. `answered` lists the ids of the messages
 * this reply covers, in the order they arrived, and `replyTo` is the latest of them, for a wait
 * that matches one message. `output` is the structured output when the agent declares one.
 */
export const AgentReplyPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  status: AgentReplyStatusSchema,
  text: Schema.String,
  answered: Schema.Array(Schema.String),
  replyTo: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.String),
  /** When the conversation closes if no message arrives first, from the agent's `idleTimeoutMs`. */
  closesAt: Schema.optional(Schema.Finite),
})

export const AgentSteeredPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  messageId: Schema.optional(Schema.String),
  message: MessageSchema,
  interrupt: Schema.optional(Schema.Boolean),
})

/** Steers a model call was asked to read: they can no longer be withdrawn. */
export const AgentSteerSentPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  messageIds: Schema.Array(Schema.String),
})

/** Asks an agent to take back a steer it has not sent to its model yet. */
export const AgentSteerWithdrawRequestedPayloadSchema = Schema.Struct({
  messageId: Schema.String,
})

/** A steer was taken back before any model call read it. */
export const AgentSteerWithdrawnPayloadSchema = Schema.Struct({
  messageId: Schema.String,
})

/**
 * A steer could not be taken back: a model call was already asked to read it (`sent`), or the
 * agent has no steer with that id (`unknown`).
 */
export const AgentSteerWithdrawRefusedPayloadSchema = Schema.Struct({
  messageId: Schema.String,
  reason: Schema.Union([Schema.Literal('sent'), Schema.Literal('unknown')]),
})

export const InboxDeliverySchema = Schema.Union([
  Schema.Literal('steer'),
  Schema.Literal('followUp'),
  Schema.Literal('nextTurn'),
])

export const AgentTurnStoppedPayloadSchema = Schema.Struct({})

export const InboxMessageSubmittedPayloadSchema = Schema.Struct({
  messageId: Schema.String,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
  delivery: Schema.optional(InboxDeliverySchema),
  activeChildThreadId: Schema.optional(Schema.String),
})

export const InboxSteerDeliveredPayloadSchema = Schema.Struct({
  messageId: Schema.String,
  activeMessageId: Schema.String,
})

export const InboxTurnStartedPayloadSchema = Schema.Struct({
  messageId: Schema.String,
  childThreadId: Schema.String,
})

export const InboxTurnClosedPayloadSchema = Schema.Struct({
  messageId: Schema.String,
  status: Schema.Union([
    Schema.Literal('completed'),
    Schema.Literal('failed'),
    Schema.Literal('cancelled'),
  ]),
  error: Schema.optional(Schema.String),
})

export const InboxCancelRequestedPayloadSchema = Schema.Struct({})

export const AgentSpawnRequestedPayloadSchema = Schema.Struct({
  childThreadId: Schema.String,
  kind: Schema.String,
  definitionName: Schema.String,
  definitionVersion: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
  ),
  toolCallId: Schema.String,
  input: Schema.Json,
  depth: Schema.optional(Schema.Finite),
  /** `run` launches the child as a run of its own instead of a thread of this run. */
  execution: Schema.optional(Schema.Literals(['thread', 'run'])),
  /** The child run's id, derived from this run and the tool call, when `execution` is `run`. */
  childRunId: Schema.optional(Schema.String),
})

/** Sent by a parent agent to a team member it spawned, so the depth limit survives nesting. */
export const AgentLineagePayloadSchema = Schema.Struct({
  depth: Schema.Finite,
})

export const AgentContextCompactedPayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  originalCount: Schema.Finite,
  compactedCount: Schema.Finite,
  summary: Schema.optional(Schema.String),
  reason: Schema.optional(
    Schema.Union([
      Schema.Literal('overflow'),
      Schema.Literal('manual'),
      Schema.Literal('threshold'),
    ]),
  ),
  messages: Schema.optional(Schema.Array(MessageSchema)),
})

export const AgentTurnUsagePayloadSchema = Schema.Struct({
  turn: Schema.Finite,
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.optional(Schema.Finite),
  cacheWrite: Schema.optional(Schema.Finite),
  reasoning: Schema.optional(Schema.Finite),
  model: Schema.optional(Schema.String),
})

export const AgentEffectsRequestedPayloadSchema = Schema.Struct({
  toolCallId: Schema.String,
  effects: Schema.Array(RuntimeEffectSchema),
  waitOn: Schema.optional(
    Schema.Struct({
      type: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
      match: Schema.optional(Schema.Json),
    }),
  ),
})

export const agentCatalog = defineEventCatalog('agent', {
  'message.received': AgentMessageReceivedPayloadSchema,
  'turn.started': AgentTurnStartedPayloadSchema,
  'turn.settled': AgentTurnSettledPayloadSchema,
  'turn.text_delta': AgentTurnTextDeltaPayloadSchema,
  'turn.thinking_delta': AgentTurnThinkingDeltaPayloadSchema,
  'turn.retrying': AgentTurnRetryingPayloadSchema,
  'turn.cut_off': AgentTurnCutOffPayloadSchema,
  message: AgentMessageEventPayloadSchema,
  'tool_call.requested': AgentToolCallRequestedPayloadSchema,
  'tool.result': AgentToolResultPayloadSchema,
  'tool.progress': AgentToolProgressPayloadSchema,
  reply: AgentReplyPayloadSchema,
  steered: AgentSteeredPayloadSchema,
  'steer.sent': AgentSteerSentPayloadSchema,
  'steer.withdraw.requested': AgentSteerWithdrawRequestedPayloadSchema,
  'steer.withdrawn': AgentSteerWithdrawnPayloadSchema,
  'steer.withdraw_refused': AgentSteerWithdrawRefusedPayloadSchema,
  'turn.stopped': AgentTurnStoppedPayloadSchema,
  'inbox.message.submitted': InboxMessageSubmittedPayloadSchema,
  'inbox.steer.delivered': InboxSteerDeliveredPayloadSchema,
  'inbox.turn.started': InboxTurnStartedPayloadSchema,
  'inbox.turn.closed': InboxTurnClosedPayloadSchema,
  'inbox.cancel.requested': InboxCancelRequestedPayloadSchema,
  'spawn.requested': AgentSpawnRequestedPayloadSchema,
  'effects.requested': AgentEffectsRequestedPayloadSchema,
  lineage: AgentLineagePayloadSchema,
  'context.compacted': AgentContextCompactedPayloadSchema,
  'turn.usage': AgentTurnUsagePayloadSchema,
})
