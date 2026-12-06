import { describe, expect, test } from 'bun:test'

import { createEvent, type AnyEventEnvelope, type JsonObject } from '@looms/core'

import { foldWorkflowRun, workflowRunFold } from './run-view'

const ROOT = 'thr_root'

const events = (inputs: readonly Parameters<typeof createEvent>[1][]): AnyEventEnvelope[] =>
  inputs.map((input, index) => createEvent('run_wf', input, { seq: index + 1 }))

const started = (ts = 1_000) => ({
  type: 'runtime.run.started',
  threadId: ROOT,
  ts,
  payload: {
    rootThreadId: ROOT,
    kind: 'workflow',
    definitionName: 'check_quality',
    definitionVersion: 'v1',
    input: { source: 'crm' },
  },
})

const node = (type: string, payload: JsonObject, ts: number, threadId = ROOT) => ({
  type: `workflow.node.${type}`,
  threadId,
  ts,
  payload,
})

describe('workflowRunFold', () => {
  test('a run through a switch: input, results, the branch taken, the node skipped, the output', () => {
    const view = foldWorkflowRun(
      events([
        started(1_000),
        node('started', { nodeId: 'root' }, 1_010),
        node('finished', { nodeId: 'root', result: { source: 'crm' }, error: null }, 1_020),
        node('started', { nodeId: 'route' }, 1_030),
        node(
          'finished',
          { nodeId: 'route', result: 'invalid', error: null, branch: 'invalid' },
          1_040,
        ),
        node('skipped', { nodeId: 'accept', reason: 'inactive branch', cause: 'inactive' }, 1_050),
        node('started', { nodeId: 'quarantine' }, 1_060),
        node(
          'finished',
          { nodeId: 'quarantine', result: { status: 'quarantined' }, error: null },
          1_080,
        ),
        {
          type: 'runtime.run.completed',
          threadId: ROOT,
          ts: 1_090,
          payload: { output: { status: 'quarantined' }, error: null },
        },
      ]),
    )

    expect(view.status).toBe('completed')
    expect(view.threadId).toBe(ROOT)
    expect(view.input).toEqual({ source: 'crm' })
    expect(view.output).toEqual({ status: 'quarantined' })
    expect(view.startedAt).toBe(1_000)
    expect(view.finishedAt).toBe(1_090)
    expect(view.order).toEqual(['root', 'route', 'accept', 'quarantine'])

    expect(view.nodes['route']).toMatchObject({
      status: 'completed',
      branch: 'invalid',
      result: 'invalid',
    })

    expect(view.nodes['accept']).toMatchObject({
      status: 'skipped',
      skipCause: 'inactive',
      attempts: 0,
    })

    expect(view.nodes['quarantine']).toMatchObject({
      status: 'completed',
      attempts: 1,
      startedAt: 1_060,
      finishedAt: 1_080,
    })
  })

  test('a retried node counts its attempts and keeps its first start; a failure fails the run', () => {
    const view = foldWorkflowRun(
      events([
        started(),
        node('started', { nodeId: 'call' }, 2_000),
        node('started', { nodeId: 'call' }, 2_500),
        node('finished', { nodeId: 'call', result: null, error: 'timed out' }, 2_900),
        {
          type: 'runtime.run.completed',
          threadId: ROOT,
          ts: 3_000,
          payload: { output: null, error: 'timed out' },
        },
      ]),
    )

    expect(view.nodes['call']).toMatchObject({
      status: 'failed',
      error: 'timed out',
      attempts: 2,
      startedAt: 2_000,
      finishedAt: 2_900,
    })

    expect(view.status).toBe('failed')
    expect(view.error).toBe('timed out')
  })

  test('a node running its child as a run links to the run launched', () => {
    const view = foldWorkflowRun(
      events([
        started(),
        node('started', { nodeId: 'ask' }, 1_100),
        {
          type: 'workflow.spawn.requested',
          threadId: ROOT,
          ts: 1_110,
          payload: {
            nodeId: 'ask',
            attempt: 1,
            childThreadId: 'thr_child',
            kind: 'agent',
            definitionName: 'dep~agent:helper#node:triage/ask',
            definitionVersion: 'v1',
            input: { prompt: 'hi' },
            execution: 'run',
          },
        },
        {
          type: 'runtime.run.launched',
          threadId: ROOT,
          ts: 1_120,
          payload: {
            runId: 'run_child',
            kind: 'agent',
            definitionName: 'dep~agent:helper#node:triage/ask',
            definitionVersion: 'v1',
            effectId: 'eff_1',
          },
        },
      ]),
    )

    expect(view.nodes['ask']?.childRunId).toBe('run_child')
    expect(view.status).toBe('running')
  })

  test('node events of another thread in the run are not this workflow’s', () => {
    const view = foldWorkflowRun(
      events([
        started(),
        node('started', { nodeId: 'root' }, 1_010, 'thr_nested'),
        node('finished', { nodeId: 'root', result: 1, error: null }, 1_020, 'thr_nested'),
      ]),
    )

    expect(view.order).toEqual([])
  })

  test('the same options give the same definition, so a store folds it once', () => {
    expect(workflowRunFold()).toBe(workflowRunFold())
    expect(workflowRunFold({ threadId: 'a' })).not.toBe(workflowRunFold())
  })

  test('a node is waiting while it polls, and running again when its timer wakes it', () => {
    const poll = { checks: 1, firstAt: 1_010, lastAt: 1_010, deadlineAt: 61_010 }

    const asked = events([
      started(1_000),
      node('started', { nodeId: 'watch' }, 1_010),
      {
        type: 'workflow.poll.requested',
        threadId: ROOT,
        ts: 1_011,
        payload: { nodeId: 'watch', attempt: 1, waitId: 'w1', wakeAt: 6_010, ...poll },
      },
    ])

    expect(foldWorkflowRun(asked).nodes['watch']).toMatchObject({ status: 'waiting', poll })

    const woke = foldWorkflowRun([
      ...asked,
      createEvent(
        'run_wf',
        {
          type: 'runtime.wait.satisfied',
          threadId: ROOT,
          ts: 6_010,
          payload: {
            waitId: 'w1',
            tag: { nodeId: 'watch', attempt: 1, poll: 1 },
            event: { id: 'evt_t', type: 'runtime.timer.fired', payload: {} },
          },
        },
        { seq: 4 },
      ),
    ])

    expect(woke.nodes['watch']).toMatchObject({ status: 'running', poll })
  })

  test('a failed run carries its failure as data', () => {
    const failure = {
      nodeId: 'items',
      attempt: 1,
      message: 'item refused',
      child: null,
      items: null,
    }

    const view = foldWorkflowRun(
      events([
        started(1_000),
        node('started', { nodeId: 'items' }, 1_010),
        node('finished', { nodeId: 'items', result: null, error: 'item refused', failure }, 1_020),
        {
          type: 'runtime.run.completed',
          threadId: ROOT,
          ts: 1_030,
          payload: { output: null, error: 'item refused', cause: failure },
        },
      ]),
    )

    expect(view.failure).toEqual(failure)
    expect(view.nodes['items']).toMatchObject({ status: 'failed', failure })
  })
})
