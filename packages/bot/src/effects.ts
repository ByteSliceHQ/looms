import { Clock, Effect, Predicate, Schema } from 'effect'

import { AttachmentSchema, steer } from '@looms/agent'
import {
  DEFAULT_DEFINITION_VERSION,
  JsonValueSchema,
  RunLauncherTag,
  cleanUndefined,
  failEffect,
  typeIds,
  type EventInputOf,
  type JsonObject,
  type LoomsIds,
} from '@looms/core'
import { ScheduleSpecSchema, specRejection } from '@looms/schedule'

import { BotAgentRefSchema, BotWatchSummarySchema, type BotTurnActivation } from './definitions'
import { DelegationError, DelegationRecordSchema } from './delegations'
import { BotTriggerKindSchema, BotTriggerSchema } from './events'
import { BotMemoryError } from './memory'
import { buildTurnHistory, buildTurnPrompt, summarizeTriggersText } from './prompt'
import { botModule, type BotEvent } from './scope'
import { ContextResolverTag, DelegationsTag, MemoriesTag, TranscriptsTag } from './services'

const RETRY = { maxAttempts: 5, backoffMs: 1_000, maxBackoffMs: 60_000 } as const
const MEMORY_CONSOLIDATE_RETRY = { maxAttempts: 3, backoffMs: 1_000, maxBackoffMs: 15_000 } as const

export interface BotTurnRef {
  readonly botRunId: string
  /** The bot's turn number within its generation, from 1. */
  readonly turn: number
  /** The bot generation, from 1. Defaults to 1. */
  readonly generation?: number
}

/**
 * Deterministic child run id for a bot turn, in the host's id format. Retrying `prepareTurn`
 * launches the same run id, and restarting the bot into a new generation never collides.
 */
export function botTurnRunId(ref: BotTurnRef, ids: LoomsIds = typeIds): string {
  const generation = ref.generation ?? 1
  const parts = [ref.botRunId, 'turn', ref.turn]

  return ids.derive('run', generation > 1 ? [...parts, generation] : parts)
}

function latestMessageContext(
  triggers: readonly Schema.Schema.Type<typeof BotTriggerSchema>[],
): JsonObject | null {
  for (let i = triggers.length - 1; i >= 0; i -= 1) {
    const trigger = triggers[i]

    if (trigger?.kind === 'message' && trigger.context !== undefined) {
      return trigger.context
    }
  }

  return null
}

function primaryTriggerKind(
  triggers: readonly Schema.Schema.Type<typeof BotTriggerSchema>[],
): Schema.Schema.Type<typeof BotTriggerKindSchema> {
  if (triggers.some((trigger) => trigger.kind === 'message')) {
    return 'message'
  }

  return triggers[0]?.kind ?? 'message'
}

// ---------------------------------------------------------------------------
// Coordinator lifecycle effects (executed inside the Bot run)
// ---------------------------------------------------------------------------

const PrepareTurnInputSchema = Schema.Struct({
  botName: Schema.String,
  generation: Schema.Finite,
  turn: Schema.Finite,
  transcriptId: Schema.String,
  memoryId: Schema.String,
  agent: BotAgentRefSchema,
  instructions: Schema.NullOr(Schema.String),
  transcriptWindow: Schema.Finite,
  minWatchIntervalMs: Schema.Finite,
  silentAllowed: Schema.Boolean,
  triggers: Schema.Array(BotTriggerSchema),
  delegations: Schema.Array(DelegationRecordSchema),
  watches: Schema.Array(BotWatchSummarySchema),
})

export const prepareTurnEffect = botModule.effect({
  type: 'bot.turn.prepare',
  placement: 'local',
  input: PrepareTurnInputSchema,
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const transcripts = yield* TranscriptsTag
      const memories = yield* MemoriesTag
      const contextResolver = yield* ContextResolverTag
      const delegations = yield* DelegationsTag
      const launcher = yield* RunLauncherTag
      const now = yield* Clock.currentTimeMillis
      const caller = { runId: ctx.runId, attributes: ctx.attributes }
      const triggerKind = primaryTriggerKind(input.triggers)

      const turnRunId = botTurnRunId(
        { botRunId: ctx.runId, generation: input.generation, turn: input.turn },
        ctx.ids,
      )

      const turnTag = `g${input.generation}:t${input.turn}`

      const page = yield* transcripts
        .call(input.transcriptId, caller, (transcript) =>
          transcript.list({ limit: input.transcriptWindow }),
        )
        .pipe(
          Effect.catchTag('BotTranscriptError', (refusal) =>
            failEffect({
              error: `${refusal.code}: ${refusal.message}`,
              nonRetryable: refusal.code === 'transcript_denied',
            }),
          ),
        )

      // Filter out any entries already appended by an earlier crashed attempt of this same turn.
      const priorEntries = page.entries.filter((entry) => entry.metadata?.botTurn !== turnTag)
      const queryText = summarizeTriggersText(input.triggers)

      const assembly = yield* memories
        .call(input.memoryId, caller, (memory) =>
          memory.assemble({
            botId: input.botName,
            runId: ctx.runId,
            attributes: ctx.attributes,
            turn: input.turn,
            triggerKind,
            recentEntries: priorEntries,
            queryText,
          }),
        )
        .pipe(
          Effect.catchTag('BotMemoryError', (refusal) =>
            failEffect({
              error: `${refusal.code}: ${refusal.message}`,
              nonRetryable: refusal.code === 'memory_denied',
            }),
          ),
        )

      const messageContext = latestMessageContext(input.triggers)

      const contextSections = yield* contextResolver.resolve({
        botId: input.botName,
        runId: ctx.runId,
        attributes: ctx.attributes,
        turn: input.turn,
        triggerKind,
        messageContext,
      })

      // Persist incoming user messages to the transcript idempotently before launching the turn.
      for (const trigger of input.triggers) {
        if (trigger.kind !== 'message') {
          continue
        }

        const metadata: JsonObject =
          trigger.by !== undefined
            ? {
                botTurn: turnTag,
                triggerId: trigger.id,
                generation: input.generation,
                turn: input.turn,
                by: trigger.by,
              }
            : {
                botTurn: turnTag,
                triggerId: trigger.id,
                generation: input.generation,
                turn: input.turn,
              }

        yield* transcripts
          .call(input.transcriptId, caller, (transcript) =>
            transcript.append({
              role: 'user',
              content: trigger.text,
              attachments: trigger.attachments,
              metadata,
              turnRunId,
              key: `${ctx.runId}:${turnTag}:in:${trigger.id}`,
            }),
          )
          .pipe(
            Effect.catchTag('BotTranscriptError', (refusal) =>
              failEffect({
                error: `${refusal.code}: ${refusal.message}`,
                nonRetryable: true,
              }),
            ),
          )
      }

      const availableDelegations = [...delegations.list()]

      const built = buildTurnPrompt({
        botName: input.botName,
        instructions: input.instructions,
        memorySections: assembly.sections,
        contextSections,
        messageContext,
        availableDelegations,
        delegations: input.delegations,
        watches: input.watches,
        triggers: input.triggers,
        silentAllowed: input.silentAllowed,
        now,
      })

      const history = buildTurnHistory(built.systemContext, assembly.history)

      const activation: BotTurnActivation = {
        prompt: built.prompt,
        history,
        attachments: built.attachments.length > 0 ? [...built.attachments] : undefined,
        bot: {
          name: input.botName,
          runId: ctx.runId,
          transcriptId: input.transcriptId,
          memoryId: input.memoryId,
          generation: input.generation,
          turn: input.turn,
          silentAllowed: input.silentAllowed,
          minWatchIntervalMs: input.minWatchIntervalMs,
          availableDelegations,
          delegations: [...input.delegations],
          watches: [...input.watches],
        },
      }

      yield* launcher.launch({
        runId: turnRunId,
        kind: input.agent.kind,
        definitionName: input.agent.name,
        definitionVersion: input.agent.version ?? DEFAULT_DEFINITION_VERSION,
        input: cleanUndefined(activation),
        idempotencyKey: turnRunId,
      })

      return [
        botModule.input(
          'turn.started',
          {
            generation: input.generation,
            turn: input.turn,
            runId: turnRunId,
            triggerKind,
            triggerCount: input.triggers.length,
            at: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

const SettleTurnInputSchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  turnRunId: Schema.String,
  transcriptId: Schema.String,
  triggerKind: BotTriggerKindSchema,
  status: Schema.Union([
    Schema.Literal('completed'),
    Schema.Literal('silent'),
    Schema.Literal('failed'),
    Schema.Literal('cancelled'),
  ]),
  assistantText: Schema.NullOr(Schema.String),
  assistantAttachments: Schema.optional(Schema.Array(AttachmentSchema)),
  assistantMetadata: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Json))),
  error: Schema.NullOr(Schema.String),
})

export const settleTurnEffect = botModule.effect({
  type: 'bot.turn.settle',
  placement: 'local',
  input: SettleTurnInputSchema,
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const transcripts = yield* TranscriptsTag
      const now = yield* Clock.currentTimeMillis
      const caller = { runId: ctx.runId, attributes: ctx.attributes }
      let entryId: string | null = null
      const attachments = input.assistantAttachments ?? []

      if (
        input.status === 'completed' &&
        ((input.assistantText !== null && input.assistantText.trim() !== '') ||
          attachments.length > 0)
      ) {
        const turnTag = `g${input.generation}:t${input.turn}`

        const metadata: JsonObject = {
          ...input.assistantMetadata,
          botTurn: turnTag,
          generation: input.generation,
          turn: input.turn,
          triggerKind: input.triggerKind,
        }

        const entry = yield* transcripts
          .call(input.transcriptId, caller, (transcript) =>
            transcript.append({
              role: 'assistant',
              content: input.assistantText ?? '',
              attachments,
              turnRunId: input.turnRunId,
              metadata,
              key: `${ctx.runId}:${turnTag}:out`,
            }),
          )
          .pipe(
            Effect.catchTag('BotTranscriptError', (refusal) =>
              failEffect({
                error: `${refusal.code}: ${refusal.message}`,
                nonRetryable: true,
              }),
            ),
          )

        entryId = entry.id
      }

      return [
        botModule.input(
          'turn.settled',
          {
            generation: input.generation,
            turn: input.turn,
            runId: input.turnRunId,
            triggerKind: input.triggerKind,
            status: input.status,
            entryId,
            error: input.error,
            at: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

const ConsolidateMemoryInputSchema = Schema.Struct({
  botName: Schema.String,
  generation: Schema.Finite,
  turn: Schema.Finite,
  turnRunId: Schema.String,
  transcriptId: Schema.String,
  memoryId: Schema.String,
  transcriptWindow: Schema.Finite,
  triggerKind: BotTriggerKindSchema,
  userText: Schema.String,
  assistantText: Schema.NullOr(Schema.String),
  silent: Schema.Boolean,
})

export const consolidateMemoryEffect = botModule.effect({
  type: 'bot.memory.consolidate',
  placement: 'local',
  input: ConsolidateMemoryInputSchema,
  retry: MEMORY_CONSOLIDATE_RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const transcripts = yield* TranscriptsTag
      const memories = yield* MemoriesTag
      const now = yield* Clock.currentTimeMillis
      const caller = { runId: ctx.runId, attributes: ctx.attributes }

      const page = yield* transcripts
        .call(input.transcriptId, caller, (transcript) =>
          transcript.list({ limit: Math.max(input.transcriptWindow, 64) }),
        )
        .pipe(
          Effect.catchTag('BotTranscriptError', (refusal) =>
            Effect.succeed({
              entries: [],
              nextCursor: null,
              prevCursor: null,
              hasMore: false,
              error: refusal.message,
            }),
          ),
        )

      const result = yield* memories
        .call(input.memoryId, caller, (memory) => {
          if (!memory.consolidate) {
            return Promise.resolve(undefined)
          }

          return memory.consolidate({
            botId: input.botName,
            runId: ctx.runId,
            attributes: ctx.attributes,
            turn: input.turn,
            turnRunId: input.turnRunId,
            triggerKind: input.triggerKind,
            userText: input.userText,
            assistantText: input.assistantText,
            silent: input.silent,
            recentEntries: page.entries,
          })
        })
        .pipe(
          Effect.map((value) => ({ ok: true as const, value: value ?? undefined })),
          Effect.catchTag('BotMemoryError', (refusal) =>
            Effect.succeed({ ok: false as const, error: `${refusal.code}: ${refusal.message}` }),
          ),
        )

      if (!result.ok) {
        return [
          botModule.input(
            'memory.failed',
            {
              generation: input.generation,
              turn: input.turn,
              error: result.error,
              at: now,
            },
            { threadId: ctx.threadId },
          ),
        ]
      }

      return [
        botModule.input(
          'memory.consolidated',
          {
            generation: input.generation,
            turn: input.turn,
            result: result.value,
            at: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

const SteerTurnInputSchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  turnRunId: Schema.String,
  transcriptId: Schema.String,
  messageId: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      mediaType: Schema.String,
      name: Schema.optional(Schema.String),
      size: Schema.optional(Schema.Finite),
      url: Schema.optional(Schema.String),
    }),
  ),
  by: Schema.optional(Schema.String),
})

export const steerTurnEffect = botModule.effect({
  type: 'bot.turn.steer',
  placement: 'local',
  input: SteerTurnInputSchema,
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const transcripts = yield* TranscriptsTag
      const launcher = yield* RunLauncherTag
      const now = yield* Clock.currentTimeMillis
      const caller = { runId: ctx.runId, attributes: ctx.attributes }
      const turnTag = `g${input.generation}:t${input.turn}`

      const metadata: JsonObject =
        input.by !== undefined
          ? {
              botTurn: turnTag,
              triggerId: input.messageId,
              steered: true,
              by: input.by,
            }
          : {
              botTurn: turnTag,
              triggerId: input.messageId,
              steered: true,
            }

      yield* transcripts
        .call(input.transcriptId, caller, (transcript) =>
          transcript.append({
            role: 'user',
            content: input.text,
            attachments: input.attachments,
            metadata,
            turnRunId: input.turnRunId,
            key: `${ctx.runId}:${turnTag}:steer:${input.messageId}`,
          }),
        )
        .pipe(
          Effect.catchTag('BotTranscriptError', (refusal) =>
            failEffect({
              error: `${refusal.code}: ${refusal.message}`,
              nonRetryable: true,
            }),
          ),
        )

      yield* launcher.signal(
        input.turnRunId,
        [
          steer({
            content: input.text,
            messageId: input.messageId,
            attachments: input.attachments.length > 0 ? input.attachments : undefined,
          }),
        ],
        { idempotencyKey: `bot-steer:${ctx.runId}:${input.messageId}` },
      )

      return [
        botModule.input(
          'turn.steered',
          {
            generation: input.generation,
            turn: input.turn,
            messageId: input.messageId,
            runId: input.turnRunId,
            at: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

const CancelTurnInputSchema = Schema.Struct({
  turnRunId: Schema.String,
})

export const cancelTurnEffect = botModule.effect({
  type: 'bot.turn.cancel',
  placement: 'local',
  input: CancelTurnInputSchema,
  retry: RETRY,
  execute: (input) =>
    Effect.gen(function* () {
      const launcher = yield* RunLauncherTag
      yield* launcher.cancel(input.turnRunId)
      return []
    }),
})

// ---------------------------------------------------------------------------
// Delegation lifecycle effects (executed inside the Bot run so child runs
// record `launchedBy = botRunId` and settle back to the Bot!)
// ---------------------------------------------------------------------------

const StartDelegationInputSchema = Schema.Struct({
  delegationId: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  input: Schema.optional(JsonValueSchema),
})

export const startDelegationEffect = botModule.effect({
  type: 'bot.delegation.start',
  placement: 'local',
  input: StartDelegationInputSchema,
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const delegations = yield* DelegationsTag
      const launcher = yield* RunLauncherTag
      const now = yield* Clock.currentTimeMillis

      const started = yield* delegations
        .call(input.kind, (adapter) =>
          adapter.start({
            botRunId: ctx.runId,
            delegationId: input.delegationId,
            kind: input.kind,
            title: input.title,
            prompt: input.prompt,
            input: input.input,
            attributes: ctx.attributes,
            ids: ctx.ids,
            launcher,
          }),
        )
        .pipe(
          Effect.catchTag('DelegationError', (refusal) =>
            failEffect({
              error: `${refusal.code}: ${refusal.message}`,
              nonRetryable: true,
            }),
          ),
        )

      return [
        botModule.input(
          'delegation.started',
          {
            delegationId: input.delegationId,
            kind: input.kind,
            ref: started.ref,
            loomsRunId: started.loomsRunId ?? null,
            summary: started.summary ?? null,
            at: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

const MessageDelegationInputSchema = Schema.Struct({
  delegationId: Schema.String,
  messageId: Schema.String,
  kind: Schema.String,
  ref: Schema.String,
  loomsRunId: Schema.NullOr(Schema.String),
  message: Schema.String,
})

export const messageDelegationEffect = botModule.effect({
  type: 'bot.delegation.message',
  placement: 'local',
  input: MessageDelegationInputSchema,
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const delegations = yield* DelegationsTag
      const launcher = yield* RunLauncherTag
      const now = yield* Clock.currentTimeMillis

      const answered = yield* delegations
        .call(input.kind, (adapter) => {
          if (!adapter.message) {
            return Promise.reject(
              new DelegationError({
                code: 'not_supported',
                message: `Delegation kind "${input.kind}" does not accept messages`,
              }),
            )
          }

          return adapter.message({
            botRunId: ctx.runId,
            delegationId: input.delegationId,
            kind: input.kind,
            ref: input.ref,
            loomsRunId: input.loomsRunId,
            message: input.message,
            attributes: ctx.attributes,
            ids: ctx.ids,
            launcher,
          })
        })
        .pipe(
          Effect.catchTag('DelegationError', (refusal) =>
            failEffect({
              error: `${refusal.code}: ${refusal.message}`,
              nonRetryable: true,
            }),
          ),
        )

      return [
        botModule.input(
          'delegation.messaged',
          {
            delegationId: input.delegationId,
            messageId: input.messageId,
            summary: answered?.summary ?? null,
            at: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

const CancelDelegationInputSchema = Schema.Struct({
  delegationId: Schema.String,
  kind: Schema.String,
  ref: Schema.String,
  loomsRunId: Schema.NullOr(Schema.String),
  reason: Schema.optional(Schema.String),
})

export const cancelDelegationEffect = botModule.effect({
  type: 'bot.delegation.cancel',
  placement: 'local',
  input: CancelDelegationInputSchema,
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const delegations = yield* DelegationsTag
      const launcher = yield* RunLauncherTag
      const now = yield* Clock.currentTimeMillis

      yield* delegations
        .call(input.kind, (adapter) => {
          if (!adapter.cancel) {
            return Promise.resolve()
          }

          return adapter.cancel({
            botRunId: ctx.runId,
            delegationId: input.delegationId,
            kind: input.kind,
            ref: input.ref,
            loomsRunId: input.loomsRunId,
            reason: input.reason,
            attributes: ctx.attributes,
            ids: ctx.ids,
            launcher,
          })
        })
        .pipe(
          Effect.catchTag('DelegationError', (refusal) =>
            failEffect({
              error: `${refusal.code}: ${refusal.message}`,
              nonRetryable: true,
            }),
          ),
        )

      return [
        botModule.input(
          'delegation.cancelled',
          {
            delegationId: input.delegationId,
            reason: input.reason ?? null,
            at: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

const FireWatchInputSchema = Schema.Struct({
  watchId: Schema.String,
  scheduledAt: Schema.Finite,
})

export const fireWatchEffect = botModule.effect({
  type: 'bot.watch.fire',
  placement: 'local',
  input: FireWatchInputSchema,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis

      return [
        botModule.input(
          'watch.fired',
          {
            watchId: input.watchId,
            scheduledAt: input.scheduledAt,
            firedAt: now,
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

// ---------------------------------------------------------------------------
// Turn-agent tool effects (executed inside the child turn agent run)
// ---------------------------------------------------------------------------

function toolRejected(
  callId: string,
  threadId: string,
  code: string,
  error: string,
): EventInputOf<BotEvent> {
  return botModule.input('tool.rejected', { callId, code, error }, { threadId })
}

export const RememberArgsSchema = Schema.Struct({
  content: Schema.String,
  tags: Schema.optional(Schema.Array(Schema.String)),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
})

export const rememberToolEffect = botModule.effect({
  type: 'bot.tool.remember',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    memoryId: Schema.String,
    ...RememberArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const memories = yield* MemoriesTag
      const caller = { runId: ctx.runId, attributes: ctx.attributes }

      return yield* memories
        .call(input.memoryId, caller, (memory) => {
          if (!memory.remember) {
            return Promise.reject(
              new BotMemoryError({
                code: 'not_supported',
                message: 'This bot memory does not support explicit remember()',
              }),
            )
          }

          return memory.remember({
            content: input.content,
            tags: input.tags,
            metadata: input.metadata,
            key: `${ctx.runId}:${ctx.effectId}`,
          })
        })
        .pipe(
          Effect.map((item): EventInputOf<BotEvent>[] => [
            botModule.input(
              'memory.remembered',
              { callId: input.callId, item },
              { threadId: ctx.threadId },
            ),
          ]),
          Effect.catchTag('BotMemoryError', (error) =>
            Effect.succeed([toolRejected(input.callId, ctx.threadId, error.code, error.message)]),
          ),
        )
    }),
})

export const RecallArgsSchema = Schema.Struct({
  query: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  limit: Schema.optional(Schema.Finite),
})

export const recallToolEffect = botModule.effect({
  type: 'bot.tool.recall',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    memoryId: Schema.String,
    ...RecallArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const memories = yield* MemoriesTag
      const caller = { runId: ctx.runId, attributes: ctx.attributes }

      return yield* memories
        .call(input.memoryId, caller, (memory) => {
          if (!memory.recall) {
            return Promise.reject(
              new BotMemoryError({
                code: 'not_supported',
                message: 'This bot memory does not support explicit recall()',
              }),
            )
          }

          return memory.recall({
            query: input.query,
            tags: input.tags,
            limit: input.limit,
          })
        })
        .pipe(
          Effect.map((items): EventInputOf<BotEvent>[] => [
            botModule.input(
              'memory.recalled',
              { callId: input.callId, items: [...items] },
              { threadId: ctx.threadId },
            ),
          ]),
          Effect.catchTag('BotMemoryError', (error) =>
            Effect.succeed([toolRejected(input.callId, ctx.threadId, error.code, error.message)]),
          ),
        )
    }),
})

export const ForgetArgsSchema = Schema.Struct({
  id: Schema.String,
})

export const forgetToolEffect = botModule.effect({
  type: 'bot.tool.forget',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    memoryId: Schema.String,
    ...ForgetArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const memories = yield* MemoriesTag
      const caller = { runId: ctx.runId, attributes: ctx.attributes }

      return yield* memories
        .call(input.memoryId, caller, (memory) => {
          if (!memory.forget) {
            return Promise.reject(
              new BotMemoryError({
                code: 'not_supported',
                message: 'This bot memory does not support explicit forget()',
              }),
            )
          }

          return memory.forget({ id: input.id })
        })
        .pipe(
          Effect.map((res): EventInputOf<BotEvent>[] => [
            botModule.input(
              'memory.forgotten',
              { callId: input.callId, id: input.id, deleted: res.deleted },
              { threadId: ctx.threadId },
            ),
          ]),
          Effect.catchTag('BotMemoryError', (error) =>
            Effect.succeed([toolRejected(input.callId, ctx.threadId, error.code, error.message)]),
          ),
        )
    }),
})

export const DelegateStartArgsSchema = Schema.Struct({
  kind: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  input: Schema.optional(JsonValueSchema),
})

export const delegateStartToolEffect = botModule.effect({
  type: 'bot.tool.delegateStart',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    botRunId: Schema.String,
    delegationId: Schema.String,
    ...DelegateStartArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const delegations = yield* DelegationsTag
      const launcher = yield* RunLauncherTag

      if (!delegations.get(input.kind)) {
        return [
          toolRejected(
            input.callId,
            ctx.threadId,
            'unknown_kind',
            `Unknown delegation kind "${input.kind}"`,
          ),
        ]
      }

      yield* launcher.signal(
        input.botRunId,
        [
          botModule.input('delegation.requested', {
            delegationId: input.delegationId,
            kind: input.kind,
            title: input.title,
            prompt: input.prompt,
            input: input.input,
          }),
        ],
        { idempotencyKey: `bot-del-start:${input.delegationId}` },
      )

      return [
        botModule.input(
          'tool.accepted',
          {
            callId: input.callId,
            result: {
              delegationId: input.delegationId,
              kind: input.kind,
              title: input.title,
              status: 'starting',
            },
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

export const DelegateMessageArgsSchema = Schema.Struct({
  delegationId: Schema.String,
  message: Schema.String,
})

export const delegateMessageToolEffect = botModule.effect({
  type: 'bot.tool.delegateMessage',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    botRunId: Schema.String,
    messageId: Schema.String,
    ...DelegateMessageArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const launcher = yield* RunLauncherTag

      yield* launcher.signal(
        input.botRunId,
        [
          botModule.input('delegation.message.requested', {
            delegationId: input.delegationId,
            messageId: input.messageId,
            message: input.message,
          }),
        ],
        { idempotencyKey: `bot-del-msg:${input.messageId}` },
      )

      return [
        botModule.input(
          'tool.accepted',
          {
            callId: input.callId,
            result: { delegationId: input.delegationId, queued: true },
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

export const DelegateCancelArgsSchema = Schema.Struct({
  delegationId: Schema.String,
  reason: Schema.optional(Schema.String),
})

export const delegateCancelToolEffect = botModule.effect({
  type: 'bot.tool.delegateCancel',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    botRunId: Schema.String,
    ...DelegateCancelArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const launcher = yield* RunLauncherTag

      yield* launcher.signal(
        input.botRunId,
        [
          botModule.input('delegation.cancel.requested', {
            delegationId: input.delegationId,
            reason: input.reason,
          }),
        ],
        { idempotencyKey: `bot-del-cancel:${input.delegationId}:${ctx.effectId}` },
      )

      return [
        botModule.input(
          'tool.accepted',
          {
            callId: input.callId,
            result: { delegationId: input.delegationId, cancelling: true },
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

export const WatchCreateArgsSchema = Schema.Struct({
  watchId: Schema.optional(Schema.String),
  label: Schema.String,
  spec: ScheduleSpecSchema,
  prompt: Schema.String,
  silentAllowed: Schema.optional(Schema.Boolean),
  maxFires: Schema.optional(Schema.NullOr(Schema.Finite)),
})

export const watchCreateToolEffect = botModule.effect({
  type: 'bot.tool.watchCreate',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    botRunId: Schema.String,
    minWatchIntervalMs: Schema.Finite,
    ...WatchCreateArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const rejection = specRejection(input.spec, input.minWatchIntervalMs)

      if (rejection !== undefined) {
        return [toolRejected(input.callId, ctx.threadId, 'invalid_schedule', rejection)]
      }

      const watchId =
        Predicate.isString(input.watchId) && input.watchId.trim() !== ''
          ? input.watchId.trim()
          : ctx.ids.derive('thread', [input.botRunId, 'watch', ctx.effectId])

      const launcher = yield* RunLauncherTag

      yield* launcher.signal(
        input.botRunId,
        [
          botModule.input('watch.scheduled', {
            watchId,
            label: input.label,
            spec: input.spec,
            prompt: input.prompt,
            silentAllowed: input.silentAllowed,
            maxFires: input.maxFires,
          }),
        ],
        { idempotencyKey: `bot-watch-create:${watchId}:${ctx.effectId}` },
      )

      return [
        botModule.input(
          'tool.accepted',
          {
            callId: input.callId,
            result: { watchId, label: input.label, scheduled: true },
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

export const WatchCancelArgsSchema = Schema.Struct({
  watchId: Schema.String,
  reason: Schema.optional(Schema.String),
})

export const watchCancelToolEffect = botModule.effect({
  type: 'bot.tool.watchCancel',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    botRunId: Schema.String,
    ...WatchCancelArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const launcher = yield* RunLauncherTag

      yield* launcher.signal(
        input.botRunId,
        [
          botModule.input('watch.cancelled', {
            watchId: input.watchId,
            reason: input.reason,
          }),
        ],
        { idempotencyKey: `bot-watch-cancel:${input.watchId}:${ctx.effectId}` },
      )

      return [
        botModule.input(
          'tool.accepted',
          {
            callId: input.callId,
            result: { watchId: input.watchId, cancelled: true },
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})

export const StaySilentArgsSchema = Schema.Struct({
  reason: Schema.optional(Schema.String),
})

export const staySilentToolEffect = botModule.effect({
  type: 'bot.tool.staySilent',
  placement: 'local',
  input: Schema.Struct({
    callId: Schema.String,
    botRunId: Schema.String,
    generation: Schema.Finite,
    turn: Schema.Finite,
    silentAllowed: Schema.Boolean,
    ...StaySilentArgsSchema.fields,
  }),
  retry: RETRY,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      if (!input.silentAllowed) {
        return [
          toolRejected(
            input.callId,
            ctx.threadId,
            'silent_not_allowed',
            'You cannot stay silent on a direct user message; reply to the user.',
          ),
        ]
      }

      const launcher = yield* RunLauncherTag

      yield* launcher.signal(
        input.botRunId,
        [
          botModule.input('turn.silenced', {
            generation: input.generation,
            turn: input.turn,
            reason: input.reason,
          }),
        ],
        { idempotencyKey: `bot-silent:${input.botRunId}:${input.generation}:${input.turn}` },
      )

      return [
        botModule.input(
          'tool.accepted',
          {
            callId: input.callId,
            result: { silent: true, reason: input.reason ?? null },
          },
          { threadId: ctx.threadId },
        ),
      ]
    }),
})
