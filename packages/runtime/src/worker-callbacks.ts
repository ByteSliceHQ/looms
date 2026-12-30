import { Clock, Effect, Predicate } from 'effect'

import {
  createEvent,
  EventStoreTag,
  isRunTerminal,
  type ComposedRegistry,
  type EventEnvelope,
  type OutstandingEffect,
  type RetryPolicy,
  type RunState,
  type WorkerCallback,
  type WorkerCallbackInput,
  type WorkerSecretsResult,
  type WorkerCallbackResult,
  type LoomsIds,
} from '@looms/core'

import { materializeEffectOutcome } from './helpers'
import type { RunIngress } from './ingress'
import { notifyObserver, type RuntimeObservation, type RuntimeObserver } from './observer'
import type { RuntimeRepository } from './repository'
import { planAttemptFailure } from './retry-policy'
import { requestWakeAgain, type RunExecutionContexts } from './run-execution-context'
import { SecretProviderError, type RunSecrets } from './run-secrets'
import type { LoomsRuntime } from './types'

const WORKER_ORIGIN = { type: 'external', actorId: 'worker' } as const

/** The earliest of the start-to-close cap and the next heartbeat deadline. */
function workerDeadline(
  retry: RetryPolicy | undefined,
  startedAt: number,
  now: number,
): number | null {
  const deadlines = [
    retry?.startToCloseTimeoutMs ? startedAt + retry.startToCloseTimeoutMs : null,
    retry?.heartbeatTimeoutMs ? now + retry.heartbeatTimeoutMs : null,
  ].filter(Predicate.isNotNull)

  return deadlines.length > 0 ? Math.min(...deadlines) : null
}

function workerStartedEvent(
  runId: string,
  item: OutstandingEffect,
  attempt: number,
  retry: RetryPolicy | undefined,
  now: number,
  ids: LoomsIds,
): EventEnvelope {
  return createEvent(
    runId,
    {
      type: 'runtime.effect.worker.started',
      payload: { effectId: item.effectId, attempt, deadlineAt: workerDeadline(retry, now, now) },
      threadId: item.threadId,
      origin: WORKER_ORIGIN,
    },
    { ids },
  )
}

export interface WorkerCallbacksOptions {
  readonly registry: ComposedRegistry
  readonly repository: RuntimeRepository
  readonly withRunIngress: RunIngress
  readonly executionContexts: RunExecutionContexts
  readonly observer?: RuntimeObserver
  readonly wake: LoomsRuntime['wake']
  readonly runSecrets: RunSecrets
}

interface WorkerCallbackPlan {
  readonly events: ReadonlyArray<EventEnvelope>
  readonly notices: ReadonlyArray<RuntimeObservation>
  readonly result: WorkerCallbackResult
}

const STALE: WorkerCallbackPlan = {
  events: [],
  notices: [],
  result: { status: 'stale', cancelRequested: false },
}

const CANCELLED: WorkerCallbackPlan = {
  events: [],
  notices: [],
  result: { status: 'cancelled', cancelRequested: true },
}

function accepted(
  events: ReadonlyArray<EventEnvelope>,
  notices: ReadonlyArray<RuntimeObservation> = [],
  cancelRequested = false,
): WorkerCallbackPlan {
  return { events, notices, result: { status: 'accepted', cancelRequested } }
}

/**
 * Turn a worker callback into events against the current durable state. Callbacks for another
 * attempt, a settled attempt, or an effect running in process are ignored.
 */
function planWorkerCallback(input: {
  readonly runId: string
  readonly state: RunState
  readonly callback: WorkerCallbackInput
  readonly registry: ComposedRegistry
  readonly now: number
}): Effect.Effect<WorkerCallbackPlan> {
  const { runId, state, callback, registry, now } = input
  const execution = state.effectExecutions[callback.effectId]

  const item = state.outstandingEffects.find(
    (candidate) => candidate.effectId === callback.effectId,
  )

  const isCancellationAcknowledgement =
    callback.kind === 'cancelled' &&
    execution?.attempt === callback.attempt &&
    execution.status === 'cancel_requested'

  // A message already handed to a worker cannot be pulled back. Tell it to stop instead.
  if (
    execution?.attempt === callback.attempt &&
    execution.status === 'cancel_requested' &&
    callback.kind !== 'cancelled'
  ) {
    return Effect.succeed(CANCELLED)
  }

  if (
    !execution ||
    execution.attempt !== callback.attempt ||
    (isRunTerminal(state) && !isCancellationAcknowledgement) ||
    (!item && !isCancellationAcknowledgement) ||
    execution.status === 'running' ||
    execution.status === 'retry_wait' ||
    execution.status === 'timed_out' ||
    execution.status === 'ambiguous' ||
    (callback.kind === 'cancelled' && !isCancellationAcknowledgement)
  ) {
    return Effect.succeed(STALE)
  }

  const retry = item ? registry.effects.get(item.effect.type)?.retry : undefined

  // `queued` counts: a worker already waiting on the transport can take the task and report back
  // before the host has heard that the send went through. Telling it `stale` would lose the
  // attempt, because the consumer drops the message.
  const notStarted =
    execution.status === 'queued' ||
    execution.status === 'dispatched' ||
    execution.status === 'dispatch_wait'

  const notice = (type: 'effect.heartbeat' | 'effect.cancellation'): RuntimeObservation => ({
    type,
    runId,
    at: now,
    effectId: callback.effectId,
    attempt: callback.attempt,
  })

  switch (callback.kind) {
    case 'started': {
      return Effect.succeed(
        item && notStarted
          ? accepted([workerStartedEvent(runId, item, callback.attempt, retry, now, registry.ids)])
          : STALE,
      )
    }

    case 'heartbeat': {
      if (
        !item ||
        (!notStarted && execution.status !== 'started' && execution.status !== 'heartbeat')
      ) {
        return Effect.succeed(STALE)
      }

      const recorded = {
        effectId: item.effectId,
        attempt: callback.attempt,
        heartbeatAt: now,
        deadlineAt: workerDeadline(retry, execution.startedAt ?? now, now),
      }

      const payload =
        callback.details === undefined ? recorded : { ...recorded, details: callback.details }

      return Effect.succeed(
        accepted(
          [
            ...(notStarted
              ? [workerStartedEvent(runId, item, callback.attempt, retry, now, registry.ids)]
              : []),
            createEvent(
              runId,
              {
                type: 'runtime.effect.heartbeat',
                payload,
                threadId: item.threadId,
                origin: WORKER_ORIGIN,
              },
              { ids: registry.ids },
            ),
          ],
          [notice('effect.heartbeat')],
        ),
      )
    }

    case 'complete': {
      if (!item) {
        return Effect.succeed(STALE)
      }

      return Effect.forEach(callback.events, (event) =>
        materializeEffectOutcome(registry, runId, item, event),
      ).pipe(
        Effect.map((outcomes) =>
          accepted([
            ...outcomes,
            createEvent(
              runId,
              {
                type: 'runtime.effect.completed',
                payload: { effectId: item.effectId, attempt: callback.attempt },
                threadId: item.threadId,
                effectId: item.effectId,
                causationId: item.causingEventId,
                origin: WORKER_ORIGIN,
              },
              { ids: registry.ids },
            ),
          ]),
        ),
      )
    }

    case 'fail': {
      if (!item) {
        return Effect.succeed(STALE)
      }

      const failure = planAttemptFailure({
        ids: registry.ids,
        runId,
        item,
        attempt: callback.attempt,
        error: callback.error,
        now,
        retry,
        origin: WORKER_ORIGIN,
        nonRetryable: callback.nonRetryable,
        retryAfterMs: callback.retryAfterMs,
      })

      return Effect.succeed(
        accepted(
          [failure.event],
          failure.retrying
            ? [
                {
                  type: 'effect.retry',
                  runId,
                  at: now,
                  effectId: item.effectId,
                  attempt: callback.attempt,
                  detail: callback.error,
                },
              ]
            : [],
        ),
      )
    }

    case 'cancelled': {
      return Effect.succeed(
        accepted(
          [
            createEvent(
              runId,
              {
                type: 'runtime.effect.cancelled',
                payload: { effectId: callback.effectId, attempt: callback.attempt },
                threadId: item?.threadId ?? null,
                effectId: callback.effectId,
                origin: WORKER_ORIGIN,
              },
              { ids: registry.ids },
            ),
          ],
          [notice('effect.cancellation')],
          true,
        ),
      )
    }

    default: {
      const exhaustiveCheck: never = callback
      return exhaustiveCheck
    }
  }
}

export function createWorkerCallbacks(options: WorkerCallbacksOptions) {
  const { registry, repository, withRunIngress } = options

  // The callback's events are committed before it is answered. A wake that is already running
  // is asked to plan again and takes them from there; joining it would hold the worker until
  // every local effect the run has in flight settles, such as a shell step the same step
  // scheduled beside this attempt. With no wake running, the callback drives one as before.
  const wakeFor = (runId: string) => {
    const context = options.executionContexts.get(runId)

    if (context.waking) {
      requestWakeAgain(context)
      return Effect.void
    }

    return options.wake(runId)
  }

  const commitWorkerCallback = (runId: string, callback: WorkerCallbackInput) =>
    withRunIngress(
      runId,
      Effect.gen(function* () {
        const store = yield* EventStoreTag
        const now = yield* Clock.currentTimeMillis

        const committed = yield* repository.commit(store, runId, (cursor) =>
          planWorkerCallback({ runId, state: cursor.state, callback, registry, now }).pipe(
            Effect.map((plan) => ({
              events: plan.events,
              value: { notices: plan.notices, result: plan.result },
            })),
          ),
        )

        if (committed.append) {
          for (const notice of committed.value.notices) {
            notifyObserver(options.observer, notice)
          }
        }

        return committed.value.result
      }),
    )

  const workerSecrets = (runId: string, callback: WorkerCallback) =>
    Effect.gen(function* () {
      const store = yield* EventStoreTag
      const { state } = yield* repository.loadCursor(store, runId)
      const execution = state.effectExecutions[callback.effectId]

      if (execution?.attempt !== callback.attempt || isRunTerminal(state)) {
        return { status: 'stale' } satisfies WorkerSecretsResult
      }

      if (execution.status === 'cancel_requested') {
        return { status: 'cancelled' } satisfies WorkerSecretsResult
      }

      if (execution.status !== 'started' && execution.status !== 'heartbeat') {
        return { status: 'stale' } satisfies WorkerSecretsResult
      }

      const item = state.outstandingEffects.find(
        (candidate) => candidate.effectId === callback.effectId,
      )

      if (!item) {
        return { status: 'stale' } satisfies WorkerSecretsResult
      }

      // A provider failure is not a transport failure: the worker fails this attempt and the
      // retry policy decides whether another one asks again.
      return yield* options.runSecrets
        .forAttempt(store, runId, state, {
          effectId: callback.effectId,
          attempt: callback.attempt,
          type: item.effect.type,
          threadId: item.threadId,
        })
        .pipe(
          Effect.map((secrets) => ({ status: 'accepted', secrets }) satisfies WorkerSecretsResult),
          Effect.catchIf(
            (error) => error instanceof SecretProviderError,
            () => Effect.succeed({ status: 'unavailable' } satisfies WorkerSecretsResult),
          ),
        )
    })

  /**
   * Adds the attempt's secrets to the answer of a start that asked for them. They are read once
   * the start is committed, by the same rules as `workerSecrets`. The start stands whatever comes
   * of that, so a host that could not read them answers without them and the worker asks again.
   */
  const answerStart = (runId: string, callback: WorkerCallback, result: WorkerCallbackResult) =>
    workerSecrets(runId, callback).pipe(
      Effect.map((secrets): WorkerCallbackResult => ({ ...result, secrets })),
      Effect.catch((error) =>
        Effect.logWarning(
          `[@looms/runtime] could not read the secrets of ${runId} ${callback.effectId} attempt ${callback.attempt} with its start: ${error.message}`,
        ).pipe(Effect.as(result)),
      ),
    )

  const applyWorkerCallback = (runId: string, callback: WorkerCallbackInput) =>
    commitWorkerCallback(runId, callback).pipe(
      Effect.filterOrElse(
        (result) =>
          callback.kind !== 'started' || !callback.withSecrets || result.status !== 'accepted',
        (result) => answerStart(runId, callback, result),
      ),
      Effect.tap((result) => (result.status === 'stale' ? Effect.void : wakeFor(runId))),
    )

  return { workerCallback: applyWorkerCallback, workerSecrets }
}
