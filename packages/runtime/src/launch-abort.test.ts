import { describe, expect, test } from 'bun:test'

import { Effect, Schema } from 'effect'

import {
  complete,
  defineEffect,
  defineEventCatalog,
  defineRuntimeModule,
  defineThread,
  invoke,
  runLauncherError,
  RunLauncherTag,
  wait,
  type LaunchRunArgs,
  type RunLauncher,
} from '@looms/core'

import { createLooms, type Looms } from './looms'

const CHILD = 'parent-child'

const catalog = defineEventCatalog('nursery', { launched: Schema.Struct({}) })

/** Launches one child, which its parent closes when it ends. */
function nursery(startToCloseTimeoutMs?: number) {
  const launchChild = defineEffect({
    type: 'nursery.launch',
    placement: 'local',
    retry: { maxAttempts: 1, startToCloseTimeoutMs },
    execute: (_input, ctx) =>
      Effect.gen(function* () {
        const launcher = yield* RunLauncherTag

        yield* launcher.launch({
          runId: CHILD,
          kind: 'child',
          definitionName: 'child',
          close: 'terminate',
        })

        return [{ type: 'nursery.launched', payload: {}, threadId: ctx.threadId }]
      }),
  })

  const parent = defineThread({
    kind: 'parent',
    initialState: () => ({ launched: false }),
    step: (state, event) =>
      event.type === 'nursery.launched' ? { ...state, launched: true } : state,
    effects: (state) => (state.launched ? [complete({})] : [invoke(launchChild, {}, 'launch')]),
  })

  const child = defineThread({
    kind: 'child',
    initialState: () => ({}),
    step: (state) => state,
    effects: () => [wait({ signal: 'never' }, 'forever')],
  })

  return defineRuntimeModule({
    namespace: 'nursery',
    protocolVersion: '1.0.0',
    events: catalog,
    threads: { parent, child },
    effects: { launch: launchChild },
    definitions: [
      { kind: 'parent', name: 'parent', version: 'v1' },
      { kind: 'child', name: 'child', version: 'v1' },
    ],
  })
}

interface Target {
  readonly launcher: RunLauncher
  /** The runs it was asked to cancel. */
  readonly canceled: string[]
}

/** A target that calls `launch` for each launch it is sent, and cancels runs of `looms`. */
function targetOf(looms: () => Looms, launch: (args: LaunchRunArgs) => Promise<void>): Target {
  const canceled: string[] = []

  return {
    canceled,
    launcher: {
      launch: (args) => Effect.tryPromise({ try: () => launch(args), catch: runLauncherError }),
      status: () => Effect.succeed(null),
      signal: () => Effect.void,
      cancel: (runId) =>
        Effect.tryPromise({
          try: async () => {
            canceled.push(runId)
            await looms().cancel(runId)
          },
          catch: runLauncherError,
        }),
    },
  }
}

const parentRef = { kind: 'parent', name: 'parent', version: 'v1' }

describe('a launch whose attempt ends before the target answers', () => {
  test('is recorded and its run canceled when the parent is canceled', async () => {
    const accepted = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()

    const target = targetOf(
      () => looms,
      async (args) => {
        await looms.launchRun({ ...args, runId: CHILD })
        accepted.resolve()
        await answer.promise
      },
    )

    const looms: Looms = createLooms({ modules: [nursery()], launcher: target.launcher })

    try {
      const started = looms.start(parentRef, {}, { runId: 'parent' })
      await accepted.promise

      const canceled = looms.cancel('parent')
      // Lets the cancel abort the attempt while the target still holds its answer.
      await Bun.sleep(20)
      answer.resolve()

      expect((await canceled).status).toBe('cancelled')
      await started

      const launched = (await looms.getEvents('parent')).filter(
        (event) => event.type === 'runtime.run.launched',
      )

      expect(launched).toHaveLength(1)
      expect(target.canceled).toContain(CHILD)
      expect((await looms.getRun(CHILD)).status).toBe('cancelled')
    } finally {
      await looms.stop()
    }
  })

  test('is not recorded when the target refuses it', async () => {
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()

    const target = targetOf(
      () => looms,
      async () => {
        asked.resolve()
        await answer.promise
      },
    )

    const looms: Looms = createLooms({ modules: [nursery()], launcher: target.launcher })

    try {
      const started = looms.start(parentRef, {}, { runId: 'parent' })
      await asked.promise

      const canceled = looms.cancel('parent')
      await Bun.sleep(20)
      answer.reject(new Error('unknown definition'))

      expect((await canceled).status).toBe('cancelled')
      await started

      const types = (await looms.getEvents('parent')).map((event) => event.type)

      expect(types).not.toContain('runtime.run.launched')
      expect(target.canceled).toEqual([])
    } finally {
      await looms.stop()
    }
  })

  test('is recorded and its run canceled when the attempt times out', async () => {
    const target = targetOf(
      () => looms,
      async (args) => {
        await looms.launchRun({ ...args, runId: CHILD })
        await Bun.sleep(60)
      },
    )

    const looms: Looms = createLooms({ modules: [nursery(20)], launcher: target.launcher })

    try {
      const { state } = await looms.start(parentRef, {}, { runId: 'parent' })
      const types = (await looms.getEvents('parent')).map((event) => event.type)

      expect(state.status).toBe('failed')
      expect(types).toContain('runtime.effect.timed_out')
      expect(types).toContain('runtime.run.launched')
      expect((await looms.getRun(CHILD)).status).toBe('cancelled')
    } finally {
      await looms.stop()
    }
  })
})
