import { Effect, Option, Predicate, Schema } from 'effect'

import {
  DEFAULT_DEFINITION_VERSION,
  EventInputSchema,
  RuntimeEffectSchema,
  type EventInput,
  type JsonValue,
  type RuntimeEffect,
} from '@looms/core'

export const ToolCallSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  arguments: Schema.Json,
})
export type ToolCall = Schema.Schema.Type<typeof ToolCallSchema>

export const MessageRoleSchema = Schema.Union([
  Schema.Literal('system'),
  Schema.Literal('user'),
  Schema.Literal('assistant'),
  Schema.Literal('tool'),
])
export type MessageRole = Schema.Schema.Type<typeof MessageRoleSchema>

/**
 * A file that travels with a message: an image, a recording, a document. The event log holds
 * only this reference. The bytes stay wherever the application stored them, and the LLM adapter
 * reads them back by `id` (or from `url`) when it builds a model call.
 */
export const AttachmentSchema = Schema.Struct({
  /** The application's handle on the stored bytes. */
  id: Schema.String,
  /** IANA media type, e.g. `image/png`. */
  mediaType: Schema.String,
  name: Schema.optional(Schema.String),
  /** Size in bytes. */
  size: Schema.optional(Schema.Finite),
  /** Where a model provider can fetch the bytes itself, when the application has such a URL. */
  url: Schema.optional(Schema.String),
  /** Optional short text excerpt for text/code/log files so readers can preview before opening. */
  preview: Schema.optional(Schema.String),
})
export type Attachment = Schema.Schema.Type<typeof AttachmentSchema>

/**
 * One stretch of a model's thinking, kept so the next call can hand it back. `metadata` is what
 * the provider sent beside the text, by provider name, such as a signature. It goes back as it came.
 */
export const ReasoningPartSchema = Schema.Struct({
  text: Schema.String,
  metadata: Schema.optional(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
  ),
})
export type ReasoningPart = Schema.Schema.Type<typeof ReasoningPartSchema>

export const MessageSchema = Schema.Struct({
  role: MessageRoleSchema,
  content: Schema.String,
  /**
   * What the model thought before an assistant message, for adapters to send back with it. A
   * model that is not shown its own thinking works the same things out again on every call.
   */
  reasoning: Schema.optional(Schema.Array(ReasoningPartSchema)),
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
  toolCallId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  toolCalls: Schema.optional(Schema.mutable(Schema.Array(ToolCallSchema))),
  /**
   * Set on a user line that tells the agent something instead of asking for it, such as another
   * agent's report. Compaction keeps the latest request, and a report is not one.
   */
  report: Schema.optional(Schema.Boolean),
  /** The id of the message a steer added this line for, so the steer can be withdrawn. */
  messageId: Schema.optional(Schema.String),
})
export type Message = Schema.Schema.Type<typeof MessageSchema>

/**
 * The conversation of a run's root agent. `rootThreadId` is set once the run has started; lines
 * of any other thread, such as an agent the root spawned as a tool, are left out.
 */
export const ConversationSchema = Schema.Struct({
  lines: Schema.mutable(Schema.Array(MessageSchema)),
  rootThreadId: Schema.optional(Schema.String),
})
export type ConversationState = Schema.Schema.Type<typeof ConversationSchema>

/**
 * Tokens one model call used. `input` counts every prompt token, cached ones included, so
 * `cacheRead` and `cacheWrite` are the parts of it the provider served from or wrote to its
 * prompt cache. `reasoning` is the part of `output` the model spent thinking, where the provider
 * reports it. `model` is the model that served the call, which can differ from the one asked for.
 */
export const TokenUsageSchema = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.optional(Schema.Finite),
  cacheWrite: Schema.optional(Schema.Finite),
  reasoning: Schema.optional(Schema.Finite),
  model: Schema.optional(Schema.String),
})
export type TokenUsage = Schema.Schema.Type<typeof TokenUsageSchema>

/** Run-wide totals of every model call's usage. */
export const TokenTotalsSchema = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.optional(Schema.Finite),
  cacheWrite: Schema.optional(Schema.Finite),
  reasoning: Schema.optional(Schema.Finite),
})
export type TokenTotals = Schema.Schema.Type<typeof TokenTotalsSchema>

/** `total` plus `part`, left absent until some call reports the part. */
function sumPart(total: number | undefined, part: number | undefined): number | undefined {
  return part === undefined ? total : (total ?? 0) + part
}

/** Totals with one more call's usage added. */
export function addTokenTotals(totals: TokenTotals, usage: TokenUsage): TokenTotals {
  return {
    input: totals.input + usage.input,
    output: totals.output + usage.output,
    cacheRead: sumPart(totals.cacheRead, usage.cacheRead),
    cacheWrite: sumPart(totals.cacheWrite, usage.cacheWrite),
    reasoning: sumPart(totals.reasoning, usage.reasoning),
  }
}

/** One reply, as the `agentReplies` projection keeps it. */
export const ReplySummarySchema = Schema.Struct({
  turn: Schema.Finite,
  seq: Schema.Finite,
  status: Schema.Literals(['answered', 'stopped', 'failed']),
  text: Schema.String,
  output: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.String),
})
export type ReplySummary = Schema.Schema.Type<typeof ReplySummarySchema>

/**
 * The replies of a run's root agent: the latest, and each by the message id it answered, so a
 * host that sent a message can read its answer without replaying the run.
 */
export const AgentRepliesSchema = Schema.Struct({
  rootThreadId: Schema.optional(Schema.String),
  last: Schema.NullOr(ReplySummarySchema),
  byMessage: Schema.Record(Schema.String, ReplySummarySchema),
})
export type AgentReplies = Schema.Schema.Type<typeof AgentRepliesSchema>

export const TurnActivitySchema = Schema.Struct({
  rootThreadId: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
})
export type TurnActivity = Schema.Schema.Type<typeof TurnActivitySchema>

export const ThreadStartedPayloadSchema = Schema.Struct({
  definitionName: Schema.optional(Schema.String),
  definitionVersion: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
  ),
  input: Schema.optional(Schema.Unknown),
})

export const PendingEffectToolSchema = Schema.Struct({
  toolCallId: Schema.String,
  name: Schema.String,
})

export interface PendingEffectTool {
  toolCallId: string
  name: string
}

export const AgentPendingSpawnSchema = Schema.Struct({
  childThreadId: Schema.String,
  kind: Schema.String,
  definitionName: Schema.String,
  definitionVersion: Schema.String,
  toolCallId: Schema.String,
  input: Schema.Json,
  depth: Schema.optional(Schema.Finite),
  childRunId: Schema.optional(Schema.String),
  toolName: Schema.optional(Schema.String),
})

export interface AgentPendingSpawn {
  readonly childThreadId: string
  readonly kind: string
  readonly definitionName: string
  readonly definitionVersion: string
  readonly toolCallId: string
  readonly input: JsonValue
  readonly depth?: number
  /** Set when the child is a run of its own, launched under this id. */
  readonly childRunId?: string
  /** The tool the model called, which names the result. Absent in older snapshots. */
  readonly toolName?: string
}

export const AgentPendingEffectsSchema = Schema.Struct({
  toolCallId: Schema.String,
  effects: Schema.mutable(Schema.Array(RuntimeEffectSchema)),
  waitOn: Schema.optional(
    Schema.Struct({
      type: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
      match: Schema.optional(Schema.Json),
    }),
  ),
})

export interface AgentPendingEffects {
  readonly toolCallId: string
  readonly effects: RuntimeEffect[]
  readonly waitOn?: { type: string | readonly string[]; match?: JsonValue }
}

export const AgentPendingEmitSchema = Schema.Struct({
  id: Schema.String,
  event: EventInputSchema,
})

export interface AgentPendingEmit {
  readonly id: string
  readonly event: EventInput
}

/** Replies in a row that were cut off at the output limit: how many, and the text they gave. */
export const CutOffRepliesSchema = Schema.Struct({
  count: Schema.Finite,
  text: Schema.String,
})
export type CutOffReplies = Schema.Schema.Type<typeof CutOffRepliesSchema>

export const AgentStateSchema = Schema.Struct({
  definitionName: Schema.optional(Schema.String),
  definitionVersion: Schema.optional(Schema.String),
  lines: Schema.mutable(Schema.Array(MessageSchema)),
  pendingToolCalls: Schema.mutable(Schema.Array(ToolCallSchema)),
  executingToolCalls: Schema.mutable(Schema.Array(ToolCallSchema)),
  pendingSpawns: Schema.mutable(Schema.Array(AgentPendingSpawnSchema)),
  pendingEffects: Schema.mutable(Schema.Array(AgentPendingEffectsSchema)),
  pendingEmits: Schema.mutable(Schema.Array(AgentPendingEmitSchema)),
  needsLlmCall: Schema.Boolean,
  turn: Schema.Finite,
  maxTurns: Schema.Finite,
  depth: Schema.Finite,
  structuredOutput: Schema.optional(Schema.NullOr(Schema.Json)),
  alreadyCompactedTurns: Schema.optional(Schema.mutable(Schema.Array(Schema.Finite))),
  lastInputTokens: Schema.optional(Schema.Finite),
  closesAt: Schema.optional(Schema.Finite),
  closing: Schema.optional(Schema.Boolean),
  pendingSteer: Schema.NullOr(MessageSchema),
  input: Schema.Json,
  output: Schema.NullOr(Schema.Json),
  pendingEffectTools: Schema.Record(Schema.String, PendingEffectToolSchema),
  consumedSteerMessageIds: Schema.mutable(Schema.Array(Schema.String)),
  abandonedChildThreadIds: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  abandonedChildRunIds: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  awaitingReply: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  deferWake: Schema.optional(Schema.Boolean),
  midCallMessages: Schema.optional(Schema.mutable(Schema.Array(MessageSchema))),
  turnsBeforeMessage: Schema.optional(Schema.Finite),
  cutOff: Schema.optional(CutOffRepliesSchema),
  queuedSteers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
})

export interface AgentState {
  definitionName?: string
  definitionVersion?: string
  lines: Message[]
  pendingToolCalls: ToolCall[]
  executingToolCalls: ToolCall[]
  pendingSpawns: AgentPendingSpawn[]
  pendingEffects: AgentPendingEffects[]
  pendingEmits: AgentPendingEmit[]
  needsLlmCall: boolean
  turn: number
  maxTurns: number
  depth: number
  structuredOutput?: JsonValue | null
  alreadyCompactedTurns?: number[]
  /** Input tokens the latest model call reported; cleared when the conversation is compacted. */
  lastInputTokens?: number
  /** When an idle conversation closes, set by its latest reply and cleared by the next message. */
  closesAt?: number
  /** The idle timer fired on an idle conversation: the thread completes. */
  closing?: boolean
  pendingSteer: Message | null
  input: JsonValue
  output: JsonValue | null
  pendingEffectTools: { [causingSeq: string]: PendingEffectTool }
  consumedSteerMessageIds: string[]
  /**
   * Children of an abandoned turn that still need cancelling, cleared when the next turn starts.
   * Optional so snapshots taken before turns could be abandoned still fold.
   */
  abandonedChildThreadIds?: string[]
  /** Runs an abandoned turn's tools launched, still to cancel. Optional for older snapshots. */
  abandonedChildRunIds?: string[]
  /**
   * Ids of the messages received since the last `agent.reply`, oldest first. The next reply names
   * them in `answered`. Optional so snapshots taken before replies were correlated still fold.
   */
  awaitingReply?: string[]
  /**
   * Set when a steer arrived during the LLM call. Honored by `agent.turn.settled` after the
   * rest of the turn's events so we do not schedule the next call before `agent.message`.
   */
  deferWake?: boolean
  /**
   * User/system lines that arrived after the LLM call began. Re-attached after compaction so a
   * mid-call steer is not lost when `lines` are replaced.
   */
  midCallMessages?: Message[]
  /**
   * Value of `turn` when the latest user message arrived. A conversational agent counts
   * `maxTurns` from here, so the limit bounds one message and not the whole conversation.
   * Optional so snapshots taken before the count was per message still fold.
   */
  turnsBeforeMessage?: number
  /**
   * Set while the agent goes on from replies cut off at the output limit, and cleared once a
   * reply calls a tool or the exchange ends. Optional for older snapshots.
   */
  cutOff?: CutOffReplies
  /**
   * Ids of the steers in `lines` that no model call has been asked to read yet, oldest first. They
   * can still be withdrawn; `agent.steer.sent` names them once a call is asked for. Optional so
   * snapshots taken before steers could be withdrawn still fold.
   */
  queuedSteers?: string[]
}

export const AgentMessageDeliverySchema = Schema.Literals(['steer', 'followUp', 'nextTurn'])
export type AgentMessageDelivery = Schema.Schema.Type<typeof AgentMessageDeliverySchema>

export const InboxTurnStatusSchema = Schema.Literals(['completed', 'failed', 'cancelled'])
export type InboxTurnStatus = Schema.Schema.Type<typeof InboxTurnStatusSchema>

export const InboxMessageSchema = Schema.Struct({
  messageId: Schema.String,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
  delivery: Schema.optional(AgentMessageDeliverySchema),
  steeredIntoMessageId: Schema.optional(Schema.String),
})

export interface InboxMessage {
  readonly messageId: string
  readonly text: string
  readonly attachments?: readonly Attachment[]
  readonly delivery?: AgentMessageDelivery
  readonly steeredIntoMessageId?: string
}

export const InboxActiveTurnSchema = Schema.Struct({
  messageId: Schema.String,
  childThreadId: Schema.String,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
})

export interface InboxActiveTurn {
  readonly messageId: string
  readonly childThreadId: string
  readonly text: string
  readonly attachments?: readonly Attachment[]
}

export const InboxClosureSchema = Schema.Struct({
  messageId: Schema.String,
  status: InboxTurnStatusSchema,
  error: Schema.optional(Schema.String),
})

export interface InboxClosure {
  readonly messageId: string
  readonly status: InboxTurnStatus
  readonly error?: string
}

export const InboxStateSchema = Schema.Struct({
  definitionName: Schema.String,
  definitionVersion: Schema.String,
  pendingMessages: Schema.mutable(Schema.Array(InboxMessageSchema)),
  nextTurnMessages: Schema.mutable(Schema.Array(InboxMessageSchema)),
  processedMessageIds: Schema.mutable(Schema.Array(Schema.String)),
  activeTurn: Schema.NullOr(InboxActiveTurnSchema),
  pendingSteerDeliveries: Schema.mutable(Schema.Array(InboxMessageSchema)),
  pendingClosures: Schema.mutable(Schema.Array(InboxClosureSchema)),
  lastSequence: Schema.Finite,
  idleTimeoutMs: Schema.Finite,
  idleDeadlineAt: Schema.NullOr(Schema.Finite),
  parked: Schema.Boolean,
  cancelling: Schema.Boolean,
})

export interface InboxState {
  readonly definitionName: string
  readonly definitionVersion: string
  readonly pendingMessages: InboxMessage[]
  readonly nextTurnMessages: InboxMessage[]
  readonly processedMessageIds: string[]
  readonly activeTurn: InboxActiveTurn | null
  readonly pendingSteerDeliveries: InboxMessage[]
  readonly pendingClosures: InboxClosure[]
  readonly lastSequence: number
  readonly idleTimeoutMs: number
  readonly idleDeadlineAt: number | null
  readonly parked: boolean
  readonly cancelling: boolean
}

export interface InboxSnapshot {
  readonly activeTurnId: string | null
  readonly activeChildThreadId: string | null
  readonly pendingMessageCount: number
  readonly nextTurnHeldCount: number
  readonly processedMessageIds: readonly string[]
  readonly lastSequence: number
  readonly parked: boolean
}

/** A user line, carrying `attachments` only when there are some. */
export function userLine(content: string, attachments?: readonly Attachment[]): Message {
  return attachments && attachments.length > 0
    ? { role: 'user', content, attachments }
    : { role: 'user', content }
}

const isAttachment = Schema.is(AttachmentSchema)

/** The attachments in untyped JSON, dropping anything that is not one. */
export function attachmentsFrom(value: JsonValue | undefined): Attachment[] {
  return Array.isArray(value) ? value.filter((item) => isAttachment(item)) : []
}

/** `{ attachments }` when `value` holds any, for spreading into a record that omits empty lists. */
export function attachmentsField(value: JsonValue | undefined): { attachments?: Attachment[] } {
  const attachments = attachmentsFrom(value)

  return attachments.length > 0 ? { attachments } : {}
}

/** The first user line of an agent started on `input`: a string, or `{ text | task | topic | prompt, attachments? }`. */
const decodeHistory = Schema.decodeUnknownOption(Schema.Array(MessageSchema))

/**
 * The conversation an input carries on from: `history`, an earlier conversation's messages, when
 * the input is an object that has one. A host continuing a closed conversation in a new run puts
 * it there.
 */
export function historyOf(input: JsonValue): readonly Message[] {
  return Predicate.isObject(input) && input.history !== undefined
    ? Option.getOrElse(decodeHistory(input.history), () => [])
    : []
}

/** The lines an agent starts on: any carried `history`, then the input's own message. */
export function inputToLines(input: JsonValue): Message[] {
  const line = inputToLine(input)

  return line === null ? [...historyOf(input)] : [...historyOf(input), line]
}

export function inputToLine(input: JsonValue): Message | null {
  if (input === null) {
    return null
  }

  if (Predicate.isString(input)) {
    return { role: 'user', content: input }
  }

  if (Predicate.isObject(input)) {
    // Input shaped `{ text, attachments }` starts the agent on a message with files.
    const attachments = attachmentsFrom(input.attachments)

    for (const key of ['text', 'task', 'topic', 'prompt'] as const) {
      const content = input[key]

      if (Predicate.isString(content)) {
        return userLine(content, attachments)
      }
    }
  }

  return { role: 'user', content: JSON.stringify(input) }
}
