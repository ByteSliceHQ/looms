import {
  Deferred,
  Effect,
  Fiber,
  Option,
  Predicate,
  type Context,
  type ManagedRuntime,
} from 'effect'

import {
  createEvent,
  DEFAULT_DEFINITION_VERSION,
  effectAttempt,
  effectTag,
  validateEventInput,
  withdrawnError,
  type ComposedRegistry,
  type EventEnvelope,
  type EventInput,
  type DefinitionResolver,
  type OutstandingEffect,
  type LaunchRunArgs,
  type RunAttributes,
  type RunLauncher,
  type RunLaunchSource,
  type SecretContext,
  type TraceContext,
  type LoomsIds,
} from '@looms/core'

import { dispatchEffect } from './dispatch-effect'
import { admitOrFailAttempt } from './effect-admission'
import { RuntimeExecutionError } from './errors'
import {
  createEffectFailedEvent,
  createLiveEvent,
  groupOutstanding,
  materializeEffectOutcome,
} from './helpers'
import type { RuntimeObserver } from './observer'
import type { RuntimeRepository } from './repository'
import { planAttemptFailure } from './retry-policy'
import type { RunExecutionContext } from './run-execution-context'
import type { SecretAttempt, SecretChild } from './run-secrets'

export interface LocalEffectExecutorOptions {
  readonly registry: ComposedRegistry
  readonly services: ManagedRuntime.ManagedRuntime<Context.Service.Any, never>
  readonly definitionResolver: DefinitionResolver
  readonly executionContext: RunExecutionContext
  readonly liveAppends: RuntimeRepository['liveAppends']
  readonly runInContext: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
  readonly observe: (event: Parameters<RuntimeObserver['observe']>[0]) => void
  readonly launcher: RunLauncher
}

/**
 * Run-level values every effect sees. Runs the effects launch inherit the attributes, and the
 * launching attempt's trace context, unless the launch overrides them. Secrets are never inherited: a launched run is supplied with
 * what the launch passes, or else with what the secret provider decides.
 */
export interface RunContext {
  readonly correlationId: string
  readonly attributes: RunAttributes
  readonly secretsFor: (attempt: SecretAttempt) => Effect.Effect<SecretContext, Error>
  readonly secretsForChild: (child: SecretChild) => Effect.Effect<SecretContext, Error>
  readonly trace: TraceContext | null
}

export interface ExecuteLocalEffectsInput {
  readonly runId: string
  readonly context: RunContext
  readonly outstanding: ReadonlyArray<OutstandingEffect>
  readonly attempts: ReadonlyMap<string, number>
  readonly now: number
}

function runLaunchedPayload(args: LaunchRunArgs, targetRunId: string, effectId: string) {
  const definitionVersion = args.definitionVersion ?? DEFAULT_DEFINITION_VERSION

  const base = {
    runId: targetRunId,
    kind: args.kind,
    definitionName: args.definitionName,
    definitionVersion,
    effectId,
  }

  if (args.close === undefined) {
    return base
  }

  return { ...base, close: args.close }
}

/** How long an attempt that ended waits for a target to answer a launch it was sent. */
const LAUNCH_ANSWER_TIMEOUT_MS = 10_000

/** The launches one attempt made, each as its `runtime.run.launched` event. */
interface AttemptLaunches {
  readonly accepted: EventEnvelope[]
  /** Sent and not answered yet. Each completes when the target accepts or refuses it. */
  readonly unanswered: Map<EventEnvelope, Deferred.Deferred<void>>
}

/**
 * Waits for the targets of the launches an attempt still has out. An attempt can be aborted or
 * time out while a target is accepting its launch, and that run starts all the same: without the
 * event, nothing would close it with the run that launched it. A target that does not answer in
 * time may have started the run too, so its launch counts as accepted.
 */
const launchesAnswered = (launches: AttemptLaunches): Effect.Effect<void> =>
  Effect.forEach(
    [...launches.unanswered],
    ([event, answered]) =>
      Deferred.await(answered).pipe(
        Effect.timeoutOption(LAUNCH_ANSWER_TIMEOUT_MS),
        Effect.map((answer) => {
          if (Option.isNone(answer)) {
            launches.accepted.push(event)
          }
        }),
      ),
    { concurrency: 'unbounded', discard: true },
  )

/**
 * Stamps every launch with the effect that made it, replacing anything the handler passed, and
 * records a `runtime.run.launched` event for each launch the target accepts. A launch that was
 * sent runs in a fiber of its own, so its attempt can end without it; see `launchesAnswered`.
 */
function launcherFor(
  launcher: RunLauncher,
  runId: string,
  context: RunContext,
  item: OutstandingEffect,
  launches: AttemptLaunches,
  ids: LoomsIds,
  trace: TraceContext | null,
): RunLauncher {
  const launchedBy: RunLaunchSource = {
    runId,
    threadId: item.threadId,
    effectId: item.effectId,
    causationId: item.causingEventId,
    causationSeq: item.causingSeq,
  }

  return {
    launch: (args) => {
      const targetRunId = args.runId ?? ids.create('run')
      const attributes = args.attributes ?? context.attributes

      const supplied =
        args.secrets === undefined
          ? context.secretsForChild({
              runId: targetRunId,
              relation: 'launch',
              kind: args.kind,
              definitionName: args.definitionName,
              attributes,
            })
          : Effect.succeed(args.secrets)

      return supplied.pipe(
        Effect.flatMap((secrets) =>
          Effect.uninterruptibleMask((restore) => {
            const answered = Deferred.makeUnsafe<void>()

            const event = createEvent(
              runId,
              {
                type: 'runtime.run.launched',
                payload: runLaunchedPayload(args, targetRunId, item.effectId),
                threadId: item.threadId,
                causationId: item.causingEventId,
                correlationId: context.correlationId,
                origin: { type: 'thread', threadId: item.threadId },
              },
              { ids },
            )

            launches.unanswered.set(event, answered)

            return launcher
              .launch({
                ...args,
                runId: targetRunId,
                launchedBy,
                correlationId: context.correlationId,
                attributes,
                secrets,
                trace: args.trace ?? trace ?? undefined,
              })
              .pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    launches.accepted.push(event)
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    launches.unanswered.delete(event)
                    Deferred.doneUnsafe(answered, Effect.void)
                  }),
                ),
                // Started at once: waiting for a later turn would let the runs it launches get ahead.
                Effect.forkDetach({ startImmediately: true }),
                Effect.flatMap((sent) => restore(Fiber.join(sent))),
              )
          }),
        ),
      )
    },
    status: launcher.status,
    signal: (targetRunId, events, options) => launcher.signal(targetRunId, events, options),
    cancel: (targetRunId) => launcher.cancel(targetRunId),
  }
}

type LocalAttempt =
  | { readonly _tag: 'completed'; readonly outcomes: ReadonlyArray<EventInput> }
  | { readonly _tag: 'aborted' }
  | { readonly _tag: 'timed-out' }

function makeAbortController(): AbortController {
  return new AbortController()
}

/** Completes when the signal aborts, so racing it interrupts a handler that ignores the signal. */
function abortion(signal: AbortSignal): Effect.Effect<LocalAttempt> {
  return Effect.callback<LocalAttempt>((resume) => {
    const onAbort = () => resume(Effect.succeed({ _tag: 'aborted' }))

    if (signal.aborted) {
      onAbort()
      return Effect.void
    }

    signal.addEventListener('abort', onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener('abort', onAbort))
  })
}

export function executeLocalEffects(
  options: LocalEffectExecutorOptions,
  input: ExecuteLocalEffectsInput,
): Effect.Effect<ReadonlyArray<EventEnvelope>, Error> {
  const {
    registry,
    services,
    definitionResolver,
    executionContext,
    liveAppends,
    runInContext,
    observe,
    launcher,
  } = options

  return Effect.forEach(
    groupOutstanding(input.outstanding),
    (groupKey) =>
      Effect.gen(function* () {
        const group = input.outstanding.filter(
          (item) => `${item.threadId}:${item.causingSeq}` === groupKey,
        )

        const produced: EventEnvelope[] = []
        let failedEffectId: string | undefined

        for (const item of group) {
          if (failedEffectId && item.effect.type === 'runtime.wait') {
            produced.push(
              createEffectFailedEvent(input.runId, item, withdrawnError(failedEffectId), {
                ids: registry.ids,
              }),
            )

            continue
          }

          const retry = registry.effects.get(item.effect.type)?.retry
          const launches: AttemptLaunches = { accepted: [], unanswered: new Map() }
          const attemptNumber = input.attempts.get(item.effectId) ?? 1

          const admission = yield* admitOrFailAttempt({
            registry,
            item,
            runId: input.runId,
            attempt: attemptNumber,
            now: input.now,
            attributes: input.context.attributes,
            secrets: input.context.secretsFor({
              effectId: item.effectId,
              attempt: attemptNumber,
              type: item.effect.type,
              threadId: item.threadId,
            }),
            trace: input.context.trace,
            retry,
          })

          if (admission._tag === 'reject') {
            if (admission.observation) {
              observe(admission.observation)
            }

            produced.push(admission.event)
            failedEffectId = item.effectId
            continue
          }

          const current = effectAttempt({
            runId: input.runId,
            effectId: item.effectId,
            attempt: attemptNumber,
            type: item.effect.type,
            tag: effectTag(item.effect),
            trace: input.context.trace,
          })

          const attemptTrace = current.span?.context ?? null
          const controller = makeAbortController()
          let attemptOpen = true

          // A handler can outlive its attempt: an aborted model call may still have a delta in
          // hand. Once the attempt is over its live events are dropped. Appending one after the
          // wake has released the run fails, and that failure poisons the run's live appender
          // for the next wake, which then fails the first live event of an unrelated attempt.
          const appendLive = (eventInput: EventInput) =>
            !attemptOpen || controller.signal.aborted
              ? Promise.resolve()
              : runInContext(
                  Effect.gen(function* () {
                    const validated = yield* validateEventInput(registry.catalogs, eventInput)
                    const liveEvent = createLiveEvent(input.runId, item, validated, registry.ids)

                    if (liveEvent) {
                      yield* liveAppends.push(input.runId, liveEvent)
                    }
                  }),
                )

          executionContext.activeEffects.set(item.effectId, {
            controller,
            threadId: item.threadId,
          })

          const dispatched = dispatchEffect(
            registry,
            services,
            definitionResolver,
            launcherFor(
              launcher,
              input.runId,
              input.context,
              item,
              launches,
              registry.ids,
              attemptTrace,
            ),
            item.effect,
            {
              placement: 'local',
              effectId: item.effectId,
              runId: input.runId,
              threadId: item.threadId,
              causingEventId: item.causingEventId,
              attributes: input.context.attributes,
              secrets: admission.secrets,
              trace: attemptTrace,
              attempt: current,
              signal: controller.signal,
              ids: registry.ids,
              heartbeat: () => Promise.resolve(),
              emit: appendLive,
            },
          ).pipe(
            Effect.map((outcomes): LocalAttempt => ({ _tag: 'completed', outcomes })),
            Effect.raceFirst(abortion(controller.signal)),
          )

          const settled = yield* (
            retry?.startToCloseTimeoutMs
              ? dispatched.pipe(
                  Effect.timeoutOption(retry.startToCloseTimeoutMs),
                  Effect.map(Option.getOrElse((): LocalAttempt => ({ _tag: 'timed-out' }))),
                )
              : dispatched
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                attemptOpen = false
                executionContext.activeEffects.delete(item.effectId)
              }),
            ),
          )

          // A launch the target accepted happened even if the attempt was later aborted or failed.
          yield* launchesAnswered(launches)
          produced.push(...launches.accepted)

          if (settled._tag === 'aborted') {
            continue
          }

          const before = produced.length

          if (settled._tag === 'timed-out') {
            controller.abort(new RuntimeExecutionError('start-to-close timeout'))

            observe({
              type: 'effect.timeout',
              runId: input.runId,
              at: input.now,
              effectId: item.effectId,
              attempt: attemptNumber,
              detail: 'start-to-close',
            })

            produced.push(
              createEvent(
                input.runId,
                {
                  type: 'runtime.effect.timed_out',
                  payload: {
                    effectId: item.effectId,
                    attempt: attemptNumber,
                    timeout: 'start-to-close',
                  },
                  threadId: item.threadId,
                  causationId: item.causingEventId,
                  origin: { type: 'system' },
                },
                { ids: registry.ids },
              ),
              planAttemptFailure({
                ids: registry.ids,
                runId: input.runId,
                item,
                attempt: attemptNumber,
                error: 'start-to-close timeout',
                now: input.now,
                retry,
                origin: { type: 'system' },
              }).event,
            )

            failedEffectId = item.effectId
            continue
          }

          const { outcomes } = settled

          // A handler that returns no events succeeded with nothing to report (a launch, a
          // cancel, or a scheduler with nothing ready). Record the attempt as completed, as the
          // worker path does; treating it as a failure made the thread re-request the same
          // effect from the failure event and spin the wake loop.
          if (outcomes.length === 0) {
            const attempt = input.attempts.get(item.effectId) ?? 1

            produced.push(
              createEvent(
                input.runId,
                {
                  type: 'runtime.effect.completed',
                  payload: { effectId: item.effectId, attempt },
                  threadId: item.threadId,
                  effectId: item.effectId,
                  causationId: item.causingEventId,
                  origin: { type: 'system' },
                },
                { ids: registry.ids },
              ),
            )
          }

          for (const outcome of outcomes) {
            if (outcome.type === 'runtime.effect.failed') {
              const attempt = input.attempts.get(item.effectId) ?? 1
              const payload = Predicate.isObject(outcome.payload) ? outcome.payload : {}
              const error = Predicate.isString(payload.error) ? payload.error : 'effect failed'
              const retryAfterMs = payload.retryAfterMs

              const failure = planAttemptFailure({
                ids: registry.ids,
                runId: input.runId,
                item,
                attempt,
                error,
                now: input.now,
                retry,
                origin: { type: 'system' },
                nonRetryable: payload.nonRetryable === true,
                retryAfterMs: Predicate.isNumber(retryAfterMs) ? retryAfterMs : undefined,
              })

              if (failure.retrying) {
                observe({
                  type: 'effect.retry',
                  runId: input.runId,
                  at: input.now,
                  effectId: item.effectId,
                  attempt,
                  detail: error,
                })

                produced.push(failure.event)
                continue
              }
            }

            produced.push(yield* materializeEffectOutcome(registry, input.runId, item, outcome))
          }

          const itemOutcomes = produced.slice(before)

          if (
            item.effect.type !== 'runtime.wait' &&
            itemOutcomes.some((event) => event.type === 'runtime.effect.failed')
          ) {
            failedEffectId = item.effectId
          }
        }

        return produced
      }),
    { concurrency: 'unbounded' },
  ).pipe(Effect.map((groups) => groups.flat()))
}
