import { DurableObject } from 'cloudflare:workers'
import { Effect } from 'effect'

import { createActorCell, type ActorCell } from '@looms/actor'
import {
  createRemoteRunLauncher,
  type AnyRuntimeModule,
  type DefinitionResolver,
  type EventInput,
  type BlobStore,
  type EventStoreTrimCoverage,
  type JsonValue,
  type ProjectionDefinition,
  type LaunchRunArgs,
  type RunAttributeFields,
  type RunLauncher,
  type RunState,
  type RunStatusSnapshot,
  type RunViews,
  type LoomsIds,
} from '@looms/core'
import type { Projector, ProjectorObserver } from '@looms/projectors'
import {
  defaultAuthorize,
  type Authorize,
  type EffectWorker,
  type LoomsRuntime,
  type RunSignalOptions,
  type StaleSnapshotPolicy,
  type StartResult,
  type StartRunArgs,
  type RuntimeObserver,
  type SecretProvider,
  type SecretSealer,
} from '@looms/runtime'

import { durableObjectAlarms, type DurableObjectAlarms } from './alarm-scheduler'
import { awakeDelivery, type AwakeDelivery } from './awake-delivery'
import {
  deleteTerminalRunStorage,
  type DeleteTerminalRunStorageOptions,
} from './delete-terminal-run-storage'
import { durableObjectEventStore, type DurableObjectEventStore } from './event-store'
import type { DurableObjectNamespaceLike } from './router'
import { socketViews, type SocketViews } from './socket-views'
import { attachSocketFanout, isRunSocketUpgrade, openRunSocket, viewSockets } from './websocket'

export interface LoomsDurableObjectConfig {
  readonly modules: readonly AnyRuntimeModule[]
  /** Loads definitions that were not registered on a module. See `CreateRuntimeOptions`. */
  readonly definitionResolver?: DefinitionResolver
  /** The id format. See `CreateRuntimeOptions.ids`. */
  readonly ids?: LoomsIds
  /** Declared run attributes. Pass the same declaration to the replica. */
  readonly attributes?: RunAttributeFields
  /** Told about wakes, appends, snapshots and effect attempts. See `CreateRuntimeOptions`. */
  readonly observer?: RuntimeObserver
  /** Decides what a run holds and what each attempt receives. See `CreateRuntimeOptions`. */
  readonly secretProvider?: SecretProvider
  /** Encrypts what a run holds before it is stored. See `secretSealer`. */
  readonly secretSealer?: SecretSealer
  /** Each is tried until it succeeds, backing off to once every 5 minutes. */
  readonly projectors?: readonly Projector[]
  /** Told of every projector failure and of its lag. A host logs from here: nothing else says so. */
  readonly projectorObserver?: ProjectorObserver
  /** Content-addressed store for event and snapshot JSON over the inline byte limits. */
  readonly blobs?: BlobStore
  readonly snapshotEvery?: number
  /** See `CreateRuntimeOptions.onStaleSnapshot`. */
  readonly onStaleSnapshot?: StaleSnapshotPolicy
  readonly maxWakeIterations?: number
  /**
   * How far ahead the alarm is kept while in-process effects run, in milliseconds. If the isolate
   * is lost mid-effect the run wakes and re-attempts within about this long. Default 30000.
   */
  readonly livenessLeaseMs?: number
  readonly maxPendingRunOperations?: number
  readonly trimAfterSnapshot?: {
    readonly keepSnapshots: number
    readonly coverage?: (runId: string) => EventStoreTrimCoverage | Promise<EventStoreTrimCoverage>
  }
  /** Authorizes the actor's HTTP API; see `createFetchHandler`. */
  readonly authorize?: Authorize
  /**
   * Views of a run that a WebSocket can open in place of its log, for a request `authorize` answers
   * with `authView` (a `view` grant, with `grantAuth`). Without it such a request is refused.
   */
  readonly views?: RunViews
  /**
   * Starts runs from effect handlers. A schedule object passes `durableObjectLauncher` so fires
   * land in the target's object. Without it, a fire fails instead of writing into this object.
   */
  readonly launcher?: RunLauncher
  /**
   * Dispatches worker-placed effects out of this object (typically a
   * Cloudflare Queue producer via `cloudflareQueueWorker`). Without it, worker
   * effects cannot leave the Durable Object.
   */
  readonly worker?: EffectWorker
}

/**
 * Base Durable Object class for hosting a Looms actor cell.
 * Subclasses implement `configure(env)` to supply configured modules.
 * Works identically on Cloudflare Workers and celld.
 */
export abstract class LoomsDurableObject<Env = unknown> extends DurableObject<Env> {
  private cellPromise?: Promise<ActorCell>
  private store?: DurableObjectEventStore
  private alarms?: DurableObjectAlarms
  private awake?: AwakeDelivery
  /** The time the last alarm to fire was set for. Outlives the cell, which the alarm may build. */
  private alarmFiredFor: number | null = null
  private authorize: Authorize = defaultAuthorize
  private views?: SocketViews

  abstract configure(env: Env): LoomsDurableObjectConfig | Promise<LoomsDurableObjectConfig>

  private getCell(): Promise<ActorCell> {
    if (this.cellPromise) {
      return this.cellPromise
    }

    const created = this.createCell()
    this.cellPromise = created

    // A failed setup must not be cached, or every later request and alarm would fail with it.
    created.catch(() => {
      if (this.cellPromise === created) {
        this.cellPromise = undefined
      }
    })

    return created
  }

  private createCell(): Promise<ActorCell> {
    return Promise.resolve(this.configure(this.env)).then((config) => {
      const runId = this.ctx.id.name

      if (!runId) {
        throw new Error(
          'LoomsDurableObject requires a named Durable Object id (use idFromName / getByName)',
        )
      }

      const alarms = durableObjectAlarms(
        this.ctx.storage,
        () =>
          this.store?.projectorDelivery?.nextDueAt(runId).pipe(Effect.orDie) ??
          Effect.succeed(null),
        () => this.alarmFiredFor,
      )

      // waitUntil keeps the isolate alive until delivery finishes without holding up the wake, and
      // failed work is retried from durable cursors.
      const awake = awakeDelivery(() => {
        const delivery = this.store?.projectorDelivery

        if (delivery) {
          this.ctx.waitUntil(Effect.runPromise(delivery.deliver(runId)))
        }
      })

      const store = durableObjectEventStore(this.ctx, {
        projectors: config.projectors,
        // The alarm is set even when one is running and takes the request, so delivery is still
        // owed should this instance be lost.
        scheduleProjectorRetry: (at) =>
          Effect.andThen(awake.request(at), alarms.scheduleAtEarliest(at)),
        projectorObserver: config.projectorObserver,
        blobs: config.blobs,
      })

      this.store = store
      this.alarms = alarms
      this.awake = awake
      this.authorize = config.authorize ?? defaultAuthorize

      this.views = config.views
        ? socketViews({
            runId,
            store,
            views: config.views,
            sockets: () => viewSockets(this.ctx, runId),
          })
        : undefined

      const cell = createActorCell({
        runId,
        store: attachSocketFanout(this.ctx, store, runId, this.views),
        scheduler: alarms.scheduler,
        modules: config.modules,
        definitionResolver: config.definitionResolver,
        ids: config.ids,
        attributes: config.attributes,
        observer: config.observer,
        secretProvider: config.secretProvider,
        secretSealer: config.secretSealer,
        snapshotEvery: config.snapshotEvery,
        onStaleSnapshot: config.onStaleSnapshot,
        maxWakeIterations: config.maxWakeIterations,
        livenessLeaseMs: config.livenessLeaseMs,
        maxPendingRunOperations: config.maxPendingRunOperations,
        trimAfterSnapshot: config.trimAfterSnapshot,
        authorize: config.authorize,
        launcher: config.launcher,
        worker: config.worker,
      })

      const delivery = store.projectorDelivery

      // Projector delivery can open Hyperdrive/Postgres. Started from this request, even under
      // waitUntil, that I/O kept the caller's stub.fetch open for seconds after the handler
      // returned. Leave it to the alarm instead: the alarm deadline already includes when
      // delivery is next due, so arming it once here covers work left by an earlier instance.
      if (delivery) {
        void Effect.runPromise(
          delivery.nextDueAt(runId).pipe(
            Effect.orDie,
            Effect.flatMap((at) => (at === null ? Effect.void : alarms.scheduleAtEarliest(at))),
          ),
        )
      }

      return cell.recoverWake().then(() => cell)
    })
  }

  override fetch(req: Request): Promise<Response> {
    if (isRunSocketUpgrade(req)) {
      return this.getCell().then((cell) => this.acceptRunSocket(req, cell.runtime))
    }

    return this.getCell().then((cell) => cell.fetch(req))
  }

  /** Client messages are ignored. Signals and other writes stay on HTTP. */
  override webSocketMessage(): void {
    // A hibernated socket stays quiet. The platform delivers this only if a client writes.
  }

  override webSocketClose(): void {
    // The platform drops the socket. Nothing is retained for it.
  }

  override webSocketError(): void {
    // The platform drops the socket. Nothing is retained for it.
  }

  private acceptRunSocket(req: Request, runtime: LoomsRuntime): Promise<Response> {
    const store = this.store
    const runId = this.ctx.id.name

    if (!store || !runId) {
      return Promise.resolve(Response.json({ error: 'Run is not ready' }, { status: 500 }))
    }

    return Effect.runPromise(
      openRunSocket({
        ctx: this.ctx,
        runtime,
        store,
        request: req,
        runId,
        authorize: this.authorize,
        views: this.views,
      }),
    )
  }

  /** Commit this object's run and set its alarm. Returns before the run wakes. */
  launch(args: LaunchRunArgs): Promise<void> {
    return this.getCell().then((cell) => cell.launch(args))
  }

  status(): Promise<RunStatusSnapshot | null> {
    return this.getCell().then((cell) => cell.status())
  }

  startRun(args: StartRunArgs): Promise<StartResult> {
    return this.getCell().then((cell) => cell.startRun(args))
  }

  signal(events: ReadonlyArray<EventInput>, options?: RunSignalOptions): Promise<RunState> {
    return this.getCell().then((cell) => cell.signal(events, options))
  }

  accept(events: ReadonlyArray<EventInput>, options?: RunSignalOptions): Promise<RunState> {
    return this.getCell().then((cell) => cell.accept(events, options))
  }

  cancel(): Promise<void> {
    return this.getCell().then((cell) => cell.cancel())
  }

  getRun(): Promise<RunState> {
    return this.getCell().then((cell) => cell.getRun())
  }

  /**
   * Fold a projection a module registered over this object's run, typed by its definition. For
   * code inside the object, such as a subclass's own RPC method. Rejects with
   * `UnknownProjectionError` when no module registered a projection of that name.
   */
  project<S>(definition: ProjectionDefinition<S>): Promise<S> {
    return this.getCell().then((cell) => cell.project(definition))
  }

  /**
   * The same by the projection's registered name, as JSON, for a caller holding a stub: a
   * definition carries its reducer, which cannot cross RPC. Call it through
   * {@link readProjection} to get the definition's type back.
   */
  projection(name: string): Promise<JsonValue> {
    return this.getCell().then((cell) => cell.projection(name))
  }

  /**
   * Wipes this object's SQLite once the run is terminal and optional projector
   * checkpoints cover the log tail. Clears the cached cell so the next request
   * rebuilds an empty store.
   */
  deleteTerminalRunStorage(options: DeleteTerminalRunStorageOptions = {}): Promise<void> {
    return this.getCell().then((cell) => {
      const runId = this.ctx.id.name

      if (!runId) {
        throw new Error(
          'LoomsDurableObject requires a named Durable Object id (use idFromName / getByName)',
        )
      }

      const store = this.store

      if (!store) {
        throw new Error('Run storage is not ready')
      }

      return cell.getRun().then((state) =>
        deleteTerminalRunStorage(this.ctx.storage, store, runId, state, options).then(() => {
          this.cellPromise = undefined
          this.store = undefined
          this.alarms = undefined
          this.awake = undefined
        }),
      )
    })
  }

  /** A rejected alarm is retried by the platform with backoff, so failures just propagate. */
  override alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    // Before the cell is built, since building it can set the alarm.
    this.alarmFiredFor = alarmInfo?.scheduledTime ?? null

    return this.getCell()
      .then((cell) => {
        // Otherwise a wake still running here would keep rearming for the deadline that just
        // fired, alongside its liveness deadline, and the alarm would fire again at once.
        const wake = (this.alarms?.fired ?? Effect.void).pipe(
          Effect.andThen(Effect.promise(() => cell.wake())),
        )

        return Effect.runPromise(this.awake?.during(wake) ?? wake)
      })
      .then(() => undefined)
  }
}

export interface DurableObjectRunStub {
  fetch(request: Request): Promise<Response>
  launch(args: LaunchRunArgs): Promise<void>
  status(): Promise<RunStatusSnapshot | null>
  startRun(args: StartRunArgs): Promise<StartResult>
  signal(events: ReadonlyArray<EventInput>, options?: RunSignalOptions): Promise<RunState>
  accept(events: ReadonlyArray<EventInput>, options?: RunSignalOptions): Promise<RunState>
  cancel(): Promise<void>
  getRun(): Promise<RunState>
  projection(name: string): Promise<JsonValue>
  deleteTerminalRunStorage?(options?: DeleteTerminalRunStorageOptions): Promise<void>
}

/**
 * Read a registered projection of the run a Looms Durable Object holds, from a Worker or another
 * object, typed by the projection's definition. The object folds its own registered projection
 * of that name, so pass the same definition the object's modules register.
 *
 * ```ts
 * const status = await readProjection(env.RUNS.getByName(runId), swarmStatus)
 * ```
 */
export function readProjection<S>(
  stub: { projection(name: string): Promise<JsonValue> },
  definition: ProjectionDefinition<S>,
): Promise<S> {
  return stub.projection(definition.name).then((value) => {
    // SAFETY: the object folded the projection registered under this definition's name, whose
    // state is S; RPC only carried it as JSON.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return value as S
  })
}

/**
 * Launches and reads runs in other Durable Objects. One object per `runId`.
 * The argument is the binding, not the stub, so a class can pass its own namespace
 * without the type checker expanding that class through this function.
 */
export function durableObjectLauncher(namespace: { getByName(name: string): object }): RunLauncher {
  const runs = loomsNamespace(namespace)

  return createRemoteRunLauncher({
    launch: (runId, args) => runs.getByName(runId).launch(args),
    status: (runId) => runs.getByName(runId).status(),
    accept: (runId, events, options) =>
      runs
        .getByName(runId)
        .accept(events, options)
        .then(() => undefined),
    cancel: (runId) => runs.getByName(runId).cancel(),
  })
}

export interface DurableObjectScheduleHost {
  startRun(args: StartRunArgs): Promise<StartResult>
  signal(
    runId: string,
    events: ReadonlyArray<EventInput>,
    options?: { idempotencyKey?: string },
  ): Promise<RunState>
  getRun(runId: string): Promise<RunState>
  /** The run's status, or null when no run of that id has started. */
  status(runId: string): Promise<RunStatusSnapshot | null>
  /** A registered projection of the run, folded by its object. See `readProjection`. */
  projection(runId: string, name: string): Promise<JsonValue>
}

/** `ScheduleHost` for a Worker that reconciles schedules onto Durable Objects. */
export function durableObjectScheduleHost(namespace: {
  getByName(name: string): object
}): DurableObjectScheduleHost {
  const runs = loomsNamespace(namespace)

  return {
    startRun: (args) => {
      const runId = args.runId

      if (!runId) {
        return Promise.reject(new Error('ScheduleHost.startRun requires runId'))
      }

      return runs.getByName(runId).startRun(args)
    },
    signal: (runId, events, options) => runs.getByName(runId).signal(events, options),
    getRun: (runId) => runs.getByName(runId).getRun(),
    status: (runId) => runs.getByName(runId).status(),
    projection: (runId, name) => runs.getByName(runId).projection(name),
  }
}

function loomsNamespace(namespace: {
  getByName(name: string): object
}): DurableObjectNamespaceLike<DurableObjectRunStub> {
  // SAFETY: callers pass a Looms Durable Object namespace, whose stub implements these methods.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return namespace as DurableObjectNamespaceLike<DurableObjectRunStub>
}
