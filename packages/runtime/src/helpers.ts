import { Data, Effect, Layer, Predicate, type Context, type Types } from 'effect'

import {
  asJson,
  attemptSpanId,
  effectTag,
  traceIdOf,
  createEvent,
  definitionKey,
  descendantThreadIds,
  isTerminalStatus,
  makeMemorySnapshotStore,
  matchingWaits,
  snapshotStoreOf,
  validateEventInput,
  validateEventsEffect,
  validateInputEffect,
  withSnapshotStore,
  hasEntries,
  type AnyRuntimeModule,
  type AppendableEvent,
  type EffectFailedPayload,
  type EventEnvelope,
  type EventInput,
  type EventOrigin,
  type EventStore,
  InvalidEventError,
  type DefinitionResolveError,
  type DefinitionResolver,
  type JsonValue,
  type OutstandingEffect,
  type RetryPolicy,
  type SecretContext,
  type TraceContext,
  type RunCursor,
  type SchemaInput,
  type VersionedDefinition,
  type RunState,
  type SnapshotStore,
  type LoomsIds,
  type ComposedRegistry,
  type WaitRecord,
} from '@looms/core'

import type { EffectWorkerDeadlines, EffectWorkerTask } from './types'

/** What a dispatch carries beyond the effect itself. */
export interface WorkerTaskExtras {
  /** Progress from the previous attempt's last heartbeat. */
  readonly details?: JsonValue | null
  readonly secrets?: SecretContext
  readonly trace?: TraceContext | null
  readonly attributes?: { readonly [key: string]: string }
  readonly retry?: RetryPolicy
  readonly scheduleToStartAt?: number | null
}

export function workerTask(
  runId: string,
  item: OutstandingEffect,
  attempt: number,
  extras: WorkerTaskExtras = {},
): EffectWorkerTask {
  const task: Types.Mutable<EffectWorkerTask> = {
    runId,
    effectId: item.effectId,
    attempt,
    type: item.effect.type,
    input: 'input' in item.effect ? item.effect.input : null,
    threadId: item.threadId,
    causingEventId: item.causingEventId,
  }

  if (extras.attributes && hasEntries(extras.attributes)) {
    task.attributes = extras.attributes
  }

  if (extras.details != null) {
    task.details = extras.details
  }

  if (extras.secrets && hasEntries(extras.secrets)) {
    task.secrets = extras.secrets
  }

  const tag = effectTag(item.effect)

  if (tag !== undefined) {
    task.tag = tag
  }

  if (extras.trace) {
    task.trace = extras.trace

    task.spanId = attemptSpanId(traceIdOf(extras.trace), {
      runId,
      effectId: item.effectId,
      attempt,
    })
  }

  const deadlines = workerDeadlines(extras)

  if (deadlines) {
    task.deadlines = deadlines
  }

  return task
}

function workerDeadlines(extras: WorkerTaskExtras): EffectWorkerDeadlines | undefined {
  const deadlines: Types.Mutable<EffectWorkerDeadlines> = {}

  if (extras.scheduleToStartAt != null) {
    deadlines.scheduleToStartAt = extras.scheduleToStartAt
  }

  if (extras.retry?.startToCloseTimeoutMs) {
    deadlines.startToCloseTimeoutMs = extras.retry.startToCloseTimeoutMs
  }

  if (extras.retry?.heartbeatTimeoutMs) {
    deadlines.heartbeatTimeoutMs = extras.retry.heartbeatTimeoutMs
  }

  return Object.keys(deadlines).length > 0 ? deadlines : undefined
}

export class UnknownDefinitionError extends Data.TaggedError('UnknownDefinitionError')<{
  readonly kind: string
  readonly definitionName: string
  readonly definitionVersion: string
  readonly message: string
}> {
  constructor(kind: string, definitionName: string, definitionVersion: string) {
    super({
      kind,
      definitionName,
      definitionVersion,
      message: `Unknown definition ${definitionKey(kind, definitionName, definitionVersion)}`,
    })

    this.name = 'UnknownDefinitionError'
  }
}

export function resolveSnapshotStore(
  explicit: SnapshotStore | undefined,
  store: EventStore | undefined,
): SnapshotStore {
  if (explicit) {
    if (store) {
      withSnapshotStore(store, explicit)
    }

    return explicit
  }

  const attached = store ? snapshotStoreOf(store) : undefined

  if (attached) {
    return attached
  }

  const memory = Effect.runSync(makeMemorySnapshotStore)

  if (store) {
    withSnapshotStore(store, memory)
  }

  return memory
}

export class RunCursorCache {
  private readonly map = new Map<string, RunCursor>()

  constructor(private readonly max: number) {}

  get(runId: string): RunCursor | undefined {
    const value = this.map.get(runId)

    if (value) {
      this.map.delete(runId)
      this.map.set(runId, value)
    }

    return value
  }

  set(runId: string, cursor: RunCursor): void {
    if (this.max <= 0) {
      return
    }

    this.map.delete(runId)
    this.map.set(runId, cursor)

    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value

      if (oldest === undefined) {
        break
      }

      this.map.delete(oldest)
    }
  }

  delete(runId: string): void {
    this.map.delete(runId)
  }
}

export function stripSeq(events: ReadonlyArray<EventEnvelope>): AppendableEvent[] {
  return events.map(({ seq: _seq, ...rest }) => rest)
}

// Heterogeneous module service identifiers are intentionally erased after composition.
// oxlint-disable-next-line effecttsgo/any-unknown-in-error-context
export function moduleServices(
  modules: readonly AnyRuntimeModule[],
): Layer.Layer<Context.Service.Any> {
  const layers = modules.flatMap((module) => (module.services ? [module.services()] : []))
  const [first, ...rest] = layers

  if (!first) {
    // SAFETY: An empty service set satisfies the erased registry boundary.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return Layer.empty as Layer.Layer<Context.Service.Any>
  }

  return rest.reduce((merged, layer) => Layer.merge(merged, layer), first)
}

export function groupOutstanding(
  items: readonly { threadId: string; causingSeq: number }[],
): string[] {
  const keys: string[] = []
  const seen = new Set<string>()

  for (const item of items) {
    const key = `${item.threadId}:${item.causingSeq}`

    if (seen.has(key)) {
      continue
    }

    seen.add(key)
    keys.push(key)
  }

  return keys
}

/**
 * Every `runtime.thread.started` in the log goes through this helper so
 * definition input is validated and Standard Schema defaults are applied.
 * A future third producer of thread.started must call this; do not emit the
 * event with raw input.
 */
export function threadStartedEvents(
  definitions: DefinitionResolver,
  args: {
    kind: string
    definitionName: string
    definitionVersion: string
    input: JsonValue
    threadId: string
    parentThreadId: string | null
  },
): Effect.Effect<ReadonlyArray<EventInput>, UnknownDefinitionError | DefinitionResolveError> {
  return Effect.gen(function* () {
    const def = yield* definitions.resolve(args.kind, args.definitionName, args.definitionVersion)

    if (!def) {
      return yield* new UnknownDefinitionError(
        args.kind,
        args.definitionName,
        args.definitionVersion,
      )
    }

    const raw = args.input ?? null
    let startedInput = raw
    let validationError: string | undefined
    const input = schemaInputOf(def)

    if (input) {
      const validated = yield* validateInputEffect(input, raw).pipe(
        Effect.match({
          onFailure: (error) => ({ ok: false as const, error: error.message }),
          onSuccess: (value) => ({ ok: true as const, value }),
        }),
      )

      if (validated.ok) {
        startedInput = validated.value
      } else {
        validationError = validated.error
      }
    }

    const started: EventInput = {
      type: 'runtime.thread.started',
      payload: {
        threadId: args.threadId,
        kind: args.kind,
        definitionName: args.definitionName,
        definitionVersion: args.definitionVersion,
        input: startedInput,
        parentThreadId: args.parentThreadId,
      },
      threadId: args.threadId,
      parentThreadId: args.parentThreadId,
    }

    if (!validationError) {
      return [started]
    }

    return [
      started,
      {
        type: 'runtime.thread.failed',
        payload: { threadId: args.threadId, error: validationError },
        threadId: args.threadId,
      },
    ]
  })
}

function schemaInputOf(definition: VersionedDefinition): SchemaInput | undefined {
  if (!('input' in definition)) {
    return undefined
  }

  return isSchemaInput(definition.input) ? definition.input : undefined
}

function isSchemaInput(value: unknown): value is SchemaInput {
  if (value === null || (!Predicate.isObject(value) && !Predicate.isFunction(value))) {
    return false
  }

  return '~standard' in value || 'ast' in value
}

export function synthesizedThreadFailed(
  before: RunState,
  after: RunState,
  written: readonly EventEnvelope[],
): EventInput[] {
  const out: EventInput[] = []

  for (const [threadId, thread] of Object.entries(after.threads)) {
    if (thread.status !== 'failed') {
      continue
    }

    const prev = before.threads[threadId]

    if (prev?.status === 'failed') {
      continue
    }

    const already = written.some((event) => {
      if (event.type !== 'runtime.thread.failed') {
        return false
      }

      if (event.threadId === threadId) {
        return true
      }

      return Predicate.isObject(event.payload) && event.payload.threadId === threadId
    })

    if (already) {
      continue
    }

    out.push({
      type: 'runtime.thread.failed',
      payload: { threadId, error: thread.error ?? 'failed' },
      threadId,
    })
  }

  return out
}

/** Cancel whatever is still live below each thread `written` cancels, deepest first. */
export function cascadedCancellations(
  state: RunState,
  written: readonly EventEnvelope[],
): EventInput[] {
  const cancelled = written.flatMap((event) => {
    if (event.type !== 'runtime.thread.cancelled') {
      return []
    }

    const payload = Predicate.isObject(event.payload) ? event.payload : {}
    const threadId = Predicate.isString(payload.threadId) ? payload.threadId : event.threadId
    return threadId ? [threadId] : []
  })

  const live = new Set(
    cancelled
      .flatMap((threadId) => descendantThreadIds(state, threadId))
      .filter((threadId) => {
        const record = state.threads[threadId]
        return record !== undefined && !isTerminalStatus(record.status)
      }),
  )

  return [...live].toReversed().map((threadId) => ({
    type: 'runtime.thread.cancelled',
    payload: { threadId, reason: 'cancelled' },
    threadId,
  }))
}

function waitSatisfied(
  record: WaitRecord,
  event: Pick<EventEnvelope, 'id' | 'type' | 'payload'>,
): EventInput {
  return {
    type: 'runtime.wait.satisfied',
    payload: asJson({
      waitId: record.waitId,
      tag: record.tag ?? null,
      event: { id: event.id, type: event.type, payload: event.payload },
    }),
    threadId: record.threadId,
    causationId: event.id,
  }
}

/** Satisfies each registered wait whose child run settled before the wait was registered. */
export function earlySettledWaitEvents(state: RunState): EventInput[] {
  // A closing run ends its own threads once its children are gone, so their waits stay as they are.
  if (state.closeWaiting) {
    return []
  }

  return Object.entries(state.earlySettlements).flatMap(([waitId, settlement]) => {
    const record = state.waits[waitId]
    return record ? [waitSatisfied(record, { ...settlement, id: settlement.eventId })] : []
  })
}

export function waitSatisfiedEvents(
  state: RunState,
  events: readonly EventEnvelope[],
): EventInput[] {
  const produced: EventInput[] = []
  const remaining = { ...state.waits }

  for (const event of events) {
    if (event.ephemeral || event.type === 'runtime.wait.satisfied') {
      continue
    }

    const matches = matchingWaits(event, Object.values(remaining))

    for (const record of matches) {
      produced.push(waitSatisfied(record, event))
      delete remaining[record.waitId]
    }
  }

  return produced
}

export function createEffectFailedEvent(
  runId: string,
  item: { effectId: string; causingEventId: string; threadId: string },
  error: string,
  options: { readonly nonRetryable?: boolean; readonly ids: LoomsIds },
): EventEnvelope {
  const payload: Types.Mutable<EffectFailedPayload> = {
    effectId: item.effectId,
    error,
  }

  if (options.nonRetryable) {
    payload.nonRetryable = true
  }

  return createEvent(
    runId,
    {
      type: 'runtime.effect.failed',
      payload,
      threadId: item.threadId,
      effectId: item.effectId,
      causationId: item.causingEventId,
      origin: { type: 'system' },
    },
    { ids: options.ids },
  )
}

export function materializeEffectOutcome(
  { catalogs, ids }: Pick<ComposedRegistry, 'catalogs' | 'ids'>,
  runId: string,
  item: { effectId: string; causingEventId: string; threadId: string },
  input: EventInput,
): Effect.Effect<EventEnvelope> {
  return validateEventInput(catalogs, input).pipe(
    Effect.map((validated) =>
      createEvent(
        runId,
        {
          ...validated,
          effectId: validated.effectId ?? item.effectId,
          causationId: validated.causationId ?? item.causingEventId,
          threadId: validated.threadId ?? item.threadId,
          origin: validated.origin ?? { type: 'thread', threadId: item.threadId },
          id: validated.id,
          ts: validated.ts,
        },
        { ids },
      ),
    ),
    Effect.catchTag('InvalidEventError', (err) =>
      Effect.succeed(createEffectFailedEvent(runId, item, err.message, { ids })),
    ),
  )
}

export function createLiveEvent(
  runId: string,
  item: { effectId: string; causingEventId: string; threadId: string },
  validated: EventInput,
  ids: LoomsIds,
): AppendableEvent | undefined {
  const targetThreadId = validated.threadId ?? item.threadId

  const ephemeral = createEvent(
    runId,
    {
      ...validated,
      effectId: item.effectId,
      causationId: item.causingEventId,
      threadId: targetThreadId,
      ephemeral: true,
      origin: validated.origin ?? { type: 'thread', threadId: item.threadId },
    },
    { ids },
  )

  const [liveEvent] = stripSeq([ephemeral])
  return liveEvent
}

const EXTERNAL_RUNTIME_EVENT_TYPES: ReadonlySet<string> = new Set([
  'runtime.signal.received',
  'runtime.thread.cancel.requested',
])

/**
 * Admit events from an external caller. Runtime protocol events are reserved for the runtime
 * itself, and external events can never claim an effect outcome or a non-external origin.
 */
export function admitExternalEvents(
  events: readonly EventInput[],
): Effect.Effect<EventInput[], InvalidEventError> {
  return Effect.forEach(events, (input) =>
    input.type.startsWith('runtime.') && !EXTERNAL_RUNTIME_EVENT_TYPES.has(input.type)
      ? Effect.fail(
          new InvalidEventError(
            input.type,
            `Event type "${input.type}" is reserved for the runtime`,
          ),
        )
      : Effect.succeed({
          ...input,
          effectId: null,
          origin:
            input.origin?.type === 'external' ? input.origin : ({ type: 'external' } as const),
        }),
  )
}

export function validateAndCreateEvents(
  { catalogs, ids }: Pick<ComposedRegistry, 'catalogs' | 'ids'>,
  runId: string,
  events: readonly EventInput[],
  defaults: { origin: EventOrigin; threadId?: string | null },
): Effect.Effect<EventEnvelope[], InvalidEventError> {
  return validateEventsEffect(catalogs, events).pipe(
    Effect.map((validated) =>
      validated.map((input) =>
        createEvent(
          runId,
          {
            ...input,
            threadId: input.threadId !== undefined ? input.threadId : (defaults.threadId ?? null),
            origin: input.origin ?? defaults.origin,
          },
          { ids },
        ),
      ),
    ),
  )
}
