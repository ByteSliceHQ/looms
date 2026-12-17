import { describe, expect, test } from 'bun:test'

import { Effect, Predicate, Schema } from 'effect'

import {
  composeModules,
  createEvent,
  foldRun,
  invoke,
  typeIds,
  type EventEnvelope,
  type EventInput,
  type LocalEffectContext,
  type OutstandingEffect,
  type RunState,
} from '@looms/core'

import { defineWorkflow, type WorkflowDefinition, type WorkflowStep } from './definitions'
import { makeWorkflowDefinitionStore, WorkflowDefinitionsLive } from './definitions-store'
import { runNodeEffect, scheduleEffect } from './effects'
import { workflow } from './module'
import { WorkflowStateSchema } from './threads'

const runId = 'run_order'
const threadId = 'thr_order'

/** An effect a node asks for that the driver below always fails, as a host's failing call would. */
const CHARGE = 'test.charge'

type EffectClass = 'workflow.schedule' | 'runtime.emit' | 'workflow.runNode' | 'other'

/**
 * The order the driver runs outstanding effects in by default: the schedule first, then emits,
 * then node runs, then everything else. A host runs these concurrently; this is the order that,
 * before the fix, let a failure policy act before the node's `workflow.node.finished` landed.
 */
const RACING: readonly EffectClass[] = [
  'workflow.schedule',
  'runtime.emit',
  'workflow.runNode',
  'other',
]

function effectClass(item: OutstandingEffect): EffectClass {
  const { type } = item.effect

  return type === 'workflow.schedule' || type === 'runtime.emit' || type === 'workflow.runNode'
    ? type
    : 'other'
}

/** Every order of the four classes, so each pair of effects races both ways. */
function orders(classes: readonly EffectClass[]): EffectClass[][] {
  if (classes.length <= 1) {
    return [[...classes]]
  }

  return classes.flatMap((first, index) =>
    orders(classes.filter((_, other) => other !== index)).map((rest) => [first, ...rest]),
  )
}

function context(item: OutstandingEffect): LocalEffectContext {
  return {
    placement: 'local',
    effectId: item.effectId,
    runId,
    threadId: item.threadId,
    causingEventId: item.causingEventId,
    signal: new AbortController().signal,
    attributes: {},
    secrets: {},
    trace: null,
    attempt: { runId, effectId: item.effectId, attempt: 1, type: item.effect.type, span: null },
    ids: typeIds,
    heartbeat: () => Promise.resolve(),
    emit: () => Promise.resolve(),
  }
}

/**
 * Runs a workflow to the end through the real fold, one effect at a time in the given order of
 * effect classes, the way a host appends what each effect returns. Deterministic: no timers and
 * no clock decide anything.
 */
async function drive(definition: WorkflowDefinition, order: readonly EffectClass[] = RACING) {
  const rank = (item: OutstandingEffect) => order.indexOf(effectClass(item))
  const registry = composeModules([workflow({ definitions: [definition] })])
  const layer = WorkflowDefinitionsLive(makeWorkflowDefinitionStore([definition]))
  const log: EventEnvelope[] = []

  const append = (input: EventInput, effectId?: string) => {
    log.push({
      ...createEvent(runId, {
        ...input,
        effectId,
        origin: input.origin ?? { type: 'thread', threadId },
      }),
      seq: log.length + 1,
    })
  }

  append({
    type: 'runtime.thread.started',
    payload: {
      threadId,
      kind: 'workflow',
      definitionName: definition.name,
      input: { nodeIds: definition.nodes.map((node) => node.id) },
      parentThreadId: null,
    },
    threadId,
    origin: { type: 'system' },
  })

  let state: RunState = foldRun(log, registry)

  for (let step = 0; step < 200; step++) {
    const [next] = state.outstandingEffects.toSorted((a, b) => rank(a) - rank(b))

    if (next === undefined) {
      break
    }

    const { effect } = next

    if ('event' in effect) {
      append(effect.event, next.effectId)
    } else if (effect.type === CHARGE) {
      append(
        {
          type: 'runtime.effect.failed',
          payload: { effectId: next.effectId, error: 'card declined' },
          threadId,
          origin: { type: 'system' },
        },
        next.effectId,
      )
    } else {
      const handler = [scheduleEffect, runNodeEffect].find(({ type }) => type === effect.type)

      if (handler === undefined || !('input' in effect)) {
        throw new Error(`The driver cannot run ${effect.type}`)
      }

      const events = await Effect.runPromise(
        handler.execute(effect.input, context(next)).pipe(Effect.provide(layer)),
      )

      if (events.length === 0) {
        append(
          {
            type: 'runtime.effect.completed',
            payload: { effectId: next.effectId, attempt: 1 },
            threadId,
            origin: { type: 'system' },
          },
          next.effectId,
        )
      }

      for (const event of events) {
        append(event, next.effectId)
      }
    }

    state = foldRun(log, registry)
  }

  const thread = state.threads[threadId]
  const workflowState = Schema.decodeUnknownSync(WorkflowStateSchema)(thread?.state)

  return { log, thread, workflowState }
}

function nodeEvents(log: readonly EventEnvelope[], nodeId: string) {
  return log
    .filter(
      (event) =>
        event.type.startsWith('workflow.node.') &&
        Predicate.isObject(event.payload) &&
        event.payload.nodeId === nodeId,
    )
    .map((event) =>
      event.type === 'workflow.node.finished' && Predicate.isObject(event.payload)
        ? `finished:${Predicate.isString(event.payload.error) ? 'error' : 'ok'}`
        : event.type.replace('workflow.node.', ''),
    )
}

/** A node whose call fails with `skip`, a sibling, and a dependent that records what it reads. */
function skipping() {
  const seen: WorkflowStep[] = []

  const definition = defineWorkflow({
    name: 'order-skip',
    nodes: [
      {
        id: 'task',
        failure: { type: 'skip' },
        run: (ctx) => ctx.effects([invoke(CHARGE, null, 'charge')]),
      },
      { id: 'sibling', run: () => 'done' },
      {
        id: 'after',
        deps: ['task'],
        run: (ctx) => {
          const task = ctx.steps.task

          if (task !== undefined) {
            seen.push(task)
          }

          return ctx.results.task ?? 'nothing'
        },
      },
    ],
  })

  return { definition, seen }
}

describe('a node failed by its effect', () => {
  test('skip: the node is skipped once and its dependent reads it as skipped', async () => {
    const { definition, seen } = skipping()
    const { log, thread } = await drive(definition)

    expect(nodeEvents(log, 'task')).toEqual(['started', 'finished:error', 'skipped'])
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ status: 'skipped', skipCause: 'policy' })
    expect(thread?.status).toBe('completed')
  })

  test('skip: every order of the schedule, emits, node runs and the call agrees', async () => {
    for (const order of orders(RACING)) {
      const { definition, seen } = skipping()
      const { log, thread } = await drive(definition, order)
      const label = order.join(' > ')

      expect({ label, events: nodeEvents(log, 'task') }).toEqual({
        label,
        events: ['started', 'finished:error', 'skipped'],
      })

      expect({ label, steps: seen.map((step) => step.status) }).toEqual({
        label,
        steps: ['skipped'],
      })

      expect({ label, status: thread?.status }).toEqual({ label, status: 'completed' })
    }
  })

  test('retry: the next attempt runs once and its result is used', async () => {
    const attempts: number[] = []

    const definition = defineWorkflow({
      name: 'order-retry',
      nodes: [
        {
          id: 'task',
          failure: { type: 'retry', maxAttempts: 3 },
          run: (ctx) => {
            attempts.push(ctx.attempt)

            return ctx.attempt === 1
              ? ctx.effects([invoke(CHARGE, null, 'charge')])
              : `attempt ${ctx.attempt}`
          },
        },
        { id: 'sibling', run: () => 'done' },
      ],
      output: ({ results }) => results.task ?? null,
    })

    const { log, thread, workflowState } = await drive(definition)

    expect(nodeEvents(log, 'task')).toEqual(['started', 'finished:error', 'started', 'finished:ok'])

    expect(attempts).toEqual([1, 2])
    expect(workflowState.nodes.task).toMatchObject({ status: 'completed', attempts: 2 })
    expect(thread?.status).toBe('completed')
    expect(thread?.output).toBe('attempt 2')
  })

  test('fallback: the fallback runs once and the dependent reads its value', async () => {
    let recovered = 0
    const seen: unknown[] = []

    const definition = defineWorkflow({
      name: 'order-fallback',
      nodes: [
        {
          id: 'task',
          failure: { type: 'fallback', nodeId: 'recover' },
          run: (ctx) => ctx.effects([invoke(CHARGE, null, 'charge')]),
        },
        {
          id: 'recover',
          run: () => {
            recovered += 1
            return 'recovered'
          },
        },
        { id: 'sibling', run: () => 'done' },
        {
          id: 'after',
          deps: ['task'],
          run: (ctx) => {
            seen.push(ctx.results.task ?? null)
            return ctx.results.task ?? null
          },
        },
      ],
    })

    const { log, thread } = await drive(definition)

    expect(nodeEvents(log, 'task')).toEqual(['started', 'finished:error', 'skipped'])
    expect(nodeEvents(log, 'recover')).toEqual(['started', 'finished:ok'])
    expect(recovered).toBe(1)
    expect(seen).toEqual(['recovered'])
    expect(thread?.status).toBe('completed')
  })
})
