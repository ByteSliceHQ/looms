import { describe, expect, test } from 'bun:test'

import { Schema } from 'effect'

import {
  composeModules,
  createEvent,
  foldRun,
  invoke,
  isJsonObject,
  isJsonString,
  wait,
  type JsonValue,
  type RunState,
} from '@looms/core'

import { defineWorkflow } from './definitions'
import { workflow } from './module'
import { WorkflowStateSchema } from './threads'

/** The wait tag of a map item of the `inspect` node. */
function mapItem(index: number) {
  return { nodeId: 'inspect', attempt: 1, index }
}

function nodeStatus(state: RunState, threadId: string, nodeId: string): JsonValue | undefined {
  const threadState = state.threads[threadId]?.state

  const nodes =
    isJsonObject(threadState) && isJsonObject(threadState.nodes) ? threadState.nodes : {}

  const node = nodes[nodeId]

  return isJsonObject(node) ? node.status : undefined
}

describe('@looms/workflow module', () => {
  test('started thread requests schedule', () => {
    const registry = composeModules([workflow()])

    const state = foldRun(
      [
        {
          ...createEvent('run_w', {
            type: 'runtime.thread.started',
            payload: {
              threadId: 'thr_w',
              kind: 'workflow',
              definitionName: 'pipe',
              input: { nodeIds: ['a'] },
              parentThreadId: null,
            },
            threadId: 'thr_w',
            origin: { type: 'system' },
          }),
          seq: 1,
        },
      ],
      registry,
    )

    expect(state.outstandingEffects[0]?.effect.type).toBe('workflow.schedule')
  })

  test('defineWorkflow sets kind', () => {
    const def = defineWorkflow({
      name: 'pipe',
      nodes: [{ id: 'a', run: () => 1 }],
    })

    expect(def.kind).toBe('workflow')
  })

  test('defineWorkflow accepts input schema and types ctx.input', () => {
    const schema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: (raw: JsonValue) =>
          isJsonObject(raw) && isJsonString(raw.target)
            ? { value: { target: raw.target } }
            : { issues: [{ message: 'target must be a string' }] },
      },
    }

    const def = defineWorkflow({
      name: 'pipe_shaped',
      input: schema,
      nodes: [
        {
          id: 'step1',
          run: (ctx) => ({ done: ctx.input.target }),
        },
      ],
    })

    expect(def.kind).toBe('workflow')
    expect(def.input).toBe(schema)
  })

  test("effect.failed queues the node's failure, which fails it once it lands", () => {
    const registry = composeModules([workflow()])
    const runId = 'run_wf_fail'
    const threadId = 'thr_wf_fail'

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'workflow',
              definitionName: 'pipe',
              input: { nodeIds: ['charge'] },
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
        {
          ...createEvent(runId, {
            type: 'workflow.node.started',
            payload: { nodeId: 'charge' },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 2,
        },
        {
          ...createEvent(runId, {
            type: 'runtime.effect.failed',
            payload: {
              effectId: `${threadId}:runNode_charge_1`,
              error: 'Invalid input: amount: expected number',
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 3,
        },
      ],
      registry,
    )

    // Until its `workflow.node.finished` lands the node reads as running, so no failure policy
    // can act on a failure the log does not hold yet.
    expect(nodeStatus(state, threadId, 'charge')).toBe('running')
    const emitted = state.outstandingEffects.find((item) => item.effect.type === 'runtime.emit')

    expect(emitted?.effect).toMatchObject({
      event: { type: 'workflow.node.finished', payload: { nodeId: 'charge', result: null } },
    })

    const finished =
      emitted !== undefined && 'event' in emitted.effect ? emitted.effect.event : undefined

    if (finished === undefined) {
      throw new Error('expected the finished event to be queued')
    }

    const landed = foldRun(
      [{ ...createEvent(runId, { ...finished, effectId: emitted?.effectId }), seq: 4 }],
      registry,
      { initial: state },
    )

    expect(nodeStatus(landed, threadId, 'charge')).toBe('failed')
  })

  test('a wait satisfied after effect.failed does not replace the queued failure', () => {
    const registry = composeModules([workflow()])
    const runId = 'run_wf_fail_wait'
    const threadId = 'thr_wf_fail_wait'
    const waitId = 'wait_charge_receipt'

    const events = [
      createEvent(runId, {
        type: 'runtime.thread.started',
        payload: {
          threadId,
          kind: 'workflow',
          definitionName: 'pipe',
          input: { nodeIds: ['charge'] },
          parentThreadId: null,
        },
        threadId,
        origin: { type: 'system' as const },
      }),
      createEvent(runId, {
        type: 'workflow.node.started',
        payload: { nodeId: 'charge' },
        threadId,
        origin: { type: 'thread' as const, threadId },
      }),
      createEvent(runId, {
        type: 'workflow.effects.requested',
        payload: {
          nodeId: 'charge',
          effects: [
            invoke('test.charge', null, 'charge'),
            wait({ waitId, on: { type: 'test.receipt' } }),
          ],
        },
        threadId,
        origin: { type: 'thread' as const, threadId },
      }),
      createEvent(runId, {
        type: 'runtime.wait.registered',
        payload: {
          waitId,
          threadId,
          on: { type: 'test.receipt' },
          tag: { nodeId: 'charge', attempt: 1 },
        },
        threadId,
        origin: { type: 'system' as const },
      }),
      createEvent(runId, {
        type: 'runtime.effect.failed',
        payload: { effectId: `${threadId}:charge`, error: 'card declined' },
        threadId,
        origin: { type: 'system' as const },
      }),
      createEvent(runId, {
        type: 'runtime.wait.satisfied',
        payload: {
          waitId,
          tag: { nodeId: 'charge', attempt: 1 },
          event: { type: 'test.receipt', payload: { paid: true } },
        },
        threadId,
        origin: { type: 'system' as const },
      }),
    ].map((event, index) => ({ ...event, seq: index + 1 }))

    const state = foldRun(events, registry)
    const emits = state.outstandingEffects.filter((item) => item.effect.type === 'runtime.emit')

    const queued = {
      type: 'workflow.node.finished',
      payload: { nodeId: 'charge', result: null, error: 'Node charge failed: card declined' },
    }

    expect(emits).toHaveLength(1)
    expect(emits[0]?.effect).toMatchObject({ event: queued })

    const { pendingEmits } = Schema.decodeUnknownSync(WorkflowStateSchema)(
      state.threads[threadId]?.state,
    )

    expect(pendingEmits).toHaveLength(1)
    expect(pendingEmits[0]?.event).toMatchObject(queued)
  })

  test("an item finishing after its map failed does not replace the map's failure", () => {
    const registry = composeModules([workflow()])
    const runId = 'run_wf_map_late'
    const threadId = 'thr_wf_map_late'
    const thread = { type: 'thread' as const, threadId }

    const events = [
      createEvent(runId, {
        type: 'runtime.thread.started',
        payload: {
          threadId,
          kind: 'workflow',
          definitionName: 'pipe',
          input: { nodeIds: ['inspect'] },
          parentThreadId: null,
        },
        threadId,
        origin: { type: 'system' as const },
      }),
      createEvent(runId, {
        type: 'workflow.node.started',
        payload: { nodeId: 'inspect' },
        threadId,
        origin: thread,
      }),
      createEvent(runId, {
        type: 'workflow.map.requested',
        payload: {
          nodeId: 'inspect',
          attempt: 1,
          kind: 'workflow',
          definitionName: 'cabin',
          definitionVersion: 'v1',
          items: ['north', 'south'],
          concurrency: 2,
          limitBytes: 65_536,
          onItemFailure: 'stop',
          execution: 'thread',
          close: 'terminate',
        },
        threadId,
        origin: thread,
      }),
      createEvent(runId, {
        type: 'runtime.wait.satisfied',
        payload: {
          waitId: 'wait_north',
          tag: mapItem(0),
          event: {
            type: 'runtime.thread.failed',
            payload: { threadId: 'thr_north', error: 'no heat in the north cabin' },
          },
        },
        threadId,
        origin: { type: 'system' as const },
      }),
      // The other item was already finishing when the map failed and cancelled it.
      createEvent(runId, {
        type: 'runtime.wait.satisfied',
        payload: {
          waitId: 'wait_south',
          tag: mapItem(1),
          event: {
            type: 'runtime.thread.completed',
            payload: { threadId: 'thr_south', output: 'south is warm' },
          },
        },
        threadId,
        origin: { type: 'system' as const },
      }),
    ].map((event, index) => ({ ...event, seq: index + 1 }))

    const state = foldRun(events, registry)

    const { pendingEmits } = Schema.decodeUnknownSync(WorkflowStateSchema)(
      state.threads[threadId]?.state,
    )

    expect(pendingEmits).toHaveLength(1)

    expect(pendingEmits[0]?.event).toMatchObject({
      type: 'workflow.node.finished',
      payload: { nodeId: 'inspect', result: null, error: 'no heat in the north cabin' },
    })
  })

  test('attributes a failed effect to the correct concurrent node', () => {
    const registry = composeModules([workflow()])
    const runId = 'run_wf_concurrent_fail'
    const threadId = 'thr_wf_concurrent_fail'

    const events = [
      createEvent(runId, {
        type: 'runtime.thread.started',
        payload: {
          threadId,
          kind: 'workflow',
          definitionName: 'parallel',
          input: { nodeIds: ['first', 'second'] },
          parentThreadId: null,
        },
        threadId,
        origin: { type: 'system' as const },
      }),
      createEvent(runId, {
        type: 'workflow.node.started',
        payload: { nodeId: 'first' },
        threadId,
        origin: { type: 'thread' as const, threadId },
      }),
      createEvent(runId, {
        type: 'workflow.node.started',
        payload: { nodeId: 'second' },
        threadId,
        origin: { type: 'thread' as const, threadId },
      }),
      createEvent(runId, {
        type: 'runtime.effect.failed',
        payload: {
          effectId: `${threadId}:runNode_second_1`,
          error: 'second failed',
        },
        threadId,
        origin: { type: 'system' as const },
      }),
    ].map((event, index) => ({ ...event, seq: index + 1 }))

    const state = foldRun(events, registry)
    const emitted = state.outstandingEffects.filter((item) => item.effect.type === 'runtime.emit')

    expect(nodeStatus(state, threadId, 'first')).toBe('running')
    expect(emitted).toHaveLength(1)

    expect(emitted[0]?.effect).toMatchObject({
      event: { type: 'workflow.node.finished', payload: { nodeId: 'second' } },
    })
  })
})
