import { Predicate, Schema, Stream, type Effect } from 'effect'

import type { EventEnvelope } from './envelope'
import { DEFAULT_DEFINITION_VERSION } from './module'
import type { AnyEventEnvelope, RegisteredEvent } from './register'
import type { InferSchemaOutput, SchemaInput } from './schema'
import type { RunState, ThreadRecord } from './state'
import { isTerminalStatus } from './thread'
import type { JsonValue, ThreadStatus } from './types'

export interface ProjectionDefinition<S = unknown> {
  readonly name: string
  readonly shape?: unknown
  initialState: S
  reduce(state: S, event: EventEnvelope): S
}

export type ProjectionStateOf<T> = T extends ProjectionDefinition<infer S> ? S : never

// TEvent is inferred from an annotated reducer and otherwise defaults to the registered union.
export function defineProjection<
  S = unknown,
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters
  TEvent extends AnyEventEnvelope = RegisteredEvent,
>(def: {
  readonly name: string
  readonly shape?: undefined
  readonly initialState: S
  reduce(state: S, event: TEvent): S
}): ProjectionDefinition<S>
export function defineProjection<
  TShape extends SchemaInput,
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters
  TEvent extends AnyEventEnvelope = RegisteredEvent,
>(def: {
  readonly name: string
  readonly shape: TShape
  readonly initialState: InferSchemaOutput<TShape>
  reduce(state: NoInfer<InferSchemaOutput<TShape>>, event: TEvent): InferSchemaOutput<TShape>
}): ProjectionDefinition<InferSchemaOutput<TShape>>

export function defineProjection(def: {
  readonly name: string
  readonly shape?: unknown
  readonly initialState: any
  reduce(state: any, event: AnyEventEnvelope): any
}): ProjectionDefinition<any> {
  return def
}

export function foldProjection<S>(
  projection: ProjectionDefinition<S>,
  events: readonly EventEnvelope[],
  initial?: S,
): S {
  let state = initial !== undefined ? initial : projection.initialState

  for (const event of events) {
    state = projection.reduce(state, event)
  }

  return state
}

/** Fold a projection over events, skipping ephemeral ones. */
export function project<S>(
  definition: ProjectionDefinition<S>,
  events: readonly EventEnvelope[],
  from?: S,
): S {
  let state = from ?? definition.initialState

  for (const event of events) {
    if (event.ephemeral) {
      continue
    }

    state = definition.reduce(state, event)
  }

  return state
}

/** Fold a projection over an Effect Stream of events, skipping ephemeral ones. */
export function projectStream<S, E = never, R = never>(
  definition: ProjectionDefinition<S>,
  stream: Stream.Stream<EventEnvelope, E, R>,
  from?: S,
): Effect.Effect<S, E, R> {
  const getInitial = () => (from !== undefined ? from : definition.initialState)
  return Stream.runFold(stream, getInitial, (state, event) =>
    event.ephemeral ? state : definition.reduce(state, event),
  )
}

export interface ThreadNode {
  threadId: string
  kind: string
  definitionName: string
  definitionVersion: string
  status: ThreadRecord['status']
  parentThreadId: string | null
  children: ThreadNode[]
}

export type TreeNode = ThreadNode

export interface ThreadTree {
  runId: string
  root: ThreadNode | null
}

export interface TreeBuildState {
  runId: string
  records: { [threadId: string]: ThreadRecord }
  rootThreadId: string | null
  /** Wait ids still open for a thread (mirrors fold `state.waits`). */
  activeWaits?: { [threadId: string]: string[] }
}

function readPayload(event: EventEnvelope): { [key: string]: JsonValue } {
  if (!Predicate.isObject(event.payload)) {
    return {}
  }

  return event.payload
}

function readString(obj: { [key: string]: JsonValue }, key: string): string | undefined {
  const value = obj[key]
  return Predicate.isString(value) ? value : undefined
}

export const threadTree = defineProjection<TreeBuildState>({
  name: 'threadTree',
  initialState: { runId: '', records: {}, rootThreadId: null } satisfies TreeBuildState,
  reduce(state: TreeBuildState, event): TreeBuildState {
    const payload = readPayload(event)

    switch (event.type) {
      case 'runtime.run.started': {
        const rootThreadId = readString(payload, 'rootThreadId') ?? state.rootThreadId
        return {
          ...state,
          runId: event.runId,
          rootThreadId,
        }
      }

      case 'runtime.thread.started': {
        const threadId = readString(payload, 'threadId') ?? event.threadId
        const kind = readString(payload, 'kind')
        const definitionName = readString(payload, 'definitionName')

        const definitionVersion =
          readString(payload, 'definitionVersion') ?? DEFAULT_DEFINITION_VERSION

        if (!threadId || !kind || !definitionName) {
          return { ...state, runId: event.runId }
        }

        const parent = payload.parentThreadId
        const parentThreadId = parent === null || Predicate.isString(parent) ? parent : null

        const record: ThreadRecord = {
          threadId,
          kind,
          definitionName,
          definitionVersion,
          parentThreadId,
          status: 'running',
          input: payload.input ?? null,
          output: null,
          error: null,
          state: {},
        }

        const rootThreadId = state.rootThreadId ?? threadId
        return {
          ...state,
          runId: event.runId,
          rootThreadId,
          records: { ...state.records, [threadId]: record },
        }
      }

      case 'runtime.thread.completed':
      case 'runtime.thread.failed':

      case 'runtime.thread.cancelled': {
        const threadId = readString(payload, 'threadId') ?? event.threadId

        if (!threadId) {
          return { ...state, runId: event.runId }
        }

        const existing = state.records[threadId]

        if (!existing) {
          return { ...state, runId: event.runId }
        }

        const status: ThreadStatus =
          event.type === 'runtime.thread.completed'
            ? 'completed'
            : event.type === 'runtime.thread.failed'
              ? 'failed'
              : 'cancelled'

        return {
          ...state,
          runId: event.runId,
          records: {
            ...state.records,
            [threadId]: {
              ...existing,
              status,
              output: payload.output ?? existing.output,
              error: readString(payload, 'error') ?? existing.error,
            },
          },
        }
      }

      case 'runtime.wait.registered': {
        const threadId = event.threadId ?? readString(payload, 'threadId')
        const waitId = readString(payload, 'waitId')

        if (!threadId || !waitId) {
          return { ...state, runId: event.runId }
        }

        const existing = state.records[threadId]

        if (!existing || isTerminalStatus(existing.status)) {
          return { ...state, runId: event.runId }
        }

        const currentWaits = state.activeWaits?.[threadId] ?? []
        const nextWaits = currentWaits.includes(waitId) ? currentWaits : [...currentWaits, waitId]
        return {
          ...state,
          runId: event.runId,
          activeWaits: { ...state.activeWaits, [threadId]: nextWaits },
          records: {
            ...state.records,
            [threadId]: {
              ...existing,
              status: 'waiting',
            },
          },
        }
      }

      case 'runtime.wait.satisfied': {
        const threadId = event.threadId ?? readString(payload, 'threadId')
        const waitId = readString(payload, 'waitId')

        if (!threadId) {
          return { ...state, runId: event.runId }
        }

        const existing = state.records[threadId]

        if (!existing || isTerminalStatus(existing.status)) {
          return { ...state, runId: event.runId }
        }

        const currentWaits = waitId
          ? (state.activeWaits?.[threadId] ?? []).filter((id) => id !== waitId)
          : []

        const nextStatus: ThreadStatus = currentWaits.length > 0 ? 'waiting' : 'running'
        return {
          ...state,
          runId: event.runId,
          activeWaits: { ...state.activeWaits, [threadId]: currentWaits },
          records: {
            ...state.records,
            [threadId]: {
              ...existing,
              status: nextStatus,
            },
          },
        }
      }

      default:
        return state.runId === event.runId ? state : { ...state, runId: event.runId }
    }
  },
})

export function toThreadTree(state: TreeBuildState): ThreadTree {
  return treeFromRun({
    runId: state.runId,
    status: 'running',
    rootThreadId: state.rootThreadId,
    startIdentity: null,
    forkedFrom: null,
    attributes: {},
    threads: state.records,
    waits: {},
    outstandingEffects: [],
    effectExecutions: {},
    completedEffectIds: [],
    processedIdempotencyKeys: [],
    launchedRuns: [],
    earlySettlements: {},
    closeWaiting: false,
    childCloseSent: false,
  })
}

export function treeFromRun(state: RunState): ThreadTree {
  const records = Object.values(state.threads)
  const waitingThreadIds = new Set(Object.values(state.waits).map((w) => w.threadId))
  const byParent = new Map<string | null, ThreadRecord[]>()

  for (const record of records) {
    const key = record.parentThreadId
    const list = byParent.get(key) ?? []
    list.push(record)
    byParent.set(key, list)
  }

  const toNode = (record: ThreadRecord): ThreadNode => {
    const isWaiting =
      !isTerminalStatus(record.status) &&
      (record.status === 'waiting' || waitingThreadIds.has(record.threadId))

    return {
      threadId: record.threadId,
      kind: record.kind,
      definitionName: record.definitionName,
      definitionVersion: record.definitionVersion,
      status: isWaiting ? 'waiting' : record.status,
      parentThreadId: record.parentThreadId,
      children: (byParent.get(record.threadId) ?? []).map(toNode),
    }
  }

  const rootRecord = state.rootThreadId
    ? state.threads[state.rootThreadId]
    : records.find((r) => r.parentThreadId === null)

  return {
    runId: state.runId,
    root: rootRecord ? toNode(rootRecord) : null,
  }
}

export const TimelineEntrySchema = Schema.Struct({
  seq: Schema.Finite,
  id: Schema.String,
  type: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  causationId: Schema.NullOr(Schema.String),
  effectId: Schema.NullOr(Schema.String),
  ts: Schema.Finite,
})
export type TimelineEntry = Schema.Schema.Type<typeof TimelineEntrySchema>

export const TimelineSchema = Schema.mutable(Schema.Array(TimelineEntrySchema))

export const timeline = defineProjection({
  name: 'timeline',
  shape: TimelineSchema,
  initialState: [],
  reduce(state, event) {
    const threadId = event.threadId ?? null
    return [
      ...state,
      {
        seq: event.seq,
        id: event.id,
        type: event.type,
        threadId,
        causationId: event.causationId ?? null,
        effectId: event.effectId ?? null,
        ts: event.ts,
      },
    ]
  },
})
