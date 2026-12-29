import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import { createEvent, makeMemoryEventStore, type EventEnvelope } from '@looms/core'
import { bunSqliteExec } from '@looms/core/bun-sqlite'

import { createProjectorDelivery } from './delivery'
import { ReplicaGapError, type Projector } from './projector'
import { sqliteProjectorCursorStore } from './sqlite-delivery'

function event(runId: string, value: number) {
  return createEvent(runId, {
    type: 'test.projector.event',
    payload: { value },
    threadId: null,
    origin: { type: 'system' },
  })
}

describe('projector delivery', () => {
  test('recovers events appended before projection starts', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    const seen: number[] = []

    const projector: Projector = {
      name: 'search',
      version: '1',
      project: async (events) => {
        seen.push(...events.map((item) => item.seq))
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
    )

    await Effect.runPromise(delivery.deliver('run_1'))

    expect(seen).toEqual([1])
    expect((await Effect.runPromise(delivery.status('run_1')))[0]?.cursor).toBe(1)
  })

  test('reports when delivery is next due without initializing', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    let time = 1_000
    let failures = 1
    let inits = 0

    const projector: Projector = {
      name: 'search',
      version: '1',
      init: async () => {
        inits += 1
      },
      project: async () => {
        if (failures-- > 0) {
          throw new Error('temporary outage')
        }
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
      { now: () => time, initialRetryMs: 100 },
    )

    expect(await Effect.runPromise(delivery.nextDueAt('run_1'))).toBeNull()

    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    expect(await Effect.runPromise(delivery.nextDueAt('run_1'))).toBe(1_000)
    expect(inits).toBe(0)

    await Effect.runPromise(delivery.deliver('run_1'))

    expect(await Effect.runPromise(delivery.nextDueAt('run_1'))).toBe(1_100)

    time = 1_100
    await Effect.runPromise(delivery.deliver('run_1'))

    expect(await Effect.runPromise(delivery.nextDueAt('run_1'))).toBeNull()
  })

  test('durably retries and recovers without advancing on failure', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1), event('run_1', 2)]))

    let time = 1_000
    let failures = 1
    const seen: number[] = []

    const projector: Projector = {
      name: 'search',
      version: '1',
      project: async (events: readonly EventEnvelope[]) => {
        if (failures-- > 0) {
          throw new Error('temporary outage')
        }

        seen.push(...events.map((item) => item.seq))
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
      { now: () => time, initialRetryMs: 100 },
    )

    await Effect.runPromise(delivery.deliver('run_1'))

    expect((await Effect.runPromise(delivery.status('run_1')))[0]).toMatchObject({
      cursor: 0,
      state: 'retrying',
      attempts: 1,
      nextRetryAt: 1_100,
    })

    await Effect.runPromise(delivery.deliver('run_1'))
    expect(seen).toEqual([])

    time = 1_100
    await Effect.runPromise(delivery.deliver('run_1'))
    expect(seen).toEqual([1, 2])

    expect((await Effect.runPromise(delivery.status('run_1')))[0]).toMatchObject({
      cursor: 2,
      state: 'idle',
      attempts: 0,
    })
  })

  test('initializes once and does not redeliver an advanced cursor', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    let initCalls = 0
    let projectCalls = 0

    const projector: Projector = {
      name: 'search',
      version: '1',
      init: async () => {
        initCalls += 1
      },
      project: async () => {
        projectCalls += 1
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
    )

    await Effect.runPromise(delivery.deliver('run_1'))
    await Effect.runPromise(delivery.deliver('run_1'))

    expect(initCalls).toBe(1)
    expect(projectCalls).toBe(1)
  })

  test('skips init when the event log is empty', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    let initCalls = 0
    let projectCalls = 0

    const projector: Projector = {
      name: 'search',
      version: '1',
      init: async () => {
        initCalls += 1
      },
      project: async () => {
        projectCalls += 1
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
    )

    await Effect.runPromise(delivery.deliver('run_new'))

    expect(initCalls).toBe(0)
    expect(projectCalls).toBe(0)
  })

  test('skips init when the cursor is already caught up', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    let initCalls = 0
    let projectCalls = 0

    const projector: Projector = {
      name: 'search',
      version: '1',
      init: async () => {
        initCalls += 1
      },
      project: async () => {
        projectCalls += 1
      },
    }

    const cursors = sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:')))
    const delivery = createProjectorDelivery(source, [projector], cursors)

    await Effect.runPromise(delivery.deliver('run_1'))
    expect(initCalls).toBe(1)
    expect(projectCalls).toBe(1)

    await Effect.runPromise(delivery.deliver('run_1'))
    expect(initCalls).toBe(1)
    expect(projectCalls).toBe(1)
  })

  test('projects each page in one call', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)

    await Effect.runPromise(
      source.append('run_1', [event('run_1', 1), event('run_1', 2), event('run_1', 3)]),
    )

    const batches: number[][] = []

    const projector: Projector = {
      name: 'search',
      version: '1',
      project: async (events) => {
        batches.push(events.map((item) => item.seq))
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
      { batchSize: 2 },
    )

    await Effect.runPromise(delivery.deliver('run_1'))

    expect(batches).toEqual([[1, 2], [3]])
  })

  test('retries init after it rejects', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    let initCalls = 0
    const seen: number[] = []

    const projector: Projector = {
      name: 'search',
      version: '1',
      init: async () => {
        initCalls += 1

        if (initCalls === 1) {
          throw new Error('cold start')
        }
      },
      project: async (events) => {
        seen.push(...events.map((item) => item.seq))
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
    )

    await Effect.runPromise(delivery.deliver('run_1'))
    expect((await Effect.runPromise(delivery.status('run_1')))[0]?.state).toBe('retrying')

    await Effect.runPromise(delivery.deliver('run_1', { force: true }))

    expect(initCalls).toBe(2)
    expect(seen).toEqual([1])
  })

  test('ignores a stale failure behind an advanced cursor', async () => {
    const cursors = sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:')))
    const projector: Projector = { name: 'search', version: '1', project: async () => {} }

    await Effect.runPromise(cursors.advance('run_1', projector, 10, 1))

    await Effect.runPromise(
      cursors.fail('run_1', projector, {
        attempts: 1,
        failedSeq: 5,
        nextRetryAt: 100,
        error: 'late',
        now: 2,
      }),
    )

    expect(await Effect.runPromise(cursors.get('run_1', projector))).toMatchObject({
      cursor: 10,
      state: 'idle',
      attempts: 0,
    })
  })

  test('requeues a dead-lettered event', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    let failing = true
    const seen: number[] = []

    const projector: Projector = {
      name: 'search',
      version: '2',
      project: async ([item]) => {
        if (failing) {
          throw new Error('poison')
        }

        seen.push(item!.seq)
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
      { maxAttempts: 1 },
    )

    await Effect.runPromise(delivery.deliver('run_1'))
    expect((await Effect.runPromise(delivery.status('run_1')))[0]?.state).toBe('dead-letter')

    failing = false
    await Effect.runPromise(delivery.requeue('run_1', 'search', '2'))

    expect(seen).toEqual([1])

    expect((await Effect.runPromise(delivery.status('run_1')))[0]).toMatchObject({
      cursor: 1,
      state: 'idle',
    })
  })

  test('keeps trying through an outage of any length, and delivers in order after it', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    let time = 0
    let down = true
    let tries = 0
    const seen: number[] = []
    const observed: string[] = []

    const projector: Projector = {
      name: 'index',
      version: '1',
      project: async (events) => {
        tries += 1

        if (down) {
          throw new Error('connection refused')
        }

        seen.push(...events.map((each) => each.seq))
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
      { now: () => time, observer: { observe: ({ type }) => void observed.push(type) } },
    )

    await Effect.runPromise(delivery.deliver('run_1'))

    // An hour of it. Each wait doubles, up to five minutes.
    while (time < 60 * 60_000) {
      const due = await Effect.runPromise(delivery.nextDueAt('run_1'))

      expect(due).not.toBeNull()
      expect((due ?? 0) - time).toBeLessThanOrEqual(5 * 60_000)

      time = due ?? time
      await Effect.runPromise(delivery.deliver('run_1'))
    }

    expect(tries).toBeGreaterThan(8)
    expect(observed).not.toContain('projector.dead-letter')

    await Effect.runPromise(source.append('run_1', [event('run_1', 2)]))
    down = false
    time = (await Effect.runPromise(delivery.nextDueAt('run_1'))) ?? time
    await Effect.runPromise(delivery.deliver('run_1'))

    expect(seen).toEqual([1, 2])
  })

  test('a run given up on under an earlier limit is owed again without one', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))
    const cursors = sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:')))
    let down = true
    const seen: number[] = []

    const projector: Projector = {
      name: 'index',
      version: '1',
      project: async (events) => {
        if (down) {
          throw new Error('connection refused')
        }

        seen.push(...events.map((each) => each.seq))
      },
    }

    const limited = createProjectorDelivery(source, [projector], cursors, { maxAttempts: 1 })
    await Effect.runPromise(limited.deliver('run_1'))
    expect(await Effect.runPromise(limited.nextDueAt('run_1'))).toBeNull()

    down = false
    const unlimited = createProjectorDelivery(source, [projector], cursors)
    expect(await Effect.runPromise(unlimited.nextDueAt('run_1'))).not.toBeNull()
    await Effect.runPromise(unlimited.deliver('run_1'))

    expect(seen).toEqual([1])
  })

  test('re-registers a future retry deadline after reconstruction', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_recover', [event('run_recover', 1)]))
    const database = new Database(':memory:')
    const cursors = sqliteProjectorCursorStore(bunSqliteExec(database))
    let time = 5_000

    const projector: Projector = {
      name: 'recoverable',
      version: '1',
      project: async () => {
        throw new Error('outage')
      },
    }

    const first = createProjectorDelivery(source, [projector], cursors, {
      now: () => time,
      initialRetryMs: 250,
    })

    await Effect.runPromise(first.deliver('run_recover'))

    const scheduled: number[] = []

    const reconstructed = createProjectorDelivery(source, [projector], cursors, {
      now: () => time,
      scheduleRetry: (at) =>
        Effect.sync(() => {
          scheduled.push(at)
        }),
    })

    expect(await Effect.runPromise(reconstructed.recover('run_recover'))).toBe(1)
    expect(scheduled).toEqual([5_250])

    time = 5_250
    await Effect.runPromise(reconstructed.recover('run_recover'))
    expect((await Effect.runPromise(reconstructed.status('run_recover')))[0]?.attempts).toBe(2)
  })

  test('delivers independent projectors concurrently', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_parallel', [event('run_parallel', 1)]))

    const releaseSlow = Promise.withResolvers<void>()
    const started: string[] = []

    const slow: Projector = {
      name: 'slow',
      version: '1',
      project: async () => {
        started.push('slow')
        await releaseSlow.promise
      },
    }

    const fast: Projector = {
      name: 'fast',
      version: '1',
      project: async () => {
        started.push('fast')
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [slow, fast],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
    )

    const pending = Effect.runPromise(delivery.deliver('run_parallel'))
    await Bun.sleep(10)

    expect(started).toEqual(['slow', 'fast'])

    releaseSlow.resolve()
    await pending
  })

  test('asks a slow projector once more, however often delivery is asked for meanwhile', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)

    const append = (value: number) =>
      Effect.runPromise(source.append('run_slow', [event('run_slow', value)]))

    const release = Promise.withResolvers<void>()
    const pages: number[][] = []

    const slow: Projector = {
      name: 'slow',
      version: '1',
      project: async (events) => {
        pages.push(events.map((item) => item.seq))
        await release.promise
      },
    }

    const delivery = createProjectorDelivery(
      source,
      [slow],
      sqliteProjectorCursorStore(bunSqliteExec(new Database(':memory:'))),
    )

    await append(1)
    const asked = [Effect.runPromise(delivery.deliver('run_slow'))]
    await Bun.sleep(10)

    for (const value of [2, 3, 4]) {
      await append(value)
      asked.push(Effect.runPromise(delivery.deliver('run_slow')))
    }

    release.resolve()
    await Promise.all(asked)

    expect(pages).toEqual([[1], [2, 3, 4]])
  })

  test('rewinds to the projector position when the copy is behind the cursor', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)

    await Effect.runPromise(
      source.append(
        'run_1',
        [1, 2, 3, 4].map((value) => event('run_1', value)),
      ),
    )

    let copied = 0
    const seen: number[] = []

    const projector: Projector = {
      name: 'postgres-replica',
      version: '1',
      position: async () => copied,
      project: async (events) => {
        const first = events[0]

        if (first && first.seq > copied + 1) {
          throw new ReplicaGapError({ runId: 'run_1', replicatedSeq: copied, batchFrom: first.seq })
        }

        for (const item of events) {
          if (item.seq > copied) {
            copied = item.seq
            seen.push(item.seq)
          }
        }
      },
    }

    const database = new Database(':memory:')

    const delivery = createProjectorDelivery(
      source,
      [projector],
      sqliteProjectorCursorStore(bunSqliteExec(database)),
    )

    await Effect.runPromise(delivery.deliver('run_1'))
    expect(seen).toEqual([1, 2, 3, 4])

    copied = 1
    database.run(`UPDATE looms_projector_delivery SET cursor = 4 WHERE run_id = 'run_1'`)
    await Effect.runPromise(delivery.deliver('run_1'))

    expect(copied).toBe(4)
    expect(seen).toEqual([1, 2, 3, 4, 2, 3, 4])
  })

  test('does not rewind forever when the copy stays behind', async () => {
    const source = await Effect.runPromise(makeMemoryEventStore)
    await Effect.runPromise(source.append('run_1', [event('run_1', 1)]))

    const projector: Projector = {
      name: 'postgres-replica',
      version: '1',
      position: async () => 0,
      project: async () => {
        throw new ReplicaGapError({ runId: 'run_1', replicatedSeq: 0, batchFrom: 1 })
      },
    }

    const database = new Database(':memory:')
    const cursors = sqliteProjectorCursorStore(bunSqliteExec(database))
    await Effect.runPromise(cursors.advance('run_1', projector, 5, 1))

    const delivery = createProjectorDelivery(source, [projector], cursors)
    await Effect.runPromise(delivery.deliver('run_1'))

    expect((await Effect.runPromise(delivery.status('run_1')))[0]?.state).toBe('retrying')
  })
})
