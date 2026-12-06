import { Clock, Data, Effect, Predicate, Schema } from 'effect'

import {
  type LoomsIds,
  createWaitId,
  DEFAULT_DEFINITION_VERSION,
  type EventInputOf,
  type JsonValue,
} from '@looms/core'

import {
  NodeStateSchema,
  nodeResultBuilders,
  workflowSteps,
  type NodeResult,
  type NodeState,
  type WorkflowChildMode,
  type WorkflowDefinition,
  type WorkflowIteration,
  type WorkflowPolling,
} from './definitions'
import { WorkflowDefinitionsTag } from './definitions-store'
import { stepFailure, type WorkflowFailure } from './failures'
import {
  assertJsonWithinLimit,
  DEFAULT_CHECKPOINT_SIZE_LIMIT_BYTES,
  DEFAULT_GRAPH_CONCURRENCY,
  getReadyNodeIds,
  getSkippableNodeIds,
  getUnusedFallbackIds,
  iterationChildWorkflowId,
  nodeChildWorkflowId,
  nodeResults,
  nodeRunKey,
} from './graph'
import { workflowModule, type WorkflowEvent } from './scope'

const ScheduleInput = Schema.Struct({
  definitionName: Schema.optional(Schema.String),
  definitionVersion: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
  ),
  nodes: Schema.optional(Schema.Record(Schema.String, NodeStateSchema)),
  input: Schema.optional(Schema.Json),
})

const RunNodeInput = Schema.Struct({
  definitionName: Schema.optional(Schema.String),
  definitionVersion: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
  ),
  nodeId: Schema.String,
  attempt: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  iteration: Schema.optional(Schema.Struct({ index: Schema.Finite, previous: Schema.Json })),
  input: Schema.optional(Schema.Json),
  nodes: Schema.optional(Schema.Record(Schema.String, NodeStateSchema)),
})

class WorkflowNodeError extends Data.TaggedError('WorkflowNodeError')<{
  readonly cause: unknown
  readonly message: string
}> {
  constructor(cause: unknown) {
    super({
      cause,
      message: cause instanceof Error ? cause.message : String(cause),
    })

    this.name = 'WorkflowNodeError'
  }
}

function isNodeResult(raw: JsonValue | NodeResult): raw is NodeResult {
  if (!Predicate.isObject(raw) || !('type' in raw)) {
    return false
  }

  return (
    raw.type === 'value' ||
    raw.type === 'spawn' ||
    raw.type === 'sleep' ||
    raw.type === 'effects' ||
    raw.type === 'switch' ||
    raw.type === 'map' ||
    raw.type === 'loop' ||
    raw.type === 'poll'
  )
}

type WorkflowEvents = EventInputOf<WorkflowEvent>[]

function threadFailed(
  threadId: string,
  error: string,
  cause: WorkflowFailure | null = null,
): WorkflowEvents {
  return [
    {
      type: 'runtime.thread.failed',
      payload: cause === null ? { threadId, error } : { threadId, error, cause },
      threadId,
    },
  ]
}

export const scheduleEffect = workflowModule.effect({
  type: 'workflow.schedule',
  placement: 'local',
  input: ScheduleInput,
  deterministic: true,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const workflows = yield* WorkflowDefinitionsTag

      const definition = input.definitionName
        ? yield* workflows.resolve(input.definitionName, input.definitionVersion)
        : undefined

      if (!definition) {
        return input.definitionName
          ? threadFailed(
              ctx.threadId,
              `Unknown workflow definition ${input.definitionName}@${input.definitionVersion}`,
            )
          : []
      }

      const nodes = { ...input.nodes } satisfies Record<string, NodeState>

      for (const node of definition.nodes) {
        nodes[node.id] ??= { status: 'pending', result: null, error: null, attempts: 0 }
      }

      return yield* scheduleEvents(definition, { nodes, input: input.input ?? null }, ctx.threadId)
    }),
})

function failurePolicyEvents(
  definition: WorkflowDefinition,
  nodes: Record<string, NodeState>,
  threadId: string,
): WorkflowEvents | undefined {
  const failed = definition.nodes.find((node) => nodes[node.id]?.status === 'failed')

  if (!failed) {
    return undefined
  }

  const state = nodes[failed.id]
  const policy = failed.failure ?? { type: 'fail' as const }
  const error = state?.error ?? `Node ${failed.id} failed`
  const failure = state?.failure ?? stepFailure(failed.id, state?.attempts ?? 1, error)

  switch (policy.type) {
    case 'retry':
      return (state?.attempts ?? 0) < policy.maxAttempts
        ? [{ type: 'workflow.node.started', payload: { nodeId: failed.id }, threadId }]
        : threadFailed(threadId, error, failure)
    case 'skip':
      return [
        {
          type: 'workflow.node.skipped',
          payload: { nodeId: failed.id, reason: error, cause: 'policy', failure },
          threadId,
        },
      ]
    case 'fallback':
      return [
        {
          type: 'workflow.node.skipped',
          payload: {
            nodeId: failed.id,
            reason: `fallback:${policy.nodeId}`,
            cause: 'policy',
            failure,
          },
          threadId,
        },
        { type: 'workflow.node.started', payload: { nodeId: policy.nodeId }, threadId },
      ]
    case 'fail':
      return threadFailed(threadId, error, failure)

    default: {
      const exhaustiveCheck: never = policy
      return exhaustiveCheck
    }
  }
}

export function scheduleEvents(
  definition: WorkflowDefinition,
  binding: {
    nodes: Record<string, NodeState>
    input: JsonValue
  },
  threadId: string,
): Effect.Effect<WorkflowEvents> {
  return Effect.gen(function* () {
    yield* assertJsonWithinLimit(binding.input, 'Workflow input', definition.inputLimitBytes)

    const policyEvents = failurePolicyEvents(definition, binding.nodes, threadId)

    if (policyEvents) {
      return policyEvents
    }

    const skipped: WorkflowEvents = [
      ...getSkippableNodeIds(definition, binding.nodes).map((nodeId) => ({
        type: 'workflow.node.skipped' as const,
        payload: { nodeId, reason: 'inactive branch', cause: 'inactive' as const },
        threadId,
      })),
      ...getUnusedFallbackIds(definition, binding.nodes).map((nodeId) => ({
        type: 'workflow.node.skipped' as const,
        payload: { nodeId, reason: 'fallback not needed', cause: 'inactive' as const },
        threadId,
      })),
    ]

    if (skipped.length > 0) {
      return skipped
    }

    const statuses = Object.values(binding.nodes).map((node) => node.status)
    const running = statuses.filter((status) => status === 'running').length
    const slots = Math.max(0, (definition.concurrency ?? DEFAULT_GRAPH_CONCURRENCY) - running)
    const ready = getReadyNodeIds(definition, binding.nodes).slice(0, slots)

    if (ready.length > 0) {
      return ready.map((nodeId) => ({
        type: 'workflow.node.started' as const,
        payload: { nodeId },
        threadId,
      }))
    }

    if (statuses.some((status) => status === 'pending' || status === 'running')) {
      return []
    }

    const results = nodeResults(definition, binding.nodes)

    const output = definition.output
      ? definition.output({ input: binding.input, results })
      : results

    yield* assertJsonWithinLimit(output, 'Workflow output', definition.outputLimitBytes)

    return [{ type: 'runtime.thread.completed' as const, payload: { threadId, output }, threadId }]
  }).pipe(
    Effect.catchTag('WorkflowValueTooLargeError', (error) =>
      Effect.succeed(threadFailed(threadId, error.message)),
    ),
  )
}

export const runNodeEffect = workflowModule.effect({
  type: 'workflow.runNode',
  placement: 'local',
  input: RunNodeInput,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const workflows = yield* WorkflowDefinitionsTag

      const definition = input.definitionName
        ? yield* workflows.resolve(input.definitionName, input.definitionVersion)
        : undefined

      const nodes = input.nodes ?? {}
      const now = yield* Clock.currentTimeMillis

      const run: NodeRun = {
        threadId: ctx.threadId,
        ids: ctx.ids,
        nodeId: input.nodeId,
        attempt: input.attempt,
        iteration: input.iteration,
        polling: pollingAt(nodes[input.nodeId], now),
        now,
        input: input.input ?? null,
        nodes,
      }

      if (!definition) {
        return finished(run, null, 'Unknown workflow definition')
      }

      return yield* runNode(definition, run)
    }),
})

interface NodeRun {
  readonly threadId: string
  readonly ids: LoomsIds
  readonly nodeId: string
  readonly attempt: number
  readonly iteration: WorkflowIteration | undefined
  readonly polling: WorkflowPolling | undefined
  /** When this run of the node began, for the timers a poll or sleep sets from it. */
  readonly now: number
  readonly input: JsonValue
  readonly nodes: Readonly<Record<string, NodeState>>
}

/** Where a polling node stands at `now`, or undefined for a node that has not asked to poll. */
function pollingAt(node: NodeState | undefined, now: number): WorkflowPolling | undefined {
  const poll = node?.poll

  return poll === undefined ? undefined : { ...poll, expired: now >= poll.deadlineAt }
}

/** The key of this run of a node: its attempt, loop iteration and poll check. */
function runKey(run: NodeRun): string {
  return nodeRunKey(run.nodeId, run.attempt, run.iteration?.index, run.polling?.checks)
}

function finished(run: NodeRun, result: JsonValue | null, error: string | null): WorkflowEvents {
  return [
    {
      type: 'workflow.node.finished',
      payload: { nodeId: run.nodeId, result, error },
      threadId: run.threadId,
    },
  ]
}

function runNode(definition: WorkflowDefinition, run: NodeRun): Effect.Effect<WorkflowEvents> {
  return Effect.gen(function* () {
    const nodeDef = definition.nodes.find((node) => node.id === run.nodeId)

    if (!nodeDef) {
      return finished(run, null, `Unknown node: ${run.nodeId}`)
    }

    const raw = yield* Effect.tryPromise({
      try: () =>
        Promise.resolve(
          nodeDef.run({
            threadId: run.threadId,
            nodeId: run.nodeId,
            attempt: run.attempt,
            input: run.input,
            results: nodeResults(definition, run.nodes),
            steps: workflowSteps(run.nodes),
            iteration: run.iteration,
            polling: run.polling,
            ...nodeResultBuilders(),
          }),
        ),
      catch: (cause) => new WorkflowNodeError(cause),
    }).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((err) => Effect.succeed({ ok: false as const, error: err.message })),
    )

    if (!raw.ok) {
      return finished(run, null, raw.error)
    }

    const result: NodeResult = isNodeResult(raw.value)
      ? raw.value
      : { type: 'value', value: raw.value }

    return yield* nodeResultEvents(definition, nodeDef.type, run, result)
  }).pipe(
    Effect.catchTag('WorkflowValueTooLargeError', (error) =>
      Effect.succeed(finished(run, null, error.message)),
    ),
  )
}

function nodeResultEvents(
  definition: WorkflowDefinition,
  nodeType: WorkflowDefinition['nodes'][number]['type'],
  run: NodeRun,
  result: NodeResult,
) {
  return Effect.gen(function* () {
    const { threadId, ids, nodeId, attempt } = run
    const outputLabel = `Node ${nodeId} output`

    switch (result.type) {
      case 'value':
        yield* assertJsonWithinLimit(result.value, outputLabel, definition.outputLimitBytes)
        return finished(run, result.value, null)

      case 'switch': {
        const value = result.value ?? result.branch
        yield* assertJsonWithinLimit(value, outputLabel, definition.outputLimitBytes)

        return [
          {
            type: 'workflow.node.finished',
            payload: { nodeId, result: value, error: null, branch: result.branch },
            threadId,
          },
        ] satisfies WorkflowEvents
      }

      case 'spawn': {
        const childThreadId =
          result.childThreadId ??
          (nodeType === 'workflow'
            ? nodeChildWorkflowId(threadId, nodeId, attempt, ids)
            : ids.create('thread'))

        return spawnRequested(
          definition,
          run,
          childThreadId,
          result,
          result.input,
          null,
          result.execution,
        )
      }

      case 'sleep':
        return [
          {
            type: 'workflow.sleep.requested',
            payload: {
              nodeId,
              waitId: createWaitId(threadId, `sleep_${runKey(run)}`),
              wakeAt: run.now + result.ms,
            },
            threadId,
          },
        ] satisfies WorkflowEvents

      case 'poll': {
        const prior = run.polling

        if (prior?.expired === true) {
          const seconds = Math.round((prior.deadlineAt - prior.firstAt) / 1_000)

          return finished(
            run,
            null,
            `Node ${nodeId} stopped polling at its deadline: ${prior.checks + 1} checks over ${seconds}s found no result`,
          )
        }

        const firstAt = prior?.firstAt ?? run.now
        const deadlineAt = prior?.deadlineAt ?? run.now + result.timeoutMs
        const checks = (prior?.checks ?? 0) + 1

        return [
          {
            type: 'workflow.poll.requested',
            payload: {
              nodeId,
              attempt,
              waitId: createWaitId(threadId, `poll_${runKey(run)}`),
              wakeAt: Math.min(run.now + result.intervalMs, deadlineAt),
              checks,
              firstAt,
              lastAt: run.now,
              deadlineAt,
            },
            threadId,
          },
        ] satisfies WorkflowEvents
      }

      case 'effects':
        return [
          {
            type: 'workflow.effects.requested',
            payload: { nodeId, effects: result.effects ?? [] },
            threadId,
          },
        ] satisfies WorkflowEvents

      case 'map': {
        if (result.items.length === 0) {
          return finished(run, [], null)
        }

        const limitBytes = definition.checkpointLimitBytes ?? DEFAULT_CHECKPOINT_SIZE_LIMIT_BYTES
        yield* assertJsonWithinLimit(result.items, `Node ${nodeId} items`, limitBytes)

        return [
          {
            type: 'workflow.map.requested',
            payload: {
              nodeId,
              attempt,
              kind: result.kind,
              definitionName: result.name,
              definitionVersion: result.version,
              items: result.items,
              concurrency: result.concurrency,
              limitBytes,
              onItemFailure: result.onItemFailure ?? 'stop',
              ...childPolicy(definition),
            },
            threadId,
          },
        ] satisfies WorkflowEvents
      }

      case 'loop': {
        const index = run.iteration?.index ?? 0

        if (index >= result.maxIterations) {
          return finished(run, run.iteration?.previous ?? null, null)
        }

        const childThreadId = iterationChildWorkflowId(
          threadId,
          nodeId,
          'loop',
          attempt,
          index,
          ids,
        )

        return spawnRequested(definition, run, childThreadId, result, result.input, index)
      }

      default: {
        const exhaustiveCheck: never = result
        return exhaustiveCheck
      }
    }
  })
}

function childPolicy(definition: WorkflowDefinition): WorkflowChildMode {
  return {
    execution: definition.childExecution ?? 'thread',
    close: definition.childClose ?? 'terminate',
  }
}

function spawnRequested(
  definition: WorkflowDefinition,
  run: NodeRun,
  childThreadId: string,
  child: { readonly kind: string; readonly name: string; readonly version: string },
  input: JsonValue,
  loopIndex: number | null = null,
  execution?: 'thread' | 'run',
): WorkflowEvents {
  const policy = childPolicy(definition)

  return [
    {
      type: 'workflow.spawn.requested',
      payload: {
        nodeId: run.nodeId,
        attempt: run.attempt,
        childThreadId,
        kind: child.kind,
        definitionName: child.name,
        definitionVersion: child.version,
        input,
        loopIndex,
        ...policy,
        execution: execution ?? policy.execution,
      },
      threadId: run.threadId,
    },
  ]
}
