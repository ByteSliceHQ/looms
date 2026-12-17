import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import {
  complete,
  defineEffect,
  defineRuntimeModule,
  defineThread,
  invoke,
  wait,
  type EventInput,
} from '@looms/core'

import { createLooms, type EffectWorkerTask } from './index'

const definition = { kind: 'fan-out', name: 'fan-out', value: { kind: 'fan-out', name: 'fan-out' } }

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time')
    }

    await Bun.sleep(5)
  }
}

/** A worker effect and a slow local effect that one step schedules together. */
function fanOut() {
  let releaseLocal: (() => void) | undefined
  let localStarted = false

  const remote = defineEffect({
    type: 'fan.remote',
    placement: 'worker',
    retry: { maxAttempts: 1 },
  })

  const slow = defineEffect({
    type: 'fan.local',
    placement: 'local',
    retry: { maxAttempts: 1 },
    execute: () =>
      Effect.promise(
        () =>
          new Promise<ReadonlyArray<EventInput>>((resolve) => {
            localStarted = true
            releaseLocal = () => resolve([{ type: 'fan.localDone', payload: {} }])
          }),
      ),
  })

  const module = defineRuntimeModule({
    namespace: 'fan',
    protocolVersion: '1.0.0',
    effects: { remote, slow },
    threads: {
      'fan-out': defineThread({
        kind: 'fan-out',
        initialState: () => ({ remote: false, local: false }),
        step: (state, event) => {
          if (event.type === 'fan.remoteDone') {
            return { ...state, remote: true }
          }

          if (event.type === 'fan.localDone') {
            return { ...state, local: true }
          }

          return state
        },
        effects: (state) =>
          state.remote && state.local
            ? [complete({ ok: true })]
            : [
                ...(state.remote ? [] : [invoke(remote, {}, 'remote')]),
                ...(state.local ? [] : [invoke(slow, {}, 'local')]),
              ],
      }),
    },
    definitions: [definition],
  })

  return {
    module,
    localStarted: () => localStarted,
    releaseLocal: () => releaseLocal?.(),
  }
}

describe('worker callbacks while a local effect runs', () => {
  test('a worker attempt is started without waiting for a sibling local effect', async () => {
    const dispatched: EffectWorkerTask[] = []
    const fan = fanOut()

    const looms = createLooms({
      modules: [fan.module],
      worker: { dispatch: (task) => dispatched.push(task) },
    })

    const run = looms.start(definition, {})
    await waitFor(() => dispatched.length === 1 && fan.localStarted())
    const [task] = dispatched

    if (task === undefined) {
      throw new Error('no task dispatched')
    }

    const identity = { effectId: task.effectId, attempt: task.attempt }

    // The local effect is still running. The worker's start must be answered now, not once the
    // local effect has finished and the wake has parked.
    const started = await Promise.race([
      looms.workerCallback(task.runId, { ...identity, kind: 'started' }),
      Bun.sleep(500).then(() => 'held' as const),
    ])

    expect(started).not.toBe('held')
    expect(started).toMatchObject({ status: 'accepted' })

    // The worker's completion is likewise answered while the local effect runs, and the run the
    // wake is driving picks it up.
    const completed = await Promise.race([
      looms.workerCallback(task.runId, {
        ...identity,
        kind: 'complete',
        events: [{ type: 'fan.remoteDone', payload: {} }],
      }),
      Bun.sleep(500).then(() => 'held' as const),
    ])

    expect(completed).toMatchObject({ status: 'accepted' })

    fan.releaseLocal()
    await run

    const final = await looms.getRun(task.runId)
    expect(final.status).toBe('completed')
    await looms.stop()
  })

  test('a step waits before its worker attempt can answer, however fast the worker is', async () => {
    // A step that invokes a worker effect and waits for the event its worker signals: the wait
    // must be registered before the worker can start, or a fast worker's event lands first and
    // the run waits for it forever.
    const remote = defineEffect({
      type: 'quick.remote',
      placement: 'worker',
      retry: { maxAttempts: 1 },
    })

    const module = defineRuntimeModule({
      namespace: 'quick',
      protocolVersion: '1.0.0',
      effects: { remote },
      threads: {
        quick: defineThread({
          kind: 'quick',
          initialState: () => ({ done: false }),
          step: (state, event) =>
            event.type === 'runtime.wait.satisfied' ? { done: true } : state,
          effects: (state, ctx) =>
            state.done
              ? [complete({ ok: true })]
              : [
                  invoke(remote, {}, 'remote'),
                  wait({ waitId: `${ctx.threadId}:answer`, on: { type: 'quick.answered' } }),
                ],
        }),
      },
      definitions: [{ kind: 'quick', name: 'quick', value: { kind: 'quick', name: 'quick' } }],
    })

    let settled: Promise<unknown> | undefined

    const looms = createLooms({
      modules: [module],
      worker: {
        dispatch: (task) => {
          settled = (async () => {
            await Promise.resolve()
            const identity = { effectId: task.effectId, attempt: task.attempt }
            await looms.workerCallback(task.runId, { ...identity, kind: 'started' })
            await looms.signal(task.runId, [{ type: 'quick.answered', payload: {} }])
            await looms.workerCallback(task.runId, { ...identity, kind: 'complete', events: [] })
          })()
        },
      },
    })

    const started = await looms.start({ kind: 'quick', name: 'quick', value: {} }, {})
    await waitFor(() => settled !== undefined)
    await settled

    let status = (await looms.getRun(started.runId)).status
    const deadline = Date.now() + 1_000

    while (status !== 'completed' && Date.now() < deadline) {
      await Bun.sleep(5)
      status = (await looms.getRun(started.runId)).status
    }

    expect(status).toBe('completed')
    await looms.stop()
  })
})
