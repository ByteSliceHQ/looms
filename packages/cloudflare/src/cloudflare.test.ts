import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, mock, setSystemTime, test } from 'bun:test'

import { Effect, Schema } from 'effect'

import { createLocalActorHost } from '@looms/actor'
import {
  complete,
  createEvent,
  defineEffect,
  defineEventCatalog,
  DefinitionCatalogSchema,
  defineRuntimeModule,
  defineThread,
  emptyRunState,
  foldRun,
  invoke,
  makeMemoryEventStore,
  wait,
  type SecretContext,
  type SubscriptionAttachment,
} from '@looms/core'
import { secretSealer, type SecretProvider } from '@looms/runtime'
import { defineSchedule, ensureSchedule, every, once, schedule } from '@looms/schedule'
import { defineWorkflow, nodes, workflow } from '@looms/workflow'

// Mock cloudflare:workers for bun test runtime before importing durable-object
void mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    // SAFETY: test mock for cloudflare:workers DurableObject
    ctx: any
    // SAFETY: test mock for cloudflare:workers DurableObject
    env: any

    // SAFETY: test mock constructor for cloudflare:workers DurableObject
    constructor(ctx: any, env: any) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

const { LoomsDurableObject, durableObjectLauncher, durableObjectScheduleHost, readProjection } =
  await import('./durable-object')

const { durableObjectAlarms } = await import('./alarm-scheduler')

const { deleteTerminalRunStorage, ProjectorCoverageError, RunNotTerminalError } =
  await import('./delete-terminal-run-storage')

const { durableObjectEventStore } = await import('./event-store')
const { routeToDurableObject } = await import('./router')
import type { AlarmStorage, DurableObjectAlarms } from './alarm-scheduler'
import type { LoomsDurableObjectConfig } from './durable-object'

const decodeHealth = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Boolean }))

const decodeRunResponse = Schema.decodeUnknownSync(
  Schema.Struct({
    runId: Schema.String,
    state: Schema.Struct({ status: Schema.String }),
  }),
)

interface FakeAlarmStorage extends AlarmStorage {
  current(): number | null
  /** Every time passed to `setAlarm`, in order. */
  readonly sets: readonly number[]
}

function fakeAlarmStorage(initial: number | null): FakeAlarmStorage {
  let alarm = initial
  const sets: number[] = []

  return {
    current: () => alarm,
    sets,
    getAlarm: async () => alarm,
    setAlarm: async (at) => {
      alarm = at instanceof Date ? +at : at
      sets.push(alarm)
    },
    deleteAlarm: async () => {
      alarm = null
    },
  }
}

interface PlatformAlarmStorage extends AlarmStorage {
  /** When the platform will fire next, which is not always what `getAlarm` reports. */
  pending(): number | null
  /** Runs `handler` as the pending alarm. */
  fire(handler: () => Promise<void>): Promise<void>
}

/**
 * Alarm storage as the platform keeps it. While a handler runs, the time of its alarm stays stored
 * and `getAlarm` reads as empty until the handler sets one. A time gone by means now. Setting the
 * time already stored writes nothing, so a handler that sets its own alarm's time leaves
 * `getAlarm` reporting an alarm that never fires.
 */
function platformAlarmStorage(): PlatformAlarmStorage {
  let stored: number | null = null
  let pending: number | null = null
  let unsetByHandler = false

  const store = (at: number | null) => {
    unsetByHandler = false

    if (at !== stored) {
      stored = at
      pending = at
    }
  }

  return {
    pending: () => pending,
    fire: async (handler) => {
      pending = null
      unsetByHandler = true
      await handler()

      if (unsetByHandler) {
        store(null)
      }
    },
    getAlarm: async () => (unsetByHandler ? null : stored),
    setAlarm: async (at) => store(Math.max(+at, Date.now())),
    deleteAlarm: async () => store(null),
  }
}

describe('@looms/cloudflare', () => {
  test('durableObjectAlarms schedules and deletes the runtime alarm', async () => {
    const storage = fakeAlarmStorage(null)
    const { scheduler } = durableObjectAlarms(storage)

    await Effect.runPromise(scheduler.schedule('run_1', 1234567890))
    expect(storage.current()).toBe(1234567890)

    await Effect.runPromise(scheduler.cancel('run_1'))
    expect(storage.current()).toBeNull()
  })

  test('durableObjectAlarms preserves an earlier projector retry deadline', async () => {
    let projectorDeadline: number | null = 500
    const storage = fakeAlarmStorage(null)
    const { scheduler } = durableObjectAlarms(storage, () => Effect.sync(() => projectorDeadline))

    await Effect.runPromise(scheduler.schedule('run_1', 1_000))
    expect(storage.current()).toBe(500)

    await Effect.runPromise(scheduler.cancel('run_1'))
    expect(storage.current()).toBe(500)

    projectorDeadline = null
    await Effect.runPromise(scheduler.cancel('run_1'))
    expect(storage.current()).toBeNull()
  })

  test('durableObjectAlarms keeps the runtime deadline when a retry is requested', async () => {
    const storage = fakeAlarmStorage(null)
    const alarms = durableObjectAlarms(storage)

    await Effect.runPromise(alarms.scheduler.schedule('run_1', 1_000))

    await Promise.all([
      Effect.runPromise(alarms.scheduleAtEarliest(2_000)),
      Effect.runPromise(alarms.scheduleAtEarliest(500)),
    ])

    expect(storage.current()).toBe(500)

    await Effect.runPromise(alarms.scheduleAtEarliest(3_000))
    expect(storage.current()).toBe(1_000)
  })

  test('durableObjectAlarms keeps an existing earlier alarm until the runtime reports', async () => {
    const storage = fakeAlarmStorage(2_000)
    const alarms = durableObjectAlarms(storage)

    await Promise.all([
      Effect.runPromise(alarms.scheduleAtEarliest(500)),
      Effect.runPromise(alarms.scheduleAtEarliest(1_000)),
    ])

    expect(storage.current()).toBe(500)

    await Effect.runPromise(alarms.scheduleAtEarliest(3_000))
    expect(storage.current()).toBe(500)
  })

  test('durableObjectAlarms keeps an inherited earlier alarm when the runtime reports later', async () => {
    // An earlier instance left a wake owed at 500. Run state only knows a deadline at 10_000.
    const storage = fakeAlarmStorage(500)
    const alarms = durableObjectAlarms(storage)

    await Effect.runPromise(alarms.scheduler.schedule('run_1', 10_000))
    expect(storage.current()).toBe(500)

    await Effect.runPromise(alarms.scheduler.keepAlive?.('run_1', 9_000) ?? Effect.void)
    await Effect.runPromise(alarms.scheduler.keepAlive?.('run_1', null) ?? Effect.void)
    expect(storage.current()).toBe(500)

    await Effect.runPromise(alarms.scheduler.cancel('run_1'))
    expect(storage.current()).toBe(500)

    // The platform clears the alarm as it fires. The wake that follows settles what was owed.
    await storage.deleteAlarm()
    await Effect.runPromise(alarms.fired)
    await Effect.runPromise(alarms.scheduler.schedule('run_1', 10_000))
    expect(storage.current()).toBe(10_000)
  })

  test('durableObjectAlarms drops an inherited alarm the runtime deadline covers', async () => {
    const storage = fakeAlarmStorage(10_000)
    const alarms = durableObjectAlarms(storage)

    await Effect.runPromise(alarms.scheduler.schedule('run_1', 10_000))
    expect(storage.current()).toBe(10_000)

    // A wake parked later: the inherited alarm was the old runtime deadline, not a wake owed.
    await Effect.runPromise(alarms.scheduler.schedule('run_1', 20_000))
    expect(storage.current()).toBe(20_000)

    await Effect.runPromise(alarms.scheduler.cancel('run_1'))
    expect(storage.current()).toBeNull()
  })

  test('durableObjectAlarms sets an overdue alarm again when the deadline has not changed', async () => {
    // The storage still reports the alarm an earlier instance set, but the platform has lost it.
    const overdue = Date.now() - 12_000
    const storage = fakeAlarmStorage(overdue)
    const alarms = durableObjectAlarms(storage)

    await Effect.runPromise(alarms.scheduleAtEarliest(Date.now()))
    expect(storage.sets).toEqual([overdue])

    // The alarm fires once set again. Nothing is owed after it, so it is not set a further time.
    await storage.deleteAlarm()
    await Effect.runPromise(alarms.fired)
    await Effect.runPromise(alarms.scheduler.cancel('run_1'))
    expect(storage.sets).toEqual([overdue])
    expect(storage.current()).toBeNull()
  })

  test('durableObjectAlarms leaves a future alarm alone when the deadline has not changed', async () => {
    const future = Date.now() + 60_000
    const storage = fakeAlarmStorage(future)
    const alarms = durableObjectAlarms(storage)

    await Effect.runPromise(alarms.scheduler.schedule('run_1', future))
    await Effect.runPromise(alarms.scheduleAtEarliest(future + 1_000))
    expect(storage.sets).toEqual([])
    expect(storage.current()).toBe(future)
  })

  describe('an alarm set while one runs', () => {
    const due = new Date('2026-12-28T21:00:54.002Z').getTime()

    /** What is pending after an alarm due at `due`, running at `now`, has set what `set` asks. */
    const pendingAfter = async (
      now: number,
      set: (alarms: DurableObjectAlarms) => Effect.Effect<void>,
    ) => {
      const storage = platformAlarmStorage()
      const alarms = durableObjectAlarms(storage, undefined, () => due)

      setSystemTime(now)
      await storage.setAlarm(due)
      await storage.fire(() => Effect.runPromise(Effect.andThen(alarms.fired, set(alarms))))

      return storage.pending()
    }

    afterEach(() => setSystemTime())

    test('for now is kept apart from the one that is running', async () => {
      expect(await pendingAfter(due, (alarms) => alarms.scheduleAtEarliest(due))).toBe(due + 1)
    })

    test('for a time gone by is kept apart too', async () => {
      const past = due - 5_000
      expect(await pendingAfter(due, (alarms) => alarms.scheduleAtEarliest(past))).toBe(due + 1)
    })

    test('for the deadline it fired just ahead of is kept apart too', async () => {
      const ahead = due - 1

      expect(await pendingAfter(ahead, ({ scheduler }) => scheduler.schedule('run_1', due))).toBe(
        due + 1,
      )
    })

    test('for later is left as asked', async () => {
      const later = due + 1_000

      expect(await pendingAfter(due, ({ scheduler }) => scheduler.schedule('run_1', later))).toBe(
        later,
      )
    })
  })

  test('routeToDurableObject handles health and rejects global runs listing', async () => {
    const fakeNamespace = {
      getByName: () => ({
        fetch: async () => new Response('stub'),
      }),
    }

    const healthRes = await routeToDurableObject(
      fakeNamespace,
      new Request('http://localhost:8787/health'),
    )

    expect(healthRes?.status).toBe(200)

    const healthBody = decodeHealth(await healthRes?.json())

    expect(healthBody.ok).toBe(true)

    const runsRes = await routeToDurableObject(
      fakeNamespace,
      new Request('http://localhost:8787/runs', { method: 'GET' }),
    )

    expect(runsRes?.status).toBe(501)

    const rootRes = await routeToDurableObject(
      fakeNamespace,
      new Request('http://localhost:8787/', { method: 'GET' }),
    )

    expect(rootRes).toBeNull()
  })

  test('routeToDurableObject propagates Durable Object failures', async () => {
    const failure = new Error('backend unavailable')

    const namespace = {
      getByName: () => ({
        fetch: () => Promise.reject(failure),
      }),
    }

    const caught = await routeToDurableObject(
      namespace,
      new Request('http://localhost:8787/runs/run_1'),
    ).then(
      () => undefined,
      (error: Error) => error,
    )

    expect(caught).toBe(failure)
  })

  test('routeToDurableObject routes start and signal to namespace stub', async () => {
    const stores = new Map<string, Awaited<ReturnType<typeof makeMemoryEventStore>>>()

    const flow = defineWorkflow({
      name: 'cf-flow',
      nodes: [
        {
          id: 'step1',
          run: () => ({ routed: true }),
        },
      ],
    })

    const host = createLocalActorHost({
      createStore: async (runId) => {
        let store = stores.get(runId)

        if (!store) {
          store = await Effect.runPromise(makeMemoryEventStore)
          stores.set(runId, store)
        }

        return store
      },
      modules: [workflow({ definitions: [flow] })],
    })

    const fakeNamespace = {
      getByName: (name: string) => ({
        fetch: async (req: Request) => {
          const cell = await host.getCell(name)
          return cell.fetch(req)
        },
      }),
    }

    // POST /runs through routeToDurableObject
    const startRes = await routeToDurableObject(
      fakeNamespace,
      new Request('http://localhost:8787/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'workflow', definitionName: 'cf-flow' }),
      }),
    )

    expect(startRes?.status).toBe(200)

    const startBody = decodeRunResponse(await startRes?.json())

    expect(startBody.runId).toMatch(/^run_/)
    expect(startBody.state.status).toBe('completed')

    // Read back through router
    const readRes = await routeToDurableObject(
      fakeNamespace,
      new Request(`http://localhost:8787/runs/${startBody.runId}`, { method: 'GET' }),
    )

    expect(readRes?.status).toBe(200)

    const readBody = decodeRunResponse(await readRes?.json())

    expect(readBody.runId).toBe(startBody.runId)

    // Verify SSE streaming through routeToDurableObject via the run event resource
    const streamRes = await routeToDurableObject(
      fakeNamespace,
      new Request(`http://localhost:8787/runs/${startBody.runId}/events?live=true`, {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
      }),
    )

    expect(streamRes?.status).toBe(200)
    expect(streamRes?.headers.get('content-type')).toContain('text/event-stream')

    const reader = streamRes?.body?.getReader()
    expect(reader).toBeDefined()
    const firstChunk = await reader?.read()
    expect(firstChunk?.done).toBe(false)
    await reader?.cancel()

    await host.dispose()
  })

  test('LoomsDurableObject executes runs and wakes on alarm', async () => {
    const fakeSql = {
      exec: () => {
        throw new Error('Not used with mocked store')
      },
    }

    const fakeStorage = {
      sql: fakeSql,
      setAlarm: async (_at: number | Date) => {},
      deleteAlarm: async () => {},
    }

    const fakeCtx = {
      id: {
        name: 'run_test_do',
        toString: () => 'run_test_do',
      },
      storage: fakeStorage,
    }

    const delayedFlow = defineWorkflow({
      name: 'delayed-flow',
      nodes: [
        {
          id: 'wait_node',
          run: (ctx) => ctx.wait({ type: 'continue.signal' }),
        },
      ],
    })

    class TestDO extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return {
          modules: [workflow({ definitions: [delayedFlow] })],
        }
      }
    }

    // SAFETY: instantiate mock DO with fake ctx and env
    // @ts-expect-error mock fakeCtx in unit test
    const doInstance = new TestDO(fakeCtx, {})

    let alarmWoken = false

    const wakeMock = {
      fetch: async () => new Response(JSON.stringify({ ok: true })),
      wake: async () => {
        alarmWoken = true
        return emptyRunState('run_test_do')
      },
      dispose: () => {},
    }

    Object.defineProperty(doInstance, 'cellPromise', {
      value: Promise.resolve(wakeMock),
    })

    await doInstance.alarm()
    expect(alarmWoken).toBe(true)

    const fetchRes = await doInstance.fetch(new Request('http://localhost/health'))
    expect(fetchRes.status).toBe(200)
  })

  test('LoomsDurableObject reads a registered projection of its run', async () => {
    const flow = defineWorkflow({
      name: 'projected-flow',
      nodes: [{ id: 'work', run: () => ({ ok: true }) }],
    })

    class ProjectingObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return { modules: [workflow({ definitions: [flow] })] }
      }
    }

    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error mock context in unit test
    const object = new ProjectingObject(objectContext('run_projected', sqliteStorage()), {})

    await object.startRun({
      runId: 'run_projected',
      kind: 'workflow',
      definitionName: 'projected-flow',
      input: null,
    })

    // Inside the object, typed by the definition; from a stub, by name and typed again.
    const inside = await object.project(nodes)
    const viaStub = await readProjection(object, nodes)

    expect(Object.keys(inside).length).toBeGreaterThan(0)
    expect(viaStub).toEqual(inside)
    expect(await object.projection('nodes')).toEqual(inside)

    expect(object.projection('missing')).rejects.toMatchObject({
      _tag: 'UnknownProjectionError',
    })

    expect(object.project({ ...nodes, name: 'unregistered' })).rejects.toMatchObject({
      _tag: 'UnknownProjectionError',
    })
  })

  test('LoomsDurableObject replays a run over a hibernating socket', async () => {
    class Socket {
      readonly sent: string[] = []
      bufferedAmount = 0
      private attachment: SubscriptionAttachment | undefined

      send(data: string): void {
        this.sent.push(data)
      }

      close(): void {
        // The platform drops the socket.
      }

      serializeAttachment(value: SubscriptionAttachment): void {
        this.attachment = value
      }

      deserializeAttachment(): SubscriptionAttachment | undefined {
        return this.attachment
      }
    }

    let server: Socket | undefined
    const hadPair = 'WebSocketPair' in globalThis
    const previous = globalThis.WebSocketPair

    Object.defineProperty(globalThis, 'WebSocketPair', {
      configurable: true,
      writable: true,
      value: class {
        0: Socket
        1: Socket

        constructor() {
          this[0] = new Socket()
          this[1] = new Socket()
          server = this[1]
        }
      },
    })

    try {
      const accepted: Socket[] = []

      const ctx = {
        ...objectContext('run_ws', sqliteStorage()),
        acceptWebSocket(ws: Socket) {
          accepted.push(ws)
        },
        getWebSockets() {
          return accepted
        },
      }

      const flow = defineWorkflow({
        name: 'ws-flow',
        nodes: [{ id: 'work', run: () => ({ ok: true }) }],
      })

      class SocketObject extends LoomsDurableObject {
        override configure(): LoomsDurableObjectConfig {
          return { modules: [workflow({ definitions: [flow] })] }
        }
      }

      // SAFETY: the test stands in for a Durable Object state.
      // @ts-expect-error mock socket context in unit test
      const object = new SocketObject(ctx, {})

      await object.startRun({
        runId: 'run_ws',
        kind: 'workflow',
        definitionName: 'ws-flow',
        input: null,
      })

      const response = await object.fetch(
        new Request('http://localhost/runs/run_ws/events', { headers: { upgrade: 'websocket' } }),
      )

      expect(response.status).toBe(101)
      expect(server?.sent[0]).toContain('"type":"hello"')
      expect(server?.sent.some((frame) => frame.includes('"batch"'))).toBe(true)
      expect(accepted).toHaveLength(1)
    } finally {
      if (hadPair) {
        Object.defineProperty(globalThis, 'WebSocketPair', {
          configurable: true,
          writable: true,
          value: previous,
        })
      } else {
        Reflect.deleteProperty(globalThis, 'WebSocketPair')
      }
    }
  })

  test('cold startRun does not await projector init', async () => {
    let resolveInit: (() => void) | undefined
    const initStarted = Promise.withResolvers<void>()

    const initGate = new Promise<void>((resolve) => {
      resolveInit = resolve
    })

    let projected = 0

    const hangProjector = {
      name: 'hang',
      version: '1',
      init: async () => {
        initStarted.resolve()
        await initGate
      },
      project: async () => {
        projected += 1
      },
    }

    const flow = defineWorkflow({
      name: 'cold-start-flow',
      nodes: [{ id: 'work', run: () => ({ ok: true }) }],
    })

    class ColdObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return {
          modules: [workflow({ definitions: [flow] })],
          projectors: [hangProjector],
        }
      }
    }

    const storage = sqliteStorage()
    const ctx = objectContext('run_cold', storage)
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error mock cold-start context in unit test
    const object = new ColdObject(ctx, {})

    const started = await object.startRun({
      runId: 'run_cold',
      kind: 'workflow',
      definitionName: 'cold-start-flow',
      input: null,
    })

    expect(started.state.status).toBe('completed')
    expect(projected).toBe(0)

    const run = await object.getRun()
    expect(run.status).toBe('completed')

    // Delivery waits for the alarm instead of riding on the request's waitUntil.
    await ctx.backgroundWork()
    expect(projected).toBe(0)
    expect(storage.alarmAt()).not.toBeNull()

    // Release init so the alarm's delivery can project the log.
    resolveInit?.()
    await object.alarm()
    await ctx.backgroundWork()
    expect(projected).toBeGreaterThan(0)
  })

  test('LoomsDurableObject with projectors hands provisioned secrets to an attempt', async () => {
    const received: SecretContext[] = []

    const use = defineEffect({
      type: 'secrets.use',
      placement: 'local',
      retry: { maxAttempts: 1, backoffMs: 1 },
      execute: (_input, ctx) => {
        received.push(ctx.secrets)
        return [{ type: 'secrets.used', payload: {}, threadId: ctx.threadId }]
      },
    })

    const useOnce = defineThread({
      kind: 'once',
      initialState: () => ({ used: false }),
      step: (state, event) => (event.type === 'secrets.used' ? { used: true } : state),
      effects: (state) => (state.used ? [complete({ ok: true })] : [invoke(use, {}, 'use')]),
    })

    const secretsModule = defineRuntimeModule({
      namespace: 'secrets',
      protocolVersion: '1.0.0',
      threads: { once: useOnce },
      effects: { use },
      definitions: [{ kind: 'once', name: 'once', version: 'v1' }],
    })

    const provider: SecretProvider = {
      provision: () => ({ macaroon: 'held' }),
      forAttempt: ({ held, attempt }) => ({
        secrets: { macaroon: `${held.macaroon ?? 'missing'}:${attempt.effectId}` },
      }),
    }

    let projected = 0

    class SecretObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return {
          modules: [secretsModule],
          projectors: [
            {
              name: 'replica',
              version: '1',
              project: async (events) => {
                projected += events.length
              },
            },
          ],
          secretProvider: provider,
          secretSealer: secretSealer({ key: 'a-sealing-key-of-at-least-32-characters' }),
        }
      }
    }

    const storage = sqliteStorage()
    const ctx = objectContext('run_secrets', storage)
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error mock secrets context in unit test
    const object = new SecretObject(ctx, {})

    const started = await object.startRun({
      runId: 'run_secrets',
      kind: 'once',
      definitionName: 'once',
      input: null,
    })

    expect(started.state.status).toBe('completed')
    expect(received).toHaveLength(1)
    expect(received[0]?.macaroon).toStartWith('held:')
    expect(storage.alarmAt()).not.toBeNull()

    await object.alarm()
    await ctx.backgroundWork()
    expect(projected).toBeGreaterThan(0)
  })

  test('a launched run holds what its start supplied before the append can wake it', async () => {
    const received: SecretContext[] = []

    const use = defineEffect({
      type: 'secrets.use',
      placement: 'local',
      retry: { maxAttempts: 1, backoffMs: 1 },
      execute: (_input, ctx) => {
        received.push(ctx.secrets)
        return [{ type: 'secrets.used', payload: {}, threadId: ctx.threadId }]
      },
    })

    const useOnce = defineThread({
      kind: 'once',
      initialState: () => ({ used: false }),
      step: (state, event) => (event.type === 'secrets.used' ? { used: true } : state),
      effects: (state) => (state.used ? [complete({ ok: true })] : [invoke(use, {}, 'use')]),
    })

    const secretsModule = defineRuntimeModule({
      namespace: 'secrets',
      protocolVersion: '1.0.0',
      threads: { once: useOnce },
      effects: { use },
      definitions: [{ kind: 'once', name: 'once', version: 'v1' }],
    })

    // Keeps what the start supplied, as a host that minted it before the run existed does.
    const provider: SecretProvider = {
      provision: ({ supplied }) => supplied,
      forAttempt: ({ held }) => ({ secrets: { macaroon: held.macaroon ?? 'missing' } }),
    }

    // Sealing awaits, as Web Crypto does, for long enough that an alarm due now fires meanwhile.
    const sealer = secretSealer({ key: 'a-sealing-key-of-at-least-32-characters' })

    const slowSealer: typeof sealer = {
      seal: (runId, secrets) =>
        Effect.sleep('20 millis').pipe(Effect.andThen(sealer.seal(runId, secrets))),
      open: sealer.open,
    }

    class SuppliedObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return {
          modules: [secretsModule],
          // A projector makes the start's append arm the alarm to deliver at once.
          projectors: [{ name: 'replica', version: '1', project: async () => {} }],
          secretProvider: provider,
          secretSealer: slowSealer,
        }
      }
    }

    const storage = sqliteStorage()
    const ctx = objectContext('run_supplied', storage)
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error mock secrets context in unit test
    const object = new SuppliedObject(ctx, {})
    const alarms: Promise<void>[] = []
    const armed = storage.setAlarm.bind(storage)

    // The platform delivers an alarm when it is due, even while a request awaits something.
    storage.setAlarm = async (at) => {
      await armed(at)
      setTimeout(() => alarms.push(object.alarm()), 0)
    }

    await object.launch({
      runId: 'run_supplied',
      kind: 'once',
      definitionName: 'once',
      input: null,
      secrets: { macaroon: 'supplied' },
    })

    const deadline = Date.now() + 2_000

    while (received.length === 0 && Date.now() < deadline) {
      await Bun.sleep(5)
    }

    await Promise.all(alarms)
    await ctx.backgroundWork()

    expect(received.map((secrets) => secrets.macaroon)).toEqual(['supplied'])
  })
})

const decodeCatalog = Schema.decodeUnknownSync(DefinitionCatalogSchema)

const decodeScheduleThread = Schema.decodeUnknownSync(
  Schema.Struct({
    fireCount: Schema.Finite,
    retired: Schema.Boolean,
    paused: Schema.Boolean,
    nextAt: Schema.NullOr(Schema.Finite),
    invalid: Schema.NullOr(Schema.String),
  }),
)

function scheduleThreadOf(state: {
  rootThreadId: string | null
  threads: Record<string, { state: unknown }>
}) {
  const threadId = state.rootThreadId

  if (!threadId) {
    throw new Error('schedule run has no root thread')
  }

  return decodeScheduleThread(state.threads[threadId]?.state)
}

interface ObjectStorage {
  readonly sql: { exec(query: string, ...bindings: readonly unknown[]): Iterable<unknown> }
  transactionSync<T>(fn: () => T): T
  getAlarm(): Promise<number | null>
  setAlarm(at: number | Date): Promise<void>
  deleteAlarm(): Promise<void>
  deleteAll?: () => Promise<void>
  alarmAt(): number | null
  writes(): number
  resetWrites(): void
}

function sqliteStorage(): ObjectStorage {
  const db = new Database(':memory:')
  let alarm: number | null = null
  let counting = false
  let writeCount = 0

  const sql = {
    exec(query: string, ...bindings: readonly unknown[]) {
      const text = query.trim()

      if (counting && /^(insert|update|delete)\b/i.test(text)) {
        writeCount += 1
      }

      if (/^(select|pragma)\b/i.test(text)) {
        return db.query(query).all(...bindings)
      }

      db.run(query, [...bindings])
      return []
    },
  }

  return {
    sql,
    transactionSync(fn) {
      db.run('BEGIN')

      try {
        const result = fn()
        db.run('COMMIT')
        return result
      } catch (error) {
        db.run('ROLLBACK')
        throw error
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at) => {
      if (counting) {
        writeCount += 1
      }

      alarm = at instanceof Date ? at.getTime() : at
    },
    deleteAlarm: async () => {
      if (counting) {
        writeCount += 1
      }

      alarm = null
    },
    alarmAt: () => alarm,
    writes: () => writeCount,
    resetWrites: () => {
      writeCount = 0
      counting = true
    },
  }
}

function objectContext(name: string, storage: ObjectStorage) {
  const background: Promise<unknown>[] = []

  return {
    id: { name, toString: () => name },
    storage,
    waitUntil(promise: Promise<unknown>) {
      background.push(promise)
    },
    backgroundWork: () => Promise.all(background),
  }
}

describe('deleteTerminalRunStorage', () => {
  test('wipes sqlite for a terminal run', async () => {
    const storage = sqliteStorage()
    const runId = 'run_storage_delete'
    const ctx = objectContext(runId, storage)
    const store = durableObjectEventStore(ctx)

    const past = Date.parse('2020-06-01T00:00:00.000Z')

    await Effect.runPromise(
      store.append(runId, [
        createEvent(runId, {
          type: 'runtime.run.started',
          payload: {
            rootThreadId: 'thr',
            kind: 'workflow',
            definitionName: 'job',
            input: null,
          },
          threadId: null,
          origin: { type: 'system' },
          ts: past,
        }),
        createEvent(runId, {
          type: 'runtime.run.completed',
          payload: { output: null, error: null },
          threadId: null,
          origin: { type: 'system' },
          ts: past + 1,
        }),
      ]),
    )

    const events = await Effect.runPromise(store.read(runId))
    const state = foldRun(events, { threads: new Map() })

    await deleteTerminalRunStorage(storage, store, runId, state)

    expect(await Effect.runPromise(store.listRuns)).toEqual([])
  })

  test('refuses a non-terminal run', async () => {
    const storage = sqliteStorage()
    const runId = 'run_running'
    const ctx = objectContext(runId, storage)
    const store = durableObjectEventStore(ctx)

    await Effect.runPromise(
      store.append(runId, [
        createEvent(runId, {
          type: 'runtime.run.started',
          payload: {
            rootThreadId: 'thr',
            kind: 'workflow',
            definitionName: 'job',
            input: null,
          },
          threadId: null,
          origin: { type: 'system' },
        }),
      ]),
    )

    const events = await Effect.runPromise(store.read(runId))
    const state = foldRun(events, { threads: new Map() })

    const refused = await deleteTerminalRunStorage(storage, store, runId, state).then(
      () => null,
      (error) => error,
    )

    expect(refused).toBeInstanceOf(RunNotTerminalError)
  })

  test('requireProjectors needs delivery and a covering cursor', async () => {
    const storage = sqliteStorage()
    const runId = 'run_coverage'
    const ctx = objectContext(runId, storage)
    const store = durableObjectEventStore(ctx)
    const past = Date.parse('2020-06-01T00:00:00.000Z')

    await Effect.runPromise(
      store.append(runId, [
        createEvent(runId, {
          type: 'runtime.run.started',
          payload: {
            rootThreadId: 'thr',
            kind: 'workflow',
            definitionName: 'job',
            input: null,
          },
          threadId: null,
          origin: { type: 'system' },
          ts: past,
        }),
        createEvent(runId, {
          type: 'runtime.run.completed',
          payload: { output: null, error: null },
          threadId: null,
          origin: { type: 'system' },
          ts: past + 1,
        }),
      ]),
    )

    const events = await Effect.runPromise(store.read(runId))
    const state = foldRun(events, { threads: new Map() })
    const replica = { name: 'replica', version: '1', project: async () => {} }
    const projected = durableObjectEventStore(ctx, { projectors: [replica] })
    const delivery = projected.projectorDelivery!

    const refusal = (target: typeof store, requireProjectors: readonly string[]) =>
      deleteTerminalRunStorage(storage, target, runId, state, { requireProjectors }).then(
        () => null,
        (error) => error,
      )

    const missingDelivery = await refusal(store, ['replica@1'])
    expect(missingDelivery).toBeInstanceOf(ProjectorCoverageError)
    expect(String(missingDelivery)).toMatch(/projectors attached/)

    const behind = await refusal(projected, ['replica@1'])
    expect(behind).toBeInstanceOf(ProjectorCoverageError)
    expect(String(behind)).toMatch(/cursor missing is before log tail/)

    const badIdentity = await refusal(projected, ['no-version'])
    expect(badIdentity).toBeInstanceOf(ProjectorCoverageError)
    expect(badIdentity).toMatchObject({ runId })
    expect(String(badIdentity)).toMatch(/expected name@version/)

    await Effect.runPromise(delivery.deliver(runId))

    await deleteTerminalRunStorage(storage, projected, runId, state, {
      requireProjectors: ['replica@1'],
    })

    expect(await Effect.runPromise(store.listRuns)).toEqual([])
    expect(await Effect.runPromise(delivery.status(runId))).toEqual([])
  })
})

describe('schedule durable objects', () => {
  test('launch returns before the target runs, and a duplicate alarm fires once', async () => {
    const storages = new Map<string, ObjectStorage>()

    const namespace = {
      getByName(name: string) {
        const existing = objects.get(name)

        if (existing) {
          return existing
        }

        const storage = sqliteStorage()
        storages.set(name, storage)

        const created = new ScheduleObject(objectContext(name, storage), {})
        objects.set(name, created)
        return created
      },
    }

    const objects = new Map<string, ScheduleObject>()
    let ran = false

    const flow = defineWorkflow({
      name: 'cf-job',
      nodes: [
        {
          id: 'work',
          run: () => {
            ran = true
            return { ok: true }
          },
        },
      ],
    })

    const binding = defineSchedule({
      name: 'cf-binding',
      target: flow,
      spec: once(1),
    })

    class ScheduleObject extends LoomsDurableObject {
      override configure() {
        return {
          modules: [workflow({ definitions: [flow] }), schedule({ definitions: [binding] })],
          launcher: durableObjectLauncher(namespace),
        }
      }
    }

    const target = namespace.getByName('cf-job-run')

    await target.launch({
      runId: 'cf-job-run',
      kind: 'workflow',
      definitionName: 'cf-job',
    })

    expect(ran).toBe(false)
    await target.alarm()
    expect(ran).toBe(true)

    const scheduleObject = namespace.getByName('cf-schedule')

    await scheduleObject.startRun({
      runId: 'cf-schedule',
      kind: 'schedule',
      definitionName: 'cf-binding',
      input: null,
    })

    const thread = scheduleThreadOf(await scheduleObject.getRun())

    expect(thread.fireCount).toBe(1)
    await scheduleObject.alarm()
    expect(scheduleThreadOf(await scheduleObject.getRun()).fireCount).toBe(1)

    const fired = await namespace.getByName('cf-schedule:fire:1').getRun()
    expect(fired.startIdentity?.launchedBy?.runId).toBe('cf-schedule')
    expect(fired.startIdentity?.correlationId).toBe('cf-schedule')
  })

  test('a schedule without a launcher fails with the unavailable message', async () => {
    const binding = defineSchedule({
      name: 'needs-launcher',
      target: defineWorkflow({ name: 'unused-job', nodes: [{ id: 'work', run: () => null }] }),
      spec: once(1),
    })

    class BareObject extends LoomsDurableObject {
      override configure() {
        return {
          modules: [
            workflow({
              definitions: [
                defineWorkflow({ name: 'unused-job', nodes: [{ id: 'work', run: () => null }] }),
              ],
            }),
            schedule({ definitions: [binding] }),
          ],
        }
      }
    }

    const storage = sqliteStorage()

    const object = new BareObject(objectContext('bare', storage), {})

    await object.startRun({
      runId: 'bare',
      kind: 'schedule',
      definitionName: 'needs-launcher',
      input: null,
    })

    const events = await object.fetch(new Request('http://localhost/runs/bare/events'))
    expect(events.status).toBe(200)
    expect(await events.text()).toContain('No RunLauncher')
  })

  test('ensureSchedule, retirement, definitions, and the row budget', async () => {
    const objects = new Map<string, BudgetObject>()
    const storages = new Map<string, ObjectStorage>()

    const namespace = {
      getByName(name: string) {
        const existing = objects.get(name)

        if (existing) {
          return existing
        }

        const storage = sqliteStorage()
        storages.set(name, storage)
        const created = new BudgetObject(objectContext(name, storage), {})
        objects.set(name, created)
        return created
      },
    }

    const flow = defineWorkflow({
      name: 'budget-job',
      nodes: [{ id: 'work', run: () => ({ ok: true }) }],
    })

    const binding = defineSchedule({
      name: 'budget',
      target: flow,
      spec: every(60_000),
    })

    class BudgetObject extends LoomsDurableObject {
      override configure() {
        return {
          modules: [
            workflow({ definitions: [flow] }),
            schedule({ definitions: [binding], minIntervalMs: 1 }),
          ],
          launcher: durableObjectLauncher(namespace),
        }
      }
    }

    const host = durableObjectScheduleHost(namespace)

    expect(await ensureSchedule(host, binding, 'budget-schedule')).toBe('started')
    expect(await ensureSchedule(host, binding, 'budget-schedule')).toBe('unchanged')

    const scheduleObject = namespace.getByName('budget-schedule')
    const storage = storages.get('budget-schedule')

    if (!storage) {
      throw new Error('missing schedule storage')
    }

    expect(storage.alarmAt()).not.toBeNull()

    await scheduleObject.signal([{ type: 'schedule.retired', payload: {} }])
    expect(storage.alarmAt()).toBeNull()

    const definitions = await routeToDurableObject(
      namespace,
      new Request('http://localhost/definitions'),
      {
        modules: [
          workflow({ definitions: [flow] }),
          schedule({ definitions: [binding], minIntervalMs: 1 }),
        ],
      },
    )

    const catalog = decodeCatalog(await definitions?.json())
    expect(catalog.definitions.some((definition) => definition.kind === 'schedule')).toBe(true)

    const pulse = defineSchedule({
      name: 'pulse',
      target: flow,
      spec: every(60_000),
    })

    class PulseObject extends LoomsDurableObject {
      override configure() {
        return {
          modules: [
            workflow({ definitions: [flow] }),
            schedule({ definitions: [pulse], minIntervalMs: 1 }),
          ],
          launcher: durableObjectLauncher(namespace),
        }
      }
    }

    const pulseStorage = sqliteStorage()
    const pulseObject = new PulseObject(objectContext('pulse', pulseStorage), {})

    await pulseObject.startRun({
      runId: 'pulse',
      kind: 'schedule',
      definitionName: 'pulse',
      input: null,
    })

    const startedThread = scheduleThreadOf(await pulseObject.getRun())
    pulseStorage.resetWrites()
    setSystemTime((startedThread.nextAt ?? 0) + 1)

    try {
      await pulseObject.alarm()
    } finally {
      setSystemTime()
    }

    expect(pulseStorage.writes()).toBeGreaterThan(0)
    // One of these is the liveness alarm held while the fire's in-process effect runs.
    expect(pulseStorage.writes()).toBeLessThanOrEqual(9)
    expect(pulseStorage.alarmAt()).not.toBeNull()

    await pulseObject.signal([{ type: 'schedule.paused', payload: {} }])
    expect(pulseStorage.alarmAt()).toBeNull()
  })
})

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (!predicate() && Date.now() < deadline) {
    await Bun.sleep(5)
  }

  if (!predicate()) {
    throw new Error('timed out waiting for condition')
  }
}

describe('in-process effect liveness', () => {
  test('a run whose object is lost mid-effect wakes by its alarm and re-attempts', async () => {
    const runId = 'run_lost_isolate'
    let attempts = 0
    // The first attempt never settles: its isolate is gone before the handler returns.
    const lost = Promise.withResolvers<void>()

    const work = defineEffect({
      type: 'live.work',
      placement: 'local',
      execute: (_input, ctx) =>
        Effect.promise(() => {
          attempts += 1
          const done = [{ type: 'live.done', payload: {}, threadId: ctx.threadId }]
          return attempts === 1 ? lost.promise.then(() => done) : Promise.resolve(done)
        }),
    })

    const module = defineRuntimeModule({
      namespace: 'live',
      protocolVersion: '1.0.0',
      events: defineEventCatalog('live', { done: Schema.Struct({}) }),
      effects: { work },
      threads: {
        'live-job': defineThread<{ done: boolean }>({
          kind: 'live-job',
          initialState: () => ({ done: false }),
          step: (state, event) => (event.type === 'live.done' ? { done: true } : state),
          effects: (state) =>
            state.done ? [complete({ ok: true })] : [invoke(work, null, 'work')],
        }),
      },
      definitions: [{ kind: 'live-job', name: 'live-job', version: 'v1', input: Schema.Null }],
    })

    class LiveObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return { modules: [module] }
      }
    }

    const storage = sqliteStorage()
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error fake Durable Object state
    const first = new LiveObject(objectContext(runId, storage), {})

    await first.launch({ runId, kind: 'live-job', definitionName: 'live-job' })

    // The platform clears an alarm as it fires; the fake storage needs telling.
    const fire = (object: InstanceType<typeof LiveObject>) =>
      storage.deleteAlarm().then(() => object.alarm())

    const before = Date.now()
    // This wake belongs to the isolate that is about to be lost, so it never completes.
    const firstWake = fire(first).catch(() => undefined)
    await waitFor(() => attempts === 1)

    // The effect has no deadline of its own. The liveness alarm is the only thing pending.
    await waitFor(() => storage.alarmAt() !== null)
    expect(storage.alarmAt()).toBeGreaterThanOrEqual(before + 30_000)
    expect(storage.alarmAt()).toBeLessThanOrEqual(Date.now() + 30_000)

    // Firing in the live object joins the running wake. It must not start a second attempt.
    const joined = fire(first).catch(() => undefined)
    await Bun.sleep(25)
    expect(attempts).toBe(1)
    // The fired alarm is used up, so the running wake asks for another straight away.
    expect(storage.alarmAt()).toBeGreaterThanOrEqual(before + 30_000)

    // Lose the object: a new instance over the same storage, and no signal. Only the alarm runs.
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error fake Durable Object state
    const second = new LiveObject(objectContext(runId, storage), {})
    await fire(second)

    const state = await second.getRun()
    expect(state.status).toBe('completed')
    expect(attempts).toBe(2)

    const events = await Effect.runPromise(
      durableObjectEventStore(objectContext(runId, storage)).read(runId),
    )

    const decodeAttempt = Schema.decodeUnknownSync(
      Schema.Struct({ effectId: Schema.String, attempt: Schema.Finite }),
    )

    const workAttempts = events
      .filter((event) => event.type === 'runtime.effect.attempt.started')
      .map((event) => decodeAttempt(event.payload))
      .filter((payload) => payload.effectId.endsWith(':work'))
      .map((payload) => payload.attempt)

    expect(workAttempts).toEqual([1, 2])
    expect(storage.alarmAt()).toBeNull()

    // Let the abandoned wake unwind so it does not outlive the test.
    lost.resolve()
    await Promise.all([firstWake, joined])
  })
})

describe('delivery while an alarm is running', () => {
  test('an effect gets what a projector passes on from an event signalled meanwhile', async () => {
    const runId = 'run_waits_for_projector'
    const told = Promise.withResolvers<void>()
    let asking = false

    // Like an agent's turn that waits for a person's answer, which a projector hands it.
    const ask = defineEffect({
      type: 'asked.wait',
      placement: 'local',
      execute: (_input, ctx) =>
        Effect.promise(() => {
          asking = true
          return told.promise.then(() => [
            { type: 'asked.done', payload: {}, threadId: ctx.threadId },
          ])
        }),
    })

    const module = defineRuntimeModule({
      namespace: 'asked',
      protocolVersion: '1.0.0',
      events: defineEventCatalog('asked', {
        done: Schema.Struct({}),
        answer: Schema.Struct({}),
      }),
      effects: { ask },
      threads: {
        'asked-job': defineThread<{ done: boolean }>({
          kind: 'asked-job',
          initialState: () => ({ done: false }),
          step: (state, event) => (event.type === 'asked.done' ? { done: true } : state),
          effects: (state) => (state.done ? [complete({ ok: true })] : [invoke(ask, null, 'ask')]),
        }),
      },
      definitions: [{ kind: 'asked-job', name: 'asked-job', version: 'v1', input: Schema.Null }],
    })

    class AskedObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return {
          modules: [module],
          projectors: [
            {
              name: 'relay',
              version: '1',
              project: async (events) => {
                if (events.some((event) => event.type === 'asked.answer')) {
                  told.resolve()
                }
              },
            },
          ],
        }
      }
    }

    const storage = sqliteStorage()
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error fake Durable Object state
    const object = new AskedObject(objectContext(runId, storage), {})

    await object.launch({ runId, kind: 'asked-job', definitionName: 'asked-job' })

    // The platform runs one alarm at a time, so no other is fired until this one returns.
    const alarm = storage.deleteAlarm().then(() => object.alarm())
    await waitFor(() => asking)

    await object.signal([{ type: 'asked.answer', payload: {}, threadId: null }], {
      wake: 'schedule',
    })

    await Promise.race([
      alarm,
      Bun.sleep(1_000).then(() => {
        throw new Error('the projector was not delivered to while the alarm ran')
      }),
    ])

    expect((await object.getRun()).status).toBe('completed')
  })
})

describe('a wake owed by an alarm', () => {
  test('is not lost when the alarm that sets it fired on the same millisecond', async () => {
    const runId = 'run_same_millisecond'
    const start = new Date('2026-12-28T20:59:54.002Z').getTime()
    const first = start + 60_000
    const second = first + 1_000

    const module = defineRuntimeModule({
      namespace: 'twice',
      protocolVersion: '1.0.0',
      threads: {
        'twice-job': defineThread<{ fired: number }>({
          kind: 'twice-job',
          initialState: () => ({ fired: 0 }),
          step: (state, event) =>
            event.type === 'runtime.timer.fired' ? { fired: state.fired + 1 } : state,
          effects: (state) =>
            state.fired === 2
              ? [complete({ ok: true })]
              : [
                  wait({ waitId: 'first', on: { timerAt: first } }),
                  wait({ waitId: 'second', on: { timerAt: second } }),
                ],
        }),
      },
      definitions: [{ kind: 'twice-job', name: 'twice-job', version: 'v1', input: Schema.Null }],
    })

    class TwiceObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        // Every append asks for the alarm to deliver now, the running alarm's own time, and that is
        // still owed when the wake parks.
        return {
          modules: [module],
          projectors: [{ name: 'relay', version: '1', project: () => Bun.sleep(20) }],
        }
      }
    }

    const alarms = platformAlarmStorage()

    const storage = { ...sqliteStorage(), ...alarms }

    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error fake Durable Object state
    const object = new TwiceObject(objectContext(runId, storage), {})

    /** Fires alarms as the platform does, each on the millisecond it is due, until none is set. */
    const fireAll = async () => {
      for (let count = 0; count < 100; count += 1) {
        const at = alarms.pending()

        if (at === null) {
          return
        }

        setSystemTime(Math.max(at, Date.now()))
        await alarms.fire(() => object.alarm({ scheduledTime: at, isRetry: false, retryCount: 0 }))
        // The clock stands still, but deliveries take real time.
        await Bun.sleep(5)
      }

      throw new Error('alarms kept being set')
    }

    setSystemTime(start)

    try {
      await object.launch({ runId, kind: 'twice-job', definitionName: 'twice-job' })
      await fireAll()
      expect((await object.getRun()).status).toBe('completed')
    } finally {
      setSystemTime()
    }
  })

  test('survives an object rebuilt by a request before the alarm fires', async () => {
    const runId = 'run_owed_wake'
    // A deadline in run state long after the wake the signal asks for.
    const farTimer = Date.now() + 900_000

    const finish = defineEffect({
      type: 'owed.finish',
      placement: 'local',
      execute: (_input, ctx) =>
        Effect.succeed([{ type: 'owed.done', payload: {}, threadId: ctx.threadId }]),
    })

    const module = defineRuntimeModule({
      namespace: 'owed',
      protocolVersion: '1.0.0',
      events: defineEventCatalog('owed', { go: Schema.Struct({}), done: Schema.Struct({}) }),
      effects: { finish },
      threads: {
        'owed-job': defineThread<{ step: 'parked' | 'going' | 'done' }>({
          kind: 'owed-job',
          initialState: () => ({ step: 'parked' }),
          step: (state, event) => {
            if (event.type === 'owed.go') {
              return { step: 'going' }
            }

            return event.type === 'owed.done' ? { step: 'done' } : state
          },
          effects: (state) => {
            if (state.step === 'done') {
              return [complete({ ok: true })]
            }

            const far = wait({ waitId: 'far', on: { timerAt: farTimer } })
            return state.step === 'going' ? [far, invoke(finish, null, 'finish')] : [far]
          },
        }),
      },
      definitions: [{ kind: 'owed-job', name: 'owed-job', version: 'v1', input: Schema.Null }],
    })

    class OwedObject extends LoomsDurableObject {
      override configure(): LoomsDurableObjectConfig {
        return { modules: [module] }
      }
    }

    const storage = sqliteStorage()
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error fake Durable Object state
    const first = new OwedObject(objectContext(runId, storage), {})

    await first.startRun({ runId, kind: 'owed-job', definitionName: 'owed-job' })
    expect(storage.alarmAt()).toBe(farTimer)

    // The signal is answered once committed. Its wake is left to the alarm, set for now.
    const committedAt = Date.now()
    await first.signal([{ type: 'owed.go', payload: {} }], { wake: 'schedule' })
    expect(storage.alarmAt()).toBeLessThanOrEqual(Date.now())

    // The object is evicted before that alarm fires, and a read builds the next one. The new
    // object reads the run's deadlines back from state, which holds only the far timer.
    // SAFETY: the test stands in for a Durable Object state.
    // @ts-expect-error fake Durable Object state
    const second = new OwedObject(objectContext(runId, storage), {})
    expect((await second.getRun()).status).toBe('running')

    // The alarm is still the wake the signal was promised, not the far timer.
    expect(storage.alarmAt()).toBeGreaterThanOrEqual(committedAt)
    expect(storage.alarmAt()).toBeLessThanOrEqual(Date.now())

    // The platform clears an alarm as it fires; the fake storage needs telling.
    await storage.deleteAlarm()
    await second.alarm()

    expect((await second.getRun()).status).toBe('completed')
    expect(storage.alarmAt()).toBeNull()
  })
})
