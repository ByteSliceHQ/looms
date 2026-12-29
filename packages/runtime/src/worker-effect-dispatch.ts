import { Effect, Predicate } from 'effect'

import {
  createEvent,
  deferredUntil,
  EffectDispatchRefused,
  isPrimitiveEffect,
  type ComposedRegistry,
  type EffectDefinition,
  type EffectExecutionRecord,
  type EffectPlacement,
  type EventEnvelope,
  type OutstandingEffect,
  type RetryPolicy,
  type RunState,
  type LoomsIds,
} from '@looms/core'

import { RuntimeExecutionError } from './errors'
import { workerTask } from './helpers'
import { planAttemptFailure, retryBackoff } from './retry-policy'
import type { EffectWorker, EffectWorkerTask } from './types'

/**
 * How many times one attempt is sent before the host gives up on its transport. With the backoff
 * below that is about an hour, so an outage a person is woken for does not fail the run.
 */
export const DEFAULT_MAX_WORKER_DISPATCH_DEFERRALS = 128

const DISPATCH_BACKOFF: RetryPolicy = {
  maxAttempts: DEFAULT_MAX_WORKER_DISPATCH_DEFERRALS,
  backoffMs: 100,
  maxBackoffMs: 30_000,
  backoffMultiplier: 2,
}

export interface WorkerEffectDispatchPlan {
  readonly item: OutstandingEffect
  readonly attempt: number
  readonly queuedEvent?: EventEnvelope
  readonly task: EffectWorkerTask
  readonly retry: RetryPolicy | undefined
  readonly scheduleToStartDeadlineAt: number | null
  /** Next outbox dispatch try for this attempt (1 on first push). */
  readonly dispatchTry: number
}

function workerClaims(
  worker: EffectWorker,
  runId: string,
  item: OutstandingEffect,
): boolean | undefined {
  if (!worker.handles && !worker.canDispatch) {
    return undefined
  }

  const { handles } = worker

  const handled = Predicate.isFunction(handles)
    ? handles(item.effect.type)
    : (handles?.includes(item.effect.type) ?? false)

  return handled || (worker.canDispatch?.(workerTask(runId, item, 0)) ?? false)
}

const WORKER_ATTEMPT_STATUSES: ReadonlySet<EffectExecutionRecord['status']> = new Set([
  'queued',
  'dispatch_wait',
  'dispatched',
  'started',
  'heartbeat',
  'cancel_requested',
  'timed_out',
  'ambiguous',
])

const SAME_ATTEMPT_STATUSES: ReadonlySet<EffectExecutionRecord['status']> = new Set([
  'queued',
  'dispatch_wait',
])

/**
 * Whether an attempt is still waiting to hear how its send went. A worker can take the task and
 * report on it before the transport answers the host, and what it reported stands: the outcome of
 * the send would put a started or settled attempt back to one no worker has.
 */
export function awaitsDispatchOutcome(
  state: RunState,
  attempt: { readonly effectId: string; readonly attempt: number },
): boolean {
  const execution = state.effectExecutions[attempt.effectId]

  return (
    execution !== undefined &&
    execution.attempt === attempt.attempt &&
    SAME_ATTEMPT_STATUSES.has(execution.status)
  )
}

/**
 * Decides where an outstanding effect runs. An attempt already in flight keeps
 * its durable placement. Otherwise the definition's `placement` wins. Unregistered
 * types go to a configured worker unless it declines them.
 */
export function isWorkerEffect(input: {
  readonly runId: string
  readonly item: OutstandingEffect
  readonly execution: EffectExecutionRecord | undefined
  readonly registry: ComposedRegistry
  readonly worker?: EffectWorker
}): boolean {
  const { item, execution, worker } = input

  if (isPrimitiveEffect(item.effect)) {
    return false
  }

  if (execution?.status === 'running') {
    return false
  }

  if (execution && WORKER_ATTEMPT_STATUSES.has(execution.status)) {
    return true
  }

  const definition = input.registry.effects.get(item.effect.type)

  if (definition) {
    return definition.placement === 'worker'
  }

  const claim = worker ? workerClaims(worker, input.runId, item) : undefined

  if (claim) {
    return true
  }

  return worker !== undefined && claim !== false
}

export function planWorkerEffects(input: {
  readonly runId: string
  readonly state: RunState
  readonly registry: ComposedRegistry
  readonly worker?: EffectWorker
  readonly now: number
  readonly maxInFlightWorkerEffects?: number
}): ReadonlyArray<WorkerEffectDispatchPlan> {
  const workerItems = input.state.outstandingEffects.filter((item) =>
    isWorkerEffect({ ...input, item, execution: input.state.effectExecutions[item.effectId] }),
  )

  const due = workerItems.filter((item) => {
    const dueAt = deferredUntil(item.effect)

    if (dueAt !== undefined && dueAt > input.now + 5) {
      return false
    }

    const execution = input.state.effectExecutions[item.effectId]

    return (
      !execution ||
      execution.status === 'queued' ||
      (execution.status === 'dispatch_wait' &&
        execution.nextAttemptAt !== null &&
        execution.nextAttemptAt <= input.now + 5) ||
      (execution.status === 'retry_wait' &&
        execution.nextAttemptAt !== null &&
        execution.nextAttemptAt <= input.now + 5)
    )
  })

  return withinInFlightLimit(input, workerItems, due).map((item) => {
    const existing = input.state.effectExecutions[item.effectId]
    const sameAttempt = existing !== undefined && SAME_ATTEMPT_STATUSES.has(existing.status)

    const attempt = sameAttempt ? existing.attempt : (existing?.attempt ?? 0) + 1

    const retry = input.registry.effects.get(item.effect.type)?.retry

    const scheduleToStartDeadlineAt = retry?.scheduleToStartTimeoutMs
      ? input.now + retry.scheduleToStartTimeoutMs
      : null

    return {
      item,
      attempt,
      retry,
      dispatchTry: sameAttempt ? existing.dispatchTry + 1 : 1,
      queuedEvent: sameAttempt
        ? undefined
        : createEvent(
            input.runId,
            {
              type: 'runtime.effect.queued',
              payload: { effectId: item.effectId, attempt, deadlineAt: null },
              threadId: item.threadId,
              causationId: item.causingEventId,
              origin: { type: 'system' },
            },
            { ids: input.registry.ids },
          ),
      task: workerTask(input.runId, item, attempt, {
        details: existing?.heartbeatDetails,
        attributes: input.state.attributes,
        trace: input.state.startIdentity?.trace,
        retry,
        scheduleToStartAt: scheduleToStartDeadlineAt,
      }),
      scheduleToStartDeadlineAt,
    }
  })
}

const IN_FLIGHT_STATUSES: ReadonlySet<string> = new Set([
  'dispatched',
  'started',
  'heartbeat',
  'cancel_requested',
])

function withinInFlightLimit(
  input: { readonly state: RunState; readonly maxInFlightWorkerEffects?: number },
  workerItems: ReadonlyArray<OutstandingEffect>,
  due: ReadonlyArray<OutstandingEffect>,
): ReadonlyArray<OutstandingEffect> {
  const max = input.maxInFlightWorkerEffects

  if (max === undefined || max <= 0) {
    return due
  }

  const inFlight = workerItems.filter((item) => {
    const status = input.state.effectExecutions[item.effectId]?.status

    return status !== undefined && IN_FLIGHT_STATUSES.has(status)
  }).length

  return due.slice(0, Math.max(0, max - inFlight))
}

/**
 * Hand a planned attempt to the worker.
 *
 * - A reject enters `dispatch_wait` (`runtime.effect.dispatch.deferred`) and the wake engine sends
 *   the same attempt later with dedicated outbox backoff. No work was done, so it costs the effect
 *   none of its attempts. Workers must treat `(runId, effectId, attempt)` as idempotent: a rejected
 *   push may still have arrived, so a later `started` from `dispatch_wait` is accepted.
 * - After {@link DEFAULT_MAX_WORKER_DISPATCH_DEFERRALS} tries an **acknowledged** worker's effect
 *   fails, since nothing was sent. An **unacknowledged** one parks as ambiguous for an operator.
 * - {@link EffectDispatchRefused}: the transport can never take the task → fail at once.
 * - Missing worker: ambiguous (misconfiguration).
 */
export function dispatchWorkerEffect(
  runId: string,
  plan: WorkerEffectDispatchPlan,
  worker: EffectWorker | undefined,
  now: number,
  options: { readonly ids: LoomsIds; readonly maxDispatchDeferrals?: number },
): Effect.Effect<EventEnvelope> {
  const { ids } = options

  const dispatched = createEvent(
    runId,
    {
      type: 'runtime.effect.dispatched',
      payload: {
        effectId: plan.item.effectId,
        attempt: plan.attempt,
        deadlineAt: plan.scheduleToStartDeadlineAt,
      },
      threadId: plan.item.threadId,
      causationId: plan.item.causingEventId,
      origin: { type: 'system' },
    },
    { ids },
  )

  const ambiguous = (error: string) =>
    createEvent(
      runId,
      {
        type: 'runtime.effect.ambiguous',
        payload: { effectId: plan.item.effectId, attempt: plan.attempt, error },
        threadId: plan.item.threadId,
        causationId: plan.item.causingEventId,
        origin: { type: 'system' },
      },
      { ids },
    )

  /** Fails the effect whatever attempts it has left: another would meet the same transport. */
  const failed = (error: string) =>
    planAttemptFailure({
      ids,
      runId,
      item: plan.item,
      attempt: plan.attempt,
      error,
      now,
      retry: plan.retry,
      origin: { type: 'system' },
      nonRetryable: true,
    }).event

  if (!worker) {
    return Effect.succeed(
      ambiguous(`no effect worker is configured for "${plan.item.effect.type}"`),
    )
  }

  return Effect.tryPromise({
    try: () => Promise.resolve(worker.dispatch(plan.task)),
    catch: (cause) =>
      Predicate.isTagged(cause, 'EffectDispatchRefused') && cause instanceof Error
        ? new EffectDispatchRefused({ message: cause.message })
        : new RuntimeExecutionError(cause instanceof Error ? cause.message : String(cause)),
  }).pipe(
    Effect.match({
      onFailure: (error) => {
        if (error instanceof EffectDispatchRefused) {
          return failed(`worker dispatch refused: ${error.message}`)
        }

        const maxDeferrals = options.maxDispatchDeferrals ?? DEFAULT_MAX_WORKER_DISPATCH_DEFERRALS

        if (plan.dispatchTry >= maxDeferrals) {
          const exhausted = `worker dispatch relay exhausted after ${plan.dispatchTry} tries: ${error.message}`

          return worker.dispatchSemantics === 'acknowledged'
            ? failed(exhausted)
            : ambiguous(exhausted)
        }

        return createEvent(
          runId,
          {
            type: 'runtime.effect.dispatch.deferred',
            payload: {
              effectId: plan.item.effectId,
              attempt: plan.attempt,
              retryAt: now + retryBackoff(DISPATCH_BACKOFF, plan.dispatchTry),
              error: `worker dispatch deferred: ${error.message}`,
              try: plan.dispatchTry,
            },
            threadId: plan.item.threadId,
            causationId: plan.item.causingEventId,
            origin: { type: 'system' },
          },
          { ids },
        )
      },
      onSuccess: () => dispatched,
    }),
  )
}

/**
 * An acknowledged transport can lose a message it accepted, for example to a dead-letter queue.
 * schedule-to-start covers a message that never starts. After `started` is acked, only
 * start-to-close or a heartbeat timeout notices a lost terminal callback, so every claimed
 * effect needs one of those as well.
 */
export function assertWorkerDeadlines(
  registry: ComposedRegistry,
  worker: EffectWorker | undefined,
): void {
  if (worker?.dispatchSemantics !== 'acknowledged') {
    return
  }

  const claimed = [...registry.effects.values()].filter((definition) =>
    claimsType(worker, definition),
  )

  const missingStart = claimed
    .filter((definition) => !definition.retry?.scheduleToStartTimeoutMs)
    .map((definition) => definition.type)

  if (missingStart.length > 0) {
    throw new Error(
      `An acknowledged worker claims effects without retry.scheduleToStartTimeoutMs: ${missingStart.join(', ')}`,
    )
  }

  const missingClose = claimed
    .filter(
      (definition) =>
        !definition.retry?.startToCloseTimeoutMs && !definition.retry?.heartbeatTimeoutMs,
    )
    .map((definition) => definition.type)

  if (missingClose.length > 0) {
    throw new Error(
      `An acknowledged worker claims effects without retry.startToCloseTimeoutMs or retry.heartbeatTimeoutMs: ${missingClose.join(', ')}`,
    )
  }
}

/** Registered effect types with their declared placement, sorted by type for stable output. */
export function listEffectPlacements(
  registry: ComposedRegistry,
): ReadonlyArray<{ readonly type: string; readonly placement: EffectPlacement }> {
  return [...registry.effects.values()]
    .map((definition) => ({ type: definition.type, placement: definition.placement }))
    .toSorted((left, right) => left.type.localeCompare(right.type))
}

function formatEffectPlacements(registry: ComposedRegistry): string {
  return listEffectPlacements(registry)
    .map((entry) => `${entry.type}=${entry.placement}`)
    .join(', ')
}

/**
 * Worker-placed effects need a configured `EffectWorker`. Without one they would park as
 * ambiguous on every attempt.
 */
export function assertWorkerConfigured(
  registry: ComposedRegistry,
  worker: EffectWorker | undefined,
): void {
  if (worker) {
    return
  }

  const needingWorker = [...registry.effects.values()]
    .filter((definition) => definition.placement === 'worker')
    .map((definition) => definition.type)

  if (needingWorker.length > 0) {
    throw new Error(
      `Effects require an EffectWorker but none is configured: ${needingWorker.join(', ')} (registry: ${formatEffectPlacements(registry)})`,
    )
  }
}

/**
 * A worker must not claim a local-placed effect. Declare the effect with `placement: 'worker'` (or a
 * hybrid when that lands) instead of overlapping `handles` with a local definition.
 */
export function assertWorkerClaimsExplicit(
  registry: ComposedRegistry,
  worker: EffectWorker | undefined,
): void {
  if (!worker) {
    return
  }

  const claimedLocal = [...registry.effects.values()]
    .filter(
      (definition) =>
        definition.placement === 'local' && workerHandlesType(worker, definition.type),
    )
    .map((definition) => definition.type)

  if (claimedLocal.length > 0) {
    throw new Error(
      `Worker claims local-placed effects; declare them with placement: 'worker' (or drop the claim): ${claimedLocal.join(', ')} (registry: ${formatEffectPlacements(registry)})`,
    )
  }
}

export function claimsType(worker: EffectWorker, definition: EffectDefinition): boolean {
  if (definition.placement !== 'worker') {
    return false
  }

  // A worker with no claim filter takes every worker-placed effect.
  if (!worker.handles && !worker.canDispatch) {
    return true
  }

  return workerHandlesType(worker, definition.type)
}

function workerHandlesType(worker: EffectWorker, type: string): boolean {
  const { handles } = worker

  return Predicate.isFunction(handles) ? handles(type) : (handles?.includes(type) ?? false)
}
