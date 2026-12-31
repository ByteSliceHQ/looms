import { Option, Schema } from 'effect'

import { AttachmentSchema } from '@looms/agent'
import {
  DEFAULT_DEFINITION_VERSION,
  JsonValueSchema,
  emit,
  invoke,
  parseEffectId,
  type DefinitionStore,
  type RuntimeEffect,
  type ThreadDefinition,
} from '@looms/core'
import { ScheduleSpecSchema, nextFireAt, specRejection } from '@looms/schedule'

import {
  BotAgentRefSchema,
  BotStartSchema,
  DEFAULT_TRANSCRIPT_WINDOW,
  TurnConcurrencyPolicySchema,
  type BotDefinition,
  type BotWatchSummary,
} from './definitions'
import {
  DelegationRecordSchema,
  isTerminalDelegationStatus,
  type DelegationRecord,
} from './delegations'
import {
  cancelDelegationEffect,
  cancelTurnEffect,
  consolidateMemoryEffect,
  fireWatchEffect,
  messageDelegationEffect,
  prepareTurnEffect,
  settleTurnEffect,
  startDelegationEffect,
  steerTurnEffect,
} from './effects'
import {
  BotTriggerKindSchema,
  BotTriggerSchema,
  type BotTrigger,
  type BotTriggerKind,
} from './events'
import { extractTurnReply, summarizeTriggersText } from './prompt'
import { botModule } from './scope'

/** Maximum queued wake triggers held by a bot before older ones are dropped. */
export const TRIGGER_QUEUE_LIMIT = 50

/** Maximum recent trigger ids remembered for idempotency. */
export const PROCESSED_TRIGGER_CAP = 200

/** Maximum triggers coalesced into a single turn batch. */
export const MAX_BATCH_TRIGGERS = 10

/** Maximum active delegations tracked concurrently. */
export const MAX_ACTIVE_DELEGATIONS = 32

/** Maximum settled delegations retained in bot state for recent context. */
export const MAX_RECENT_DELEGATIONS = 20

/** Maximum active watches held by one bot. */
export const MAX_WATCHES = 32

const PENDING_STEER_CAP = 20
const PENDING_CONSOLIDATION_CAP = 16
const EARLY_SETTLEMENT_CAP = 16

export const BotWatchSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  spec: ScheduleSpecSchema,
  prompt: Schema.String,
  silentAllowed: Schema.Boolean,
  nextAt: Schema.NullOr(Schema.Finite),
  fireCount: Schema.Finite,
  maxFires: Schema.NullOr(Schema.Finite),
  createdAt: Schema.Finite,
})
export type BotWatch = Schema.Schema.Type<typeof BotWatchSchema>

export const BotActiveTurnSchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  runId: Schema.NullOr(Schema.String),
  triggers: Schema.Array(BotTriggerSchema),
  silentAllowed: Schema.Boolean,
  silentRequested: Schema.Boolean,
  cancelling: Schema.Boolean,
  startedAt: Schema.Finite,
})
export type BotActiveTurn = Schema.Schema.Type<typeof BotActiveTurnSchema>

const PendingSettlementSchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  turnRunId: Schema.String,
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
  userText: Schema.String,
  error: Schema.NullOr(Schema.String),
})

type PendingSettlement = Schema.Schema.Type<typeof PendingSettlementSchema>

const PendingSteerSchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  turnRunId: Schema.String,
  messageId: Schema.String,
  text: Schema.String,
  attachments: Schema.Array(AttachmentSchema),
  by: Schema.optional(Schema.String),
})

type PendingSteer = Schema.Schema.Type<typeof PendingSteerSchema>

const PendingConsolidationSchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  turnRunId: Schema.String,
  triggerKind: BotTriggerKindSchema,
  userText: Schema.String,
  assistantText: Schema.NullOr(Schema.String),
  silent: Schema.Boolean,
})

type PendingConsolidation = Schema.Schema.Type<typeof PendingConsolidationSchema>

const PendingDelegationStartSchema = Schema.Struct({
  delegationId: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  input: Schema.optional(JsonValueSchema),
})

const PendingDelegationMessageSchema = Schema.Struct({
  delegationId: Schema.String,
  messageId: Schema.String,
  message: Schema.String,
})

const PendingDelegationCancelSchema = Schema.Struct({
  delegationId: Schema.String,
  reason: Schema.optional(Schema.String),
})

const EarlyChildSettlementSchema = Schema.Struct({
  runId: Schema.String,
  status: Schema.Union([
    Schema.Literal('completed'),
    Schema.Literal('failed'),
    Schema.Literal('cancelled'),
  ]),
  output: Schema.NullOr(JsonValueSchema),
  error: Schema.NullOr(Schema.String),
  ts: Schema.Finite,
})

type EarlyChildSettlement = Schema.Schema.Type<typeof EarlyChildSettlementSchema>

export const BotStateSchema = Schema.Struct({
  generation: Schema.Finite,
  definitionName: Schema.String,
  definitionVersion: Schema.String,
  transcriptId: Schema.String,
  memoryId: Schema.String,
  agent: BotAgentRefSchema,
  instructions: Schema.NullOr(Schema.String),
  onConcurrentMessage: TurnConcurrencyPolicySchema,
  transcriptWindow: Schema.Finite,
  silentProactiveTurns: Schema.Boolean,
  minWatchIntervalMs: Schema.Finite,
  revision: Schema.NullOr(Schema.String),
  turns: Schema.Finite,
  queue: Schema.Array(BotTriggerSchema),
  droppedTriggers: Schema.Finite,
  processedTriggerIds: Schema.Array(Schema.String),
  activeTurn: Schema.NullOr(BotActiveTurnSchema),
  pendingSettlement: Schema.NullOr(PendingSettlementSchema),
  pendingSteers: Schema.Array(PendingSteerSchema),
  pendingConsolidations: Schema.Array(PendingConsolidationSchema),
  delegations: Schema.Array(DelegationRecordSchema),
  pendingDelegationStarts: Schema.Array(PendingDelegationStartSchema),
  pendingDelegationMessages: Schema.Array(PendingDelegationMessageSchema),
  pendingDelegationCancels: Schema.Array(PendingDelegationCancelSchema),
  watches: Schema.Array(BotWatchSchema),
  earlyChildSettlements: Schema.Array(EarlyChildSettlementSchema),
  paused: Schema.Boolean,
  stopped: Schema.Boolean,
  invalid: Schema.NullOr(Schema.String),
  halted: Schema.Boolean,
  lastError: Schema.NullOr(Schema.String),
})

export type BotState = Schema.Schema.Type<typeof BotStateSchema>

const decodeStart = Schema.decodeUnknownOption(BotStartSchema)

function unknownDefinition(name: string, version: string): string {
  return `Unknown bot definition "${name}@${version}"`
}

function triggerAllowsSilent(trigger: BotTrigger, botSilentEnabled: boolean): boolean {
  if (!botSilentEnabled || trigger.kind === 'message') {
    return false
  }

  return trigger.silentAllowed
}

function primaryTriggerKind(triggers: readonly BotTrigger[]): BotTriggerKind {
  if (triggers.some((trigger) => trigger.kind === 'message')) {
    return 'message'
  }

  return triggers[0]?.kind ?? 'message'
}

function rememberTriggerId(ids: readonly string[], id: string): string[] {
  const next = [...ids, id]
  return next.length <= PROCESSED_TRIGGER_CAP
    ? next
    : next.slice(next.length - PROCESSED_TRIGGER_CAP)
}

function enqueueTrigger(state: BotState, trigger: BotTrigger): BotState {
  if (state.processedTriggerIds.includes(trigger.id)) {
    return state
  }

  const processedTriggerIds = rememberTriggerId(state.processedTriggerIds, trigger.id)

  if (state.queue.length >= TRIGGER_QUEUE_LIMIT) {
    return {
      ...state,
      processedTriggerIds,
      queue: [...state.queue.slice(1), trigger],
      droppedTriggers: state.droppedTriggers + 1,
    }
  }

  return {
    ...state,
    processedTriggerIds,
    queue: [...state.queue, trigger],
  }
}

function pruneDelegations(delegations: readonly DelegationRecord[]): DelegationRecord[] {
  const active = delegations.filter((item) => !isTerminalDelegationStatus(item.status))
  const settled = delegations.filter((item) => isTerminalDelegationStatus(item.status))

  const keptSettled =
    settled.length <= MAX_RECENT_DELEGATIONS
      ? settled
      : settled.slice(settled.length - MAX_RECENT_DELEGATIONS)

  return [...active, ...keptSettled]
}

function watchSummaries(watches: readonly BotWatch[]): BotWatchSummary[] {
  return watches.map((watch) => ({
    id: watch.id,
    label: watch.label,
    spec: watch.spec,
    prompt: watch.prompt,
    nextAt: watch.nextAt,
    fireCount: watch.fireCount,
    maxFires: watch.maxFires,
  }))
}

function cutNextTurn(state: BotState, ts: number): BotState {
  if (
    state.paused ||
    state.stopped ||
    state.invalid !== null ||
    state.activeTurn !== null ||
    state.pendingSettlement !== null ||
    state.queue.length === 0
  ) {
    return state
  }

  const count =
    state.onConcurrentMessage === 'queue' ? 1 : Math.min(state.queue.length, MAX_BATCH_TRIGGERS)

  const batch = state.queue.slice(0, count)
  const remaining = state.queue.slice(count)
  const turn = state.turns + 1

  const silentAllowed = batch.every((trigger) =>
    triggerAllowsSilent(trigger, state.silentProactiveTurns),
  )

  return {
    ...state,
    turns: turn,
    queue: remaining,
    activeTurn: {
      generation: state.generation,
      turn,
      runId: null,
      triggers: batch,
      silentAllowed,
      silentRequested: false,
      cancelling: false,
      startedAt: ts,
    },
  }
}

function applyTurnChildSettled(
  state: BotState,
  active: BotActiveTurn,
  settled: {
    readonly runId: string
    readonly status: 'completed' | 'failed' | 'cancelled'
    readonly output: Schema.Json | null
    readonly error: string | null
  },
): BotState {
  const extracted = extractTurnReply(settled.output)

  const isSilent =
    settled.status === 'completed' &&
    active.silentAllowed &&
    (active.silentRequested ||
      extracted.silent ||
      (extracted.text.trim() === '' && extracted.attachments.length === 0))

  const status = isSilent ? 'silent' : settled.status
  const assistantText = status === 'completed' ? extracted.text : null
  const userText = summarizeTriggersText(active.triggers)
  const triggerKind = primaryTriggerKind(active.triggers)

  const pendingSettlement: PendingSettlement = {
    generation: active.generation,
    turn: active.turn,
    turnRunId: settled.runId,
    triggerKind,
    status,
    assistantText,
    assistantAttachments:
      status === 'completed' && extracted.attachments.length > 0
        ? [...extracted.attachments]
        : undefined,
    assistantMetadata: status === 'completed' ? extracted.metadata : null,
    userText,
    error: settled.error,
  }

  return {
    ...state,
    pendingSettlement,
    pendingSteers: state.pendingSteers.filter((item) => item.turnRunId !== settled.runId),
  }
}

function applyDelegationChildSettled(
  state: BotState,
  delegation: DelegationRecord,
  settled: {
    readonly status: 'completed' | 'failed' | 'cancelled'
    readonly output: Schema.Json | null
    readonly error: string | null
  },
  ts: number,
): BotState {
  const extracted = extractTurnReply(settled.output)

  const summary =
    settled.status === 'completed'
      ? extracted.text.trim() !== ''
        ? extracted.text.slice(0, 500)
        : (delegation.summary ?? 'Completed')
      : delegation.summary

  const updated: DelegationRecord = {
    ...delegation,
    status: settled.status,
    summary,
    error: settled.error,
    updatedAt: ts,
  }

  const delegations = pruneDelegations(
    state.delegations.map((item) => (item.id === delegation.id ? updated : item)),
  )

  let next: BotState = {
    ...state,
    delegations,
    pendingDelegationMessages: state.pendingDelegationMessages.filter(
      (item) => item.delegationId !== delegation.id,
    ),
    pendingDelegationCancels: state.pendingDelegationCancels.filter(
      (item) => item.delegationId !== delegation.id,
    ),
  }

  if (!state.stopped && state.invalid === null && settled.status !== 'cancelled') {
    next = enqueueTrigger(next, {
      kind: 'delegation',
      id: `del:${delegation.id}:${settled.status}:${ts}`,
      delegationId: delegation.id,
      delegationKind: delegation.kind,
      title: delegation.title,
      status: settled.status,
      summary: updated.summary,
      error: updated.error,
      silentAllowed: state.silentProactiveTurns,
      receivedAt: ts,
    })
  }

  return cutNextTurn(next, ts)
}

function pushConsolidation(
  list: readonly PendingConsolidation[],
  item: PendingConsolidation,
): PendingConsolidation[] {
  const next = [...list, item]
  return next.length <= PENDING_CONSOLIDATION_CAP
    ? next
    : next.slice(next.length - PENDING_CONSOLIDATION_CAP)
}

function pushEarlySettlement(
  list: readonly EarlyChildSettlement[],
  item: EarlyChildSettlement,
): EarlyChildSettlement[] {
  if (list.some((existing) => existing.runId === item.runId)) {
    return [...list]
  }

  const next = [...list, item]
  return next.length <= EARLY_SETTLEMENT_CAP ? next : next.slice(next.length - EARLY_SETTLEMENT_CAP)
}

function prepareTag(generation: number, turn: number): string {
  return `prepare:${generation}:${turn}`
}

function settleTag(generation: number, turn: number): string {
  return `settle:${generation}:${turn}`
}

function consolidateTag(generation: number, turn: number): string {
  return `consolidate:${generation}:${turn}`
}

function steerTag(generation: number, turn: number, messageId: string): string {
  return `steer:${generation}:${turn}:${messageId}`
}

function cancelTurnTag(generation: number, turn: number): string {
  return `cancelTurn:${generation}:${turn}`
}

function delegationStartTag(delegationId: string): string {
  return `delegationStart:${delegationId}`
}

function delegationMessageTag(delegationId: string, messageId: string): string {
  return `delegationMsg:${delegationId}:${messageId}`
}

function delegationCancelTag(delegationId: string): string {
  return `delegationCancel:${delegationId}`
}

function watchTag(watchId: string, scheduledAt: number): string {
  return `watch:${watchId}:${scheduledAt}`
}

function nextGeneration(
  state: BotState,
  restart: { readonly transcript?: string; readonly memory?: string },
  definition: BotDefinition | undefined,
  ts: number,
): BotState {
  const known = definition !== undefined || state.agent.name !== ''

  const agent = definition
    ? {
        kind: definition.agent.kind,
        name: definition.agent.name,
        version: definition.agent.version ?? DEFAULT_DEFINITION_VERSION,
      }
    : state.agent

  // Re-arm recurring watches from the restart time if they were stopped.
  const watches = state.watches.map((watch) => {
    if (watch.nextAt !== null) {
      return watch
    }

    if (watch.maxFires !== null && watch.fireCount >= watch.maxFires) {
      return watch
    }

    return { ...watch, nextAt: nextFireAt(watch.spec, ts) }
  })

  return {
    ...state,
    generation: state.generation + 1,
    transcriptId: restart.transcript ?? state.transcriptId,
    memoryId: restart.memory ?? state.memoryId,
    agent,
    instructions: definition ? (definition.instructions ?? null) : state.instructions,
    onConcurrentMessage: definition ? definition.onConcurrentMessage : state.onConcurrentMessage,
    transcriptWindow: definition ? definition.transcriptWindow : state.transcriptWindow,
    silentProactiveTurns: definition ? definition.silentProactiveTurns : state.silentProactiveTurns,
    minWatchIntervalMs: definition ? definition.minWatchIntervalMs : state.minWatchIntervalMs,
    turns: 0,
    queue: [],
    activeTurn: null,
    pendingSettlement: null,
    pendingSteers: [],
    pendingConsolidations: [],
    watches,
    paused: false,
    stopped: false,
    invalid: known ? null : unknownDefinition(state.definitionName, state.definitionVersion),
    halted: false,
    lastError: null,
  }
}

export function createBotThread(
  definitions: DefinitionStore<BotDefinition>,
): ThreadDefinition<BotState> {
  return botModule.thread({
    kind: 'bot',
    shape: BotStateSchema,
    input: BotStartSchema,
    forgetsCompletedEffects: true,
    handlesEffectFailures: true,
    initialState: (ctx): BotState => {
      const definition = definitions.get(ctx.definitionName, ctx.definitionVersion)
      const start = Option.getOrUndefined(decodeStart(ctx.input))
      const config = start && start !== null ? start : {}

      const agent = definition
        ? {
            kind: definition.agent.kind,
            name: definition.agent.name,
            version: definition.agent.version ?? DEFAULT_DEFINITION_VERSION,
          }
        : { kind: 'agent', name: '' }

      return {
        generation: 1,
        definitionName: ctx.definitionName,
        definitionVersion: ctx.definitionVersion,
        transcriptId: config.transcript ?? ctx.runId,
        memoryId: config.memory ?? ctx.runId,
        agent,
        instructions: definition?.instructions ?? null,
        onConcurrentMessage: definition?.onConcurrentMessage ?? 'coalesce',
        transcriptWindow: definition?.transcriptWindow ?? DEFAULT_TRANSCRIPT_WINDOW,
        silentProactiveTurns: definition?.silentProactiveTurns ?? true,
        minWatchIntervalMs: definition?.minWatchIntervalMs ?? 60_000,
        revision: null,
        turns: 0,
        queue: [],
        droppedTriggers: 0,
        processedTriggerIds: [],
        activeTurn: null,
        pendingSettlement: null,
        pendingSteers: [],
        pendingConsolidations: [],
        delegations: [],
        pendingDelegationStarts: [],
        pendingDelegationMessages: [],
        pendingDelegationCancels: [],
        watches: [],
        earlyChildSettlements: [],
        paused: false,
        stopped: false,
        invalid: definition ? null : unknownDefinition(ctx.definitionName, ctx.definitionVersion),
        halted: false,
        lastError: null,
      }
    },

    step(state, event, ctx) {
      switch (event.type) {
        case 'bot.message.received': {
          if (state.stopped || state.invalid !== null) {
            return state
          }

          if (state.processedTriggerIds.includes(event.payload.messageId)) {
            return state
          }

          const trigger: BotTrigger = {
            kind: 'message',
            id: event.payload.messageId,
            text: event.payload.text,
            attachments: [...(event.payload.attachments ?? [])],
            context: event.payload.context,
            by: event.payload.by,
            receivedAt: event.ts,
          }

          // Steer directly into the active turn if policy is 'steer' and the turn run is live.
          if (
            state.onConcurrentMessage === 'steer' &&
            state.activeTurn !== null &&
            state.activeTurn.runId !== null &&
            !state.activeTurn.cancelling &&
            state.pendingSettlement === null &&
            state.pendingSteers.length < PENDING_STEER_CAP
          ) {
            const steerItem: PendingSteer = {
              generation: state.activeTurn.generation,
              turn: state.activeTurn.turn,
              turnRunId: state.activeTurn.runId,
              messageId: event.payload.messageId,
              text: event.payload.text,
              attachments: [...(event.payload.attachments ?? [])],
              by: event.payload.by,
            }

            return {
              ...state,
              processedTriggerIds: rememberTriggerId(
                state.processedTriggerIds,
                event.payload.messageId,
              ),
              pendingSteers: [...state.pendingSteers, steerItem],
            }
          }

          let next = enqueueTrigger(state, trigger)

          // Interrupt the active turn if policy is 'interrupt'.
          if (
            next.onConcurrentMessage === 'interrupt' &&
            next.activeTurn !== null &&
            !next.activeTurn.cancelling &&
            next.pendingSettlement === null
          ) {
            next = {
              ...next,
              activeTurn: { ...next.activeTurn, cancelling: true },
            }
          }

          return cutNextTurn(next, event.ts)
        }

        case 'bot.notification.received': {
          if (state.stopped || state.invalid !== null) {
            return state
          }

          const trigger: BotTrigger = {
            kind: 'notification',
            id: event.payload.notificationId,
            source: event.payload.source,
            text: event.payload.text,
            data: event.payload.data,
            silentAllowed: event.payload.silentAllowed ?? state.silentProactiveTurns,
            receivedAt: event.ts,
          }

          return cutNextTurn(enqueueTrigger(state, trigger), event.ts)
        }

        case 'bot.turn.started': {
          const active = state.activeTurn

          if (
            !active ||
            active.generation !== event.payload.generation ||
            active.turn !== event.payload.turn
          ) {
            return state
          }

          const updatedActive: BotActiveTurn = {
            ...active,
            runId: event.payload.runId,
          }

          // Check if the turn child run settled early before `turn.started` was processed.
          const early = state.earlyChildSettlements.find(
            (item) => item.runId === event.payload.runId,
          )

          if (early) {
            const cleaned: BotState = {
              ...state,
              activeTurn: updatedActive,
              earlyChildSettlements: state.earlyChildSettlements.filter(
                (item) => item.runId !== event.payload.runId,
              ),
            }

            return applyTurnChildSettled(cleaned, updatedActive, early)
          }

          return { ...state, activeTurn: updatedActive }
        }

        case 'bot.turn.steered': {
          return {
            ...state,
            pendingSteers: state.pendingSteers.filter(
              (item) => item.messageId !== event.payload.messageId,
            ),
          }
        }

        case 'bot.turn.silenced': {
          const active = state.activeTurn

          if (
            !active ||
            active.generation !== event.payload.generation ||
            active.turn !== event.payload.turn ||
            !active.silentAllowed
          ) {
            return state
          }

          return {
            ...state,
            activeTurn: { ...active, silentRequested: true },
          }
        }

        case 'bot.turn.cancel.requested': {
          if (!state.activeTurn || state.activeTurn.cancelling) {
            return state
          }

          return {
            ...state,
            activeTurn: { ...state.activeTurn, cancelling: true },
          }
        }

        case 'runtime.child.settled': {
          // 1. Is this our active turn child run?
          if (
            state.activeTurn !== null &&
            state.activeTurn.runId === event.payload.runId &&
            state.pendingSettlement === null
          ) {
            return applyTurnChildSettled(state, state.activeTurn, {
              runId: event.payload.runId,
              status: event.payload.status,
              output: event.payload.output,
              error: event.payload.error,
            })
          }

          // 2. Is this a tracked Looms delegation child run?
          const delegation = state.delegations.find(
            (item) =>
              item.loomsRunId === event.payload.runId && !isTerminalDelegationStatus(item.status),
          )

          if (delegation) {
            return applyDelegationChildSettled(
              state,
              delegation,
              {
                status: event.payload.status,
                output: event.payload.output,
                error: event.payload.error,
              },
              event.ts,
            )
          }

          // 3. Could be an out-of-order settlement arriving before `turn.started` or `delegation.started`.
          return {
            ...state,
            earlyChildSettlements: pushEarlySettlement(state.earlyChildSettlements, {
              runId: event.payload.runId,
              status: event.payload.status,
              output: event.payload.output,
              error: event.payload.error,
              ts: event.ts,
            }),
          }
        }

        case 'bot.turn.settled': {
          const settlement = state.pendingSettlement
          const active = state.activeTurn

          const matchesSettlement =
            settlement !== null &&
            settlement.generation === event.payload.generation &&
            settlement.turn === event.payload.turn

          const matchesActive =
            active !== null &&
            active.generation === event.payload.generation &&
            active.turn === event.payload.turn

          if (!matchesSettlement && !matchesActive) {
            return state
          }

          let pendingConsolidations = state.pendingConsolidations

          if (
            matchesSettlement &&
            (event.payload.status === 'completed' || event.payload.status === 'silent')
          ) {
            pendingConsolidations = pushConsolidation(pendingConsolidations, {
              generation: settlement.generation,
              turn: settlement.turn,
              turnRunId: settlement.turnRunId,
              triggerKind: settlement.triggerKind,
              userText: settlement.userText,
              assistantText: settlement.assistantText,
              silent: event.payload.status === 'silent',
            })
          }

          const cleared: BotState = {
            ...state,
            activeTurn: null,
            pendingSettlement: null,
            pendingConsolidations,
            lastError: event.payload.error ?? state.lastError,
          }

          return cutNextTurn(cleared, event.ts)
        }

        case 'bot.memory.consolidated':

        case 'bot.memory.failed': {
          return {
            ...state,
            pendingConsolidations: state.pendingConsolidations.filter(
              (item) =>
                !(item.generation === event.payload.generation && item.turn === event.payload.turn),
            ),
            lastError: event.type === 'bot.memory.failed' ? event.payload.error : state.lastError,
          }
        }

        case 'bot.delegation.requested': {
          if (state.stopped || state.invalid !== null) {
            return state
          }

          if (state.delegations.some((item) => item.id === event.payload.delegationId)) {
            return state
          }

          const activeCount = state.delegations.filter(
            (item) => !isTerminalDelegationStatus(item.status),
          ).length

          if (activeCount >= MAX_ACTIVE_DELEGATIONS) {
            const failedRecord: DelegationRecord = {
              id: event.payload.delegationId,
              kind: event.payload.kind,
              title: event.payload.title,
              status: 'failed',
              ref: null,
              loomsRunId: null,
              summary: null,
              error: `Active delegation limit (${MAX_ACTIVE_DELEGATIONS}) reached`,
              startedAt: event.ts,
              updatedAt: event.ts,
            }

            return {
              ...state,
              delegations: pruneDelegations([...state.delegations, failedRecord]),
            }
          }

          const record: DelegationRecord = {
            id: event.payload.delegationId,
            kind: event.payload.kind,
            title: event.payload.title,
            status: 'starting',
            ref: null,
            loomsRunId: null,
            summary: null,
            error: null,
            startedAt: event.ts,
            updatedAt: event.ts,
          }

          return {
            ...state,
            delegations: pruneDelegations([...state.delegations, record]),
            pendingDelegationStarts: [
              ...state.pendingDelegationStarts,
              {
                delegationId: event.payload.delegationId,
                kind: event.payload.kind,
                title: event.payload.title,
                prompt: event.payload.prompt,
                input: event.payload.input,
              },
            ],
          }
        }

        case 'bot.delegation.started': {
          const existing = state.delegations.find((item) => item.id === event.payload.delegationId)

          if (!existing) {
            return state
          }

          const updated: DelegationRecord = {
            ...existing,
            status: isTerminalDelegationStatus(existing.status) ? existing.status : 'running',
            ref: event.payload.ref,
            loomsRunId: event.payload.loomsRunId,
            summary: event.payload.summary ?? existing.summary,
            updatedAt: event.payload.at,
          }

          const nextState: BotState = {
            ...state,
            delegations: pruneDelegations(
              state.delegations.map((item) => (item.id === updated.id ? updated : item)),
            ),
            pendingDelegationStarts: state.pendingDelegationStarts.filter(
              (item) => item.delegationId !== event.payload.delegationId,
            ),
          }

          if (updated.loomsRunId !== null) {
            const early = nextState.earlyChildSettlements.find(
              (item) => item.runId === updated.loomsRunId,
            )

            if (early) {
              return applyDelegationChildSettled(
                {
                  ...nextState,
                  earlyChildSettlements: nextState.earlyChildSettlements.filter(
                    (item) => item.runId !== updated.loomsRunId,
                  ),
                },
                updated,
                early,
                early.ts,
              )
            }
          }

          return nextState
        }

        case 'bot.delegation.updated': {
          const existing = state.delegations.find((item) => item.id === event.payload.delegationId)

          if (!existing) {
            return state
          }

          const updated: DelegationRecord = {
            ...existing,
            status: event.payload.status,
            summary: event.payload.summary === undefined ? existing.summary : event.payload.summary,
            error: event.payload.error === undefined ? existing.error : event.payload.error,
            updatedAt: event.ts,
          }

          const terminal = isTerminalDelegationStatus(updated.status)

          let next: BotState = {
            ...state,
            delegations: pruneDelegations(
              state.delegations.map((item) => (item.id === updated.id ? updated : item)),
            ),
            pendingDelegationMessages: terminal
              ? state.pendingDelegationMessages.filter((item) => item.delegationId !== updated.id)
              : state.pendingDelegationMessages,
            pendingDelegationCancels: terminal
              ? state.pendingDelegationCancels.filter((item) => item.delegationId !== updated.id)
              : state.pendingDelegationCancels,
          }

          const defaultWake =
            event.payload.status === 'waiting' ||
            event.payload.status === 'completed' ||
            event.payload.status === 'failed'

          const shouldWake = event.payload.wake ?? defaultWake

          if (shouldWake && !state.stopped && state.invalid === null) {
            next = enqueueTrigger(next, {
              kind: 'delegation',
              id: `del-upd:${updated.id}:${event.id}`,
              delegationId: updated.id,
              delegationKind: updated.kind,
              title: updated.title,
              status: updated.status,
              summary: updated.summary,
              error: updated.error,
              silentAllowed: event.payload.silentAllowed ?? state.silentProactiveTurns,
              receivedAt: event.ts,
            })
          }

          return cutNextTurn(next, event.ts)
        }

        case 'bot.delegation.message.requested': {
          const existing = state.delegations.find((item) => item.id === event.payload.delegationId)

          if (!existing || isTerminalDelegationStatus(existing.status)) {
            return state
          }

          if (
            state.pendingDelegationMessages.some(
              (item) => item.messageId === event.payload.messageId,
            )
          ) {
            return state
          }

          return {
            ...state,
            pendingDelegationMessages: [
              ...state.pendingDelegationMessages,
              {
                delegationId: event.payload.delegationId,
                messageId: event.payload.messageId,
                message: event.payload.message,
              },
            ],
          }
        }

        case 'bot.delegation.messaged': {
          return {
            ...state,
            pendingDelegationMessages: state.pendingDelegationMessages.filter(
              (item) => item.messageId !== event.payload.messageId,
            ),
            delegations: state.delegations.map((item) =>
              item.id === event.payload.delegationId
                ? {
                    ...item,
                    summary: event.payload.summary ?? item.summary,
                    updatedAt: event.payload.at,
                  }
                : item,
            ),
          }
        }

        case 'bot.delegation.cancel.requested': {
          const existing = state.delegations.find((item) => item.id === event.payload.delegationId)

          if (!existing || isTerminalDelegationStatus(existing.status)) {
            return state
          }

          if (
            state.pendingDelegationCancels.some(
              (item) => item.delegationId === event.payload.delegationId,
            )
          ) {
            return state
          }

          return {
            ...state,
            pendingDelegationCancels: [
              ...state.pendingDelegationCancels,
              {
                delegationId: event.payload.delegationId,
                reason: event.payload.reason,
              },
            ],
          }
        }

        case 'bot.delegation.cancelled': {
          return {
            ...state,
            pendingDelegationMessages: state.pendingDelegationMessages.filter(
              (item) => item.delegationId !== event.payload.delegationId,
            ),
            pendingDelegationCancels: state.pendingDelegationCancels.filter(
              (item) => item.delegationId !== event.payload.delegationId,
            ),
            delegations: pruneDelegations(
              state.delegations.map((item) =>
                item.id === event.payload.delegationId
                  ? {
                      ...item,
                      status: 'cancelled',
                      summary: event.payload.reason ?? item.summary,
                      updatedAt: event.payload.at,
                    }
                  : item,
              ),
            ),
          }
        }

        case 'bot.watch.scheduled': {
          if (state.stopped || state.invalid !== null) {
            return state
          }

          if (specRejection(event.payload.spec, state.minWatchIntervalMs) !== undefined) {
            return state
          }

          const existingIndex = state.watches.findIndex(
            (watch) => watch.id === event.payload.watchId,
          )

          if (existingIndex === -1 && state.watches.length >= MAX_WATCHES) {
            return state
          }

          const watch: BotWatch = {
            id: event.payload.watchId,
            label: event.payload.label,
            spec: event.payload.spec,
            prompt: event.payload.prompt,
            silentAllowed: event.payload.silentAllowed ?? state.silentProactiveTurns,
            nextAt: nextFireAt(event.payload.spec, event.ts),
            fireCount: 0,
            maxFires: event.payload.maxFires ?? null,
            createdAt: event.ts,
          }

          const watches =
            existingIndex === -1
              ? [...state.watches, watch]
              : state.watches.with(existingIndex, watch)

          return { ...state, watches }
        }

        case 'bot.watch.cancelled': {
          return {
            ...state,
            watches: state.watches.filter((watch) => watch.id !== event.payload.watchId),
          }
        }

        case 'bot.watch.fired': {
          const watch = state.watches.find((item) => item.id === event.payload.watchId)

          if (!watch || watch.nextAt !== event.payload.scheduledAt) {
            return state
          }

          const fireCount = watch.fireCount + 1

          const exhausted = watch.maxFires !== null && fireCount >= watch.maxFires

          const nextAt = exhausted ? null : nextFireAt(watch.spec, event.payload.scheduledAt)

          // Drop exhausted one-shot watches automatically so the table stays clean.
          const watches =
            nextAt === null
              ? state.watches.filter((item) => item.id !== watch.id)
              : state.watches.map((item) =>
                  item.id === watch.id ? { ...item, fireCount, nextAt } : item,
                )

          let next: BotState = { ...state, watches }

          if (!state.paused && !state.stopped && state.invalid === null) {
            next = enqueueTrigger(next, {
              kind: 'watch',
              id: `watch:${watch.id}:${event.payload.scheduledAt}`,
              watchId: watch.id,
              label: watch.label,
              prompt: watch.prompt,
              silentAllowed: watch.silentAllowed,
              receivedAt: event.payload.firedAt,
            })
          }

          return cutNextTurn(next, event.ts)
        }

        case 'runtime.effect.failed': {
          if (event.threadId !== ctx.threadId) {
            return state
          }

          const tag = event.effectId ? parseEffectId(event.effectId)?.tag : undefined

          if (!tag) {
            return state
          }

          if (
            state.activeTurn !== null &&
            tag === prepareTag(state.activeTurn.generation, state.activeTurn.turn)
          ) {
            if (event.payload.nonRetryable) {
              return {
                ...state,
                activeTurn: null,
                invalid: event.payload.error || 'bot turn preparation refused',
                halted: false,
                lastError: event.payload.error,
              }
            }

            return cutNextTurn(
              {
                ...state,
                activeTurn: null,
                lastError: event.payload.error || 'turn preparation failed',
              },
              event.ts,
            )
          }

          if (
            state.pendingSettlement !== null &&
            tag === settleTag(state.pendingSettlement.generation, state.pendingSettlement.turn)
          ) {
            if (event.payload.nonRetryable) {
              return {
                ...state,
                activeTurn: null,
                pendingSettlement: null,
                invalid: event.payload.error || 'bot turn settlement refused',
                halted: false,
                lastError: event.payload.error,
              }
            }

            return cutNextTurn(
              {
                ...state,
                activeTurn: null,
                pendingSettlement: null,
                lastError: event.payload.error || 'turn settlement failed',
              },
              event.ts,
            )
          }

          const failedConsolidation = state.pendingConsolidations.find(
            (item) => tag === consolidateTag(item.generation, item.turn),
          )

          if (failedConsolidation) {
            return {
              ...state,
              pendingConsolidations: state.pendingConsolidations.filter(
                (item) =>
                  !(
                    item.generation === failedConsolidation.generation &&
                    item.turn === failedConsolidation.turn
                  ),
              ),
              lastError: event.payload.error || 'memory consolidation failed',
            }
          }

          const failedSteer = state.pendingSteers.find(
            (item) => tag === steerTag(item.generation, item.turn, item.messageId),
          )

          if (failedSteer) {
            return {
              ...state,
              pendingSteers: state.pendingSteers.filter(
                (item) => item.messageId !== failedSteer.messageId,
              ),
              lastError: event.payload.error || 'turn steer failed',
            }
          }

          const failedDelegationStart = state.pendingDelegationStarts.find(
            (item) => tag === delegationStartTag(item.delegationId),
          )

          if (failedDelegationStart) {
            const error = event.payload.error || 'delegation failed to start'

            const nextState: BotState = {
              ...state,
              pendingDelegationStarts: state.pendingDelegationStarts.filter(
                (item) => item.delegationId !== failedDelegationStart.delegationId,
              ),
              pendingDelegationMessages: state.pendingDelegationMessages.filter(
                (item) => item.delegationId !== failedDelegationStart.delegationId,
              ),
              pendingDelegationCancels: state.pendingDelegationCancels.filter(
                (item) => item.delegationId !== failedDelegationStart.delegationId,
              ),
              delegations: pruneDelegations(
                state.delegations.map((item) =>
                  item.id === failedDelegationStart.delegationId
                    ? { ...item, status: 'failed', error, updatedAt: event.ts }
                    : item,
                ),
              ),
              lastError: error,
            }

            return cutNextTurn(
              enqueueTrigger(nextState, {
                kind: 'delegation',
                id: `del-start-fail:${failedDelegationStart.delegationId}`,
                delegationId: failedDelegationStart.delegationId,
                delegationKind: failedDelegationStart.kind,
                title: failedDelegationStart.title,
                status: 'failed',
                summary: null,
                error,
                silentAllowed: state.silentProactiveTurns,
                receivedAt: event.ts,
              }),
              event.ts,
            )
          }

          const failedDelegationMessage = state.pendingDelegationMessages.find(
            (item) => tag === delegationMessageTag(item.delegationId, item.messageId),
          )

          if (failedDelegationMessage) {
            return {
              ...state,
              pendingDelegationMessages: state.pendingDelegationMessages.filter(
                (item) => item.messageId !== failedDelegationMessage.messageId,
              ),
              lastError: event.payload.error || 'delegation message failed',
            }
          }

          const failedDelegationCancel = state.pendingDelegationCancels.find(
            (item) => tag === delegationCancelTag(item.delegationId),
          )

          if (failedDelegationCancel) {
            return {
              ...state,
              pendingDelegationCancels: state.pendingDelegationCancels.filter(
                (item) => item.delegationId !== failedDelegationCancel.delegationId,
              ),
              lastError: event.payload.error || 'delegation cancel failed',
            }
          }

          if (
            state.activeTurn !== null &&
            tag === cancelTurnTag(state.activeTurn.generation, state.activeTurn.turn)
          ) {
            return {
              ...state,
              activeTurn: { ...state.activeTurn, cancelling: false },
              lastError: event.payload.error || 'turn cancel failed',
            }
          }

          return state
        }

        case 'bot.reconfigured': {
          if (state.invalid !== null) {
            return state
          }

          if (
            event.payload.transcriptWindow !== undefined &&
            (!Number.isInteger(event.payload.transcriptWindow) ||
              event.payload.transcriptWindow <= 0)
          ) {
            return state
          }

          if (
            event.payload.minWatchIntervalMs !== undefined &&
            (!Number.isFinite(event.payload.minWatchIntervalMs) ||
              event.payload.minWatchIntervalMs < 0)
          ) {
            return state
          }

          return {
            ...state,
            agent: event.payload.agent ?? state.agent,
            instructions:
              event.payload.instructions === undefined
                ? state.instructions
                : event.payload.instructions,
            onConcurrentMessage: event.payload.onConcurrentMessage ?? state.onConcurrentMessage,
            transcriptWindow: event.payload.transcriptWindow ?? state.transcriptWindow,
            silentProactiveTurns: event.payload.silentProactiveTurns ?? state.silentProactiveTurns,
            minWatchIntervalMs: event.payload.minWatchIntervalMs ?? state.minWatchIntervalMs,
            revision:
              event.payload.revision === undefined ? state.revision : event.payload.revision,
          }
        }

        case 'bot.paused':
          return state.stopped || state.invalid !== null ? state : { ...state, paused: true }

        case 'bot.resumed':
          return state.paused ? cutNextTurn({ ...state, paused: false }, event.ts) : state

        case 'bot.stopped':
          return state.invalid !== null
            ? state
            : {
                ...state,
                stopped: true,
                paused: false,
                queue: [],
                pendingSteers: [],
              }

        case 'bot.restarted': {
          const definition = definitions.get(state.definitionName, state.definitionVersion)
          return nextGeneration(state, event.payload, definition, event.ts)
        }

        case 'bot.halted':
          return event.payload.generation === state.generation ? { ...state, halted: true } : state

        default:
          return state
      }
    },

    effects(state): RuntimeEffect[] {
      if (state.invalid !== null) {
        return state.halted
          ? []
          : [
              emit(
                botModule.input('halted', {
                  error: state.invalid,
                  generation: state.generation,
                }),
                `halt:${state.generation}`,
              ),
            ]
      }

      const effects: RuntimeEffect[] = []

      // 1. Settle a finished turn (persist assistant reply before cutting the next turn).
      if (state.pendingSettlement !== null) {
        const s = state.pendingSettlement

        effects.push(
          invoke(
            settleTurnEffect,
            {
              generation: s.generation,
              turn: s.turn,
              turnRunId: s.turnRunId,
              transcriptId: state.transcriptId,
              triggerKind: s.triggerKind,
              status: s.status,
              assistantText: s.assistantText,
              assistantAttachments: s.assistantAttachments,
              assistantMetadata: s.assistantMetadata,
              error: s.error,
            },
            settleTag(s.generation, s.turn),
          ),
        )
      } else if (state.activeTurn !== null) {
        // 2. Prepare and launch the active turn, or cancel / steer it once live.
        if (state.activeTurn.runId === null) {
          effects.push(
            invoke(
              prepareTurnEffect,
              {
                botName: state.definitionName,
                generation: state.activeTurn.generation,
                turn: state.activeTurn.turn,
                transcriptId: state.transcriptId,
                memoryId: state.memoryId,
                agent: state.agent,
                instructions: state.instructions,
                transcriptWindow: state.transcriptWindow,
                minWatchIntervalMs: state.minWatchIntervalMs,
                silentAllowed: state.activeTurn.silentAllowed,
                triggers: [...state.activeTurn.triggers],
                delegations: [...state.delegations],
                watches: watchSummaries(state.watches),
              },
              prepareTag(state.activeTurn.generation, state.activeTurn.turn),
            ),
          )
        } else if (state.activeTurn.cancelling) {
          effects.push(
            invoke(
              cancelTurnEffect,
              { turnRunId: state.activeTurn.runId },
              cancelTurnTag(state.activeTurn.generation, state.activeTurn.turn),
            ),
          )
        } else {
          for (const steerItem of state.pendingSteers) {
            if (steerItem.turnRunId === state.activeTurn.runId) {
              effects.push(
                invoke(
                  steerTurnEffect,
                  {
                    generation: steerItem.generation,
                    turn: steerItem.turn,
                    turnRunId: steerItem.turnRunId,
                    transcriptId: state.transcriptId,
                    messageId: steerItem.messageId,
                    text: steerItem.text,
                    attachments: [...steerItem.attachments],
                    by: steerItem.by,
                  },
                  steerTag(steerItem.generation, steerItem.turn, steerItem.messageId),
                ),
              )
            }
          }
        }
      }

      // 3. Asynchronous post-turn memory consolidations (non-blocking).
      for (const item of state.pendingConsolidations) {
        effects.push(
          invoke(
            consolidateMemoryEffect,
            {
              botName: state.definitionName,
              generation: item.generation,
              turn: item.turn,
              turnRunId: item.turnRunId,
              transcriptId: state.transcriptId,
              memoryId: state.memoryId,
              transcriptWindow: state.transcriptWindow,
              triggerKind: item.triggerKind,
              userText: item.userText,
              assistantText: item.assistantText,
              silent: item.silent,
            },
            consolidateTag(item.generation, item.turn),
          ),
        )
      }

      // 4. Delegation starts, messages, and cancellations.
      for (const req of state.pendingDelegationStarts) {
        effects.push(
          invoke(
            startDelegationEffect,
            {
              delegationId: req.delegationId,
              kind: req.kind,
              title: req.title,
              prompt: req.prompt,
              input: req.input,
            },
            delegationStartTag(req.delegationId),
          ),
        )
      }

      for (const req of state.pendingDelegationMessages) {
        const delegation = state.delegations.find((item) => item.id === req.delegationId)

        if (delegation && delegation.ref !== null) {
          effects.push(
            invoke(
              messageDelegationEffect,
              {
                delegationId: delegation.id,
                messageId: req.messageId,
                kind: delegation.kind,
                ref: delegation.ref,
                loomsRunId: delegation.loomsRunId,
                message: req.message,
              },
              delegationMessageTag(delegation.id, req.messageId),
            ),
          )
        }
      }

      for (const req of state.pendingDelegationCancels) {
        const delegation = state.delegations.find((item) => item.id === req.delegationId)

        if (delegation && delegation.ref !== null) {
          effects.push(
            invoke(
              cancelDelegationEffect,
              {
                delegationId: delegation.id,
                kind: delegation.kind,
                ref: delegation.ref,
                loomsRunId: delegation.loomsRunId,
                reason: req.reason,
              },
              delegationCancelTag(delegation.id),
            ),
          )
        }
      }

      // 5. Earliest scheduled watch alarm (one timer for up to MAX_WATCHES watches).
      if (!state.paused && !state.stopped) {
        let earliest: BotWatch | null = null

        for (const watch of state.watches) {
          if (watch.nextAt === null) {
            continue
          }

          if (earliest === null || watch.nextAt < (earliest.nextAt ?? Number.POSITIVE_INFINITY)) {
            earliest = watch
          }
        }

        if (earliest !== null && earliest.nextAt !== null) {
          effects.push(
            invoke(
              fireWatchEffect,
              { watchId: earliest.id, scheduledAt: earliest.nextAt },
              watchTag(earliest.id, earliest.nextAt),
              { at: earliest.nextAt },
            ),
          )
        }
      }

      return effects
    },
  })
}
