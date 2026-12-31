import {
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  type Context,
  type ManagedRuntime,
} from 'effect'

import {
  createEvent,
  deferredUntil,
  EventStoreTag,
  foldRun,
  isPrimitiveEffect,
  hasEntries,
  isRunTerminal,
  type ComposedRegistry,
  type DefinitionResolver,
  type EventEnvelope,
  type EventStore,
  type OutstandingEffect,
  type RunCursor,
  type RunLauncher,
  type RunState,
  withCause,
} from '@looms/core'

import { childCloseCancellations, notifyLaunchingParent } from './child-run'
import {
  nextRuntimeDeadline,
  planDeadlineTransitions,
  planTerminalCancellationTransitions,
} from './deadline-transition-planner'
import { admitOrFailAttempt } from './effect-admission'
import { DuplicateEffectDispatchError, RuntimeExecutionError } from './errors'
import {
  cascadedCancellations,
  createEffectFailedEvent,
  earlySettledWaitEvents,
  groupOutstanding,
  stripSeq,
  synthesizedThreadFailed,
  waitSatisfiedEvents,
} from './helpers'
import { executeLocalEffects, type RunContext } from './local-effect-executor'
import { notifyObserver, type RuntimeObserver } from './observer'
import type { RuntimeRepository } from './repository'
import { attemptsUsed } from './retry-policy'
import {
  requestWakeAgain,
  type RunExecutionContexts,
  type WakeCompletion,
} from './run-execution-context'
import type { RunSecrets } from './run-secrets'
import type { LoomsRuntime, EffectWorker } from './types'
import type { WakeScheduler } from './wake-scheduler'
import {
  awaitsDispatchOutcome,
  dispatchWorkerEffect,
  isWorkerEffect,
  planWorkerEffects,
} from './worker-effect-dispatch'

type SettledGroup = {
  readonly groupKey: string
  readonly exit: Exit.Exit<ReadonlyArray<EventEnvelope>, Error>
}

type InFlightGroup = {
  readonly groupKey: string
  readonly fiber: Fiber.Fiber<void>
  readonly effectIds: ReadonlyArray<string>
}

const DEFAULT_LIVENESS_LEASE_MS = 30_000

/** Attempts allowed for an effect with no retry policy when its attempts keep being lost. */
const DEFAULT_LOST_ATTEMPT_LIMIT = 3

function currentTimeMillis(): number {
  return Math.floor(performance.timeOrigin + performance.now())
}

export interface WakeEngineOptions {
  readonly registry: ComposedRegistry
  readonly services: ManagedRuntime.ManagedRuntime<Context.Service.Any, never>
  readonly definitionResolver: DefinitionResolver
  readonly executionContexts: RunExecutionContexts
  readonly repository: RuntimeRepository
  readonly snapshotEvery: number
  readonly maxWakeIterations: number
  readonly livenessLeaseMs?: number
  readonly maxInFlightWorkerEffects?: number
  readonly worker?: EffectWorker
  readonly observer?: RuntimeObserver
  readonly scheduler: () => WakeScheduler
  readonly launcher: () => RunLauncher
  readonly runSecrets: RunSecrets
}

/** The `runtime.wait` effects at the head of each (thread, causing event) group, in order. */
function leadingWaitsOf(items: ReadonlyArray<OutstandingEffect>): OutstandingEffect[] {
  return groupOutstanding(items).flatMap((groupKey) => {
    const group = items.filter((item) => `${item.threadId}:${item.causingSeq}` === groupKey)
    const firstOther = group.findIndex((item) => item.effect.type !== 'runtime.wait')
    return firstOther === -1 ? group : group.slice(0, firstOther)
  })
}

export function createWakeEngine(options: WakeEngineOptions): LoomsRuntime['wake'] {
  const {
    registry,
    services,
    definitionResolver,
    executionContexts,
    repository,
    snapshotEvery,
    maxWakeIterations,
  } = options

  const { appendObserved, applyAppend, liveAppends, loadCursor, persistSnapshot } = repository

  const runCache = {
    delete: repository.deleteCachedCursor,
    set: repository.setCachedCursor,
  }

  const observe = (event: Parameters<RuntimeObserver['observe']>[0]) =>
    notifyObserver(options.observer, event)

  const livenessLeaseMs = Math.max(1, options.livenessLeaseMs ?? DEFAULT_LIVENESS_LEASE_MS)
  const livenessRenewMs = Math.max(1, Math.floor(livenessLeaseMs / 3))

  const closeLaunchedRuns = (
    store: EventStore,
    runId: string,
    cursor: RunCursor,
    askedToStop: Set<string>,
  ) =>
    Effect.gen(function* () {
      let next = cursor
      const state = next.state

      if (isRunTerminal(state) && state.launchedRuns.length > 0) {
        // Record close.requested once so closeWaiting / terminate policy is durable, then cancel
        // every remaining child. Retries keep cancelling while launchedRuns is non-empty even after
        // childCloseSent, so a partial cancel failure cannot orphan the rest.
        if (!state.childCloseSent) {
          const requested = createEvent(
            runId,
            {
              type: 'runtime.child.close.requested',
              payload: { policy: 'terminate' },
              threadId: state.rootThreadId,
              origin: { type: 'system' },
              idempotencyKey: `child-close:${runId}`,
            },
            { ids: registry.ids },
          )

          const appended = yield* appendObserved(store, runId, stripSeq([requested]))
          next = yield* applyAppend(store, runId, next, stripSeq([requested]), appended)
        }

        // A child answers by waking this run, which makes the wake go round again. Asking each
        // child once per wake keeps one that answers without settling from repeating that forever.
        const children = next.state.launchedRuns.filter((child) => !askedToStop.has(child.runId))

        yield* Effect.forEach(
          children,
          (child) => {
            askedToStop.add(child.runId)
            return options.launcher().cancel(child.runId)
          },
          {
            concurrency: 1,
            discard: true,
          },
        )
      }

      if (isRunTerminal(next.state)) {
        yield* notifyLaunchingParent(options.launcher(), runId, next.state)
      }

      return next
    })

  return (runId) =>
    Effect.gen(function* () {
      observe({ type: 'run.wake', runId, at: currentTimeMillis() })
      const executionContext = executionContexts.get(runId)

      // Claim synchronously before any yield so concurrent fibers cannot both pass.
      if (executionContext.waking) {
        // Capture before requestWakeAgain: resolving wakeSignal can let the owner park
        // and clear wakeCompletion before this joiner awaits it.
        const activeCompletion = executionContext.wakeCompletion
        requestWakeAgain(executionContext)

        if (!activeCompletion) {
          return yield* new RuntimeExecutionError(
            `Run "${runId}" has an active wake without completion state`,
          )
        }

        const completion = yield* Effect.promise(() => activeCompletion)

        if (Exit.isFailure(completion)) {
          return yield* Effect.failCause(completion.cause)
        }

        return completion.value
      }

      let resolveCompletion!: (completion: WakeCompletion) => void

      // oxlint-disable-next-line effecttsgo/new-promise
      executionContext.wakeCompletion = new Promise<WakeCompletion>((resolve) => {
        resolveCompletion = resolve
      })

      executionContext.resolveWakeCompletion = resolveCompletion

      executionContext.waking = true
      let released = false
      // `effectId:attempt` of every attempt this wake started, across its passes. An attempt
      // found running that is not here was started by a wake that never finished it.
      const startedByThisWake = new Set<string>()
      // The launched runs this wake has asked to stop, across its passes.
      const askedToStop = new Set<string>()
      // When the liveness deadline is next due for renewal; `null` while this wake holds none.
      let livenessRenewAt: number | null = null

      // In-process effects have no deadline of their own, so nothing would wake the run if this
      // process were lost while they run. Where the scheduler supports it, keep a wake pending a
      // short time ahead for as long as the wake waits on them. Never returns.
      const holdLiveness = Effect.gen(function* () {
        const scheduler = options.scheduler()

        if (!scheduler.keepAlive) {
          return yield* Effect.never
        }

        while (true) {
          const now = yield* Clock.currentTimeMillis

          if (livenessRenewAt !== null && now < livenessRenewAt) {
            yield* Effect.sleep(livenessRenewAt - now)
            continue
          }

          // Claimed before the write so a failed or interrupted write is still cleared on exit.
          livenessRenewAt = now + livenessRenewMs
          yield* scheduler.keepAlive(runId, now + livenessLeaseMs)
        }
      })

      const releaseLiveness = Effect.suspend(() => {
        if (livenessRenewAt === null) {
          return Effect.void
        }

        livenessRenewAt = null
        return options.scheduler().keepAlive?.(runId, null) ?? Effect.void
      })

      const releaseWake = (): void => {
        released = true
        executionContext.waking = false
        executionContext.wakeAgain = false
        executionContext.wakeSignal = null
        executionContext.wakeCompletion = null
        executionContext.resolveWakeCompletion = null
        executionContext.liveStore = undefined
        liveAppends.clear(runId)
        executionContext.liveCount = 0
        executionContexts.releaseIfIdle(runId)
      }

      // Checking for a joined wake and releasing the claim must happen without yielding, or a wake
      // requested in between would join a completion that never saw its events.
      const releaseUnlessWokenAgain = (): boolean => {
        if (executionContext.wakeAgain) {
          executionContext.wakeAgain = false
          return false
        }

        releaseWake()
        return true
      }

      return yield* Effect.gen(function* () {
        const store = yield* EventStoreTag
        const runInContext = Effect.runPromiseWith(yield* Effect.context())
        executionContext.liveStore = store

        let finalState: RunState | undefined

        do {
          let cursor = yield* loadCursor(store, runId)
          const closeEvents = childCloseCancellations(cursor.state)

          if (closeEvents.length > 0) {
            const created = closeEvents.map((input) =>
              createEvent(runId, input, { ids: registry.ids }),
            )

            const appended = yield* appendObserved(store, runId, stripSeq(created))
            cursor = yield* applyAppend(store, runId, cursor, stripSeq(created), appended)
          }

          if (isRunTerminal(cursor.state)) {
            const now = yield* Clock.currentTimeMillis

            const events = planTerminalCancellationTransitions({
              runId,
              state: cursor.state,
              registry,
              now,
            })

            if (events.length > 0) {
              const appended = yield* appendObserved(store, runId, stripSeq(events))
              cursor = yield* applyAppend(store, runId, cursor, stripSeq(events), appended)
            }

            cursor = yield* closeLaunchedRuns(store, runId, cursor, askedToStop)

            // A finished run starts no more attempts, so nothing it holds is needed again.
            yield* options.runSecrets.release(store, runId, cursor.state)

            const nextDeadline = nextRuntimeDeadline(cursor.state, now)

            if (nextDeadline !== undefined) {
              yield* options.scheduler().schedule(runId, nextDeadline)
            } else {
              yield* options.scheduler().cancel(runId)
            }

            finalState = cursor.state
            continue
          }

          executionContext.liveCount = 0
          const dispatchedEffectIds = new Set<string>()
          const startedEffectIds = new Set<string>()
          const inFlight = new Map<string, InFlightGroup>()
          const settled = yield* Queue.unbounded<SettledGroup>()
          let guard = 0
          // Set once this pass has used its iterations: the rest of the work goes to a new wake.
          let yieldToNextWake = false
          // Deadlines at or before this instant were handled by the last loop iteration.
          let plannedAt = Number.NEGATIVE_INFINITY

          const foldProduced = (produced: ReadonlyArray<EventEnvelope>) =>
            Effect.gen(function* () {
              if (produced.length === 0) {
                return
              }

              yield* liveAppends.drain(runId)
              const beforeFold = cursor.state
              const intermediateState = foldRun(produced, registry, { runId, initial: beforeFold })

              const synthesized = [
                ...synthesizedThreadFailed(beforeFold, intermediateState, produced),
                ...cascadedCancellations(intermediateState, produced),
              ]

              const synthesizedEvents = synthesized.map((input) =>
                createEvent(runId, input, { ids: registry.ids }),
              )

              const stateAfterSynth =
                synthesizedEvents.length > 0
                  ? foldRun(synthesizedEvents, registry, { runId, initial: intermediateState })
                  : intermediateState

              const allNewEvents = [...produced, ...synthesizedEvents]
              const satisfied = waitSatisfiedEvents(stateAfterSynth, allNewEvents)

              const satisfiedEvents = satisfied.map((input) =>
                createEvent(runId, input, { ids: registry.ids }),
              )

              const fullBatch = [...allNewEvents, ...satisfiedEvents]

              const appendResult = yield* appendObserved(store, runId, stripSeq(fullBatch))
              cursor = yield* applyAppend(store, runId, cursor, stripSeq(fullBatch), appendResult)

              // Bound replay after a crash inside a long wake.
              if (snapshotEvery > 0 && cursor.durableSinceSnapshot >= snapshotEvery) {
                cursor = yield* persistSnapshot(store, runId, cursor)
              }
            })

          // Appends what was planned from this cursor, or only reloads the run when another
          // writer got there first, so the caller plans again from fresh state.
          const appendAtTail = (events: ReadonlyArray<EventEnvelope>) =>
            Effect.gen(function* () {
              const batch = stripSeq(events)

              const append = yield* appendObserved(store, runId, batch, {
                expectedTail: cursor.seq,
              }).pipe(
                Effect.asSome,
                Effect.catchTag('EventStoreConflictError', () => Effect.succeedNone),
              )

              if (Option.isNone(append)) {
                runCache.delete(runId)
                return yield* loadCursor(store, runId)
              }

              return yield* applyAppend(store, runId, cursor, batch, append.value)
            })

          const attemptFor = (item: OutstandingEffect): number => {
            const execution = cursor.state.effectExecutions[item.effectId]

            return execution?.status === 'running' && startedEffectIds.has(item.effectId)
              ? execution.attempt
              : (execution?.attempt ?? 0) + 1
          }

          const dispatchKeyFor = (item: OutstandingEffect): string =>
            `${item.effectId}:${attemptFor(item)}`

          // What this wake runs in process now: not deferred, not a worker's, not held back by a
          // pending cancellation of its thread, and not waiting out a retry backoff.
          const localOutstanding = (state: RunState, now: number) => {
            const cancellationTargets = new Set(
              state.outstandingEffects.flatMap((item) =>
                item.effect.type === 'runtime.cancel' && 'threadId' in item.effect
                  ? [item.effect.threadId]
                  : [],
              ),
            )

            return state.outstandingEffects.filter((item) => {
              const execution = state.effectExecutions[item.effectId]
              const dueAt = deferredUntil(item.effect)

              return !(
                (dueAt !== undefined && dueAt > now + 5) ||
                (cancellationTargets.has(item.threadId) && item.effect.type !== 'runtime.cancel') ||
                isWorkerEffect({ runId, item, execution, registry, worker: options.worker }) ||
                (execution?.status === 'retry_wait' &&
                  execution.nextAttemptAt !== null &&
                  execution.nextAttemptAt > now)
              )
            })
          }

          const executorOptions = {
            registry,
            services,
            definitionResolver,
            executionContext,
            liveAppends,
            runInContext,
            observe,
            launcher: options.launcher(),
          }

          // Claims and records an attempt of each item, and gives what running them needs.
          const beginLocalAttempts = (due: ReadonlyArray<OutstandingEffect>, now: number) =>
            Effect.gen(function* () {
              const attempts = new Map(due.map((item) => [item.effectId, attemptFor(item)]))

              for (const item of due) {
                const key = `${item.effectId}:${attempts.get(item.effectId) ?? 1}`
                dispatchedEffectIds.add(key)
                startedByThisWake.add(key)
              }

              const attemptEvents = due.map((item) =>
                createEvent(
                  runId,
                  {
                    type: 'runtime.effect.attempt.started',
                    payload: {
                      effectId: item.effectId,
                      attempt: attempts.get(item.effectId) ?? 1,
                    },
                    threadId: item.threadId,
                    origin: { type: 'system' },
                  },
                  { ids: registry.ids },
                ),
              )

              for (const item of due) {
                observe({
                  type: 'effect.attempt',
                  runId,
                  at: now,
                  effectId: item.effectId,
                  attempt: attempts.get(item.effectId) ?? 1,
                })
              }

              const attemptAppend = yield* appendObserved(store, runId, stripSeq(attemptEvents))

              for (const item of due) {
                startedEffectIds.add(item.effectId)
              }

              cursor = yield* applyAppend(
                store,
                runId,
                cursor,
                stripSeq(attemptEvents),
                attemptAppend,
              )

              const dispatchState = cursor.state

              const runContext: RunContext = {
                correlationId: dispatchState.startIdentity?.correlationId ?? runId,
                attributes: dispatchState.attributes ?? {},
                secretsFor: (attempt) =>
                  options.runSecrets.forAttempt(store, runId, dispatchState, attempt),
                secretsForChild: (child) =>
                  options.runSecrets.forChild(store, runId, dispatchState, child),
                trace: dispatchState.startIdentity?.trace ?? null,
              }

              return { attempts, runContext }
            })

          while (!isRunTerminal(cursor.state)) {
            // A pass that has used its iterations starts nothing new. It waits for the effects
            // it already started, then parks and hands the rest to a new wake (see below). A
            // long-lived run (an agent that keeps calling tools while siblings wait) does far
            // more than one pass's worth of work, and failing here would leave it with nothing
            // driving it until some request happened to wake it again.
            const draining = guard >= maxWakeIterations

            if (draining && inFlight.size === 0) {
              yieldToNextWake = true
              break
            }

            if (!draining) {
              guard += 1
            }

            // A signal (or coalesced join) may have appended events while local effects ran.
            if (executionContext.wakeAgain) {
              executionContext.wakeAgain = false
              cursor = yield* loadCursor(store, runId)
            }

            const state = cursor.state
            const now = yield* Clock.currentTimeMillis
            plannedAt = now

            const deadlinePlan = planDeadlineTransitions({ runId, state, registry, now })

            if (!draining && deadlinePlan.events.length > 0) {
              for (const notice of deadlinePlan.timerNotices) {
                observe({
                  type: 'timer.late',
                  runId,
                  at: now,
                  timerId: notice.timerId,
                  latenessMs: notice.latenessMs,
                })
              }

              for (const notice of deadlinePlan.timeoutNotices) {
                observe({
                  type: 'effect.timeout',
                  runId,
                  at: now,
                  effectId: notice.effectId,
                  attempt: notice.attempt,
                  detail: notice.timeout,
                })
              }

              if (deadlinePlan.timerNotices.length > 0) {
                cursor = yield* appendAtTail(deadlinePlan.events)
                continue
              }

              const batch = stripSeq(deadlinePlan.events)
              const append = yield* appendObserved(store, runId, batch)
              cursor = yield* applyAppend(store, runId, cursor, batch, append)
              continue
            }

            // A child run can settle while its launch is still being recorded, before the wait
            // for it is in the log. The settlement was kept, so the wait is satisfied from it.
            const earlySettled = earlySettledWaitEvents(state).map((input) =>
              createEvent(runId, input, { ids: registry.ids }),
            )

            if (!draining && earlySettled.length > 0) {
              cursor = yield* appendAtTail(earlySettled)
              continue
            }

            const workerPlans = planWorkerEffects({
              runId,
              state,
              registry,
              worker: options.worker,
              now,
              maxInFlightWorkerEffects: options.maxInFlightWorkerEffects,
            })

            // A step's waits are registered before its worker attempts go out. A worker answers
            // through callbacks that do not wait for this wake, so a fast one could otherwise
            // signal before the step waits for it, and nothing would ever satisfy the wait. Only
            // the waits that lead their group are taken ahead, so no group runs out of order;
            // the rest of the group, such as a slow local effect, runs after the dispatch.
            const leadingWaits =
              draining || workerPlans.length === 0
                ? []
                : leadingWaitsOf(
                    localOutstanding(state, now).filter(
                      (item) => !dispatchedEffectIds.has(dispatchKeyFor(item)),
                    ),
                  )

            if (leadingWaits.length > 0) {
              const { attempts, runContext } = yield* beginLocalAttempts(leadingWaits, now)

              const produced = yield* executeLocalEffects(executorOptions, {
                runId,
                context: runContext,
                outstanding: leadingWaits,
                attempts,
                now,
              })

              yield* foldProduced(produced)
              continue
            }

            if (!draining && workerPlans.length > 0) {
              for (const workerPlan of workerPlans) {
                const admission = yield* admitOrFailAttempt({
                  registry,
                  item: workerPlan.item,
                  runId,
                  attempt: workerPlan.attempt,
                  now,
                  attributes: state.attributes ?? {},
                  secrets: options.runSecrets.forAttempt(store, runId, state, {
                    effectId: workerPlan.item.effectId,
                    attempt: workerPlan.attempt,
                    type: workerPlan.item.effect.type,
                    threadId: workerPlan.item.threadId,
                  }),
                  trace: state.startIdentity?.trace ?? null,
                  retry: workerPlan.retry,
                })

                if (admission._tag === 'reject') {
                  if (admission.observation) {
                    observe(admission.observation)
                  }

                  const failureAppend = yield* appendObserved(
                    store,
                    runId,
                    stripSeq([admission.event]),
                  )

                  cursor = yield* applyAppend(
                    store,
                    runId,
                    cursor,
                    stripSeq([admission.event]),
                    failureAppend,
                  )

                  continue
                }

                if (workerPlan.queuedEvent) {
                  const queuedAppend = yield* appendObserved(
                    store,
                    runId,
                    stripSeq([workerPlan.queuedEvent]),
                  )

                  cursor = yield* applyAppend(
                    store,
                    runId,
                    cursor,
                    stripSeq([workerPlan.queuedEvent]),
                    queuedAppend,
                  )
                }

                // Only an in-memory transport passes these on. One that persists the task drops
                // them, and its worker asks for the attempt's secrets once it has started.
                const dispatchEvent = yield* dispatchWorkerEffect(
                  runId,
                  hasEntries(admission.secrets)
                    ? { ...workerPlan, task: { ...workerPlan.task, secrets: admission.secrets } }
                    : workerPlan,
                  options.worker,
                  now,
                  { ids: registry.ids },
                )

                // The worker may have reported on the attempt while its send was being answered, so
                // the outcome is recorded only on an attempt that is still waiting for it.
                const outcome = yield* repository.commit(store, runId, (latest) =>
                  Effect.succeed({
                    events: awaitsDispatchOutcome(latest.state, {
                      effectId: workerPlan.item.effectId,
                      attempt: workerPlan.attempt,
                    })
                      ? [dispatchEvent]
                      : [],
                    value: undefined,
                  }),
                )

                // The commit read the log to its tail, so no live append is left to skip over.
                executionContext.liveCount = 0

                cursor = outcome.append
                  ? yield* applyAppend(
                      store,
                      runId,
                      outcome.cursor,
                      stripSeq([dispatchEvent]),
                      outcome.append,
                    )
                  : outcome.cursor
              }

              continue
            }

            const outstanding = localOutstanding(state, now)

            // Effects still running in a forked fiber are skipped so a mid-flight signal can
            // plan other threads. Effects that were dispatched, settled with events, and remain
            // outstanding (e.g. a handler that never completed its own effectId) still trip the
            // duplicate guard.
            const inFlightEffectIds = new Set(
              [...inFlight.values()].flatMap((entry) => entry.effectIds),
            )

            for (const item of outstanding) {
              const dispatchKey = dispatchKeyFor(item)

              if (!dispatchedEffectIds.has(dispatchKey)) {
                continue
              }

              if (inFlightEffectIds.has(item.effectId)) {
                continue
              }

              return yield* new DuplicateEffectDispatchError(runId, item.effectId, item.threadId)
            }

            // An attempt left running by a wake that is gone (its process was lost, or the wake
            // failed) is re-attempted below. That counts against the effect's attempts, so an
            // effect that takes its process down every time fails instead of repeating forever.
            // Attempts from before the thread asked again, or was interrupted, are not counted.
            const exhausted = outstanding.flatMap((item) => {
              const execution = state.effectExecutions[item.effectId]

              if (
                execution?.status !== 'running' ||
                isPrimitiveEffect(item.effect) ||
                startedByThisWake.has(`${item.effectId}:${execution.attempt}`)
              ) {
                return []
              }

              const limit =
                registry.effects.get(item.effect.type)?.retry?.maxAttempts ??
                DEFAULT_LOST_ATTEMPT_LIMIT

              return attemptsUsed(item, execution.attempt) >= limit
                ? [
                    createEffectFailedEvent(
                      runId,
                      item,
                      `attempt ${execution.attempt} was lost before it finished, and no attempts remain`,
                      { ids: registry.ids },
                    ),
                  ]
                : []
            })

            if (!draining && exhausted.length > 0) {
              yield* foldProduced(exhausted)
              continue
            }

            const due = outstanding.filter((item) => !dispatchedEffectIds.has(dispatchKeyFor(item)))

            if (!draining && due.length > 0) {
              const { attempts, runContext } = yield* beginLocalAttempts(due, now)

              // One fiber per (thread, causingSeq) group keeps in-group order and frees the
              // wake loop to plan other threads while a group is still running.
              for (const groupKey of groupOutstanding(due)) {
                const groupItems = due.filter(
                  (item) => `${item.threadId}:${item.causingSeq}` === groupKey,
                )

                // Child fiber: interrupted if the wake itself is interrupted; completions
                // are collected via the settled queue so the wake can replan mid-flight.
                const fiber = yield* Effect.forkChild(
                  executeLocalEffects(executorOptions, {
                    runId,
                    context: runContext,
                    outstanding: groupItems,
                    attempts,
                    now,
                  }).pipe(
                    Effect.exit,
                    Effect.flatMap((exit) => Queue.offer(settled, { groupKey, exit })),
                    Effect.asVoid,
                  ),
                )

                inFlight.set(groupKey, {
                  groupKey,
                  fiber,
                  effectIds: groupItems.map((item) => item.effectId),
                })
              }
            }

            if (inFlight.size === 0) {
              break
            }

            const wakeGate = Deferred.makeUnsafe<void>()
            executionContext.wakeSignal = wakeGate

            if (executionContext.wakeAgain) {
              Deferred.doneUnsafe(wakeGate, Effect.void)
            }

            const progress = yield* Effect.raceFirst(
              Effect.raceFirst(
                Queue.take(settled).pipe(
                  Effect.map((item) => ({ _tag: 'settled' as const, ...item })),
                ),
                Deferred.await(wakeGate).pipe(Effect.as({ _tag: 'wake' as const })),
              ),
              holdLiveness,
            )

            if (executionContext.wakeSignal === wakeGate) {
              executionContext.wakeSignal = null
            }

            if (progress._tag === 'wake') {
              // A joined wake may be the host's pending wake firing, which uses it up. Ask again
              // on the next wait instead of at the next renewal.
              if (livenessRenewAt !== null) {
                livenessRenewAt = Number.NEGATIVE_INFINITY
              }

              continue
            }

            inFlight.delete(progress.groupKey)

            if (Exit.isFailure(progress.exit)) {
              return yield* Effect.failCause(progress.exit.cause)
            }

            const produced = progress.exit.value
            yield* foldProduced(produced)

            // Match the previous "empty batch → park" behavior. Aborted attempts produce no
            // events; force a wakeAgain re-entry so attempt claims reset and post-interrupt
            // work (a steered follow-up turn) can run under a fresh dispatchedEffectIds set.
            if (produced.length === 0 && inFlight.size === 0) {
              executionContext.wakeAgain = true
              break
            }
          }

          if (inFlight.size > 0) {
            yield* Fiber.interruptAll([...inFlight.values()].map((entry) => entry.fiber))
            inFlight.clear()
          }

          // Live events are flushed in the background and only drained when an effect produces
          // events. An attempt that was aborted produces none, so flush here: releasing the wake
          // clears the buffer, and a delta emitted just before a stop would be lost.
          yield* liveAppends.drain(runId)

          const root = cursor.state.rootThreadId
            ? cursor.state.threads[cursor.state.rootThreadId]
            : undefined

          if (
            root &&
            (root.status === 'completed' ||
              root.status === 'failed' ||
              root.status === 'cancelled') &&
            !isRunTerminal(cursor.state)
          ) {
            const completed: EventEnvelope =
              root.status === 'cancelled'
                ? createEvent(
                    runId,
                    {
                      type: 'runtime.run.cancelled',
                      payload: { reason: root.error ?? 'cancelled' },
                      threadId: null,
                      origin: { type: 'system' },
                    },
                    { ids: registry.ids },
                  )
                : createEvent(
                    runId,
                    {
                      type: 'runtime.run.completed',
                      payload: withCause({ output: root.output, error: root.error }, root.cause),
                      threadId: null,
                      origin: { type: 'system' },
                    },
                    { ids: registry.ids },
                  )

            const appendResult = yield* appendObserved(store, runId, stripSeq([completed]))
            cursor = yield* applyAppend(store, runId, cursor, stripSeq([completed]), appendResult)
          }

          if (isRunTerminal(cursor.state)) {
            cursor = yield* closeLaunchedRuns(store, runId, cursor, askedToStop)
            // The run finished in this wake. A wake of a run that had already finished does the
            // same above, which covers a host that stopped between the two.
            yield* options.runSecrets.release(store, runId, cursor.state)
          }

          // Snapshot on park: the next wake (on any instance) starts from here.
          cursor = yield* persistSnapshot(store, runId, cursor)
          const runtimeDeadline = nextRuntimeDeadline(cursor.state, plannedAt)

          // Work this pass left for the next wake is due now.
          const nextDeadline = yieldToNextWake
            ? Math.min(runtimeDeadline ?? Number.POSITIVE_INFINITY, yield* Clock.currentTimeMillis)
            : runtimeDeadline

          if (nextDeadline !== undefined) {
            yield* options.scheduler().schedule(runId, nextDeadline)
          } else {
            yield* options.scheduler().cancel(runId)
          }

          if (isRunTerminal(cursor.state)) {
            observe({
              type: 'run.terminal',
              runId,
              at: currentTimeMillis(),
              status: cursor.state.status,
            })

            runCache.delete(runId)
          } else {
            observe({
              type: 'run.park',
              runId,
              at: currentTimeMillis(),
              status: cursor.state.status,
            })

            runCache.set(runId, cursor)
          }

          finalState = cursor.state
        } while (!releaseUnlessWokenAgain())

        if (!finalState) {
          return yield* new RuntimeExecutionError(`Wake for run "${runId}" completed without state`)
        }

        return finalState
      }).pipe(
        // Before the claim is released, so a wake that starts next takes a fresh deadline after
        // this one is cleared rather than having its own cleared.
        Effect.onExit(() => releaseLiveness),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (!released) {
              releaseWake()
            }

            resolveCompletion(exit)
          }),
        ),
      )
    })
}
