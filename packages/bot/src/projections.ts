import { Predicate, Schema } from 'effect'

import { parseEffectId } from '@looms/core'
import { nextFireAt } from '@looms/schedule'

import { BotWatchSummarySchema, type BotWatchSummary } from './definitions'
import {
  DelegationRecordSchema,
  isTerminalDelegationStatus,
  type DelegationRecord,
} from './delegations'
import { BotTriggerKindSchema } from './events'
import { botModule } from './scope'

const RECENT_TURNS_LIMIT = 20

export const BotLifecycleStatusSchema = Schema.Union([
  Schema.Literal('running'),
  Schema.Literal('paused'),
  Schema.Literal('stopping'),
  Schema.Literal('stopped'),
  Schema.Literal('halted'),
  Schema.Literal('failed'),
  Schema.Literal('cancelled'),
])
export type BotLifecycleStatus = Schema.Schema.Type<typeof BotLifecycleStatusSchema>

export const BotActiveTurnViewSchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  runId: Schema.String,
  triggerKind: BotTriggerKindSchema,
  triggerCount: Schema.Finite,
  startedAt: Schema.Finite,
})
export type BotActiveTurnView = Schema.Schema.Type<typeof BotActiveTurnViewSchema>

export const BotTurnSummarySchema = Schema.Struct({
  generation: Schema.Finite,
  turn: Schema.Finite,
  runId: Schema.NullOr(Schema.String),
  triggerKind: BotTriggerKindSchema,
  status: Schema.Union([
    Schema.Literal('completed'),
    Schema.Literal('silent'),
    Schema.Literal('failed'),
    Schema.Literal('cancelled'),
  ]),
  entryId: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  at: Schema.Finite,
})
export type BotTurnSummary = Schema.Schema.Type<typeof BotTurnSummarySchema>

export const BotStatusSchema = Schema.Struct({
  status: BotLifecycleStatusSchema,
  generation: Schema.Finite,
  revision: Schema.NullOr(Schema.String),
  transcriptId: Schema.NullOr(Schema.String),
  memoryId: Schema.NullOr(Schema.String),
  turns: Schema.Finite,
  activeTurn: Schema.NullOr(BotActiveTurnViewSchema),
  queuedCount: Schema.Finite,
  delegations: Schema.Array(DelegationRecordSchema),
  watches: Schema.Array(BotWatchSummarySchema),
  recentTurns: Schema.Array(BotTurnSummarySchema),
  consolidations: Schema.Finite,
  memoryFailures: Schema.Finite,
  error: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
})
export type BotStatus = Schema.Schema.Type<typeof BotStatusSchema>

const INITIAL: BotStatus = {
  status: 'running',
  generation: 1,
  revision: null,
  transcriptId: null,
  memoryId: null,
  turns: 0,
  activeTurn: null,
  queuedCount: 0,
  delegations: [],
  watches: [],
  recentTurns: [],
  consolidations: 0,
  memoryFailures: 0,
  error: null,
  lastError: null,
}

function withDelegation(
  list: readonly DelegationRecord[],
  updated: DelegationRecord,
): DelegationRecord[] {
  const index = list.findIndex((item) => item.id === updated.id)
  const next = index === -1 ? [...list, updated] : list.with(index, updated)
  const active = next.filter((item) => !isTerminalDelegationStatus(item.status))
  const settled = next.filter((item) => isTerminalDelegationStatus(item.status)).slice(-20)
  return [...active, ...settled]
}

function withWatch(list: readonly BotWatchSummary[], updated: BotWatchSummary): BotWatchSummary[] {
  const index = list.findIndex((item) => item.id === updated.id)
  return index === -1 ? [...list, updated] : list.with(index, updated)
}

export const botStatus = botModule.projection({
  name: 'bot.status',
  shape: BotStatusSchema,
  initialState: INITIAL,
  reduce(state, event): BotStatus {
    switch (event.type) {
      case 'bot.message.received':
      case 'bot.notification.received':
        return { ...state, queuedCount: state.queuedCount + 1 }

      case 'bot.turn.started':
        return {
          ...state,
          turns: Math.max(state.turns, event.payload.turn),
          queuedCount: Math.max(0, state.queuedCount - event.payload.triggerCount),
          activeTurn: {
            generation: event.payload.generation,
            turn: event.payload.turn,
            runId: event.payload.runId,
            triggerKind: event.payload.triggerKind,
            triggerCount: event.payload.triggerCount,
            startedAt: event.payload.at,
          },
        }

      case 'bot.turn.steered':
        return {
          ...state,
          queuedCount: Math.max(0, state.queuedCount - 1),
        }

      case 'bot.turn.settled': {
        const entry: BotTurnSummary = {
          generation: event.payload.generation,
          turn: event.payload.turn,
          runId: event.payload.runId,
          triggerKind: event.payload.triggerKind,
          status: event.payload.status,
          entryId: event.payload.entryId,
          error: event.payload.error,
          at: event.payload.at,
        }

        const recentTurns = [entry, ...state.recentTurns].slice(0, RECENT_TURNS_LIMIT)

        const clearsActive =
          state.activeTurn !== null &&
          state.activeTurn.generation === event.payload.generation &&
          state.activeTurn.turn === event.payload.turn

        const nextStatus = state.status === 'stopping' && clearsActive ? 'stopped' : state.status

        return {
          ...state,
          status: nextStatus,
          activeTurn: clearsActive ? null : state.activeTurn,
          recentTurns,
          lastError: event.payload.error ?? state.lastError,
        }
      }

      case 'bot.memory.consolidated':
        return { ...state, consolidations: state.consolidations + 1 }

      case 'bot.memory.failed':
        return {
          ...state,
          memoryFailures: state.memoryFailures + 1,
          lastError: event.payload.error,
        }

      case 'bot.delegation.requested':
        return {
          ...state,
          delegations: withDelegation(state.delegations, {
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
          }),
        }

      case 'bot.delegation.started': {
        const existing = state.delegations.find((item) => item.id === event.payload.delegationId)

        if (!existing) {
          return state
        }

        return {
          ...state,
          delegations: withDelegation(state.delegations, {
            ...existing,
            status: isTerminalDelegationStatus(existing.status) ? existing.status : 'running',
            ref: event.payload.ref,
            loomsRunId: event.payload.loomsRunId,
            summary: event.payload.summary ?? existing.summary,
            updatedAt: event.payload.at,
          }),
        }
      }

      case 'bot.delegation.updated': {
        const existing = state.delegations.find((item) => item.id === event.payload.delegationId)

        if (!existing) {
          return state
        }

        return {
          ...state,
          delegations: withDelegation(state.delegations, {
            ...existing,
            status: event.payload.status,
            summary: event.payload.summary === undefined ? existing.summary : event.payload.summary,
            error: event.payload.error === undefined ? existing.error : event.payload.error,
            updatedAt: event.ts,
          }),
        }
      }

      case 'bot.delegation.cancelled': {
        const existing = state.delegations.find((item) => item.id === event.payload.delegationId)

        if (!existing) {
          return state
        }

        return {
          ...state,
          delegations: withDelegation(state.delegations, {
            ...existing,
            status: 'cancelled',
            summary: event.payload.reason ?? existing.summary,
            updatedAt: event.payload.at,
          }),
        }
      }

      case 'runtime.child.settled': {
        const delegation = state.delegations.find(
          (item) =>
            item.loomsRunId === event.payload.runId && !isTerminalDelegationStatus(item.status),
        )

        if (!delegation) {
          return state
        }

        return {
          ...state,
          delegations: withDelegation(state.delegations, {
            ...delegation,
            status: event.payload.status,
            error: event.payload.error,
            updatedAt: event.ts,
          }),
        }
      }

      case 'bot.watch.scheduled':
        return {
          ...state,
          watches: withWatch(state.watches, {
            id: event.payload.watchId,
            label: event.payload.label,
            spec: event.payload.spec,
            prompt: event.payload.prompt,
            nextAt: nextFireAt(event.payload.spec, event.ts),
            fireCount: 0,
            maxFires: event.payload.maxFires ?? null,
          }),
        }

      case 'bot.watch.cancelled':
        return {
          ...state,
          watches: state.watches.filter((watch) => watch.id !== event.payload.watchId),
        }

      case 'bot.watch.fired': {
        const watch = state.watches.find((item) => item.id === event.payload.watchId)

        if (!watch) {
          return state
        }

        const fireCount = watch.fireCount + 1

        const exhausted =
          watch.maxFires !== undefined && watch.maxFires !== null && fireCount >= watch.maxFires

        const nextAt = exhausted ? null : nextFireAt(watch.spec, event.payload.scheduledAt)

        return {
          ...state,
          watches:
            nextAt === null
              ? state.watches.filter((item) => item.id !== watch.id)
              : withWatch(state.watches, {
                  ...watch,
                  fireCount,
                  nextAt,
                }),
        }
      }

      case 'runtime.effect.failed': {
        const tag = event.effectId ? parseEffectId(event.effectId)?.tag : undefined

        if (!tag) {
          return state
        }

        if (tag.startsWith('delegationStart:')) {
          const delegationId = tag.slice('delegationStart:'.length)
          const existing = state.delegations.find((item) => item.id === delegationId)

          if (!existing) {
            return state
          }

          return {
            ...state,
            delegations: withDelegation(state.delegations, {
              ...existing,
              status: 'failed',
              error: event.payload.error || 'delegation failed to start',
              updatedAt: event.ts,
            }),
            lastError: event.payload.error || state.lastError,
          }
        }

        if (tag.startsWith('prepare:') || tag.startsWith('settle:')) {
          return {
            ...state,
            activeTurn: null,
            lastError: event.payload.error || state.lastError,
          }
        }

        return state
      }

      case 'bot.reconfigured':
        return {
          ...state,
          revision: event.payload.revision === undefined ? state.revision : event.payload.revision,
        }

      case 'bot.paused':
        return state.status === 'running' ? { ...state, status: 'paused' } : state

      case 'bot.resumed':
        return state.status === 'paused' ? { ...state, status: 'running' } : state

      case 'bot.stopped':
        return {
          ...state,
          status: state.activeTurn !== null ? 'stopping' : 'stopped',
          queuedCount: 0,
        }

      case 'bot.restarted':
        return {
          ...state,
          status: 'running',
          generation: state.generation + 1,
          transcriptId: event.payload.transcript ?? state.transcriptId,
          memoryId: event.payload.memory ?? state.memoryId,
          turns: 0,
          activeTurn: null,
          queuedCount: 0,
          error: null,
        }

      case 'bot.halted':
        return {
          ...state,
          status: 'halted',
          activeTurn: null,
          error: event.payload.error,
          lastError: event.payload.error,
        }

      case 'runtime.run.started': {
        const input = event.payload.input

        const transcriptId =
          Predicate.isObject(input) && Predicate.isString(input.transcript)
            ? input.transcript
            : event.runId

        const memoryId =
          Predicate.isObject(input) && Predicate.isString(input.memory) ? input.memory : event.runId

        return { ...state, transcriptId, memoryId }
      }

      case 'runtime.run.completed':
        return event.payload.error !== null
          ? { ...state, status: 'failed', error: event.payload.error }
          : state

      case 'runtime.run.cancelled':
        return { ...state, status: 'cancelled', activeTurn: null }

      default:
        return state
    }
  },
})

export const botProjectionEvents = botModule
