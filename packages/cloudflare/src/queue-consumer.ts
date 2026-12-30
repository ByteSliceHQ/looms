import { Data, Duration, Effect, Predicate, Schedule } from 'effect'

import {
  effectAttempt,
  resolveJson,
  validateInput,
  type BlobStore,
  type EventInput,
  type JsonValue,
  type WorkerCallback,
  type WorkerCallbackInput,
  type WorkerCallbackResult,
  type WorkerEffectContext,
  type WorkerEffectDefinition,
  type WorkerSecretsResult,
  type LoomsIds,
  resolveIds,
} from '@looms/core'

import {
  readQueueEffectMessage,
  type QueueEffectMessage,
  type QueueMessageLike,
} from './queue-message'

/** The worker half of the Looms HTTP API. `createLoomsClient({ baseUrl, workerCallbackToken })` is one. */
export interface WorkerCallbackClient {
  workerCallback(runId: string, input: WorkerCallbackInput): Promise<WorkerCallbackResult>
  workerSecrets(runId: string, attempt: WorkerCallback): Promise<WorkerSecretsResult>
}

/** The attempt a handler runs, with its input read back from the blob store when it was offloaded. */
export interface QueueTask extends Omit<QueueEffectMessage, 'v' | 'input' | 'inputRef'> {
  readonly input: JsonValue
}

export type QueueTaskHandler = (
  task: QueueTask,
  ctx: WorkerEffectContext,
) => Promise<ReadonlyArray<EventInput>> | ReadonlyArray<EventInput>

type WorkerHandlerFn<TInput> = (
  input: TInput,
  ctx: WorkerEffectContext,
) => Promise<ReadonlyArray<EventInput>> | ReadonlyArray<EventInput>

type WorkerHandlerBinding<TInput> = readonly [
  WorkerEffectDefinition<TInput>,
  WorkerHandlerFn<TInput>,
]

/**
 * Build a `handlers` map from **worker-placed** effect definitions. Input is validated with each
 * definition's schema before the typed handler runs. Passing a local definition is a type error.
 */
export function workerHandlers<
  const Entries extends ReadonlyArray<WorkerHandlerBinding<any>>,
>(entries: {
  readonly [K in keyof Entries]: Entries[K] extends readonly [
    WorkerEffectDefinition<infer TInput>,
    unknown,
  ]
    ? WorkerHandlerBinding<TInput>
    : Entries[K]
}): Readonly<Record<string, QueueTaskHandler>> {
  // SAFETY: keys are effect types; values are QueueTaskHandler wrappers around typed handlers.
  const handlers: Record<string, QueueTaskHandler> = Object.create(null)

  for (const [definition, handler] of entries) {
    handlers[definition.type] = (task, ctx) => {
      if (definition.input) {
        return validateInput(definition.input, task.input).then((input) => {
          // SAFETY: validateInput returns InferSchemaOutput for the definition's schema; TInput is that type.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          return handler(input as never, ctx)
        })
      }

      return Promise.resolve(handler(task.input, ctx))
    }
  }

  return handlers
}

/** Throw from a handler to control how Looms treats the failed attempt. */
export class QueueTaskError extends Data.TaggedError('QueueTaskError')<{
  readonly message: string
  /** Fail the effect even when the retry policy has attempts left. */
  readonly nonRetryable?: boolean
  /** Wait at least this long before the next attempt. */
  readonly retryAfterMs?: number
}> {}

export interface QueueConsumerOptions {
  readonly handlers: Readonly<Record<string, QueueTaskHandler>>
  readonly callbacks: WorkerCallbackClient
  /** Reads inputs the producer offloaded. Use the store the producer writes to. */
  readonly blobs?: BlobStore
  /** The id format handlers see as `ctx.ids`. Match the host's `ids`. Defaults to `typeIds`. */
  readonly ids?: LoomsIds
}

export interface QueueBatchLike {
  readonly messages: ReadonlyArray<QueueMessageLike>
}

class CallbackError extends Data.TaggedError('CallbackError')<{
  readonly message: string
  /** Whether asking again may be answered: the host was not reached, or could not answer then. */
  readonly transient: boolean
}> {}

/** Waits between tries of a callback: 50 ms at first, doubling to 5 s. */
const callbackBackoff = Schedule.min([
  Schedule.exponential(Duration.millis(50)),
  Schedule.spaced(Duration.seconds(5)),
])

/**
 * How long a finished attempt keeps trying to say so. The work is done, and an attempt that is
 * never heard from is run again, so this outlasts a deploy or a short outage of the host.
 */
const REPORT_FOR = Duration.minutes(10)

/** How long an attempt waits to be given its secrets: it has sent no heartbeat yet. */
const SECRETS_FOR = Duration.seconds(30)

const persist = <A>(
  effect: Effect.Effect<A, CallbackError>,
  duration: Duration.Duration,
): Effect.Effect<A, CallbackError> =>
  effect.pipe(
    Effect.retry({
      schedule: Schedule.max([callbackBackoff, Schedule.during(duration)]),
      while: (error) => error.transient,
    }),
  )

/**
 * Run one delivery. The message is acked as soon as Looms accepts `started`, and Looms owns every
 * retry after that through heartbeat and start-to-close timeouts. A duplicate or stale delivery is
 * acked without running. A message that cannot be started yet is retried by the queue, and one that
 * never starts ends in the dead-letter queue, where the schedule-to-start timeout recovers it.
 */
export function processQueueMessage(
  message: QueueMessageLike,
  options: QueueConsumerOptions,
): Effect.Effect<void> {
  const task = readQueueEffectMessage(message)
  const handler = task && options.handlers[task.type]

  const redeliver = Effect.sync(() =>
    message.retry({ delaySeconds: redeliveryDelay(message.attempts) }),
  )

  if (!task || !handler) {
    return redeliver
  }

  const attempt: WorkerCallback = { effectId: task.effectId, attempt: task.attempt }

  return callback(() =>
    options.callbacks.workerCallback(task.runId, {
      ...attempt,
      kind: 'started',
      withSecrets: true,
    }),
  ).pipe(
    Effect.matchEffect({
      onFailure: () => redeliver,
      onSuccess: (started) =>
        Effect.sync(() => message.ack()).pipe(
          Effect.andThen(
            started.status === 'accepted'
              ? runAttempt(task, attempt, handler, started, options)
              : Effect.void,
          ),
        ),
    }),
  )
}

/** A push consumer: call it from the Worker's `queue(batch)` handler. */
export function queueConsumer(
  options: QueueConsumerOptions,
): (batch: QueueBatchLike) => Promise<void> {
  return (batch) =>
    Effect.runPromise(
      Effect.forEach(batch.messages, (message) => processQueueMessage(message, options), {
        concurrency: 'unbounded',
        discard: true,
      }),
    )
}

function runAttempt(
  task: QueueEffectMessage,
  attempt: WorkerCallback,
  handler: QueueTaskHandler,
  started: WorkerCallbackResult,
  options: QueueConsumerOptions,
): Effect.Effect<void> {
  const controller = new AbortController()

  if (started.cancelRequested) {
    controller.abort()
  }

  const report = (input: WorkerCallbackInput): Effect.Effect<void> =>
    persist(
      callback(() => options.callbacks.workerCallback(task.runId, input)),
      REPORT_FOR,
    ).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.logWarning(
          `[@looms/cloudflare] lost terminal worker callback for ${task.runId} ${attempt.effectId} attempt ${attempt.attempt}: ${error.message}`,
        ),
      ),
    )

  const emitted: EventInput[] = []

  // The answer to `started` carries them. A host that could not read them then is asked again.
  const askForSecrets =
    started.secrets === undefined
      ? persist(
          callback(() => options.callbacks.workerSecrets(task.runId, attempt)),
          SECRETS_FOR,
        )
      : Effect.succeed(started.secrets)

  const loadSecrets = () =>
    askForSecrets.pipe(
      Effect.flatMap((result) => {
        if (result.status === 'accepted') {
          return Effect.succeed(result.secrets)
        }

        // The host could not produce the secrets this time. The attempt fails under its retry
        // policy, so a later attempt can ask again.
        if (result.status === 'unavailable') {
          return Effect.fail(
            new QueueTaskError({ message: 'secrets are unavailable for this attempt' }),
          )
        }

        controller.abort()

        return Effect.fail(
          new QueueTaskError({
            message: `the attempt is ${result.status}`,
            nonRetryable: true,
          }),
        )
      }),
      Effect.catchTag('CallbackError', (error) =>
        Effect.fail(new QueueTaskError({ message: error.message, nonRetryable: !error.transient })),
      ),
    )

  return taskInput(task, options.blobs).pipe(
    Effect.flatMap((input) =>
      loadSecrets().pipe(
        Effect.flatMap((secrets) => {
          const effect = effectAttempt({
            runId: task.runId,
            effectId: task.effectId,
            attempt: task.attempt,
            type: task.type,
            tag: task.tag,
            trace: task.trace,
            spanId: task.spanId,
          })

          const ctx: WorkerEffectContext = {
            placement: 'worker',
            effectId: task.effectId,
            runId: task.runId,
            threadId: task.threadId,
            causingEventId: task.causingEventId,
            signal: controller.signal,
            attributes: task.attributes ?? {},
            secrets,
            trace: effect.span?.context ?? null,
            attempt: effect,
            ids: resolveIds(options.ids),
            heartbeat: (details) =>
              Effect.runPromise(
                callback(() =>
                  options.callbacks.workerCallback(
                    task.runId,
                    details === undefined
                      ? { ...attempt, kind: 'heartbeat' }
                      : { ...attempt, kind: 'heartbeat', details },
                  ),
                ).pipe(
                  Effect.map((result) => {
                    if (result.status !== 'accepted' || result.cancelRequested) {
                      controller.abort()
                    }
                  }),
                ),
              ),
            emit: (event) => {
              emitted.push(event)
              return Promise.resolve()
            },
          }

          return Effect.tryPromise({
            try: () => Promise.resolve(handler({ ...taskFields(task), input }, ctx)),
            catch: (cause) =>
              cause instanceof QueueTaskError
                ? cause
                : new QueueTaskError({
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
          })
        }),
      ),
    ),
    Effect.matchEffect({
      onSuccess: (events) =>
        report({ ...attempt, kind: 'complete', events: [...emitted, ...events] }),
      onFailure: (error) =>
        report(
          controller.signal.aborted
            ? { ...attempt, kind: 'cancelled' }
            : {
                ...attempt,
                kind: 'fail',
                error: error.message,
                nonRetryable: error.nonRetryable,
                retryAfterMs: error.retryAfterMs,
              },
        ),
    }),
  )
}

function taskFields(task: QueueEffectMessage): Omit<QueueTask, 'input'> {
  const { v: _v, input: _input, inputRef: _inputRef, ...fields } = task

  return fields
}

function taskInput(
  task: QueueEffectMessage,
  blobs: BlobStore | undefined,
): Effect.Effect<JsonValue, QueueTaskError> {
  if (!task.inputRef) {
    return Effect.succeed(task.input ?? null)
  }

  if (!blobs) {
    return Effect.fail(
      new QueueTaskError({ message: 'the input was offloaded and the consumer has no blob store' }),
    )
  }

  return resolveJson(task.inputRef, blobs).pipe(
    Effect.mapError(
      (error) => new QueueTaskError({ message: `could not read the input: ${error.message}` }),
    ),
  )
}

function callback<A>(call: () => Promise<A>): Effect.Effect<A, CallbackError> {
  return Effect.tryPromise({
    try: call,
    catch: (cause) =>
      new CallbackError({
        message: cause instanceof Error ? cause.message : String(cause),
        transient: isTransient(cause),
      }),
  })
}

/** A host that answered 4xx says the same next time, unless it said to ask later. */
function isTransient(cause: unknown): boolean {
  const status =
    Predicate.hasProperty(cause, 'status') && Predicate.isNumber(cause.status) ? cause.status : 500

  return status >= 500 || status === 408 || status === 429
}

/** Seconds before the queue redelivers a message that could not start: 1, 2, 4, ... up to 60. */
function redeliveryDelay(attempts: number): number {
  return Math.min(60, 2 ** Math.max(0, attempts - 1))
}
