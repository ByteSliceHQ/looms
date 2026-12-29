import type { Effect } from 'effect'

import type {
  AnyRuntimeModule,
  LoomsIds,
  ComposedRegistry,
  DefinitionResolver,
  EventEnvelope,
  EventInput,
  WorkerCallback,
  WorkerCallbackInput,
  DefinitionResolveError,
  WorkerCallbackResult,
  WorkerSecretsResult,
  EventStore,
  EventStoreAppendError,
  EventStoreError,
  EventStoreFencedError,
  EventStoreTag,
  EventStoreTrimCoverage,
  RunLauncher,
  RunLaunchSource,
  RunAttributeFields,
  RunAttributes,
  SecretContext,
  TraceContext,
  EventStoreTruncationError,
  JsonValue,
  ProjectionDefinition,
  ReplayStep,
  RunState,
  RunSummary,
  SnapshotStore,
  SnapshotStoreError,
  StaleSnapshotError,
} from '@looms/core'
import type { EventStoreTrimmedError } from '@looms/core'

import type { DuplicateEffectDispatchError, MaxWakeIterationsError } from './errors'
import type { RuntimeObserver } from './observer'
import type { SecretProvider, SecretSealer } from './run-secrets'
import type { WakeScheduler } from './wake-scheduler'

export type WakeError =
  | DuplicateEffectDispatchError
  | MaxWakeIterationsError
  | EventStoreTruncationError
  | EventStoreTrimmedError
  | EventStoreFencedError
  | EventStoreError
  | StaleSnapshotError
  | Error

/**
 * How the runtime handles a persisted snapshot whose thread state no longer matches the
 * thread's declared `shape` schema:
 * - `'replay'` (default): log a warning, discard the stale snapshot, and replay the event log
 *   from seq 1 (failing with `StaleSnapshotError` if the log was trimmed behind the snapshot).
 * - `'fail'`: fail immediately with `StaleSnapshotError` without replaying the event log.
 */
export type StaleSnapshotPolicy = 'replay' | 'fail'

export interface CreateRuntimeOptions<
  TModules extends readonly AnyRuntimeModule[] = readonly AnyRuntimeModule[],
> {
  readonly modules: TModules
  /**
   * The id format for every event, run, thread, and wait this runtime names, and what reducers
   * and effect handlers see as `ctx.ids`. Defaults to `typeIds` (TypeID). A custom format must
   * return non-empty ids with no `:`, and its `derive` must be a pure function of its arguments.
   */
  readonly ids?: LoomsIds
  /**
   * Loads a definition that was not registered on a module. Registered definitions are checked
   * first. Lookups are cached, including misses. Start fails with `UnknownDefinitionError`
   * and writes no events when the definition is missing.
   */
  readonly definitionResolver?: DefinitionResolver
  readonly store?: EventStore
  /**
   * Durable events between mid-wake snapshots. Default 200; `0` disables.
   * A snapshot is always taken when a wake parks, so this only bounds replay
   * after a crash inside one long wake.
   */
  readonly snapshotEvery?: number
  /**
   * How many times one wake may plan before it hands the run to a new wake. Default 100. A wake
   * that reaches it starts nothing new, waits for the effects it already started, parks, and
   * asks its scheduler to wake the run again at once. It bounds the work one wake does in a
   * single host invocation; it does not stop a run.
   */
  readonly maxWakeIterations?: number
  /**
   * How far ahead a wake with in-process effects in flight keeps its `WakeScheduler.keepAlive`
   * deadline, in milliseconds. Renewed every third of it. Default 30000. Only used when the
   * scheduler implements `keepAlive`.
   */
  readonly livenessLeaseMs?: number
  /** Maximum concurrent in-flight worker effects dispatched per run (fairness guard). */
  readonly maxInFlightWorkerEffects?: number
  /** Maximum active and queued mutation operations per run. Default 256. */
  readonly maxPendingRunOperations?: number
  /** Defaults to the EventStore's attached store or an in-memory SnapshotStore. */
  readonly snapshotStore?: SnapshotStore
  /**
   * How to handle a persisted snapshot whose thread state no longer matches the thread's
   * declared `shape` schema. Default `'replay'`: log a warning, discard the snapshot, and replay
   * the event log from seq 1 (failing with `StaleSnapshotError` if the log was trimmed). Set
   * `'fail'` to fail immediately with `StaleSnapshotError` instead of replaying.
   */
  readonly onStaleSnapshot?: StaleSnapshotPolicy
  /** Trim the event log behind the oldest kept snapshot. Also sets how many snapshots to keep. */
  readonly trimAfterSnapshot?: {
    keepSnapshots: number
    /**
     * Required proof that history remains rebuildable. Trimming is rejected
     * unless an archive covers the cut or every configured projector checkpoint does.
     */
    coverage?: (runId: string) => EventStoreTrimCoverage | Promise<EventStoreTrimCoverage>
  }
  /**
   * Cursors to keep in process between calls. Default `0`: every call starts
   * from the store (snapshot + delta). A cached cursor is validated against
   * `store.tail` before use.
   */
  readonly runCacheSize?: number
  /**
   * Pluggable wake scheduler for timer waits.
   * Defaults to an in-process Effect fiber scheduler.
   */
  readonly scheduler?: WakeScheduler
  /**
   * Starts runs from effect handlers. Required for schedules on an actor or Durable Object host.
   * Single-store `createLooms` installs one that launches into its own store.
   */
  readonly launcher?: RunLauncher
  /** Install a launcher that starts runs in this runtime's store. `createLooms` sets this. */
  readonly localLauncher?: boolean
  readonly worker?: EffectWorker
  /** Failure-isolated, framework-neutral operational event sink. */
  readonly observer?: RuntimeObserver
  /**
   * Declared run attributes. When set, a start that misses a `required` attribute or sends an
   * undeclared one fails with `InvalidRunAttributesError` and writes no events.
   */
  readonly attributes?: RunAttributeFields
  /**
   * Decides what each run holds and what each attempt receives. Without one, a run holds the
   * `secrets` its start supplied and every attempt receives them.
   */
  readonly secretProvider?: SecretProvider
  /** Encrypts what a run holds before it is stored. See `secretSealer`. */
  readonly secretSealer?: SecretSealer
}

export interface EffectWorkerTask {
  readonly runId: string
  readonly effectId: string
  readonly attempt: number
  readonly type: string
  readonly input: JsonValue
  /** Thread that requested the effect, so a worker handler can build an EffectContext. */
  readonly threadId: string
  /** Event that caused the outstanding effect. */
  readonly causingEventId: string
  /** Immutable run labels; safe to put on a durable queue message. */
  readonly attributes?: RunAttributes
  /** Progress from the previous attempt's last heartbeat, when it reported any. */
  readonly details?: JsonValue
  /** The invoke tag when the effect has one. Workflows tag each node run with it. */
  readonly tag?: string
  /**
   * The run's W3C trace context: its parent is the run's span. Present when the run has one.
   * Open the attempt under it with `effectAttempt({ ...task, trace: task.trace, spanId })`.
   */
  readonly trace?: TraceContext
  /** The attempt's own span id, a child of the run's span. Present with `trace`. */
  readonly spanId?: string
  /** The attempt's deadlines from the effect's retry policy, when it sets any. */
  readonly deadlines?: EffectWorkerDeadlines
  /**
   * This attempt's secrets. Present only on the in-memory dispatch. A transport that persists the
   * task must leave this out and let the worker read them through an authenticated callback.
   */
  readonly secrets?: SecretContext
}

/** Looms enforces these; a worker can use them to pace heartbeats or give up early. */
export interface EffectWorkerDeadlines {
  /** Epoch ms. A `started` callback after this is stale. */
  readonly scheduleToStartAt?: number
  readonly startToCloseTimeoutMs?: number
  readonly heartbeatTimeoutMs?: number
}

export interface EffectWorker {
  /** Effect types this worker claims, even when a local handler exists. */
  readonly handles?: ReadonlyArray<string> | ((type: string) => boolean)
  /** Per-task claim, checked with attempt 0 before the runtime assigns an attempt. */
  readonly canDispatch?: (task: EffectWorkerTask) => boolean
  dispatch(task: EffectWorkerTask): void | Promise<void>
  cancel?(task: EffectWorkerTask): void | Promise<void>
  /**
   * What a rejected `dispatch` means. Either way the attempt enters `dispatch_wait` and the host
   * relays the same attempt later (outbox), for about an hour, so workers must treat
   * `(runId, effectId, attempt)` as idempotent. Reject with `EffectDispatchRefused` for a task the
   * transport can never take, which fails the effect at once. With `'unacknowledged'` (the default)
   * a rejected task may still have arrived, so exhausted relays park as ambiguous for an operator.
   * With `'acknowledged'` a rejection means nothing was sent, so exhausted relays fail the effect.
   * A transport can still lose an accepted message, so
   * every effect such a worker claims must set `retry.scheduleToStartTimeoutMs`, and either
   * `startToCloseTimeoutMs` or `heartbeatTimeoutMs` so a lost terminal callback cannot leave the
   * attempt running forever.
   */
  readonly dispatchSemantics?: 'unacknowledged' | 'acknowledged'
}

export interface StartRunArgs {
  kind: string
  definitionName: string
  definitionVersion?: string
  input?: JsonValue
  runId?: string
  threadId?: string
  idempotencyKey?: string
  /** The effect that launched this run. The runtime sets it on launches made from effects. */
  launchedBy?: RunLaunchSource
  /** Recorded on `runtime.run.started` to group related runs. */
  correlationId?: string
  /** Immutable labels stored on the start event and the run summary. */
  attributes?: RunAttributes
  /**
   * Bearer material the run holds, stored beside the log and deleted when the run finishes. With
   * a `secretProvider` that has `provision`, this is what `provision` is supplied with. Without
   * one it is stored as given: a retry that sends a different context conflicts, and omitting it
   * on a retry keeps the context already stored.
   */
  secrets?: SecretContext
  /**
   * The caller's W3C trace context, recorded on `runtime.run.started` when it is a valid version-00
   * `traceparent`. It is not part of the start identity, so a retry from another trace is not a conflict.
   */
  trace?: TraceContext
}

export interface StartResult {
  runId: string
  threadId: string
  state: RunState
}

export interface RunOperationalStatus {
  readonly runId: string
  readonly state: RunState
  readonly head: number
  readonly tail: number
  readonly effects: ReadonlyArray<{
    readonly effectId: string
    readonly threadId: string
    readonly type: string
    /** From the effect definition when registered; `undefined` for unknown types. */
    readonly placement: 'local' | 'worker' | undefined
    readonly attempt: number
    readonly status: string
    readonly deadlineAt: number | null
    readonly lastError: string | null
  }>
}

/** How a signal's caller learns the run moved on. */
export interface RunSignalOptions {
  idempotencyKey?: string
  /** When the run is already waking, ask that wake to continue and return without joining it. */
  coalesce?: boolean
  /**
   * `await` (the default) resolves once the run parks, so the returned state includes whatever the
   * signal set in motion. `schedule` resolves as soon as the events are committed and leaves the
   * wake to the scheduler, as `launchRun` does. The returned state is the one the events were
   * committed against.
   */
  wake?: 'await' | 'schedule'
}

export interface LoomsRuntime<
  TModules extends readonly AnyRuntimeModule[] = readonly AnyRuntimeModule[],
> {
  readonly modules: TModules
  readonly registry: ComposedRegistry
  /** Declared effect placements from the composed registry (`local` | `worker`). */
  readonly effectPlacements: ReadonlyArray<{
    readonly type: string
    readonly placement: 'local' | 'worker'
  }>
  startRun(
    args: StartRunArgs,
  ): Effect.Effect<StartResult, Error | EventStoreAppendError | EventStoreError, EventStoreTag>
  /**
   * Commit a run's start, then schedule a wake instead of waiting for it. A duplicate start with
   * the same identity is a no-op aside from the scheduled wake.
   */
  launchRun(
    args: StartRunArgs,
  ): Effect.Effect<StartResult, Error | EventStoreAppendError | EventStoreError, EventStoreTag>
  signal(
    runId: string,
    events: ReadonlyArray<EventInput>,
    options?: RunSignalOptions,
  ): Effect.Effect<RunState, Error | EventStoreAppendError | EventStoreError, EventStoreTag>
  /**
   * Append events the runtime itself produced for another run. Unlike `signal`, this does not
   * reject reserved runtime event types or rewrite their origin.
   */
  accept(
    runId: string,
    events: ReadonlyArray<EventInput>,
    options?: RunSignalOptions,
  ): Effect.Effect<RunState, Error | EventStoreAppendError | EventStoreError, EventStoreTag>
  wake(runId: string): Effect.Effect<RunState, WakeError, EventStoreTag>
  getRun(
    runId: string,
  ): Effect.Effect<
    RunState,
    | EventStoreTruncationError
    | EventStoreTrimmedError
    | EventStoreError
    | DefinitionResolveError
    | StaleSnapshotError,
    EventStoreTag
  >
  getEvents(
    runId: string,
    options?: { fromSeq?: number; limit?: number },
  ): Effect.Effect<EventEnvelope[], EventStoreError, EventStoreTag>
  project<S>(
    runId: string,
    definition: ProjectionDefinition<S>,
  ): Effect.Effect<S, EventStoreError, EventStoreTag>
  replayTo(
    runId: string,
    seq: number,
  ): Effect.Effect<ReplayStep | null, EventStoreError, EventStoreTag>
  inspectRun(
    runId: string,
  ): Effect.Effect<
    RunOperationalStatus,
    | EventStoreError
    | EventStoreTrimmedError
    | EventStoreTruncationError
    | DefinitionResolveError
    | StaleSnapshotError,
    EventStoreTag
  >
  retryEffect(
    runId: string,
    effectId: string,
  ): Effect.Effect<RunState, Error | EventStoreAppendError | EventStoreError, EventStoreTag>
  cancel(
    runId: string,
    threadId?: string,
  ): Effect.Effect<RunState, Error | EventStoreAppendError | EventStoreError, EventStoreTag>
  /**
   * Start a new run that continues where a finished run ended. The fork copies the source's
   * history up to the point it finished and re-issues the effects outstanding there. Retrying
   * with the same `runId` returns the existing fork. The source's secrets were deleted when it
   * finished, so the fork holds `secrets` when given, or else what the secret provider decides.
   */
  fork(
    sourceRunId: string,
    options?: { runId?: string; secrets?: SecretContext },
  ): Effect.Effect<StartResult, Error | EventStoreAppendError | EventStoreError, EventStoreTag>
  /**
   * Applies a worker's report about one effect attempt. A report for another attempt, or one that
   * arrives after the attempt settled, is `stale` and changes nothing.
   */
  workerCallback(
    runId: string,
    input: WorkerCallbackInput,
  ): Effect.Effect<
    WorkerCallbackResult,
    Error | EventStoreAppendError | EventStoreError,
    EventStoreTag
  >
  /**
   * The secrets for a worker attempt that has started and not settled. Any other attempt is
   * `stale`, so a redelivered or superseded message never sees them. `unavailable` means the
   * secret provider failed this time.
   */
  workerSecrets(
    runId: string,
    callback: WorkerCallback,
  ): Effect.Effect<
    WorkerSecretsResult,
    | Error
    | EventStoreTruncationError
    | EventStoreTrimmedError
    | EventStoreError
    | StaleSnapshotError,
    EventStoreTag
  >
  readonly listRuns: Effect.Effect<string[], EventStoreError, EventStoreTag>
  /** Indexed run rows. Folds a run only when its header has not been written yet. */
  readonly listRunSummaries: Effect.Effect<
    readonly RunSummary[],
    | EventStoreError
    | EventStoreTrimmedError
    | EventStoreTruncationError
    | SnapshotStoreError
    | DefinitionResolveError
    | StaleSnapshotError,
    EventStoreTag
  >
  readonly rescanTimers: Effect.Effect<
    number,
    | EventStoreTruncationError
    | EventStoreTrimmedError
    | EventStoreError
    | DefinitionResolveError
    | StaleSnapshotError,
    EventStoreTag
  >
  /** Reschedule every durable timer and effect deadline after restart or repair. */
  readonly recoverDeadlines: Effect.Effect<
    number,
    | EventStoreTruncationError
    | EventStoreTrimmedError
    | EventStoreError
    | DefinitionResolveError
    | StaleSnapshotError,
    EventStoreTag
  >
  readonly dispose: Effect.Effect<void>
}
