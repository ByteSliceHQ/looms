import { describe, expect, test } from 'bun:test'

import { Effect, Predicate } from 'effect'

import { wait, type EventEnvelope, type RunState } from '@looms/core'
import {
  defineWorkflow,
  foldWorkflowRun,
  readWorkflowFailure,
  workflow,
  type WorkflowDefinition,
  type WorkflowFailure,
  type WorkflowPolling,
  type WorkflowStep,
} from '@looms/workflow'

import { createLooms } from './looms'
import type { WakeScheduler } from './runtime'

function rootThread(state: RunState) {
  return state.rootThreadId ? state.threads[state.rootThreadId] : undefined
}

/** Starts a run and waits until it settles, giving up after ten seconds. */
async function settle(
  definitions: WorkflowDefinition[],
  root: WorkflowDefinition,
): Promise<{ state: RunState; events: EventEnvelope[] }> {
  const looms = createLooms({ modules: [workflow({ definitions })] })
  const { runId } = await looms.start(root, {})
  const deadline = Date.now() + 10_000
  let state = await looms.getRun(runId)

  while (state.status === 'running' && Date.now() < deadline) {
    await Bun.sleep(5)
    state = await looms.getRun(runId)
  }

  const events = await looms.getEvents(runId)
  await looms.stop()

  return { state, events }
}

function rootFailure(state: RunState): WorkflowFailure | null {
  return readWorkflowFailure(rootThread(state)?.cause)
}

const broken = defineWorkflow({
  name: 'broken',
  nodes: [
    {
      id: 'check',
      run: () => {
        throw new Error('no heat in the north cabin')
      },
    },
  ],
})

/** Returns its input, and fails for the input `fail`. */
const picky = defineWorkflow({
  name: 'picky',
  nodes: [
    {
      id: 'check',
      run: (ctx) => {
        if (ctx.input === 'fail') {
          throw new Error('item refused')
        }

        return ctx.input
      },
    },
  ],
  output: ({ results }) => results.check ?? null,
})

describe('a parent that names what failed', () => {
  test('a failed child thread is named with its step, thread and own failure', async () => {
    const parent = defineWorkflow({
      name: 'parent-thread',
      nodes: [{ id: 'inspect', run: (ctx) => ctx.spawn(broken, {}) }],
    })

    const { state, events } = await settle([broken, parent], parent)
    const failure = rootFailure(state)

    expect(state.status).toBe('failed')
    expect(rootThread(state)?.error).toBe('no heat in the north cabin')

    expect(failure).toMatchObject({
      nodeId: 'inspect',
      attempt: 1,
      message: 'no heat in the north cabin',
      items: null,
      child: {
        via: 'spawn',
        index: null,
        runId: null,
        status: 'failed',
        cause: { nodeId: 'check', message: 'no heat in the north cabin', child: null },
      },
    })

    const child = Object.values(state.threads).find((thread) => thread.definitionName === 'broken')

    expect(failure?.child?.threadId).toBe(child?.threadId ?? '')

    const completed = events.find((event) => event.type === 'runtime.run.completed')

    expect(
      Predicate.isObject(completed?.payload) ? readWorkflowFailure(completed.payload.cause) : null,
    ).toEqual(failure)

    expect(foldWorkflowRun(events).failure).toEqual(failure)
    expect(foldWorkflowRun(events).nodes.inspect?.failure).toEqual(failure)
  })

  test('a failed child run is named with its run id, through two levels of runs', async () => {
    const middle = defineWorkflow({
      name: 'middle',
      childExecution: 'run',
      nodes: [{ id: 'delegate', run: (ctx) => ctx.spawn(broken, {}) }],
    })

    const top = defineWorkflow({
      name: 'top',
      childExecution: 'run',
      nodes: [{ id: 'start', run: (ctx) => ctx.spawn(middle, {}) }],
    })

    const { state, events } = await settle([broken, middle, top], top)
    const failure = rootFailure(state)

    const launched = events.find((event) => event.type === 'runtime.run.launched')
    const middleRunId = Predicate.isObject(launched?.payload) ? launched.payload.runId : undefined

    expect(state.status).toBe('failed')
    expect(failure?.nodeId).toBe('start')
    expect(failure?.child?.runId).toBe(Predicate.isString(middleRunId) ? middleRunId : '')
    expect(failure?.child?.cause?.nodeId).toBe('delegate')
    expect(failure?.child?.cause?.child?.runId).toEqual(expect.any(String))

    expect(failure?.child?.cause?.child?.cause).toMatchObject({
      nodeId: 'check',
      message: 'no heat in the north cabin',
    })
  })

  test('a retried step keeps the failure of its last attempt', async () => {
    const parent = defineWorkflow({
      name: 'retried-parent',
      nodes: [
        {
          id: 'inspect',
          failure: { type: 'retry', maxAttempts: 2 },
          run: (ctx) => ctx.spawn(broken, {}),
        },
      ],
    })

    const { state } = await settle([broken, parent], parent)

    expect(state.status).toBe('failed')

    expect(rootFailure(state)).toMatchObject({
      nodeId: 'inspect',
      attempt: 2,
      child: { via: 'spawn' },
    })
  })

  test('a loop iteration that fails is named by its index', async () => {
    const looping = defineWorkflow({
      name: 'failing-loop',
      nodes: [
        {
          id: 'passes',
          run: (ctx) => {
            const index = ctx.iteration?.index ?? 0
            return ctx.loop(picky, index === 2 ? 'fail' : index, { maxIterations: 5 })
          },
        },
      ],
    })

    const { state } = await settle([picky, looping], looping)

    expect(rootFailure(state)).toMatchObject({
      nodeId: 'passes',
      child: { via: 'loop', index: 2, cause: { nodeId: 'check', message: 'item refused' } },
    })
  })

  test('a child run that returns null gives the parent null', async () => {
    const empty = defineWorkflow({
      name: 'empty',
      nodes: [{ id: 'nothing', run: () => null }],
      output: () => null,
    })

    const parent = defineWorkflow({
      name: 'null-parent',
      childExecution: 'run',
      nodes: [{ id: 'spawn', run: (ctx) => ctx.spawn(empty, {}) }],
      output: ({ results }) => ({ spawned: results.spawn === null ? 'null' : 'not null' }),
    })

    const { state } = await settle([empty, parent], parent)

    expect(state.status).toBe('completed')
    expect(rootThread(state)?.output).toEqual({ spawned: 'null' })
  })
})

describe('per-item results on a failed map', () => {
  test('a map that stops at the first failure keeps what the items did', async () => {
    const mapper = defineWorkflow({
      name: 'stopping-map',
      nodes: [{ id: 'items', run: (ctx) => ctx.map(picky, ['a', 'fail', 'c']) }],
    })

    const { state } = await settle([picky, mapper], mapper)
    const failure = rootFailure(state)

    expect(state.status).toBe('failed')

    expect(failure).toMatchObject({
      nodeId: 'items',
      message: 'item refused',
      child: { via: 'map', index: 1, status: 'failed', cause: { nodeId: 'check' } },
      items: {
        total: 3,
        completed: 1,
        failed: 1,
        cancelled: 0,
        notStarted: 1,
        results: [{ index: 0, output: 'a' }],
        omittedResults: 0,
        omittedFailures: 0,
      },
    })

    expect(failure?.items?.failures.map((item) => item.index)).toEqual([1])
  })

  test('a fan-out that continues past failures reports every item', async () => {
    const mapper = defineWorkflow({
      name: 'continuing-fanout',
      childExecution: 'run',
      nodes: [
        {
          id: 'items',
          run: (ctx) =>
            ctx.fanout(picky, ['a', 'fail', 'c', 'fail', 'e'], 2, { onItemFailure: 'continue' }),
        },
      ],
    })

    const { state, events } = await settle([picky, mapper], mapper)
    const failure = rootFailure(state)

    expect(state.status).toBe('failed')

    expect(failure?.items).toMatchObject({
      total: 5,
      completed: 3,
      failed: 2,
      cancelled: 0,
      notStarted: 0,
      results: [
        { index: 0, output: 'a' },
        { index: 2, output: 'c' },
        { index: 4, output: 'e' },
      ],
    })

    expect(failure?.items?.failures.map((item) => [item.index, item.message])).toEqual([
      [1, 'item refused'],
      [3, 'item refused'],
    ])

    expect(failure?.items?.failures.every((item) => Predicate.isString(item.runId))).toBe(true)
    expect(failure?.child?.index).toBe(1)
    expect(events.filter((event) => event.type === 'runtime.run.launched')).toHaveLength(5)
  })

  test('a fan-out that stops cancels the items still running and counts them', async () => {
    const child = defineWorkflow({
      name: 'fail-or-hang-counted',
      nodes: [
        {
          id: 'out',
          run: (ctx) =>
            ctx.input === 'fail'
              ? Promise.reject(new Error('item refused'))
              : ctx.effects([wait({ waitId: 'never', on: { type: 'test.never' } })]),
        },
      ],
    })

    const mapper = defineWorkflow({
      name: 'cancelling-counted',
      nodes: [{ id: 'items', run: (ctx) => ctx.fanout(child, ['hang', 'fail', 'later'], 2) }],
    })

    const { state } = await settle([child, mapper], mapper)

    expect(rootFailure(state)?.items).toMatchObject({
      total: 3,
      completed: 0,
      failed: 1,
      cancelled: 1,
      notStarted: 1,
    })
  })
})

describe('a skipped step is not a null', () => {
  test('a later step reads which steps ran, were skipped, or failed', async () => {
    const seen: { [nodeId: string]: WorkflowStep }[] = []

    const routed = defineWorkflow({
      name: 'routed',
      nodes: [
        { id: 'route', type: 'switch', run: () => ({ type: 'switch', branch: 'quiet' }) },
        { id: 'quiet', run: () => null },
        { id: 'loud', run: () => 'noise' },
        {
          id: 'fragile',
          failure: { type: 'skip' },
          run: () => {
            throw new Error('fragile broke')
          },
        },
        {
          id: 'report',
          run: (ctx) => {
            seen.push(ctx.steps)
            return {
              quiet: ctx.results.quiet === null ? 'null' : 'not null',
              loud: ctx.results.loud === null ? 'null' : 'not null',
            }
          },
        },
      ],
      edges: [
        { sourceNodeId: 'route', targetNodeId: 'quiet', label: 'quiet' },
        { sourceNodeId: 'route', targetNodeId: 'loud', label: 'loud' },
        { sourceNodeId: 'quiet', targetNodeId: 'fragile' },
        { sourceNodeId: 'fragile', targetNodeId: 'report' },
      ],
    })

    const { state } = await settle([routed], routed)
    const steps = seen[0]

    expect(state.status).toBe('completed')
    expect(rootThread(state)?.output).toMatchObject({ report: { quiet: 'null', loud: 'null' } })

    expect(steps?.quiet).toEqual({
      status: 'completed',
      skipCause: null,
      attempts: 1,
      failure: null,
    })

    expect(steps?.loud).toMatchObject({ status: 'skipped', skipCause: 'inactive', failure: null })

    expect(steps?.fragile).toMatchObject({
      status: 'skipped',
      skipCause: 'policy',
      failure: { nodeId: 'fragile', message: 'fragile broke' },
    })

    expect(steps?.report?.status).toBe('running')
  })
})

describe('polling inside one run', () => {
  test('a node that asks to poll parks on a timer at its interval and does not run again', async () => {
    const scheduled: number[] = []
    const seen: (WorkflowPolling | undefined)[] = []

    // Holds every timer, so the run stays parked however long the test takes.
    const held: WakeScheduler = {
      schedule: (_runId, at) => Effect.sync(() => scheduled.push(at)).pipe(Effect.asVoid),
      cancel: () => Effect.void,
    }

    const watcher = defineWorkflow({
      name: 'parked-watcher',
      nodes: [
        {
          id: 'watch',
          run: (ctx) => {
            seen.push(ctx.polling)

            return ctx.poll({ intervalMs: 60_000, timeoutMs: 600_000 })
          },
        },
      ],
    })

    const looms = createLooms({
      modules: [workflow({ definitions: [watcher] })],
      scheduler: held,
      rescanTimers: false,
    })

    const { runId } = await looms.start(watcher, {})
    const deadline = Date.now() + 10_000
    let state = await looms.getRun(runId)

    // The node's run is a local effect, which can finish just after `start` returns.
    while (Object.keys(state.waits).length === 0 && Date.now() < deadline) {
      await Bun.sleep(5)
      state = await looms.getRun(runId)
    }

    const events = await looms.getEvents(runId)
    await looms.stop()

    const requested = events.filter((event) => event.type === 'workflow.poll.requested')
    const payload = Predicate.isObject(requested[0]?.payload) ? requested[0].payload : {}
    const firstAt = Predicate.isNumber(payload.firstAt) ? payload.firstAt : -1
    const timers = Object.values(state.waits).map((each) => each.on)

    expect(seen).toEqual([undefined])
    expect(requested).toHaveLength(1)

    expect(payload).toMatchObject({
      checks: 1,
      lastAt: firstAt,
      wakeAt: firstAt + 60_000,
      deadlineAt: firstAt + 600_000,
    })

    expect(timers).toEqual([{ timerAt: firstAt + 60_000 }])
    expect(scheduled).toContain(firstAt + 60_000)
    expect(state.status).toBe('running')

    expect(foldWorkflowRun(events).nodes.watch).toMatchObject({
      status: 'waiting',
      poll: { checks: 1 },
    })
  })

  test('a node polls until it has a result, counting its checks, in one run', async () => {
    const seen: (WorkflowPolling | undefined)[] = []
    let checks = 0

    const watcher = defineWorkflow({
      name: 'watcher',
      nodes: [
        {
          id: 'watch',
          run: (ctx) => {
            seen.push(ctx.polling)
            checks++

            return checks === 3 ? { done: true } : ctx.poll({ intervalMs: 1, timeoutMs: 600_000 })
          },
        },
      ],
      output: ({ results }) => results.watch ?? null,
    })

    const { state, events } = await settle([watcher], watcher)

    expect(state.status).toBe('completed')
    expect(rootThread(state)?.output).toEqual({ done: true })
    expect(seen.map((polling) => polling?.checks)).toEqual([undefined, 1, 2])
    expect(seen.map((polling) => polling?.expired)).toEqual([undefined, false, false])
    expect(seen[2]?.firstAt).toBe(seen[1]?.firstAt ?? -1)
    expect(seen[2]?.deadlineAt).toBe((seen[1]?.firstAt ?? 0) + 600_000)
    expect(events.filter((event) => event.type === 'workflow.poll.requested')).toHaveLength(2)
    expect(events.some((event) => event.type === 'runtime.run.launched')).toBe(false)
    expect(Object.keys(state.threads)).toHaveLength(1)

    expect(foldWorkflowRun(events).nodes.watch).toMatchObject({
      status: 'completed',
      poll: { checks: 2 },
    })
  })

  test('the check at the deadline sees expired and returns its final value', async () => {
    const seen: (WorkflowPolling | undefined)[] = []

    // A timeout of zero puts the deadline at the first check, so the next check is the last.
    const patient = defineWorkflow({
      name: 'patient',
      nodes: [
        {
          id: 'watch',
          run: (ctx) => {
            seen.push(ctx.polling)

            return ctx.polling?.expired === true
              ? { gaveUp: ctx.polling.checks }
              : ctx.poll({ intervalMs: 60_000, timeoutMs: 0 })
          },
        },
      ],
      output: ({ results }) => results.watch ?? null,
    })

    const { state } = await settle([patient], patient)

    expect(state.status).toBe('completed')
    expect(seen.map((polling) => polling?.expired)).toEqual([undefined, true])
    expect(rootThread(state)?.output).toEqual({ gaveUp: 1 })
  })

  test('asking to poll past the deadline fails the node in plain words', async () => {
    const stubborn = defineWorkflow({
      name: 'stubborn',
      nodes: [{ id: 'watch', run: (ctx) => ctx.poll({ intervalMs: 60_000, timeoutMs: 0 }) }],
    })

    const { state } = await settle([stubborn], stubborn)

    expect(state.status).toBe('failed')

    expect(rootThread(state)?.error).toBe(
      'Node watch stopped polling at its deadline: 2 checks over 0s found no result',
    )
  })
})
