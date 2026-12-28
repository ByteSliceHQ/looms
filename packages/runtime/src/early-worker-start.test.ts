import { describe, expect, test } from 'bun:test'

import {
  complete,
  defineEffect,
  defineRuntimeModule,
  defineThread,
  invoke,
  type RetryPolicy,
} from '@looms/core'

import { createLooms, type EffectWorker, type EffectWorkerTask, type Looms } from './index'

const definition = { kind: 'early', name: 'early', value: { kind: 'early', name: 'early' } }

/** Far apart, so a test that waits out the wrong one is told from one that waits out neither. */
const SCHEDULE_TO_START_MS = 150
const START_TO_CLOSE_MS = 5_000

const RETRY: RetryPolicy = {
  maxAttempts: 2,
  backoffMs: 5,
  scheduleToStartTimeoutMs: SCHEDULE_TO_START_MS,
  startToCloseTimeoutMs: START_TO_CLOSE_MS,
}

interface Send {
  readonly looms: Looms
  readonly task: EffectWorkerTask
  readonly identity: { readonly effectId: string; readonly attempt: number }
}

/**
 * A run of one worker step. `during` is what happens while the send of an attempt has not been
 * answered yet, as when a worker already waiting on the transport takes the task at once. The
 * send is answered when it returns, and rejected when it throws.
 */
async function startStep(
  during: (send: Send) => Promise<void>,
  dispatchSemantics: EffectWorker['dispatchSemantics'] = 'acknowledged',
) {
  const remote = defineEffect({ type: 'early.remote', placement: 'worker', retry: RETRY })

  const module = defineRuntimeModule({
    namespace: 'early',
    protocolVersion: '1.0.0',
    effects: { remote },
    threads: {
      early: defineThread({
        kind: 'early',
        initialState: () => ({ done: false }),
        step: (state, event) => (event.type === 'early.done' ? { done: true } : state),
        effects: (state) =>
          state.done ? [complete({ ok: true })] : [invoke(remote, {}, 'remote')],
      }),
    },
    definitions: [definition],
  })

  const sent: EffectWorkerTask[] = []

  const looms: Looms = createLooms({
    modules: [module],
    worker: {
      dispatchSemantics,
      handles: ['early.remote'],
      dispatch: (task) => {
        sent.push(task)
        const identity = { effectId: task.effectId, attempt: task.attempt }
        return during({ looms, task, identity })
      },
    },
  })

  const { runId } = await looms.start(definition, {})
  const attempts = () => sent.map((task) => task.attempt)
  const types = async () => (await looms.getEvents(runId)).map((event) => event.type)

  const finish = async ({ effectId, attempt }: Send['identity']) =>
    looms.workerCallback(runId, {
      effectId,
      attempt,
      kind: 'complete',
      events: [{ type: 'early.done', payload: {} }],
    })

  const status = async () => (await looms.getRun(runId)).status

  return { looms, runId, attempts, types, finish, status }
}

async function eventually(condition: () => Promise<boolean>, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time')
    }

    await Bun.sleep(5)
  }
}

describe('a worker that reports on an attempt before its send is answered', () => {
  test('is accepted, and keeps the attempt past the schedule-to-start timeout', async () => {
    const answers: string[] = []
    let identity: Send['identity'] | undefined

    const step = await startStep(async (send) => {
      identity = send.identity

      const started = await send.looms.workerCallback(send.task.runId, {
        ...send.identity,
        kind: 'started',
      })

      answers.push(started.status)
    })

    // The step works for longer than a step may wait to start. The answer to its send must not
    // put it back to waiting, or it would be timed out and sent again while it runs.
    await Bun.sleep(SCHEDULE_TO_START_MS * 2)
    expect(answers).toEqual(['accepted'])
    expect(step.attempts()).toEqual([1])

    expect(await step.finish(identity!)).toMatchObject({ status: 'accepted' })
    await eventually(async () => (await step.status()) === 'completed')

    const types = await step.types()
    expect(types).not.toContain('runtime.effect.timed_out')
    expect(types).not.toContain('runtime.effect.dispatched')
    await step.looms.stop()
  })

  test('a heartbeat counts as the start', async () => {
    const answers: string[] = []
    let identity: Send['identity'] | undefined

    const step = await startStep(async (send) => {
      identity = send.identity

      const beat = await send.looms.workerCallback(send.task.runId, {
        ...send.identity,
        kind: 'heartbeat',
      })

      answers.push(beat.status)
    })

    await Bun.sleep(SCHEDULE_TO_START_MS * 2)
    expect(answers).toEqual(['accepted'])
    expect(step.attempts()).toEqual([1])
    expect(await step.finish(identity!)).toMatchObject({ status: 'accepted' })
    await step.looms.stop()
  })

  test.each(['acknowledged', 'unacknowledged'] as const)(
    'is not sent again when the %s send then fails',
    async (semantics) => {
      let identity: Send['identity'] | undefined

      // The transport took the task, and its answer to the host was lost.
      const step = await startStep(async (send) => {
        identity = send.identity
        await send.looms.workerCallback(send.task.runId, { ...send.identity, kind: 'started' })
        throw new Error('no answer in time')
      }, semantics)

      await Bun.sleep(SCHEDULE_TO_START_MS * 2)
      expect(step.attempts()).toEqual([1])

      expect(await step.finish(identity!)).toMatchObject({ status: 'accepted' })
      await eventually(async () => (await step.status()) === 'completed')

      const types = await step.types()
      expect(types).not.toContain('runtime.effect.retry.scheduled')
      expect(types).not.toContain('runtime.effect.dispatch.deferred')
      await step.looms.stop()
    },
  )

  test('can finish the attempt, and leaves nothing of it behind', async () => {
    const step = await startStep(async ({ looms, task, identity }) => {
      await looms.workerCallback(task.runId, { ...identity, kind: 'started' })

      await looms.workerCallback(task.runId, {
        ...identity,
        kind: 'complete',
        events: [{ type: 'early.done', payload: {} }],
      })
    })

    await eventually(async () => (await step.status()) === 'completed')
    expect(step.attempts()).toEqual([1])
    expect((await step.looms.getRun(step.runId)).effectExecutions).toEqual({})
    await step.looms.stop()
  })

  test('can fail the attempt, and the next one goes out after its backoff', async () => {
    const step = await startStep(async ({ looms, task, identity }) => {
      await looms.workerCallback(task.runId, { ...identity, kind: 'started' })

      if (task.attempt === 1) {
        await looms.workerCallback(task.runId, { ...identity, kind: 'fail', error: 'try again' })
      }
    })

    // Well inside the schedule-to-start timeout, which would otherwise be what sends it.
    await eventually(async () => step.attempts().length === 2, SCHEDULE_TO_START_MS / 2)
    expect(await step.types()).not.toContain('runtime.effect.timed_out')
    await step.looms.stop()
  })

  test('is told to stop when the run was canceled while the send was out', async () => {
    let identity: Send['identity'] | undefined
    let canceled: Promise<unknown> | undefined

    const step = await startStep(async ({ looms, task, ...send }) => {
      identity = send.identity
      // Not awaited: a cancel is answered once the wake that is sending this attempt has parked.
      canceled = looms.cancel(task.runId)

      await eventually(async () =>
        (await looms.getEvents(task.runId)).some(
          (event) => event.type === 'runtime.effect.cancel.requested',
        ),
      )
    })

    await canceled

    // The answer to the send must not put the attempt back to one that was never canceled.
    expect(await step.looms.workerCallback(step.runId, { ...identity!, kind: 'started' })).toEqual({
      status: 'cancelled',
      cancelRequested: true,
    })

    expect(await step.status()).toBe('cancelled')
    await step.looms.stop()
  })
})
