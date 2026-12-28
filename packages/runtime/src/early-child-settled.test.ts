import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import {
  EventStoreTag,
  runLauncherError,
  type LaunchRunArgs,
  type RunLauncher,
  type RunState,
} from '@looms/core'
import { defineWorkflow, workflow } from '@looms/workflow'

import { createLooms, type Looms } from './looms'

const echo = defineWorkflow({
  name: 'echo',
  nodes: [{ id: 'out', run: (ctx) => ctx.input }],
  output: ({ results }) => results.out ?? null,
})

const fanout = defineWorkflow({
  name: 'fanout',
  childExecution: 'run',
  nodes: [{ id: 'items', run: (ctx) => ctx.fanout(echo, [1, 2, 3, 4], 4) }],
  output: ({ results }) => results.items ?? null,
})

const spawnThenNap = defineWorkflow({
  name: 'spawn-then-nap',
  childExecution: 'run',
  childClose: 'wait',
  nodes: [
    { id: 'child', run: (ctx) => ctx.spawn(echo, 7) },
    { id: 'nap', run: (ctx) => ctx.sleep(60_000) },
  ],
  edges: [{ sourceNodeId: 'child', targetNodeId: 'nap' }],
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

const settledCount = async (looms: Looms, runId: string) =>
  (await looms.getEvents(runId)).filter((event) => event.type === 'runtime.child.settled').length

/** A target that answers a launch only once the launched run has settled with its parent. */
function answersAfterSettling(looms: () => Looms): RunLauncher {
  const launch = async (args: LaunchRunArgs) => {
    const runId = args.runId ?? ''
    const parentRunId = args.launchedBy?.runId ?? ''

    await looms().launchRun({ ...args, runId })

    await until(
      () => looms().getEvents(parentRunId),
      (events) => events.some((event) => event.idempotencyKey === `child-settled:${runId}`),
    )
  }

  return {
    launch: (args) => Effect.tryPromise({ try: () => launch(args), catch: runLauncherError }),
    status: () => Effect.succeed(null),
    cancel: (runId) =>
      Effect.tryPromise({ try: () => looms().cancel(runId), catch: runLauncherError }).pipe(
        Effect.asVoid,
      ),
    signal: (runId, events, options) =>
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
      }),
  }
}

function rootOutput(state: RunState) {
  return state.rootThreadId ? state.threads[state.rootThreadId]?.output : undefined
}

function quickChildren(): Looms {
  const looms: Looms = createLooms({
    modules: [workflow({ definitions: [echo, fanout, spawnThenNap] })],
    launcher: answersAfterSettling(() => looms),
  })

  return looms
}

describe('a child run that settles before its launch is recorded', () => {
  test('still completes the wait its parent registers for it', async () => {
    const looms = quickChildren()

    try {
      await looms.launchRun({ kind: 'workflow', definitionName: 'fanout', runId: 'parent' })

      const state = await until(
        () => looms.getRun('parent'),
        (run) => run.status !== 'running',
      )

      const satisfied = (await looms.getEvents('parent')).filter(
        (event) => event.type === 'runtime.wait.satisfied',
      )

      expect(await settledCount(looms, 'parent')).toBe(4)
      expect(state.status).toBe('completed')
      expect(rootOutput(state)).toEqual([1, 2, 3, 4])
      expect(satisfied).toHaveLength(4)
      expect(state.earlySettlements).toEqual({})
    } finally {
      await looms.stop()
    }
  })

  test('does not hold up canceling a parent that waits for its children to close', async () => {
    const looms = quickChildren()

    try {
      await looms.launchRun({ kind: 'workflow', definitionName: 'spawn-then-nap', runId: 'parent' })

      const napping = await until(
        () => looms.getRun('parent'),
        (run) => Object.values(run.waits).some((wait) => 'timerAt' in wait.on),
      )

      expect(Object.values(napping.waits)).toHaveLength(1)
      expect(await settledCount(looms, 'parent')).toBe(1)
      expect(napping.launchedRuns).toEqual([])
      expect((await looms.cancel('parent')).status).toBe('cancelled')
    } finally {
      await looms.stop()
    }
  })
})
