import { Cause, Data, Deferred, Effect, Semaphore } from 'effect'

import type { EventStore, EventStoreError } from '@looms/core'

import { runProjectorEffect, type Projector } from './projector'

export type ProjectorDeliveryState = 'idle' | 'retrying' | 'dead-letter'

export interface ProjectorDeliveryStatus {
  readonly runId: string
  readonly projector: string
  readonly version: string
  readonly cursor: number
  readonly state: ProjectorDeliveryState
  readonly attempts: number
  readonly failedSeq: number | null
  readonly nextRetryAt: number | null
  readonly lastError: string | null
  readonly updatedAt: number
}

export class ProjectorCursorError extends Data.TaggedError('ProjectorCursorError')<{
  readonly message: string
}> {}

export interface ProjectorCursorStore {
  get(
    runId: string,
    projector: Projector,
  ): Effect.Effect<ProjectorDeliveryStatus, ProjectorCursorError>
  advance(
    runId: string,
    projector: Projector,
    cursor: number,
    now: number,
  ): Effect.Effect<void, ProjectorCursorError>
  /**
   * Set the cursor to an earlier sequence. `advance` never moves backwards, so a
   * projector whose copy is behind the saved cursor uses this to catch up.
   */
  rewind(
    runId: string,
    projector: Projector,
    cursor: number,
    now: number,
  ): Effect.Effect<void, ProjectorCursorError>
  fail(
    runId: string,
    projector: Projector,
    failure: {
      readonly attempts: number
      readonly failedSeq: number
      readonly nextRetryAt: number | null
      readonly error: string
      readonly now: number
    },
  ): Effect.Effect<void, ProjectorCursorError>
  requeue(
    runId: string,
    projector: Projector,
    now: number,
  ): Effect.Effect<void, ProjectorCursorError>
  list(runId?: string): Effect.Effect<readonly ProjectorDeliveryStatus[], ProjectorCursorError>
}

export class UnknownProjectorError extends Data.TaggedError('UnknownProjectorError')<{
  readonly message: string
}> {}

export type ProjectorDeliveryFailure = ProjectorCursorError | EventStoreError

export interface ProjectorDeliveryOptions {
  readonly batchSize?: number
  readonly initialRetryMs?: number
  /** The longest wait between tries. Default 5 minutes. */
  readonly maxRetryMs?: number
  /**
   * Give up on a run's projector after this many failures in a row, until `requeue`. Left out, it
   * is tried until it succeeds: an outage longer than the limit would otherwise end projection for
   * every run that appended during it, and nothing would say so.
   */
  readonly maxAttempts?: number
  readonly now?: () => number
  readonly scheduleRetry?: (at: number) => Effect.Effect<void>
  readonly observer?: ProjectorObserver
}

export type ProjectorObservation = {
  readonly type: 'projector.lag' | 'projector.retry' | 'projector.dead-letter'
  readonly runId: string
  readonly projector: string
  readonly at: number
  readonly cursor: number
  readonly lag: number
  readonly attempts: number
  readonly error?: string
}

export interface ProjectorObserver {
  observe(event: ProjectorObservation): void | Promise<void>
}

export interface ProjectorOperationalStatus extends ProjectorDeliveryStatus {
  readonly sourceTail: number
  readonly lag: number
}

export interface ProjectorDelivery {
  deliver(
    runId: string,
    options?: { readonly force?: boolean },
  ): Effect.Effect<void, ProjectorDeliveryFailure>
  status(runId?: string): Effect.Effect<readonly ProjectorDeliveryStatus[], ProjectorCursorError>
  requeue(
    runId: string,
    projectorName: string,
    version?: string,
  ): Effect.Effect<void, ProjectorDeliveryFailure | UnknownProjectorError>
  nextRetryAt(runId?: string): Effect.Effect<number | null, ProjectorCursorError>
  /**
   * When delivery for a run is next due: now if a projector is behind the log and not backing
   * off, its retry deadline if it is, or null when every projector is caught up or dead-lettered.
   * Reads only the cursors and the log tail, so it never runs `projector.init`.
   */
  nextDueAt(runId: string): Effect.Effect<number | null, ProjectorDeliveryFailure>
  inspect(
    runId?: string,
  ): Effect.Effect<readonly ProjectorOperationalStatus[], ProjectorDeliveryFailure>
  /** Re-register retry deadlines and resume due retryable projector work. */
  recover(runId?: string): Effect.Effect<number, ProjectorDeliveryFailure>
}

function projectorIdentity(projector: Projector): string {
  return `${projector.name}@${projector.version}`
}

class ProjectorDeliveryError extends Data.TaggedError('ProjectorDeliveryError')<{
  readonly message: string
}> {}

function normalizeError(cause: unknown): ProjectorDeliveryError {
  const error = Cause.isCause(cause) ? Cause.squash(cause) : cause

  return new ProjectorDeliveryError({
    message: error instanceof Error ? error.message : String(error),
  })
}

function idleStatus(status: ProjectorDeliveryStatus, cursor: number): ProjectorDeliveryStatus {
  return {
    ...status,
    cursor,
    state: 'idle',
    attempts: 0,
    failedSeq: null,
    nextRetryAt: null,
    lastError: null,
  }
}

export function createProjectorDelivery(
  source: EventStore,
  projectors: readonly Projector[],
  cursors: ProjectorCursorStore,
  options: ProjectorDeliveryOptions = {},
): ProjectorDelivery {
  const batchSize = options.batchSize ?? 100
  const initialRetryMs = options.initialRetryMs ?? 1_000
  const maxRetryMs = options.maxRetryMs ?? 5 * 60_000
  const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY
  const now = options.now ?? Date.now
  const initialized = new Map<string, Promise<void>>()
  const exclusive = new Map<string, Semaphore.Semaphore>()
  /** Deliveries waiting for the one in progress, by the same key. */
  const waiting = new Map<string, Deferred.Deferred<void, ProjectorDeliveryFailure>>()

  /** Dead-lettered under a limit this host still has. Without one, an earlier limit's is owed again. */
  const givenUp = (status: ProjectorDeliveryStatus): boolean =>
    status.state === 'dead-letter' && Number.isFinite(maxAttempts)

  const observe = (event: ProjectorObservation): void => {
    try {
      Promise.resolve(options.observer?.observe(event)).catch(() => undefined)
    } catch {
      // Delivery correctness must not depend on telemetry.
    }
  }

  const initialize = (projector: Projector): Promise<void> => {
    const key = projectorIdentity(projector)
    let pending = initialized.get(key)

    if (!pending) {
      pending = Promise.resolve(projector.init?.()).catch((cause: unknown) => {
        initialized.delete(key)
        throw cause
      })

      initialized.set(key, pending)
    }

    return pending
  }

  const scheduleRetry = (at: number): Effect.Effect<void> =>
    options.scheduleRetry?.(at) ?? Effect.void

  const recordFailure = (
    runId: string,
    projector: Projector,
    status: ProjectorDeliveryStatus,
    failedSeq: number,
    error: ProjectorDeliveryError,
  ): Effect.Effect<void, ProjectorCursorError> =>
    Effect.gen(function* () {
      const attempts = status.attempts + 1
      const deadLettered = attempts >= maxAttempts

      const nextRetryAt = deadLettered
        ? null
        : now() + Math.min(maxRetryMs, initialRetryMs * 2 ** Math.max(0, attempts - 1))

      yield* cursors.fail(runId, projector, {
        attempts,
        failedSeq,
        nextRetryAt,
        error: error.message,
        now: now(),
      })

      const sourceTail = yield* source.tail(runId).pipe(Effect.orElseSucceed(() => status.cursor))

      observe({
        type: deadLettered ? 'projector.dead-letter' : 'projector.retry',
        runId,
        projector: projectorIdentity(projector),
        at: now(),
        cursor: status.cursor,
        lag: Math.max(0, sourceTail - status.cursor),
        attempts,
        error: error.message,
      })

      if (nextRetryAt !== null) {
        yield* scheduleRetry(nextRetryAt)
      }
    })

  const deliverProjector = (
    runId: string,
    projector: Projector,
    force: boolean,
  ): Effect.Effect<void, ProjectorDeliveryFailure> =>
    Effect.gen(function* () {
      let status = yield* cursors.get(runId, projector)
      const currentTime = now()

      if (
        givenUp(status) ||
        (!force && status.nextRetryAt !== null && status.nextRetryAt > currentTime)
      ) {
        return
      }

      // Skip projector.init (often Hyperdrive/Postgres DDL) when there is nothing
      // to project. Brand-new runs and caught-up deliveries stay off the critical
      // path; projectors with `position` still need init to align the cursor.
      const sourceTail = yield* source.tail(runId).pipe(Effect.orElseSucceed(() => 0))

      if (sourceTail === 0) {
        return
      }

      if (sourceTail <= status.cursor && projector.position === undefined) {
        return
      }

      const initialization = yield* Effect.tryPromise({
        try: () => initialize(projector),
        catch: normalizeError,
      }).pipe(Effect.exit)

      if (initialization._tag === 'Failure') {
        yield* recordFailure(
          runId,
          projector,
          status,
          status.cursor + 1,
          normalizeError(initialization.cause),
        )

        return
      }

      const readPosition = projector.position

      if (readPosition) {
        const aligned = yield* Effect.tryPromise({
          try: () => readPosition(runId),
          catch: normalizeError,
        }).pipe(Effect.exit)

        if (aligned._tag === 'Failure') {
          yield* recordFailure(
            runId,
            projector,
            status,
            status.cursor + 1,
            normalizeError(aligned.cause),
          )

          return
        }

        if (aligned.value !== null && aligned.value < status.cursor) {
          yield* cursors.rewind(runId, projector, aligned.value, now())
          status = idleStatus(status, aligned.value)
        }
      }

      while (true) {
        const events = yield* source.read(runId, {
          fromSeq: status.cursor + 1,
          limit: batchSize,
        })

        const first = events[0]
        const last = events.at(-1)

        if (first === undefined || last === undefined) {
          return
        }

        const projected = yield* runProjectorEffect(projectorIdentity(projector), () =>
          projector.project(events),
        ).pipe(Effect.exit)

        if (projected._tag === 'Failure') {
          yield* recordFailure(runId, projector, status, first.seq, normalizeError(projected.cause))
          return
        }

        const advancedAt = now()
        yield* cursors.advance(runId, projector, last.seq, advancedAt)

        status = {
          ...status,
          cursor: last.seq,
          state: 'idle',
          attempts: 0,
          failedSeq: null,
          nextRetryAt: null,
          lastError: null,
        }

        const lagTail = yield* source.tail(runId).pipe(Effect.orElseSucceed(() => last.seq))

        observe({
          type: 'projector.lag',
          runId,
          projector: projectorIdentity(projector),
          at: advancedAt,
          cursor: last.seq,
          lag: Math.max(0, lagTail - last.seq),
          attempts: 0,
        })
      }
    })

  /**
   * One delivery at a time per run and projector; independent projectors still run in parallel.
   * One more may wait for it, and reads the log once it starts, so whoever asks meanwhile joins
   * that one: a slow projector is not owed a delivery for every append.
   */
  const deliverExclusive = (
    runId: string,
    projector: Projector,
    force: boolean,
  ): Effect.Effect<void, ProjectorDeliveryFailure> =>
    Effect.suspend(() => {
      const key = `${runId}:${projectorIdentity(projector)}`
      const joined = waiting.get(key)

      // A forced delivery ignores the backoff, which one already waiting may not.
      if (joined && !force) {
        return Deferred.await(joined)
      }

      let semaphore = exclusive.get(key)

      if (!semaphore) {
        semaphore = Semaphore.makeUnsafe(1)
        exclusive.set(key, semaphore)
      }

      const own = Deferred.makeUnsafe<void, ProjectorDeliveryFailure>()

      const leave = Effect.sync(() => {
        if (waiting.get(key) === own) {
          waiting.delete(key)
        }
      })

      waiting.set(key, own)

      return Semaphore.withPermits(
        semaphore,
        1,
        Effect.andThen(leave, deliverProjector(runId, projector, force)),
      ).pipe(Effect.onExit((exit) => Effect.andThen(leave, Deferred.done(own, exit))))
    })

  const findProjector = (name: string, version: string | undefined) =>
    projectors.find(
      (candidate) =>
        candidate.name === name && (version === undefined || candidate.version === version),
    )

  return {
    deliver: (runId, runOptions) =>
      Effect.forEach(
        projectors,
        (projector) => deliverExclusive(runId, projector, runOptions?.force ?? false),
        { concurrency: 'unbounded', discard: true },
      ),
    status: (runId) => cursors.list(runId),
    requeue: (runId, projectorName, version) => {
      const projector = findProjector(projectorName, version)

      if (!projector) {
        return Effect.fail(
          new UnknownProjectorError({
            message: `Unknown projector ${projectorName}${version === undefined ? '' : `@${version}`}`,
          }),
        )
      }

      return cursors
        .requeue(runId, projector, now())
        .pipe(Effect.andThen(deliverExclusive(runId, projector, true)))
    },
    nextRetryAt: (runId) =>
      cursors.list(runId).pipe(
        Effect.map((statuses) => {
          const deadlines = statuses
            .map((status) => status.nextRetryAt)
            .filter((deadline): deadline is number => deadline !== null)

          return deadlines.length === 0 ? null : Math.min(...deadlines)
        }),
      ),
    nextDueAt: (runId) =>
      Effect.gen(function* () {
        const sourceTail = yield* source.tail(runId)

        const deadlines = yield* Effect.forEach(projectors, (projector) =>
          cursors.get(runId, projector).pipe(
            Effect.map((status) => {
              if (givenUp(status)) {
                return null
              }

              if (status.nextRetryAt !== null) {
                return status.nextRetryAt
              }

              return sourceTail > status.cursor ? now() : null
            }),
          ),
        )

        const due = deadlines.filter((deadline): deadline is number => deadline !== null)

        return due.length === 0 ? null : Math.min(...due)
      }),
    inspect: (runId) =>
      cursors.list(runId).pipe(
        Effect.flatMap((statuses) =>
          Effect.forEach(
            statuses,
            (status) =>
              source.tail(status.runId).pipe(
                Effect.map((sourceTail) => ({
                  ...status,
                  sourceTail,
                  lag: Math.max(0, sourceTail - status.cursor),
                })),
              ),
            { concurrency: 'unbounded' },
          ),
        ),
      ),
    recover: (runId) =>
      Effect.gen(function* () {
        const statuses = yield* cursors.list(runId)
        let recovered = 0

        for (const status of statuses) {
          if (status.state === 'dead-letter' || status.nextRetryAt === null) {
            continue
          }

          yield* scheduleRetry(status.nextRetryAt)

          if (status.nextRetryAt <= now()) {
            const projector = findProjector(status.projector, status.version)

            if (projector) {
              yield* deliverExclusive(status.runId, projector, true)
            }
          }

          recovered += 1
        }

        return recovered
      }),
  }
}
