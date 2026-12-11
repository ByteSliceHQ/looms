import { Option, Schema } from 'effect'

import {
  complete,
  emit,
  fail,
  invoke,
  stringifyJson,
  type DefinitionStore,
  type JsonValue,
  type RuntimeEffect,
  type ThreadDefinition,
} from '@looms/core'

import {
  ScheduleMisfireSchema,
  ScheduleOverlapSchema,
  ScheduleStartSchema,
  type ScheduleDefinition,
  type ScheduleMisfire,
  type ScheduleOverlap,
} from './definitions'
import { fireEffect, fireInputOf, planEffect, planInputOf } from './effects'
import { ScheduleUpdatedPayloadSchema } from './events'
import { scheduleModule } from './scope'
import { ScheduleSpecSchema, specRejection, type ScheduleSpec } from './specs'

const PENDING_TRIGGER_CAP = 32

export const ScheduleStateSchema = Schema.Struct({
  spec: Schema.NullOr(ScheduleSpecSchema),
  input: Schema.NullOr(Schema.Json),
  endAt: Schema.NullOr(Schema.Finite),
  maxFires: Schema.NullOr(Schema.Finite),
  startAt: Schema.NullOr(Schema.Finite),
  paused: Schema.Boolean,
  retired: Schema.Boolean,
  generation: Schema.Finite,
  nextAt: Schema.NullOr(Schema.Finite),
  fireCount: Schema.Finite,
  lastFiredRunId: Schema.NullOr(Schema.String),
  pendingTriggers: Schema.Array(Schema.String),
  done: Schema.Boolean,
  invalid: Schema.NullOr(Schema.String),
  rejection: Schema.NullOr(Schema.String),
  misfire: ScheduleMisfireSchema,
  overlap: ScheduleOverlapSchema,
  definitionName: Schema.String,
  definitionVersion: Schema.String,
})

export interface ScheduleState {
  readonly spec: ScheduleSpec | null
  readonly input: JsonValue | null
  readonly endAt: number | null
  readonly maxFires: number | null
  readonly startAt: number | null
  readonly paused: boolean
  readonly retired: boolean
  readonly generation: number
  readonly nextAt: number | null
  readonly fireCount: number
  readonly lastFiredRunId: string | null
  readonly pendingTriggers: readonly string[]
  readonly done: boolean
  readonly invalid: string | null
  readonly rejection: string | null
  readonly misfire: ScheduleMisfire
  readonly overlap: ScheduleOverlap
  readonly definitionName: string
  readonly definitionVersion: string
}

const decodeStart = Schema.decodeUnknownOption(ScheduleStartSchema)
const decodeUpdate = Schema.decodeUnknownOption(ScheduleUpdatedPayloadSchema)

export function createScheduleThread(
  definitions: DefinitionStore<ScheduleDefinition>,
  minIntervalMs: number,
): ThreadDefinition<ScheduleState> {
  return scheduleModule.thread({
    kind: 'schedule',
    shape: ScheduleStateSchema,
    input: ScheduleStartSchema,
    forgetsCompletedEffects: true,
    initialState: (ctx) => {
      const definition = definitions.get(ctx.definitionName, ctx.definitionVersion)

      const base = {
        input: null,
        endAt: null,
        maxFires: null,
        startAt: null,
        paused: false,
        retired: false,
        generation: 0,
        nextAt: null,
        fireCount: 0,
        lastFiredRunId: null,
        pendingTriggers: [],
        done: false,
        rejection: null,
        misfire: definition?.misfire ?? 'fire-once',
        overlap: definition?.overlap ?? 'allow',
        definitionName: ctx.definitionName,
        definitionVersion: ctx.definitionVersion,
      } satisfies Omit<ScheduleState, 'spec' | 'invalid'>

      if (!definition) {
        return {
          ...base,
          spec: null,
          invalid: `Unknown schedule definition "${ctx.definitionName}@${ctx.definitionVersion}"`,
        }
      }

      const start = Option.getOrUndefined(decodeStart(ctx.input))
      const config = start && start !== null ? start : {}
      const spec = config.spec ?? definition.spec
      const invalid = specRejection(spec, minIntervalMs) ?? boundsError(config)

      return {
        ...base,
        spec: invalid ? null : spec,
        input: config.input ?? null,
        endAt: config.endAt ?? null,
        maxFires: config.maxFires ?? null,
        startAt: config.startAt ?? null,
        invalid: invalid ?? null,
      }
    },
    step(state, event) {
      switch (event.type) {
        case 'schedule.planned': {
          if (event.payload.generation !== state.generation) {
            return state
          }

          if (event.payload.nextAt === null) {
            return { ...state, spec: event.payload.spec, nextAt: null, done: true }
          }

          return { ...state, spec: event.payload.spec, nextAt: event.payload.nextAt }
        }

        case 'schedule.fired': {
          const pending = dropTrigger(state.pendingTriggers, event.payload.triggerId)
          const fireCount = state.fireCount + 1

          if (event.payload.manual) {
            const done = state.maxFires !== null && fireCount >= state.maxFires

            return {
              ...state,
              fireCount,
              lastFiredRunId: event.payload.runId,
              nextAt: done ? null : state.nextAt,
              done: state.done || done,
              pendingTriggers: pending,
            }
          }

          if (event.payload.generation !== state.generation) {
            return state
          }

          const done = event.payload.nextAt === null

          return {
            ...state,
            fireCount,
            lastFiredRunId: event.payload.runId,
            nextAt: event.payload.nextAt,
            done,
            pendingTriggers: pending,
          }
        }

        case 'schedule.skipped': {
          const pending = dropTrigger(state.pendingTriggers, event.payload.triggerId)

          if (event.payload.manual) {
            return { ...state, pendingTriggers: pending }
          }

          if (event.payload.generation !== state.generation) {
            return state
          }

          const done = event.payload.nextAt === null

          return {
            ...state,
            nextAt: event.payload.nextAt,
            done,
            pendingTriggers: pending,
          }
        }

        case 'schedule.updated':
          return applyUpdate(state, event.payload, definitions, minIntervalMs)

        case 'schedule.paused':
          return { ...state, paused: true, nextAt: null }

        case 'schedule.resumed':
          if (!state.paused && !state.retired) {
            return state
          }

          return {
            ...state,
            paused: false,
            retired: false,
            nextAt: null,
            generation: state.generation + 1,
            rejection: null,
          }

        case 'schedule.retired':
          return {
            ...state,
            retired: true,
            paused: true,
            nextAt: null,
            pendingTriggers: [],
          }

        case 'schedule.triggered': {
          const pending =
            state.pendingTriggers.length < PENDING_TRIGGER_CAP
              ? [...state.pendingTriggers, event.id]
              : state.pendingTriggers

          return { ...state, pendingTriggers: pending }
        }

        case 'schedule.rejected':
          return { ...state, rejection: null }

        default:
          return state
      }
    },
    effects(state, ctx): RuntimeEffect[] {
      if (state.invalid && state.fireCount === 0 && state.nextAt === null) {
        return [fail(state.invalid)]
      }

      const spec = state.spec

      if (state.done || !spec) {
        return [complete({ fireCount: state.fireCount })]
      }

      const armed = { ...state, spec }
      const effects: RuntimeEffect[] = []

      if (state.rejection) {
        effects.push(
          emit({
            type: 'schedule.rejected',
            payload: { reason: state.rejection },
            threadId: ctx.threadId,
          }),
        )
      }

      const triggerId = state.pendingTriggers[0]

      if (!state.retired && triggerId !== undefined) {
        effects.push(
          invoke(
            fireEffect,
            fireInputOf(armed, state.nextAt ?? 0, true, triggerId),
            `manual:${triggerId}`,
          ),
        )
      }

      if (!state.paused && !state.retired) {
        if (state.nextAt === null) {
          effects.push(invoke(planEffect, planInputOf(armed), `plan:${state.generation}`))
        } else {
          const nextAt = state.nextAt

          effects.push(
            invoke(
              fireEffect,
              fireInputOf(armed, nextAt, false),
              `fire:${String(state.generation)}:${String(state.fireCount)}:${String(nextAt)}`,
              { at: nextAt },
            ),
          )
        }
      }

      return effects
    },
  })
}

function applyUpdate(
  state: ScheduleState,
  payload: JsonValue,
  definitions: DefinitionStore<ScheduleDefinition>,
  minIntervalMs: number,
): ScheduleState {
  const decoded = decodeUpdate(payload)

  if (Option.isNone(decoded)) {
    return { ...state, rejection: 'schedule update payload is invalid' }
  }

  const patch = decoded.value
  const definitionName = patch.definitionName ?? state.definitionName
  const definitionVersion = patch.definitionVersion ?? state.definitionVersion
  const definition = definitions.get(definitionName, definitionVersion)

  if (
    (patch.definitionName !== undefined || patch.definitionVersion !== undefined) &&
    !definition
  ) {
    return {
      ...state,
      rejection: `Unknown schedule definition "${definitionName}@${definitionVersion}"`,
    }
  }

  if (patch.spec) {
    const rejection = specRejection(patch.spec, minIntervalMs)

    if (rejection) {
      return { ...state, rejection }
    }
  }

  const spec = patch.spec ?? state.spec

  if (!spec) {
    return { ...state, rejection: 'schedule has no spec' }
  }

  const input = patch.input === undefined ? state.input : patch.input
  const endAt = patch.endAt === undefined ? state.endAt : patch.endAt
  const maxFires = patch.maxFires === undefined ? state.maxFires : patch.maxFires
  const bounds = boundsError({ endAt, maxFires, startAt: state.startAt })

  if (bounds) {
    return { ...state, rejection: bounds }
  }

  const misfire = definition ? definition.misfire : state.misfire
  const overlap = definition ? definition.overlap : state.overlap

  if (
    stringifyJson(spec) === stringifyJson(state.spec) &&
    stringifyJson(input) === stringifyJson(state.input) &&
    endAt === state.endAt &&
    maxFires === state.maxFires &&
    definitionName === state.definitionName &&
    definitionVersion === state.definitionVersion &&
    misfire === state.misfire &&
    overlap === state.overlap
  ) {
    return state
  }

  return {
    ...state,
    spec,
    input,
    endAt,
    maxFires,
    definitionName,
    definitionVersion,
    misfire,
    overlap,
    generation: state.generation + 1,
    nextAt: null,
    rejection: null,
  }
}

function boundsError(config: {
  readonly startAt?: number | null
  readonly endAt?: number | null
  readonly maxFires?: number | null
}): string | undefined {
  if (config.maxFires != null && (!Number.isInteger(config.maxFires) || config.maxFires < 1)) {
    return 'maxFires must be an integer of at least 1'
  }

  if (config.startAt != null && !Number.isFinite(config.startAt)) {
    return 'startAt must be a finite epoch timestamp'
  }

  if (config.endAt != null && !Number.isFinite(config.endAt)) {
    return 'endAt must be a finite epoch timestamp'
  }

  return undefined
}

function dropTrigger(pending: readonly string[], triggerId: string | undefined): readonly string[] {
  if (triggerId === undefined) {
    return pending
  }

  return pending.filter((id) => id !== triggerId)
}
