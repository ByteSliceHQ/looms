import { describe, expect, test } from 'bun:test'

import { Effect, Predicate, Schema } from 'effect'

import { agent, defineAgent } from '@looms/agent'
import {
  defineEffect,
  defineEventCatalog,
  defineModule,
  defineRuntimeModule,
  defineThread,
  EventStoreTrimmedError,
  StaleSnapshotError,
  createEvent,
  hashRunState,
  snapshotStoreOf,
  complete,
  invoke,
  InvalidEventError,
  makeMemoryEventStore,
  makeMemorySnapshotStore,
  wait,
  type EventStore,
} from '@looms/core'
import { defineWorkflow, workflow } from '@looms/workflow'

import { createLooms } from './looms'
import type { RuntimeObservation } from './observer'
import { type WakeScheduler } from './runtime'

function logOf(runId: string, count: number) {
  return Array.from({ length: count }, (_, i) =>
    createEvent(runId, {
      type: i === 0 ? 'runtime.run.started' : 'probe.event',
      payload:
        i === 0 ? { rootThreadId: 't', kind: 'echo', definitionName: 'e', input: null } : { i },
      threadId: null,
      origin: { type: 'system' },
    }),
  )
}

describe('createLooms runtime', () => {
  test('createLooms defaults a snapshot store so trim recovery works without one being passed', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)

    const echo = defineAgent({
      name: 'default-snap',
      instructions: 'echo',
      runTurn: ({ input }) => ({
        message: { role: 'assistant', content: 'ok' },
        done: true,
        output: input,
      }),
    })

    const looms = createLooms({
      modules: [agent({ definitions: [echo] })],
      store,
      snapshotEvery: 1,
    })

    const { runId, state } = await looms.start(echo, 'hi')
    expect(state.status).toBe('completed')
    expect(snapshotStoreOf(store)).toBeDefined()

    const latest = await Effect.runPromise(snapshotStoreOf(store)!.loadLatest(runId))
    expect(latest._tag).toBe('Some')

    if (latest._tag === 'Some') {
      await Effect.runPromise(store.trim!(runId, latest.value.cursor + 1))
    }

    const restored = await looms.getRun(runId)
    expect(restored.status).toBe('completed')
    await looms.stop()
  })

  test('trimmed store with a snapshot loads without error', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)

    const echo = defineAgent({
      name: 'snap-echo',
      instructions: 'echo',
      runTurn: ({ input }) => ({
        message: { role: 'assistant', content: 'ok' },
        done: true,
        output: input,
      }),
    })

    const looms = createLooms({
      modules: [agent({ definitions: [echo] })],
      store,
      snapshotStore: snapshots,
      snapshotEvery: 1,
    })

    const { runId, state } = await looms.start(echo, 'hi')
    expect(state.status).toBe('completed')
    const latest = await Effect.runPromise(snapshots.loadLatest(runId))
    expect(latest._tag).toBe('Some')

    if (latest._tag === 'Some') {
      await Effect.runPromise(store.trim!(runId, latest.value.cursor + 1))
    }

    const looms2 = createLooms({
      modules: [agent({ definitions: [echo] })],
      store,
      snapshotStore: snapshots,
    })

    const restored = await looms2.getRun(runId)
    expect(restored.status).toBe('completed')
    await looms.stop()
    await looms2.stop()
  })

  test('trimmed store without a snapshot fails with EventStoreTrimmedError', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const runId = 'run_trimmed_no_snap'

    await Effect.runPromise(
      store.append(runId, [
        createEvent(runId, {
          type: 'runtime.run.started',
          payload: { rootThreadId: 't', kind: 'echo', definitionName: 'e', input: null },
          threadId: null,
          origin: { type: 'system' },
        }),
        createEvent(runId, {
          type: 'runtime.thread.started',
          payload: { threadId: 't', kind: 'echo', definitionName: 'e', input: null },
          threadId: 't',
          origin: { type: 'system' },
        }),
        createEvent(runId, {
          type: 'probe.event',
          payload: {},
          threadId: null,
          origin: { type: 'system' },
        }),
      ]),
    )

    await Effect.runPromise(store.trim!(runId, 3))

    const echo = defineAgent({ name: 'trim-echo', instructions: 'echo' })

    const looms = createLooms({
      modules: [agent({ definitions: [echo] })],
      store,
    })

    let caught: unknown

    try {
      await looms.getRun(runId)
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(EventStoreTrimmedError)
    await looms.stop()
  })

  test('a leading fence does not look like a trimmed log', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const runId = 'run_fence_head'

    const echo = defineAgent({
      name: 'fence-head',
      instructions: 'echo',
      runTurn: ({ input }) => ({
        message: { role: 'assistant', content: 'ok' },
        done: true,
        output: input,
      }),
    })

    await Effect.runPromise(
      store.append(
        runId,
        [
          createEvent(runId, {
            type: 'runtime.run.started',
            payload: { rootThreadId: 't', kind: 'echo', definitionName: 'e', input: null },
            threadId: null,
            origin: { type: 'system' },
          }),
        ],
        { fence: 'tok-a' },
      ),
    )

    const looms = createLooms({
      modules: [agent({ definitions: [echo] })],
      store,
    })

    const state = await looms.getRun(runId)
    expect(state.status).toBe('running')
    await looms.stop()
  })

  test('cached cursor behind a trim falls back to the snapshot path', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)
    const runId = 'run_cache_trim'

    const events = Array.from({ length: 6 }, (_, i) =>
      createEvent(runId, {
        type: i === 0 ? 'runtime.run.started' : 'probe.event',
        payload:
          i === 0 ? { rootThreadId: 't', kind: 'echo', definitionName: 'e', input: null } : { i },
        threadId: null,
        origin: { type: 'system' },
      }),
    )

    await Effect.runPromise(store.append(runId, events))
    const echo = defineAgent({ name: 'cache-trim', instructions: 'echo' })

    const looms = createLooms({
      modules: [agent({ definitions: [echo] })],
      store,
      snapshotStore: snapshots,
    })

    const before = await looms.getRun(runId)
    expect(before.status).toBe('running')

    await Effect.runPromise(
      snapshots.save({
        runId,
        cursor: 6,
        stateHash: 'h',
        takenAt: Date.now(),
        state: before,
      }),
    )

    await Effect.runPromise(
      store.append(runId, [
        createEvent(runId, {
          type: 'probe.event',
          payload: { i: 7 },
          threadId: null,
          origin: { type: 'system' },
        }),
      ]),
    )

    await Effect.runPromise(store.trim!(runId, 7))

    const after = await looms.getRun(runId)
    expect(after.status).toBe('running')
    await looms.stop()
  })

  test('a cold load folds the log in bounded pages', async () => {
    const inner = await Effect.runPromise(makeMemoryEventStore)
    const limits: Array<number | undefined> = []
    const offsets: number[] = []

    const store: EventStore = {
      ...inner,
      read: (runId, options) => {
        limits.push(options?.limit)
        offsets.push(options?.fromSeq ?? 1)
        return inner.read(runId, options)
      },
    }

    const runId = 'run_paged_replay'

    await Effect.runPromise(inner.append(runId, logOf(runId, 150)))

    const echo = defineAgent({ name: 'paged-echo', instructions: 'echo' })
    const looms = createLooms({ modules: [agent({ definitions: [echo] })], store })

    const state = await looms.getRun(runId)
    expect(state.status).toBe('running')
    // The last page starts at 129 and reaches seq 150, so the replay folded every event.
    expect([...new Set(offsets)]).toEqual([1, 65, 129])
    expect(limits.every((limit) => limit !== undefined && limit <= 64)).toBe(true)
    await looms.stop()
  })

  test('a replay continues past a short page while the log holds more events', async () => {
    const inner = await Effect.runPromise(makeMemoryEventStore)
    const offsets: number[] = []

    const store: EventStore = {
      ...inner,
      read: (runId, options) =>
        Effect.gen(function* () {
          offsets.push(options?.fromSeq ?? 1)

          return yield* inner.read(runId, {
            fromSeq: options?.fromSeq,
            limit: Math.min(options?.limit ?? 10, 10),
          })
        }),
    }

    const runId = 'run_capped_replay'

    await Effect.runPromise(inner.append(runId, logOf(runId, 150)))

    const echo = defineAgent({ name: 'capped-echo', instructions: 'echo' })
    const looms = createLooms({ modules: [agent({ definitions: [echo] })], store })

    const state = await looms.getRun(runId)
    expect(state.status).toBe('running')
    expect(offsets[0]).toBe(1)
    expect(offsets[offsets.length - 1]).toBe(141)
    await looms.stop()
  })

  test('trimAfterSnapshot keeps only the latest snapshot cursor in the log', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)

    const stepper = defineWorkflow({
      name: 'snap-trim',
      nodes: [
        { id: 'a', run: () => ({ n: 1 }) },
        { id: 'b', deps: ['a'], run: () => ({ n: 2 }) },
        { id: 'c', deps: ['b'], run: () => ({ n: 3 }) },
      ],
    })

    const looms = createLooms({
      modules: [workflow({ definitions: [stepper] })],
      store,
      snapshotStore: snapshots,
      snapshotEvery: 2,
      trimAfterSnapshot: {
        keepSnapshots: 1,
        coverage: () => ({ archiveCursor: Number.MAX_SAFE_INTEGER }),
      },
    })

    const { runId } = await looms.start(stepper, {})
    const bounds = await Effect.runPromise(store.bounds!(runId))
    expect(bounds.head).toBeGreaterThan(1)
    const cursors = await Effect.runPromise(snapshots.listCursors!(runId))
    expect(cursors.length).toBe(1)
    await looms.stop()
  })

  test('an in-process wake mutex serializes concurrent wakes on the same run', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    let release!: () => void
    let dispatches = 0

    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })

    const slow = defineWorkflow({
      name: 'wake-mutex',
      nodes: [
        {
          id: 'block',
          run: async () => {
            dispatches += 1
            await blocked
            return { ok: true }
          },
        },
      ],
    })

    const looms = createLooms({
      modules: [workflow({ definitions: [slow] })],
      store,
    })

    const started = looms.start(slow, {})
    await new Promise((resolve) => setTimeout(resolve, 30))
    const runId = (await Effect.runPromise(store.listRuns))[0]
    expect(runId).toBeDefined()

    let overlappingSettled = false

    const overlapping = looms.wake(runId!).then((state) => {
      overlappingSettled = true
      return state
    })

    await Bun.sleep(20)
    expect(overlappingSettled).toBe(false)
    expect(dispatches).toBe(1)
    release()
    const done = await started
    const overlappingState = await overlapping
    expect(done.state.status).toBe('completed')
    expect(overlappingState.status).toBe('completed')
    await looms.stop()
  })

  test('overlapping wakes receive the active wake failure', async () => {
    let entered!: () => void
    let release!: () => void

    const scheduleEntered = new Promise<void>((resolve) => {
      entered = resolve
    })

    const scheduleReleased = new Promise<void>((resolve) => {
      release = resolve
    })

    const scheduler = {
      schedule: () =>
        Effect.promise(() => {
          entered()
          return scheduleReleased
        }).pipe(Effect.andThen(Effect.fail(new Error('schedule failed')))),
      cancel: () => Effect.void,
    }

    const sleeper = defineWorkflow({
      name: 'wake-error-propagation',
      nodes: [
        {
          id: 'sleep',
          run: (ctx) =>
            ctx.effects([
              wait({ waitId: 'blocked-schedule', on: { timerAt: Date.now() + 60_000 } }),
            ]),
        },
      ],
    })

    const looms = createLooms({
      modules: [workflow({ definitions: [sleeper] })],
      // @ts-expect-error Deliberately inject a scheduler failure to verify wake error propagation.
      scheduler,
      rescanTimers: false,
    })

    const started = looms.start(sleeper, {})
    await scheduleEntered
    const [runId] = await looms.listRuns()
    const overlapping = looms.wake(runId!)

    release()

    const results = await Promise.allSettled([started, overlapping])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])

    for (const result of results) {
      expect(result.status === 'rejected' ? String(result.reason) : '').toContain('schedule failed')
    }

    await looms.stop()
  })

  test('independent run ingress and wake contexts do not block each other', async () => {
    const inner = await Effect.runPromise(makeMemoryEventStore)
    let entered!: () => void
    let release!: () => void
    let blockedRunId: string | undefined

    const appendEntered = new Promise<void>((resolve) => {
      entered = resolve
    })

    const appendReleased = new Promise<void>((resolve) => {
      release = resolve
    })

    const store = {
      ...inner,
      append: (runId, events, options) => {
        if (runId === blockedRunId && events.some((event) => event.type === 'go')) {
          blockedRunId = undefined

          return Effect.gen(function* () {
            entered()
            yield* Effect.promise(() => appendReleased)
            return yield* inner.append(runId, events, options)
          })
        }

        return inner.append(runId, events, options)
      },
    } satisfies typeof inner

    const waiter = { kind: 'isolated-waiter', name: 'isolated-waiter' }

    const waiterModule = defineRuntimeModule({
      definitions: [waiter],
      namespace: 'isolated-waiter',
      protocolVersion: '1.0.0',
      threads: {
        'isolated-waiter': defineThread({
          kind: 'isolated-waiter',
          shape: Schema.Struct({ done: Schema.Boolean }),
          initialState: () => ({ done: false }),
          step: (state, event) => (event.type === 'go' ? { done: true } : state),
          effects: (state) =>
            state.done ? [complete({ ok: true })] : [wait({ waitId: 'w1', on: { type: 'go' } })],
        }),
      },
    })

    const looms = createLooms({ modules: [waiterModule], store })
    const first = await looms.start(waiter, {})
    const second = await looms.start(waiter, {})
    blockedRunId = first.runId

    const firstSignal = looms.signal(first.runId, [
      { type: 'go', payload: {}, threadId: first.threadId },
    ])

    await appendEntered

    const secondState = await Promise.race([
      looms.signal(second.runId, [{ type: 'go', payload: {}, threadId: second.threadId }]),
      Bun.sleep(100).then(() => {
        throw new Error('independent run was blocked by another run ingress')
      }),
    ])

    expect(secondState.status).toBe('completed')
    release()
    expect((await firstSignal).status).toBe('completed')
    await looms.stop()
  })

  test('a second runtime can continue a parked run from the shared store', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)

    const waiter = { kind: 'waiter', name: 'actor-park' }

    const waiterModule = defineRuntimeModule({
      definitions: [waiter],
      namespace: 'actorpark',
      protocolVersion: '1.0.0',
      threads: {
        waiter: defineThread({
          kind: 'waiter',
          shape: Schema.Struct({ done: Schema.Boolean }),
          initialState: () => ({ done: false }),
          step: (state, event) => (event.type === 'go' ? { done: true } : state),
          effects: (state) =>
            state.done ? [complete({ ok: true })] : [wait({ waitId: 'w1', on: { type: 'go' } })],
        }),
      },
    })

    const a = createLooms({
      modules: [waiterModule],
      store,
    })

    const started = await a.start(waiter, {})
    expect(started.state.status).toBe('running')

    const b = createLooms({
      modules: [waiterModule],
      store,
    })

    const after = await b.signal(started.runId, [
      {
        type: 'go',
        payload: {},
        threadId: started.threadId,
        origin: { type: 'external' },
      },
    ])

    expect(after.status).toBe('completed')
    await a.stop()
    await b.stop()
  })

  test('wake writes no lease events onto the run log', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)

    const echo = defineAgent({
      name: 'clean-log',
      instructions: 'echo',
      runTurn: ({ input }) => ({
        message: { role: 'assistant', content: 'ok' },
        done: true,
        output: input,
      }),
    })

    const looms = createLooms({
      modules: [agent({ definitions: [echo] })],
      store,
    })

    const { runId, state } = await looms.start(echo, 'hi')
    expect(state.status).toBe('completed')

    const events = await Effect.runPromise(store.read(runId))
    expect(events.some((event) => event.type.startsWith('runtime.lease.'))).toBe(false)
    expect(events.some((event) => event.type === 'runtime.snapshot.taken')).toBe(false)
    await looms.stop()
  })

  test('parking writes a snapshot at the log tail so the next wake starts cold and cheap', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)

    const waiter = { kind: 'waiter', name: 'park-snap' }

    const waiterModule = defineRuntimeModule({
      definitions: [waiter],
      namespace: 'parksnap',
      protocolVersion: '1.0.0',
      threads: {
        waiter: defineThread({
          kind: 'waiter',
          shape: Schema.Struct({ done: Schema.Boolean }),
          initialState: () => ({ done: false }),
          step: (state, event) => (event.type === 'go' ? { done: true } : state),
          effects: (state) =>
            state.done ? [complete({ ok: true })] : [wait({ waitId: 'w1', on: { type: 'go' } })],
        }),
      },
    })

    const looms = createLooms({
      modules: [waiterModule],
      store,
      snapshotStore: snapshots,
    })

    const started = await looms.start(waiter, {})
    expect(started.state.status).toBe('running')

    const parked = await Effect.runPromise(snapshots.loadLatest(started.runId))
    expect(parked._tag).toBe('Some')
    const tailAfterPark = await Effect.runPromise(store.tail(started.runId))

    if (parked._tag === 'Some') {
      expect(parked.value.cursor).toBe(tailAfterPark)
      expect(parked.value.state.status).toBe('running')
    }

    const readFrom: number[] = []

    const counting: EventStore = {
      ...store,
      read: (runId, options) =>
        Effect.gen(function* () {
          readFrom.push(options?.fromSeq ?? 1)
          return yield* store.read(runId, options)
        }),
    }

    const looms2 = createLooms({
      modules: [waiterModule],
      store: counting,
      snapshotStore: snapshots,
    })

    const after = await looms2.signal(started.runId, [
      { type: 'go', payload: {}, threadId: started.threadId, origin: { type: 'external' } },
    ])

    expect(after.status).toBe('completed')
    // rescan + signal + wake each read once, all from just past the park snapshot.
    expect(readFrom.length).toBeLessThanOrEqual(3)
    expect(readFrom.every((fromSeq) => fromSeq === tailAfterPark + 1)).toBe(true)

    const cursors = await Effect.runPromise(snapshots.listCursors!(started.runId))
    expect(cursors.length).toBe(1)
    await looms.stop()
    await looms2.stop()
  })

  test('a cached cursor is dropped when the stream tail moves backwards', async () => {
    const first = await Effect.runPromise(makeMemoryEventStore)
    const second = await Effect.runPromise(makeMemoryEventStore)
    const runId = 'run_recreated'

    const started = (rootThreadId: string) =>
      createEvent(runId, {
        type: 'runtime.run.started',
        payload: { rootThreadId, kind: 'agent', definitionName: 'e', input: null },
        threadId: null,
        origin: { type: 'system' },
      })

    const probe = () =>
      createEvent(runId, {
        type: 'probe.event',
        payload: {},
        threadId: null,
        origin: { type: 'system' },
      })

    await Effect.runPromise(first.append(runId, [started('first'), probe(), probe()]))
    await Effect.runPromise(second.append(runId, [started('second')]))

    let inner = first

    const swappable: EventStore = {
      append: (storeRunId, events, options) => inner.append(storeRunId, events, options),
      read: (storeRunId, options) => inner.read(storeRunId, options),
      tail: (storeRunId) => inner.tail(storeRunId),
      bounds: (storeRunId) => inner.bounds!(storeRunId),
      subscribe: (storeRunId, options) => inner.subscribe(storeRunId, options),
      listRuns: inner.listRuns,
    }

    const echo = defineAgent({ name: 'recreated', instructions: 'echo' })

    const looms = createLooms({
      modules: [agent({ definitions: [echo] })],
      store: swappable,
      runCacheSize: 10,
    })

    const before = await looms.getRun(runId)
    expect(before.rootThreadId).toBe('first')

    inner = second
    const after = await looms.getRun(runId)
    expect(after.rootThreadId).toBe('second')
    await looms.stop()
  })

  test('pluggable WakeScheduler records schedule on park and cancel on completion', async () => {
    const scheduled: Array<{ runId: string; at: number }> = []
    const cancelled: string[] = []

    const fakeScheduler: WakeScheduler = {
      schedule: (runId, at) => Effect.sync(() => scheduled.push({ runId, at })).pipe(Effect.asVoid),
      cancel: (runId) => Effect.sync(() => cancelled.push(runId)).pipe(Effect.asVoid),
    }

    const targetTimerAt = Date.now() + 10_000

    const sleeper = defineWorkflow({
      name: 'sleeper-custom-scheduler',
      nodes: [
        {
          id: 'step1',
          run: (ctx) =>
            ctx.effects([
              wait({
                waitId: 'timer1',
                on: { timerAt: targetTimerAt },
              }),
            ]),
        },
      ],
    })

    const looms = createLooms({
      modules: [workflow({ definitions: [sleeper] })],
      scheduler: fakeScheduler,
      rescanTimers: false,
    })

    const { runId, state } = await looms.start(sleeper, {})
    expect(state.status).toBe('running')
    expect(scheduled.length).toBe(1)
    expect(scheduled[0]?.runId).toBe(runId)
    expect(scheduled[0]?.at).toBe(targetTimerAt)

    await looms.cancel(runId)
    expect(cancelled).toContain(runId)

    await looms.stop()
  })

  test('validates incoming signal events against catalog schemas and rejects invalid payloads', async () => {
    const testCatalog = defineEventCatalog('testmod', {
      ping: Schema.Struct({
        code: Schema.Finite,
      }),
    })

    const testMod = defineModule(
      {
        namespace: 'testmod',
        protocolVersion: '1.0.0',
        events: testCatalog,
      },
      () => ({}),
    )

    const echo = defineAgent({
      name: 'echo-test',
      instructions: 'echo',
      conversational: true,
      runTurn: ({ input }) => ({
        message: { role: 'assistant', content: 'done' },
        done: true,
        output: input,
      }),
    })

    const looms = createLooms({
      modules: [testMod, agent({ definitions: [echo] })],
    })

    const { runId } = await looms.start(echo, {})

    // Valid signal should succeed
    await looms.signal(runId, [
      {
        type: 'testmod.ping',
        payload: { code: 123 },
      },
    ])

    // Invalid signal should reject with InvalidEventError
    let threw = false

    try {
      await looms.signal(runId, [
        {
          type: 'testmod.ping',
          // @ts-expect-error deliberately passing invalid payload to verify runtime schema rejection
          payload: { code: 'not-a-number' },
        },
      ])
    } catch (err) {
      threw = true
      expect(err).toBeInstanceOf(InvalidEventError)
    }

    expect(threw).toBe(true)

    await looms.stop()
  })

  test('effect handler producing invalid event output becomes runtime.effect.failed', async () => {
    const schemaCatalog = defineEventCatalog('schematest', {
      validated: Schema.Struct({
        score: Schema.Finite,
      }),
    })

    const badOutputEffect = defineEffect({
      type: 'schematest.produceBad',
      placement: 'local',
      execute: () => [
        {
          type: 'schematest.validated',
          // @ts-expect-error deliberately producing invalid payload to verify runtime error conversion
          payload: { score: 'not-a-number' },
        },
      ],
    })

    const mod = defineRuntimeModule({
      namespace: 'schematest',
      protocolVersion: '1.0.0',
      events: schemaCatalog,
      effects: { produceBad: badOutputEffect },
    })

    const worker = defineWorkflow({
      name: 'bad-effect-worker',
      nodes: [
        {
          id: 'step1',
          run: (ctx) => ctx.effects([invoke(badOutputEffect, {})]),
        },
      ],
    })

    const looms = createLooms({
      modules: [workflow({ definitions: [worker] }), mod],
    })

    const { runId } = await looms.start(worker, {})
    const events = await looms.getEvents(runId)
    const effectFailed = events.find((e) => e.type === 'runtime.effect.failed')
    expect(effectFailed).toBeDefined()
    expect(Predicate.isObject(effectFailed?.payload)).toBe(true)

    if (
      Predicate.isObject(effectFailed?.payload) &&
      Predicate.isString(effectFailed.payload.error)
    ) {
      expect(effectFailed.payload.error).toContain(
        'Invalid payload for event "schematest.validated"',
      )
    }

    await looms.stop()
  })

  test('stale snapshot defaults to replay, emits stale observation, and heals the snapshot on next park', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)

    const counterCatalog = defineEventCatalog('stale', {
      bumped: Schema.Struct({ by: Schema.Finite }),
    })

    const CounterV2State = Schema.Struct({
      count: Schema.Finite,
      label: Schema.String,
    })

    const counterThread = defineThread({
      kind: 'stale.counter',
      shape: CounterV2State,
      initialState: () => ({ count: 0, label: 'v2' }),
      step: (state, event) =>
        event.type === 'stale.bumped' &&
        Predicate.isObject(event.payload) &&
        Predicate.isNumber(event.payload.by)
          ? { ...state, count: state.count + event.payload.by }
          : state,
      effects: () => [],
    })

    const counterDef = { kind: 'stale.counter', name: 'counter', version: '1.0.0' } as const

    const mod = defineRuntimeModule({
      namespace: 'stale',
      protocolVersion: '1.0.0',
      events: counterCatalog,
      threads: { 'stale.counter': counterThread },
      definitions: [{ kind: 'stale.counter', name: 'counter', version: '1.0.0', value: {} }],
    })

    const writer = createLooms({
      modules: [mod],
      store,
      snapshotStore: snapshots,
      snapshotEvery: 1,
    })

    const { runId, threadId } = await writer.start(counterDef, {})
    await writer.signal(runId, [{ type: 'stale.bumped', payload: { by: 3 } }])
    await writer.stop()

    // Overwrite the persisted snapshot with a v1 state missing the required `label` field.
    const saved = await Effect.runPromise(snapshots.loadLatest(runId))
    expect(saved._tag).toBe('Some')

    if (saved._tag !== 'Some') {
      return
    }

    const existingThread = saved.value.state.threads[threadId]
    expect(existingThread).toBeDefined()

    if (!existingThread) {
      return
    }

    const staleState = {
      ...saved.value.state,
      threads: {
        ...saved.value.state.threads,
        [threadId]: { ...existingThread, state: { count: 3 } },
      },
    }

    await Effect.runPromise(
      snapshots.save({
        ...saved.value,
        state: staleState,
        stateHash: hashRunState(staleState),
      }),
    )

    const observations: RuntimeObservation[] = []

    const reader = createLooms({
      modules: [mod],
      store,
      snapshotStore: snapshots,
      observer: { observe: (event) => void observations.push(event) },
    })

    // Default `onStaleSnapshot: 'replay'` discards the stale snapshot and replays the log.
    const afterSignal = await reader.signal(runId, [{ type: 'stale.bumped', payload: { by: 4 } }])
    expect(afterSignal.threads[threadId]?.state).toEqual({ count: 7, label: 'v2' })

    const staleLoad = observations.find(
      (obs) => obs.type === 'snapshot.load' && obs.outcome === 'stale',
    )

    expect(staleLoad).toBeDefined()

    // Parking after the wake wrote a healed snapshot matching the current schema.
    const healed = await Effect.runPromise(snapshots.loadLatest(runId))
    expect(healed._tag).toBe('Some')

    if (healed._tag === 'Some') {
      expect(healed.value.state.threads[threadId]?.state).toEqual({ count: 7, label: 'v2' })
    }

    await reader.stop()
  })

  test('onStaleSnapshot: fail rejects immediately with StaleSnapshotError', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)

    const StrictState = Schema.Struct({
      count: Schema.Finite,
      roster: Schema.Record(Schema.String, Schema.String),
    })

    const strictThread = defineThread({
      kind: 'strict.counter',
      shape: StrictState,
      initialState: () => ({ count: 0, roster: {} }),
      step: (state) => state,
      effects: () => [],
    })

    const strictDef = { kind: 'strict.counter', name: 'counter', version: '1.0.0' } as const

    const mod = defineRuntimeModule({
      namespace: 'strict',
      protocolVersion: '1.0.0',
      threads: { 'strict.counter': strictThread },
      definitions: [{ kind: 'strict.counter', name: 'counter', version: '1.0.0', value: {} }],
    })

    const writer = createLooms({
      modules: [mod],
      store,
      snapshotStore: snapshots,
      snapshotEvery: 1,
    })

    const { runId, threadId } = await writer.start(strictDef, {})
    await writer.stop()

    const saved = await Effect.runPromise(snapshots.loadLatest(runId))
    expect(saved._tag).toBe('Some')

    if (saved._tag !== 'Some') {
      return
    }

    const existingThread = saved.value.state.threads[threadId]
    expect(existingThread).toBeDefined()

    if (!existingThread) {
      return
    }

    const staleState = {
      ...saved.value.state,
      threads: {
        ...saved.value.state.threads,
        [threadId]: { ...existingThread, state: { count: 0 } },
      },
    }

    await Effect.runPromise(
      snapshots.save({
        ...saved.value,
        state: staleState,
        stateHash: hashRunState(staleState),
      }),
    )

    const observations: RuntimeObservation[] = []

    const reader = createLooms({
      modules: [mod],
      store,
      snapshotStore: snapshots,
      onStaleSnapshot: 'fail',
      observer: { observe: (event) => void observations.push(event) },
    })

    let caught: unknown

    try {
      await reader.getRun(runId)
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(StaleSnapshotError)

    if (caught instanceof StaleSnapshotError) {
      expect(caught.runId).toBe(runId)
      expect(caught.cursor).toBe(saved.value.cursor)
      expect(caught.threadId).toBe(threadId)
      expect(caught.kind).toBe('strict.counter')
      expect(caught.reason).toContain('roster')
      expect(caught.trimmedHead).toBeUndefined()
      expect(caught.message).toContain('Stale snapshot')
      expect(caught.message).toContain('roster')
    }

    expect(
      observations.some((obs) => obs.type === 'snapshot.load' && obs.outcome === 'stale'),
    ).toBe(true)

    await reader.stop()
  })

  test('stale snapshot with trimmed event log fails with StaleSnapshotError naming trimmedHead', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)

    const TrimmedState = Schema.Struct({
      count: Schema.Finite,
      requiredField: Schema.String,
    })

    const trimmedThread = defineThread({
      kind: 'trimmed.counter',
      shape: TrimmedState,
      initialState: () => ({ count: 0, requiredField: 'present' }),
      step: (state) => state,
      effects: () => [],
    })

    const trimmedDef = { kind: 'trimmed.counter', name: 'counter', version: '1.0.0' } as const

    const mod = defineRuntimeModule({
      namespace: 'trimmed',
      protocolVersion: '1.0.0',
      threads: { 'trimmed.counter': trimmedThread },
      definitions: [{ kind: 'trimmed.counter', name: 'counter', version: '1.0.0', value: {} }],
    })

    const writer = createLooms({
      modules: [mod],
      store,
      snapshotStore: snapshots,
      snapshotEvery: 1,
    })

    const { runId, threadId } = await writer.start(trimmedDef, {})
    await writer.stop()

    const saved = await Effect.runPromise(snapshots.loadLatest(runId))
    expect(saved._tag).toBe('Some')

    if (saved._tag !== 'Some') {
      return
    }

    const existingThread = saved.value.state.threads[threadId]
    expect(existingThread).toBeDefined()

    if (!existingThread) {
      return
    }

    const staleState = {
      ...saved.value.state,
      threads: {
        ...saved.value.state.threads,
        [threadId]: { ...existingThread, state: { count: 0 } },
      },
    }

    await Effect.runPromise(
      snapshots.save({
        ...saved.value,
        state: staleState,
        stateHash: hashRunState(staleState),
      }),
    )

    // Trim the entire log behind the stale snapshot so replay cannot recover from seq 1.
    await Effect.runPromise(store.trim!(runId, saved.value.cursor + 1))

    const reader = createLooms({
      modules: [mod],
      store,
      snapshotStore: snapshots,
      onStaleSnapshot: 'replay',
    })

    let caught: unknown

    try {
      await reader.getRun(runId)
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(StaleSnapshotError)

    if (caught instanceof StaleSnapshotError) {
      expect(caught.runId).toBe(runId)
      expect(caught.kind).toBe('trimmed.counter')
      expect(caught.reason).toContain('requiredField')
      expect(caught.trimmedHead).toBe(saved.value.cursor + 1)
      expect(caught.message).toContain(`trimmed at seq ${saved.value.cursor + 1}`)
    }

    await reader.stop()
  })
})
