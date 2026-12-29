import { describe, expect, test } from 'bun:test'

import { Effect, Option } from 'effect'

import {
  childSettledKey,
  EventStoreTag,
  makeMemoryEventStore,
  makeMemorySnapshotStore,
  runLauncherError,
  type ChildClose,
  type RunLauncher,
  type SnapshotStore,
} from '@looms/core'
import { defineWorkflow, workflow } from '@looms/workflow'

import { createLooms, type Looms } from './looms'

const PARENT = 'parent'

/** More cancels than any of these runs needs. A host refuses a chain of calls that goes on. */
const CALL_LIMIT = 20

const quick = defineWorkflow({
  name: 'quick',
  nodes: [{ id: 'out', run: () => 7 }],
})

const sleepy = defineWorkflow({
  name: 'sleepy',
  nodes: [{ id: 'nap', run: (ctx) => ctx.sleep(60_000) }],
})

const spawnThenNap = (close: ChildClose) =>
  defineWorkflow({
    name: `spawn-then-nap-${close}`,
    childExecution: 'run',
    childClose: close,
    nodes: [
      { id: 'child', run: (ctx) => ctx.spawn(quick, {}) },
      { id: 'nap', run: (ctx) => ctx.sleep(60_000) },
    ],
    edges: [{ sourceNodeId: 'child', targetNodeId: 'nap' }],
  })

const spawnSleepy = defineWorkflow({
  name: 'spawn-sleepy',
  childExecution: 'run',
  nodes: [{ id: 'child', run: (ctx) => ctx.spawn(sleepy, {}) }],
})

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 2_000
  let value = await read()

  while (!done(value) && Date.now() < deadline) {
    await Bun.sleep(5)
    value = await read()
  }

  return value
}

interface Target {
  readonly launcher: RunLauncher
  /** The runs it was asked to cancel. */
  readonly canceled: string[]
}

/** Reaches the runs of `looms` the way a host that keeps each run in its own object does. */
function targetOf(looms: () => Looms, signal?: RunLauncher['signal']): Target {
  const canceled: string[] = []

  const accept: RunLauncher['signal'] = (runId, events, options) =>
    Effect.tryPromise({
      try: async () => {
        const { runtime, store } = await looms().ready()

        await Effect.runPromise(
          runtime
            .accept(runId, events, { ...options, coalesce: true })
            .pipe(Effect.provideService(EventStoreTag, store)),
        )
      },
      catch: runLauncherError,
    })

  return {
    canceled,
    launcher: {
      launch: (args) =>
        Effect.tryPromise({ try: () => looms().launchRun(args), catch: runLauncherError }).pipe(
          Effect.asVoid,
        ),
      status: () => Effect.succeed(null),
      signal: signal ?? accept,
      cancel: (runId) =>
        Effect.tryPromise({
          try: async () => {
            canceled.push(runId)

            if (canceled.length > CALL_LIMIT) {
              throw new Error('Subrequest depth limit exceeded')
            }

            await looms().cancel(runId)
          },
          catch: runLauncherError,
        }),
    },
  }
}

/** Put a settled child back in the saved state's open runs, as releases up to 0.43.2 saved it. */
async function reopenInSnapshot(snapshots: SnapshotStore, close: ChildClose): Promise<string> {
  const saved = Option.getOrThrow(await Effect.runPromise(snapshots.loadLatest(PARENT)))
  const prefix = childSettledKey('')
  const settledKey = saved.state.processedIdempotencyKeys.find((key) => key.startsWith(prefix))
  const childRunId = settledKey?.slice(prefix.length) ?? ''

  expect(childRunId).not.toBe('')
  expect(saved.state.launchedRuns).toEqual([])

  await Effect.runPromise(
    snapshots.save({
      ...saved,
      state: { ...saved.state, launchedRuns: [{ runId: childRunId, close }] },
    }),
  )

  return childRunId
}

describe('closing a run whose saved state still lists a settled child as open', () => {
  test.each(['terminate', 'wait'] as const)('ends with close: %s', async (close) => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshotStore = await Effect.runPromise(makeMemorySnapshotStore)
    const parent = spawnThenNap(close)
    const modules = [workflow({ definitions: [quick, parent] })]

    const before: Looms = createLooms({
      modules,
      store,
      snapshotStore,
      launcher: targetOf(() => before).launcher,
    })

    await before.launch(parent, {}, { runId: PARENT })

    await until(
      () => before.getRun(PARENT),
      (run) => Object.values(run.waits).some((wait) => 'timerAt' in wait.on),
    )

    await before.stop()
    await reopenInSnapshot(snapshotStore, close)

    const target = targetOf(() => looms)

    const looms: Looms = createLooms({
      modules,
      store,
      snapshotStore,
      launcher: target.launcher,
    })

    try {
      const state = await looms.cancel(PARENT)

      expect(state.status).toBe('cancelled')
      expect(state.launchedRuns).toEqual([])
      expect(target.canceled).toEqual([])
    } finally {
      await looms.stop()
    }
  })
})

describe('closing a run whose child answers without settling', () => {
  test('cancels the child once in a wake', async () => {
    const target = targetOf(
      () => looms,
      // Wakes the parent, as any answer does, and records nothing.
      (runId) =>
        Effect.tryPromise({
          try: async () => {
            const { runtime, store } = await looms.ready()

            await Effect.runPromise(
              runtime
                .accept(runId, [], { coalesce: true })
                .pipe(Effect.provideService(EventStoreTag, store)),
            )
          },
          catch: runLauncherError,
        }),
    )

    const looms: Looms = createLooms({
      modules: [workflow({ definitions: [sleepy, spawnSleepy] })],
      launcher: target.launcher,
    })

    try {
      await looms.launch(spawnSleepy, {}, { runId: PARENT })

      const running = await until(
        () => looms.getRun(PARENT),
        (run) => run.launchedRuns.length > 0,
      )

      const children = running.launchedRuns.map((run) => run.runId)

      expect(children).toHaveLength(1)
      expect((await looms.cancel(PARENT)).status).toBe('cancelled')
      expect(target.canceled).toEqual(children)
    } finally {
      await looms.stop()
    }
  })
})
