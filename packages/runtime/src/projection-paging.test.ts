import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import {
  createEvent,
  defineProjection,
  EVENT_PAGE_SIZE,
  EventStoreTag,
  makeMemoryEventStore,
  type EventStore,
} from '@looms/core'

import { createRuntime } from './runtime'

const counted = defineProjection({
  name: 'counted',
  initialState: 0,
  reduce: (state: number) => state + 1,
})

describe('projecting a long run', () => {
  // A session's log outgrew the 128 MB its Durable Object may use, and reading it whole to build
  // one projection took the object down each time it was asked for.
  test('never holds more than a page of the log', async () => {
    const memory = await Effect.runPromise(makeMemoryEventStore)
    const count = EVENT_PAGE_SIZE * 4 + 3
    let largest = 0

    const store: EventStore = {
      ...memory,
      readStream: undefined,
      read: (runId, options) =>
        memory.read(runId, options).pipe(
          Effect.tap((page) =>
            Effect.sync(() => {
              largest = Math.max(largest, page.length)
            }),
          ),
        ),
    }

    await Effect.runPromise(
      memory.append(
        'run_1',
        Array.from({ length: count }, () => createEvent('run_1', { type: 'note', payload: {} })),
      ),
    )

    const total = await Effect.runPromise(
      createRuntime({ modules: [] })
        .project('run_1', counted)
        .pipe(Effect.provideService(EventStoreTag, store)),
    )

    expect(total).toBe(count)
    expect(largest).toBe(EVENT_PAGE_SIZE)
  })
})
