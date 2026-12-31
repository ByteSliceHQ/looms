import { Option, Schema } from 'effect'

import { AttachmentSchema, MessageSchema } from '@looms/agent'
import {
  DEFAULT_DEFINITION_VERSION,
  createKind,
  type DefinitionRef,
  type JsonValue,
} from '@looms/core'
import { DEFAULT_MIN_INTERVAL_MS, ScheduleSpecSchema } from '@looms/schedule'

import { DelegationRecordSchema, DelegationSummarySchema } from './delegations'

const botKind = createKind('bot')

export const DEFAULT_TRANSCRIPT_WINDOW = 40

export const TurnConcurrencyPolicySchema = Schema.Union([
  Schema.Literal('queue'),
  Schema.Literal('coalesce'),
  Schema.Literal('steer'),
  Schema.Literal('interrupt'),
])
export type TurnConcurrencyPolicy = Schema.Schema.Type<typeof TurnConcurrencyPolicySchema>

export const BotStartSchema = Schema.Union([
  Schema.Struct({
    /** Transcript id to read and append to. Defaults to the bot's run id. */
    transcript: Schema.optional(Schema.String),
    /** Memory id to assemble and consolidate with. Defaults to the bot's run id. */
    memory: Schema.optional(Schema.String),
  }),
  Schema.Null,
])
export type BotStart = Schema.Schema.Type<typeof BotStartSchema>

export const BotAgentRefSchema = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  version: Schema.optional(Schema.String),
})
export type BotAgentRef = Schema.Schema.Type<typeof BotAgentRefSchema>

export interface BotDefinition<TName extends string = string> extends DefinitionRef {
  readonly kind: 'bot'
  readonly name: TName
  readonly version: string
  readonly description?: string
  readonly input: typeof BotStartSchema
  /** The Looms agent definition launched for each turn. */
  readonly agent: DefinitionRef
  /** Optional bot-level guidance prepended to every turn's assembled system context. */
  readonly instructions?: string
  /** How user messages arriving mid-turn are handled. Defaults to `'coalesce'`. */
  readonly onConcurrentMessage: TurnConcurrencyPolicy
  /** How many recent transcript entries are read for `memory.assemble`. Defaults to 40. */
  readonly transcriptWindow: number
  /** Whether proactive triggers (watches, notifications, delegations) may stay silent. Defaults to true. */
  readonly silentProactiveTurns: boolean
  /** Minimum gap between recurring watch fires. Defaults to `DEFAULT_MIN_INTERVAL_MS` (60s). */
  readonly minWatchIntervalMs: number
}

export type AnyBotDefinition = BotDefinition

export function defineBot<TName extends string>(def: {
  readonly name: TName
  readonly version?: string
  readonly description?: string
  readonly agent: DefinitionRef
  readonly instructions?: string
  readonly onConcurrentMessage?: TurnConcurrencyPolicy
  readonly transcriptWindow?: number
  readonly silentProactiveTurns?: boolean
  readonly minWatchIntervalMs?: number
}): BotDefinition<TName> {
  if (def.name.trim() === '') {
    throw new Error('Bot name cannot be empty')
  }

  const transcriptWindow = def.transcriptWindow ?? DEFAULT_TRANSCRIPT_WINDOW

  if (!Number.isInteger(transcriptWindow) || transcriptWindow <= 0) {
    throw new Error(`Bot "${def.name}" transcriptWindow must be a positive integer`)
  }

  const minWatchIntervalMs = def.minWatchIntervalMs ?? DEFAULT_MIN_INTERVAL_MS

  if (!Number.isFinite(minWatchIntervalMs) || minWatchIntervalMs < 0) {
    throw new Error(`Bot "${def.name}" minWatchIntervalMs must be a non-negative finite number`)
  }

  return botKind.define({
    ...def,
    version: def.version ?? DEFAULT_DEFINITION_VERSION,
    input: BotStartSchema,
    onConcurrentMessage: def.onConcurrentMessage ?? 'coalesce',
    transcriptWindow,
    silentProactiveTurns: def.silentProactiveTurns ?? true,
    minWatchIntervalMs,
  })
}

export const BotWatchSummarySchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  spec: ScheduleSpecSchema,
  prompt: Schema.String,
  nextAt: Schema.NullOr(Schema.Finite),
  fireCount: Schema.Finite,
  maxFires: Schema.optional(Schema.NullOr(Schema.Finite)),
})
export type BotWatchSummary = Schema.Schema.Type<typeof BotWatchSummarySchema>

/** Input passed to each turn agent run. `history`, `prompt`, and `attachments` are read natively by `@looms/agent`. */
export const BotTurnActivationSchema = Schema.Struct({
  prompt: Schema.String,
  history: Schema.Array(MessageSchema),
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
  bot: Schema.Struct({
    name: Schema.String,
    runId: Schema.String,
    transcriptId: Schema.String,
    memoryId: Schema.String,
    generation: Schema.Finite,
    turn: Schema.Finite,
    silentAllowed: Schema.Boolean,
    minWatchIntervalMs: Schema.Finite,
    availableDelegations: Schema.Array(DelegationSummarySchema),
    delegations: Schema.Array(DelegationRecordSchema),
    watches: Schema.Array(BotWatchSummarySchema),
  }),
})
export type BotTurnActivation = Schema.Schema.Type<typeof BotTurnActivationSchema>

const decodeBotTurn = Schema.decodeUnknownOption(BotTurnActivationSchema)

/** Read the bot activation context from a turn agent's input, or null for non-bot runs. */
export function readBotTurn(input: JsonValue | undefined): BotTurnActivation | null {
  return input === undefined ? null : Option.getOrNull(decodeBotTurn(input))
}
