import { describe, expect, test } from 'bun:test'

import { Effect, Predicate, Schema } from 'effect'

import { createLoomsClient } from '@looms/client'
import {
  attemptSpanId,
  complete,
  defineEffect,
  defineRuntimeModule,
  defineThread,
  invoke,
  memoryBlobStore,
  utf8JsonBytes,
  type BlobStore,
  type JsonValue,
  type RetryPolicy,
  type WorkerEffectContext,
} from '@looms/core'
import { bearerAuth, createLooms, type Looms, type SecretProvider } from '@looms/runtime'

import { createMemoryQueue, type MemoryQueue } from './memory-queue'
import {
  queueConsumer,
  QueueTaskError,
  workerHandlers,
  type QueueTaskHandler,
} from './queue-consumer'
import type { QueueEffectMessage } from './queue-message'
import { cloudflareQueuePullSource, createQueuePullConsumer } from './queue-pull'
import { cloudflareQueueWorker, type QueueProducer } from './queue-worker'

const WORKER_TOKEN = 'worker-token'
const RUN_TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
const SECRET = 'sk_live_never_logged'
const definition = { kind: 'sandbox', name: 'sandbox', version: 'v1' }

const FAST: RetryPolicy = {
  maxAttempts: 3,
  backoffMs: 5,
  scheduleToStartTimeoutMs: 60_000,
  startToCloseTimeoutMs: 60_000,
}

interface SandboxState {
  readonly input: JsonValue
  readonly output: JsonValue | null
}

function sandboxModule(retry: RetryPolicy) {
  const exec = defineEffect({ type: 'sandbox.exec', placement: 'worker', retry })

  const module = defineRuntimeModule({
    namespace: 'sandbox',
    protocolVersion: '1.0.0',
    effects: { exec },
    threads: {
      sandbox: defineThread({
        kind: 'sandbox',
        initialState: (ctx): SandboxState => ({ input: ctx.input ?? null, output: null }),
        step: (state, event) =>
          event.type === 'sandbox.done' ? { ...state, output: event.payload ?? true } : state,
        effects: (state) =>
          state.output === null ? [invoke(exec, state.input, 'exec')] : [complete(state.output)],
      }),
    },
    definitions: [definition],
  })

  return { exec, module }
}

interface Harness {
  readonly looms: Looms
  readonly queue: MemoryQueue
  readonly sent: QueueEffectMessage[]
  readonly callbacks: ReturnType<typeof createLoomsClient>
}

function harness(
  options: {
    retry?: RetryPolicy
    producer?: (queue: MemoryQueue, sent: QueueEffectMessage[]) => QueueProducer
    blobs?: BlobStore
    maxRetries?: number
    secretProvider?: SecretProvider
    sendTimeoutMs?: number
  } = {},
): Harness {
  const queue = createMemoryQueue({ maxRetries: options.maxRetries })
  const sent: QueueEffectMessage[] = []

  const producer: QueueProducer = options.producer?.(queue, sent) ?? {
    send: (message, sendOptions) => {
      sent.push(message)

      return queue.send(message, sendOptions)
    },
  }

  const { exec, module } = sandboxModule(options.retry ?? FAST)

  const looms = createLooms({
    modules: [module],
    worker: cloudflareQueueWorker({
      routes: [{ effects: [exec], queue: producer }],
      blobs: options.blobs,
      sendTimeoutMs: options.sendTimeoutMs,
    }),
    authorize: bearerAuth({ worker: WORKER_TOKEN }),
    secretProvider: options.secretProvider,
  })

  const callbacks = createLoomsClient({
    baseUrl: 'http://looms.test',
    workerCallbackToken: WORKER_TOKEN,
    fetch: async (input, init) =>
      (await looms.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
  })

  return { looms, queue, sent, callbacks }
}

const done: QueueTaskHandler = (task) => [{ type: 'sandbox.done', payload: { ran: task.attempt } }]

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs

  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time')
    }

    await Bun.sleep(5)
  }
}

async function status(looms: Looms, runId: string) {
  return (await looms.getRun(runId)).status
}

async function eventTypes(looms: Looms, runId: string) {
  return (await looms.getEvents(runId)).map((event) => event.type)
}

describe('Cloudflare Queues effect transport', () => {
  test('a queue worker gets its attempt from the secret provider, and a provider failure retries', async () => {
    let askedForFirstAttempt = 0

    const { looms, queue, sent, callbacks } = harness({
      secretProvider: {
        forAttempt: ({ held, attempt }) => {
          // The host asks once when it dispatches and the worker asks again once it has started.
          // Fail the worker's ask for the first attempt.
          if (attempt.attempt === 1) {
            askedForFirstAttempt += 1

            if (askedForFirstAttempt > 1) {
              throw new Error('the provider is down')
            }
          }

          return { secrets: { token: `attempt-${attempt.attempt}-of-${held.token?.length ?? 0}` } }
        },
      },
    })

    const received: string[] = []
    const started = await looms.start(definition, { cmd: 'ls' }, { secrets: { token: SECRET } })

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: {
        'sandbox.exec': async (task, ctx) => {
          received.push(ctx.secrets.token ?? '')

          return done(task, ctx)
        },
      },
    })

    await waitFor(async () => (await status(looms, started.runId)) === 'completed')
    await consumer.stop()

    expect(received).toEqual([`attempt-2-of-${SECRET.length}`])
    expect(JSON.stringify(sent)).not.toContain(SECRET)

    const log = JSON.stringify(await looms.getEvents(started.runId))
    expect(log).toContain('secrets are unavailable for this attempt')
    expect(log).not.toContain('the provider is down')
    expect(log).not.toContain(SECRET)
    await looms.stop()
  })

  test('runs an attempt over the queue and reads secrets only through the callback', async () => {
    const { looms, queue, sent, callbacks } = harness()
    let secret: string | undefined

    const started = await looms.start(
      definition,
      { cmd: 'ls' },
      {
        secrets: { token: SECRET },
        trace: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
      },
    )

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: {
        'sandbox.exec': async (task, ctx) => {
          secret = ctx.secrets.token

          return done(task, ctx)
        },
      },
    })

    await waitFor(async () => (await status(looms, started.runId)) === 'completed')
    await consumer.stop()

    expect(secret).toBe(SECRET)
    expect(JSON.stringify(sent)).not.toContain(SECRET)
    expect(sent[0]?.input).toEqual({ cmd: 'ls' })
    expect(sent[0]?.trace?.traceparent).toContain('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(sent[0]?.deadlines?.scheduleToStartAt).toBeGreaterThan(0)
    expect(queue.size()).toBe(0)
    await looms.stop()
  })

  test('each attempt carries the run trace and a span of its own to the consumer', async () => {
    const { looms, queue, sent, callbacks } = harness()
    const contexts: WorkerEffectContext[] = []

    const started = await looms.start(
      definition,
      { cmd: 'ls' },
      { trace: { traceparent: RUN_TRACEPARENT, tracestate: 'congo=t61rcWkgMzE' } },
    )

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: {
        'sandbox.exec': (task, ctx) => {
          contexts.push(ctx)

          if (task.attempt === 1) {
            throw new Error('first attempt fails')
          }

          return done(task, ctx)
        },
      },
    })

    await waitFor(async () => (await status(looms, started.runId)) === 'completed')
    await consumer.stop()

    expect(sent.map((message) => message.attempt)).toEqual([1, 2])

    for (const [index, message] of sent.entries()) {
      const ctx = contexts[index]
      const span = ctx?.attempt.span

      expect(message.trace).toEqual({
        traceparent: RUN_TRACEPARENT,
        tracestate: 'congo=t61rcWkgMzE',
      })

      expect(message.tag).toBe('exec')
      expect(message.spanId).toBe(span?.spanId)
      expect(message.sentAt).toBeGreaterThan(0)
      expect(span?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
      expect(span?.parentSpanId).toBe('00f067aa0ba902b7')
      expect(span?.sampled).toBe(true)

      expect(ctx?.trace).toEqual({
        traceparent: `00-4bf92f3577b34da6a3ce929d0e0e4736-${span?.spanId}-01`,
        tracestate: 'congo=t61rcWkgMzE',
      })

      expect(ctx?.attempt).toMatchObject({
        runId: started.runId,
        effectId: message.effectId,
        attempt: index + 1,
        type: 'sandbox.exec',
        tag: 'exec',
      })
    }

    expect(sent[0]?.spanId).not.toBe(sent[1]?.spanId)
    await looms.stop()
  })

  test('a run without a trace context runs its attempts with none', async () => {
    const { looms, queue, sent, callbacks } = harness()
    let seen: WorkerEffectContext | undefined

    const started = await looms.start(definition, { cmd: 'ls' })

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: {
        'sandbox.exec': (task, ctx) => {
          seen = ctx

          return done(task, ctx)
        },
      },
    })

    await waitFor(async () => (await status(looms, started.runId)) === 'completed')
    await consumer.stop()

    expect(sent[0]?.trace).toBeUndefined()
    expect(sent[0]?.spanId).toBeUndefined()
    expect(seen?.trace).toBeNull()
    expect(seen?.attempt).toMatchObject({ attempt: 1, type: 'sandbox.exec', span: null })
    await looms.stop()
  })

  test('a consumer ignores a span id that is not one and derives the attempt span', async () => {
    const { looms, queue, sent, callbacks } = harness({
      producer: (memory, recorded) => ({
        send: (message, options) => {
          recorded.push(message)

          return memory.send({ ...message, spanId: 'not-a-span' }, options)
        },
      }),
    })

    let seen: WorkerEffectContext | undefined

    const started = await looms.start(
      definition,
      { cmd: 'ls' },
      { trace: { traceparent: RUN_TRACEPARENT } },
    )

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: {
        'sandbox.exec': (task, ctx) => {
          seen = ctx

          return done(task, ctx)
        },
      },
    })

    await waitFor(async () => (await status(looms, started.runId)) === 'completed')
    await consumer.stop()

    const derived = attemptSpanId('4bf92f3577b34da6a3ce929d0e0e4736', {
      runId: started.runId,
      effectId: sent[0]?.effectId ?? '',
      attempt: 1,
    })

    expect(seen?.attempt.span?.spanId).toBe(derived)
    expect(sent[0]?.spanId).toBe(derived)
    await looms.stop()
  })

  test('a duplicate delivery runs the handler once', async () => {
    let runs = 0

    const { looms, queue, callbacks } = harness({
      producer: (memory) => ({
        send: async (message, sendOptions) => {
          await memory.send(message, sendOptions)
          await memory.send(message, sendOptions)
        },
      }),
    })

    const started = await looms.start(definition, null)

    await queueConsumer({
      callbacks,
      handlers: {
        'sandbox.exec': (task, ctx) => {
          runs += 1

          return done(task, ctx)
        },
      },
    })(await Effect.runPromise(queue.batch()))

    expect(runs).toBe(1)
    expect(queue.size()).toBe(0)
    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  })

  test('a consumer that dies before started leaves the message for redelivery', async () => {
    const { looms, queue, callbacks } = harness()
    const started = await looms.start(definition, null)

    await Effect.runPromise(queue.pull(10, 20))

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: { 'sandbox.exec': done },
      visibilityTimeoutMs: 20,
    })

    await waitFor(async () => (await status(looms, started.runId)) === 'completed')
    await consumer.stop()

    expect(queue.size()).toBe(0)
    await looms.stop()
  })

  test('an attempt that dies after started is retried by Looms, and its stale message is dropped', async () => {
    const { looms, queue, sent, callbacks } = harness({
      retry: { ...FAST, heartbeatTimeoutMs: 40 },
    })

    const ran: number[] = []

    const consume = queueConsumer({
      callbacks,
      handlers: {
        'sandbox.exec': (task, ctx) => {
          ran.push(task.attempt)

          return task.attempt === 1 ? new Promise(() => undefined) : done(task, ctx)
        },
      },
    })

    const started = await looms.start(definition, null)

    void consume(await Effect.runPromise(queue.batch()))

    await waitFor(() => sent.length === 2)
    await consume(await Effect.runPromise(queue.batch()))

    expect(await status(looms, started.runId)).toBe('completed')

    const first = sent[0]

    if (!first) {
      throw new Error('missing first attempt')
    }

    await queue.send(first)
    await consume(await Effect.runPromise(queue.batch()))

    expect(ran).toEqual([1, 2])
    expect(queue.size()).toBe(0)
    await looms.stop()
  })

  test('cancelling the run aborts the running attempt through its heartbeat', async () => {
    const { looms, queue, callbacks } = harness()
    let aborted = false

    const started = await looms.start(definition, null)

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: {
        'sandbox.exec': async (_task, ctx) => {
          while (!ctx.signal.aborted) {
            await ctx.heartbeat({ at: Date.now() })
            await Bun.sleep(5)
          }

          aborted = true

          throw new Error('stopped')
        },
      },
    })

    await waitFor(async () =>
      (await eventTypes(looms, started.runId)).includes('runtime.effect.heartbeat'),
    )

    await looms.cancel(started.runId)
    await waitFor(() => aborted)
    await consumer.stop()

    expect(await eventTypes(looms, started.runId)).toContain('runtime.effect.cancelled')
    expect(await status(looms, started.runId)).toBe('cancelled')
    await looms.stop()
  })

  test('a send the queue rejects is sent again as the same attempt', async () => {
    let rejected = 0

    const { looms, queue, sent } = harness({
      producer: (memory, attempts) => ({
        send: (message, sendOptions) => {
          attempts.push(message)

          if (rejected === 0) {
            rejected += 1

            return Promise.reject(new Error('429 Too Many Requests'))
          }

          return memory.send(message, sendOptions)
        },
      }),
    })

    const started = await looms.start(definition, null)

    await waitFor(() => queue.size() === 1)

    const types = await eventTypes(looms, started.runId)

    expect(types).toContain('runtime.effect.dispatch.deferred')
    expect(types).not.toContain('runtime.effect.retry.scheduled')
    expect(sent.map((message) => message.attempt)).toEqual([1, 1])
    await looms.stop()
  })

  test('a send the queue never answers is sent again as the same attempt', async () => {
    const { looms, queue, sent, callbacks } = harness({
      sendTimeoutMs: 50,
      producer: (memory, attempts) => ({
        send: (message, sendOptions) => {
          attempts.push(message)

          return attempts.length === 1
            ? Promise.withResolvers<void>().promise
            : memory.send(message, sendOptions)
        },
      }),
    })

    const started = await looms.start(definition, null)

    await waitFor(() => queue.size() === 1)

    await queueConsumer({ callbacks, handlers: { 'sandbox.exec': done } })(
      await Effect.runPromise(queue.batch()),
    )

    const types = await eventTypes(looms, started.runId)

    expect(types).toContain('runtime.effect.dispatch.deferred')
    expect(types).not.toContain('runtime.effect.retry.scheduled')
    expect(sent.map((message) => message.attempt)).toEqual([1, 1])
    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  })

  test('a send that arrived but was never answered runs the handler once', async () => {
    let runs = 0

    const { looms, queue, sent, callbacks } = harness({
      sendTimeoutMs: 50,
      producer: (memory, attempts) => ({
        send: async (message, sendOptions) => {
          attempts.push(message)
          await memory.send(message, sendOptions)

          if (attempts.length === 1) {
            await Promise.withResolvers<void>().promise
          }
        },
      }),
    })

    const started = await looms.start(definition, null)

    await waitFor(() => queue.size() === 2)

    await queueConsumer({
      callbacks,
      handlers: {
        'sandbox.exec': (task, ctx) => {
          runs += 1

          return done(task, ctx)
        },
      },
    })(await Effect.runPromise(queue.batch()))

    expect(sent).toHaveLength(2)
    expect(runs).toBe(1)
    expect(queue.size()).toBe(0)
    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  })

  test('an input over the message limit travels as a blob reference', async () => {
    const blobs = memoryBlobStore()
    const { looms, queue, sent, callbacks } = harness({ blobs })
    const input = { file: 'x'.repeat(150_000) }
    let length = 0

    const started = await looms.start(definition, input)

    await queueConsumer({
      callbacks,
      blobs,
      handlers: {
        'sandbox.exec': (task, ctx) => {
          length = JSON.stringify(task.input).length

          return done(task, ctx)
        },
      },
    })(await Effect.runPromise(queue.batch()))

    expect(sent[0]?.input).toBeUndefined()
    expect(sent[0]?.inputRef?.bytes).toBe(utf8JsonBytes(input))
    expect(utf8JsonBytes(sent[0] ?? null)).toBeLessThan(128 * 1024)
    expect(length).toBe(JSON.stringify(input).length)
    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  })

  test('a dead-lettered message is recovered by the schedule-to-start timeout', async () => {
    const { looms, queue, sent, callbacks } = harness({
      retry: { ...FAST, scheduleToStartTimeoutMs: 60 },
      maxRetries: 0,
    })

    const started = await looms.start(definition, null)

    await Effect.runPromise(queue.pull(10, 1))
    await Bun.sleep(5)
    await Effect.runPromise(queue.pull(10, 1))

    expect(queue.deadLetters()).toHaveLength(1)

    await waitFor(() => sent.length === 2)

    await queueConsumer({ callbacks, handlers: { 'sandbox.exec': done } })(
      await Effect.runPromise(queue.batch()),
    )

    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  })

  test('a non-retryable handler error fails the effect without another attempt', async () => {
    const { looms, queue, sent, callbacks } = harness()
    const started = await looms.start(definition, null)

    await queueConsumer({
      callbacks,
      handlers: {
        'sandbox.exec': () => {
          throw new QueueTaskError({ message: 'bad input', nonRetryable: true })
        },
      },
    })(await Effect.runPromise(queue.batch()))

    expect(await status(looms, started.runId)).toBe('failed')
    expect(sent).toHaveLength(1)
    await looms.stop()
  })

  test('a finished attempt keeps reporting through an outage of the host, and runs once', async () => {
    const { looms, queue, callbacks } = harness()
    const started = await looms.start(definition, null)
    let ran = 0
    let refused = 0

    await queueConsumer({
      callbacks: {
        workerSecrets: (runId, attempt) => callbacks.workerSecrets(runId, attempt),
        workerCallback: (runId, input) => {
          // More tries than the five that were made in half a second.
          if (input.kind === 'complete' && refused < 6) {
            refused += 1

            return Promise.reject(new Error('fetch failed'))
          }

          return callbacks.workerCallback(runId, input)
        },
      },
      handlers: {
        'sandbox.exec': (task, ctx) => {
          ran += 1

          return done(task, ctx)
        },
      },
    })(await Effect.runPromise(queue.batch()))

    expect(refused).toBe(6)
    expect(ran).toBe(1)
    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  }, 15_000)

  test('a report the host refuses is not sent again', async () => {
    const { looms, queue, callbacks } = harness()
    await looms.start(definition, null)
    let reports = 0

    await queueConsumer({
      callbacks: {
        workerSecrets: (runId, attempt) => callbacks.workerSecrets(runId, attempt),
        workerCallback: (runId, input) => {
          if (input.kind !== 'complete') {
            return callbacks.workerCallback(runId, input)
          }

          reports += 1

          return Promise.reject(Object.assign(new Error('not an event'), { status: 400 }))
        },
      },
      handlers: { 'sandbox.exec': done },
    })(await Effect.runPromise(queue.batch()))

    expect(reports).toBe(1)
    await looms.stop()
  })

  test('an attempt waits for its secrets while the host cannot be reached', async () => {
    const { looms, queue, callbacks } = harness()
    const started = await looms.start(definition, null)
    let asked = 0

    await queueConsumer({
      callbacks: {
        // A host that could not read the secrets with the start answers without them.
        workerCallback: async (runId, input) => {
          const { secrets: _secrets, ...result } = await callbacks.workerCallback(runId, input)

          return result
        },
        workerSecrets: (runId, attempt) => {
          asked += 1

          return asked < 3
            ? Promise.reject(new Error('fetch failed'))
            : callbacks.workerSecrets(runId, attempt)
        },
      },
      handlers: { 'sandbox.exec': done },
    })(await Effect.runPromise(queue.batch()))

    expect(asked).toBe(3)
    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  })

  test('an attempt is given its secrets with its start, in one call before the handler', async () => {
    const { looms, queue, callbacks } = harness()
    const started = await looms.start(definition, null, { secrets: { token: SECRET } })
    const calls: string[] = []
    let given: string | undefined

    await queueConsumer({
      callbacks: {
        workerCallback: (runId, input) => {
          calls.push(input.kind)

          return callbacks.workerCallback(runId, input)
        },
        workerSecrets: (runId, attempt) => {
          calls.push('secrets')

          return callbacks.workerSecrets(runId, attempt)
        },
      },
      handlers: {
        'sandbox.exec': (task, ctx) => {
          calls.push('handler')
          given = ctx.secrets.token

          return done(task, ctx)
        },
      },
    })(await Effect.runPromise(queue.batch()))

    expect(calls).toEqual(['started', 'handler', 'complete'])
    expect(given).toBe(SECRET)
    expect(await status(looms, started.runId)).toBe('completed')
    await looms.stop()
  })

  test('one tenant cannot hold every slot of a shared queue', async () => {
    const { looms, queue, callbacks } = harness()
    const gate = Promise.withResolvers<void>()
    const running: string[] = []

    const begin = (tenant: string) => looms.start(definition, null, { attributes: { tenant } })

    const busy = [
      await begin('busy'),
      await begin('busy'),
      await begin('busy'),
      await begin('busy'),
    ]

    const quiet = await begin('quiet')

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      concurrency: 3,
      share: { key: (task) => task.attributes?.tenant, max: 2 },
      handlers: {
        'sandbox.exec': async (task, ctx) => {
          running.push(task.attributes?.tenant ?? '')

          if (task.attributes?.tenant === 'busy') {
            await gate.promise
          }

          return done(task, ctx)
        },
      },
    })

    // The quiet tenant's was sent last, and runs while the busy one has work running and waiting.
    await waitFor(async () => (await status(looms, quiet.runId)) === 'completed')

    expect(running.toSorted()).toEqual(['busy', 'busy', 'quiet'])

    gate.resolve()

    // What was put back is taken again once the tenant has a place.
    await waitFor(
      async () =>
        (await Promise.all(busy.map((run) => status(looms, run.runId)))).every(
          (each) => each === 'completed',
        ),
      8_000,
    )

    await consumer.stop()
    expect(queue.deadLetters()).toHaveLength(0)
    await looms.stop()
  }, 15_000)

  test('stop lets running attempts finish, sends their acks, and pulls nothing more', async () => {
    const { looms, queue, callbacks } = harness()
    const gate = Promise.withResolvers<void>()

    const first = await looms.start(definition, null)

    const consumer = createQueuePullConsumer({
      source: queue,
      callbacks,
      handlers: { 'sandbox.exec': async (task, ctx) => gate.promise.then(() => done(task, ctx)) },
    })

    await waitFor(() => consumer.inFlight() === 1)

    const stopped = consumer.stop()

    gate.resolve()
    await stopped

    expect(await status(looms, first.runId)).toBe('completed')
    expect(queue.size()).toBe(0)

    await looms.start(definition, null)
    await Bun.sleep(20)

    expect(queue.size()).toBe(1)
    await looms.stop()
  })
})

describe('workerHandlers', () => {
  test('validates input with the effect schema and shares EffectContext fields', async () => {
    const exec = defineEffect({
      type: 'sandbox.exec',
      placement: 'worker',
      input: Schema.Struct({ cmd: Schema.String }),
      retry: FAST,
    })

    const handlers = workerHandlers([
      [
        exec,
        (input, ctx) => [
          {
            type: 'sandbox.done',
            payload: {
              cmd: input.cmd,
              effectId: ctx.effectId,
              tenant: ctx.attributes.tenant ?? '',
              hasSecret: ctx.secrets.token === SECRET,
            },
          },
        ],
      ],
    ])

    const { looms, queue, callbacks } = harness()

    const started = await looms.start(
      definition,
      { cmd: 'echo' },
      {
        attributes: { tenant: 'acme' },
        secrets: { token: SECRET },
      },
    )

    await queueConsumer({ callbacks, handlers })(await Effect.runPromise(queue.batch()))

    await waitFor(async () => (await status(looms, started.runId)) === 'completed')

    const events = await looms.getEvents(started.runId)
    const finished = events.find((event) => event.type === 'sandbox.done')

    expect(finished?.payload).toMatchObject({
      cmd: 'echo',
      tenant: 'acme',
      hasSecret: true,
    })

    expect(sentHasEffectId(finished?.payload)).toBe(true)

    await looms.stop()
  })
})

function sentHasEffectId(payload: JsonValue | undefined): boolean {
  if (payload === null || !Predicate.isReadonlyObject(payload) || Array.isArray(payload)) {
    return false
  }

  const effectId = payload.effectId

  return Predicate.isString(effectId) && effectId.length > 0
}

describe('cloudflareQueuePullSource', () => {
  test('pulls and acks through the Cloudflare Queues HTTP API', async () => {
    const requests: Array<{ url: string; auth: string | null; body: string }> = []

    const source = cloudflareQueuePullSource({
      accountId: 'acct',
      queueId: 'q1',
      token: 'cf-token',
      fetch: async (input, init) => {
        const request = new Request(input, init)

        requests.push({
          url: request.url,
          auth: request.headers.get('authorization'),
          body: await request.text(),
        })

        return request.url.endsWith('/pull')
          ? Response.json({
              result: {
                message_backlog_count: 7,
                messages: [{ lease_id: 'l1', attempts: 2, body: '{"v":1}' }],
              },
            })
          : Response.json({ success: true })
      },
    })

    const pulled = await Effect.runPromise(source.pull(10, 30_000))

    await Effect.runPromise(source.settle(['l1'], [{ leaseId: 'l2', delaySeconds: 4 }]))

    expect(pulled).toEqual({
      backlog: 7,
      messages: [{ leaseId: 'l1', attempts: 2, body: { v: 1 } }],
    })

    expect(requests).toEqual([
      {
        url: 'https://api.cloudflare.com/client/v4/accounts/acct/queues/q1/messages/pull',
        auth: 'Bearer cf-token',
        body: '{"batch_size":10,"visibility_timeout_ms":30000}',
      },
      {
        url: 'https://api.cloudflare.com/client/v4/accounts/acct/queues/q1/messages/ack',
        auth: 'Bearer cf-token',
        body: '{"acks":[{"lease_id":"l1"}],"retries":[{"lease_id":"l2","delay_seconds":4}]}',
      },
    ])
  })

  test('a rate-limited pull fails with its status', async () => {
    const source = cloudflareQueuePullSource({
      accountId: 'acct',
      queueId: 'q1',
      token: 'cf-token',
      fetch: async () => new Response(null, { status: 429 }),
    })

    const error = await Effect.runPromise(Effect.flip(source.pull(10, 30_000)))

    expect(error.status).toBe(429)
  })
})
