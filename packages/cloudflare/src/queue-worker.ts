import { Clock, Data, Effect, type Types } from 'effect'

import {
  claimJson,
  EffectDispatchRefused,
  utf8JsonBytes,
  type BlobStore,
  type WorkerEffectDefinition,
} from '@looms/core'
import type { EffectWorker, EffectWorkerTask } from '@looms/runtime'

import type { QueueEffectMessage } from './queue-message'

/** Leaves room under Cloudflare's 128 KB message limit. */
export const DEFAULT_MAX_QUEUE_MESSAGE_BYTES = 100_000

/**
 * A queue answers a send well within a second. This is longer than the ten seconds a producer
 * usually gives its own requests, so that one which says why it failed is heard first.
 */
export const DEFAULT_QUEUE_SEND_TIMEOUT_MS = 15_000

/** A Cloudflare Queue producer binding, or anything that sends the same way. */
export interface QueueProducer {
  send(message: QueueEffectMessage, options?: { readonly contentType?: 'json' }): Promise<void>
}

/**
 * Route worker-placed effect definitions to a queue. Passing a local-placed definition is a
 * type error — only {@link WorkerEffectDefinition} values are accepted.
 */
export interface QueueRoute {
  readonly effects: ReadonlyArray<WorkerEffectDefinition>
  readonly queue: QueueProducer
}

export interface CloudflareQueueWorkerOptions {
  /** The first route that lists an effect type gets its attempts. */
  readonly routes: ReadonlyArray<QueueRoute>
  /** Holds an input that would push a message past `maxMessageBytes`. Without it, that dispatch fails. */
  readonly blobs?: BlobStore
  readonly maxMessageBytes?: number
  /**
   * How long one send may go unanswered, in milliseconds, before it counts as failed and is made
   * again. Without a limit, a send that never answers holds up the whole run: a Durable Object
   * waits for it until the platform ends the alarm, after 15 minutes. Default 15000.
   */
  readonly sendTimeoutMs?: number
}

export class QueueDispatchError extends Data.TaggedError('QueueDispatchError')<{
  readonly message: string
}> {}

/**
 * An {@link EffectWorker} that sends each attempt to a Cloudflare Queue. A send the queue rejects
 * (a 429, for one) or leaves unanswered is sent again later as the same attempt; a producer that
 * knows a message can never be taken rejects with `EffectDispatchRefused`. An unanswered send may
 * still have arrived, and the consumer drops the second copy. A message the queue accepts and later
 * dead-letters is recovered by the effect's schedule-to-start timeout, which every routed effect
 * must set. Cancellation reaches a running attempt through its callback responses, since a
 * queued message cannot be recalled.
 */
export function cloudflareQueueWorker(options: CloudflareQueueWorkerOptions): EffectWorker {
  const routeFor = (type: string) =>
    options.routes.find((route) => route.effects.some((effect) => effect.type === type))

  return {
    dispatchSemantics: 'acknowledged',
    handles: (type) => routeFor(type) !== undefined,
    dispatch: (task) => Effect.runPromise(sendTask(task, routeFor(task.type), options)),
  }
}

function sendTask(
  task: EffectWorkerTask,
  route: QueueRoute | undefined,
  options: CloudflareQueueWorkerOptions,
): Effect.Effect<void, QueueDispatchError | EffectDispatchRefused> {
  if (!route) {
    return Effect.fail(
      new EffectDispatchRefused({ message: `no queue route handles "${task.type}"` }),
    )
  }

  const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_QUEUE_SEND_TIMEOUT_MS

  return queueMessage(task, options).pipe(
    Effect.flatMap((message) =>
      Effect.tryPromise({
        try: () => route.queue.send(message, { contentType: 'json' }),
        catch: (cause) =>
          cause instanceof EffectDispatchRefused
            ? cause
            : new QueueDispatchError({
                message: `queue send failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: sendTimeoutMs,
          orElse: () =>
            Effect.fail(
              new QueueDispatchError({
                message: `queue send failed: no answer within ${sendTimeoutMs} ms`,
              }),
            ),
        }),
      ),
    ),
  )
}

function queueMessage(
  task: EffectWorkerTask,
  options: CloudflareQueueWorkerOptions,
): Effect.Effect<QueueEffectMessage, QueueDispatchError | EffectDispatchRefused> {
  return Effect.flatMap(Clock.currentTimeMillis, (sentAt) => sizedMessage(task, options, sentAt))
}

function sizedMessage(
  task: EffectWorkerTask,
  options: CloudflareQueueWorkerOptions,
  sentAt: number,
): Effect.Effect<QueueEffectMessage, QueueDispatchError | EffectDispatchRefused> {
  const message: Types.Mutable<QueueEffectMessage> = {
    v: 1,
    runId: task.runId,
    effectId: task.effectId,
    attempt: task.attempt,
    type: task.type,
    threadId: task.threadId,
    causingEventId: task.causingEventId,
    sentAt,
  }

  if (task.attributes !== undefined) {
    message.attributes = task.attributes
  }

  if (task.details !== undefined) {
    message.details = task.details
  }

  if (task.tag !== undefined) {
    message.tag = task.tag
  }

  if (task.trace) {
    message.trace = task.trace

    if (task.spanId !== undefined) {
      message.spanId = task.spanId
    }
  }

  if (task.deadlines) {
    message.deadlines = task.deadlines
  }

  const inline: QueueEffectMessage = { ...message, input: task.input }
  const limit = options.maxMessageBytes ?? DEFAULT_MAX_QUEUE_MESSAGE_BYTES

  if (utf8JsonBytes(inline) <= limit) {
    return Effect.succeed(inline)
  }

  const { blobs } = options

  if (!blobs) {
    return Effect.fail(
      new EffectDispatchRefused({
        message: `the "${task.type}" message is over ${limit} bytes and no blob store is configured`,
      }),
    )
  }

  return claimJson(task.input, blobs).pipe(
    Effect.tap((ref) => blobs.retain(task.runId, [ref.sha256])),
    Effect.map((inputRef): QueueEffectMessage => ({ ...message, inputRef })),
    Effect.mapError(
      (error) => new QueueDispatchError({ message: `could not store the input: ${error.message}` }),
    ),
  )
}
