import { Predicate, Schema } from 'effect'

import { asEffectsTool, defineTool, type ToolLike } from '@looms/agent'
import { invoke, typeIds, type JsonValue, type LoomsIds, type SchemaInput } from '@looms/core'

import { readBotTurn, type BotTurnActivation } from './definitions'
import {
  DelegateCancelArgsSchema,
  DelegateMessageArgsSchema,
  DelegateStartArgsSchema,
  ForgetArgsSchema,
  RecallArgsSchema,
  RememberArgsSchema,
  StaySilentArgsSchema,
  WatchCancelArgsSchema,
  WatchCreateArgsSchema,
  delegateCancelToolEffect,
  delegateMessageToolEffect,
  delegateStartToolEffect,
  forgetToolEffect,
  recallToolEffect,
  rememberToolEffect,
  staySilentToolEffect,
  watchCancelToolEffect,
  watchCreateToolEffect,
} from './effects'

function botEffectsTool(def: {
  readonly name: string
  readonly description: string
  readonly input: SchemaInput
  readonly effectType: string
  readonly answer: string
  readonly extra: (ctx: { readonly toolCallId: string; readonly ids: LoomsIds }) => {
    readonly [key: string]: JsonValue
  }
}): ToolLike {
  return asEffectsTool({
    name: def.name,
    description: def.description,
    input: def.input,
    effects: (args: JsonValue, ctx) => {
      const fields = Predicate.isObject(args) ? args : {}

      return [
        invoke(def.effectType, {
          ...fields,
          ...def.extra(ctx),
          callId: ctx.toolCallId,
        }),
      ]
    },
    waitOn: (ctx) => ({
      type: [def.answer, 'bot.tool.rejected'],
      match: { callId: ctx.toolCallId },
    }),
  })
}

export interface BotToolsOptions {
  /** Include explicit memory tools (`bot_memory_remember`, `bot_memory_recall`, `bot_memory_forget`). Defaults to true. */
  readonly memory?: boolean
  /** Include delegation orchestration tools. Defaults to true when delegation adapters exist or delegations are tracked. */
  readonly delegations?: boolean
  /** Include watch/reminder scheduling tools. Defaults to true. */
  readonly watches?: boolean
  /** Include `bot_stay_silent` tool on proactive turns. Defaults to true. */
  readonly silent?: boolean
}

/**
 * Build the Looms agent tools bound to a specific bot turn activation.
 * Pass `botTools` directly as an agent's `resolveTools`, or call `buildBotTools(activation)` when
 * composing alongside your own domain tools.
 */
export function buildBotTools(
  activation: BotTurnActivation,
  _ids: LoomsIds = typeIds,
  options: BotToolsOptions = {},
): ToolLike[] {
  const { bot } = activation
  const tools: ToolLike[] = []

  if (options.memory !== false) {
    tools.push(
      botEffectsTool({
        name: 'bot_memory_remember',
        description:
          'Save a durable fact, user preference, or decision to long-term memory so it is recalled in future conversations.',
        input: RememberArgsSchema,
        effectType: rememberToolEffect.type,
        answer: 'bot.memory.remembered',
        extra: () => ({ memoryId: bot.memoryId }),
      }),
      botEffectsTool({
        name: 'bot_memory_recall',
        description:
          'Search long-term memory for previously saved facts, preferences, or decisions by query or tags.',
        input: RecallArgsSchema,
        effectType: recallToolEffect.type,
        answer: 'bot.memory.recalled',
        extra: () => ({ memoryId: bot.memoryId }),
      }),
      botEffectsTool({
        name: 'bot_memory_forget',
        description: 'Remove an outdated or incorrect item from long-term memory by its id.',
        input: ForgetArgsSchema,
        effectType: forgetToolEffect.type,
        answer: 'bot.memory.forgotten',
        extra: () => ({ memoryId: bot.memoryId }),
      }),
    )
  }

  const hasDelegations =
    options.delegations === true ||
    (options.delegations !== false &&
      (bot.availableDelegations.length > 0 || bot.delegations.length > 0))

  if (hasDelegations) {
    const kindsHint = bot.availableDelegations
      .map((item) => `"${item.kind}" (${item.description})`)
      .join(', ')

    tools.push(
      botEffectsTool({
        name: 'bot_delegate_start',
        description:
          kindsHint === ''
            ? 'Start an asynchronous background delegation and track it until completion.'
            : `Start an asynchronous background delegation. Available kinds: ${kindsHint}.`,
        input: DelegateStartArgsSchema,
        effectType: delegateStartToolEffect.type,
        answer: 'bot.tool.accepted',
        extra: (ctx) => ({
          botRunId: bot.runId,
          delegationId: ctx.ids.derive('thread', [bot.runId, 'del', ctx.toolCallId]),
        }),
      }),
      defineTool({
        name: 'bot_delegate_list',
        description: 'List tracked background delegations and their current status.',
        input: Schema.Struct({
          activeOnly: Schema.optional(Schema.Boolean),
        }),
        handler: (input) => {
          const items = input.activeOnly
            ? bot.delegations.filter(
                (item) =>
                  item.status !== 'completed' &&
                  item.status !== 'failed' &&
                  item.status !== 'cancelled',
              )
            : bot.delegations

          return { delegations: [...items] }
        },
      }),
      botEffectsTool({
        name: 'bot_delegate_message',
        description: 'Send follow-up instructions or steer an active background delegation.',
        input: DelegateMessageArgsSchema,
        effectType: delegateMessageToolEffect.type,
        answer: 'bot.tool.accepted',
        extra: (ctx) => ({
          botRunId: bot.runId,
          messageId: ctx.ids.derive('thread', [bot.runId, 'del-msg', ctx.toolCallId]),
        }),
      }),
      botEffectsTool({
        name: 'bot_delegate_cancel',
        description: 'Stop an active background delegation that is no longer needed.',
        input: DelegateCancelArgsSchema,
        effectType: delegateCancelToolEffect.type,
        answer: 'bot.tool.accepted',
        extra: () => ({ botRunId: bot.runId }),
      }),
    )
  }

  if (options.watches !== false) {
    tools.push(
      botEffectsTool({
        name: 'bot_watch_create',
        description:
          'Schedule a one-shot reminder or recurring proactive watch (cron, every, or once) that wakes the bot later.',
        input: WatchCreateArgsSchema,
        effectType: watchCreateToolEffect.type,
        answer: 'bot.tool.accepted',
        extra: () => ({
          botRunId: bot.runId,
          minWatchIntervalMs: bot.minWatchIntervalMs,
        }),
      }),
      defineTool({
        name: 'bot_watch_list',
        description: 'List active scheduled watches and reminders for this bot.',
        input: Schema.Struct({}),
        handler: () => ({ watches: [...bot.watches] }),
      }),
      botEffectsTool({
        name: 'bot_watch_cancel',
        description: 'Cancel an active watch or reminder by watchId.',
        input: WatchCancelArgsSchema,
        effectType: watchCancelToolEffect.type,
        answer: 'bot.tool.accepted',
        extra: () => ({ botRunId: bot.runId }),
      }),
    )
  }

  if (options.silent !== false && bot.silentAllowed) {
    tools.push(
      botEffectsTool({
        name: 'bot_stay_silent',
        description:
          'Mark this proactive wakeup as silent when there is nothing worth interrupting the user about. Nothing will be posted to the transcript.',
        input: StaySilentArgsSchema,
        effectType: staySilentToolEffect.type,
        answer: 'bot.tool.accepted',
        extra: () => ({
          botRunId: bot.runId,
          generation: bot.generation,
          turn: bot.turn,
          silentAllowed: bot.silentAllowed,
        }),
      }),
    )
  }

  return tools
}

/**
 * `resolveTools` helper for a bot's turn agent. Returns the bot's memory, delegation, watch, and
 * silent-turn tools when invoked inside a bot turn, or an empty array otherwise.
 *
 * ```ts
 * const operator = defineAgent({ name: 'operator', instructions, resolveTools: botTools })
 * ```
 */
export function botTools(ctx: { readonly input: JsonValue; readonly ids?: LoomsIds }): ToolLike[] {
  const activation = readBotTurn(ctx.input)
  return activation ? buildBotTools(activation, ctx.ids) : []
}

/** Create a customized `resolveTools` function with selective bot tool groups enabled. */
export function createBotTools(options: BotToolsOptions) {
  return (ctx: { readonly input: JsonValue; readonly ids?: LoomsIds }): ToolLike[] => {
    const activation = readBotTurn(ctx.input)
    return activation ? buildBotTools(activation, ctx.ids, options) : []
  }
}
