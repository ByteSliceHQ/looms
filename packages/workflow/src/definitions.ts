import type { StandardSchemaV1 } from '@standard-schema/spec'
import { Schema } from 'effect'

import { DEFAULT_DEFINITION_VERSION, type JsonValue, type RuntimeEffect } from '@looms/core'

import { WorkflowFailureSchema, type WorkflowFailure } from './failures'
import {
  DEFAULT_GRAPH_CONCURRENCY,
  getReadyNodeIds,
  resolveGraphConcurrency,
  topologicalSort,
  workflowEdges,
  type WorkflowEdge,
} from './graph'

export const NodeStatusSchema = Schema.Union([
  Schema.Literal('pending'),
  Schema.Literal('running'),
  Schema.Literal('completed'),
  Schema.Literal('failed'),
  Schema.Literal('skipped'),
])
export type NodeStatus = Schema.Schema.Type<typeof NodeStatusSchema>

/** Where a polling node stands: how many checks it has made, when the first and latest ran, and its deadline. */
export const NodePollSchema = Schema.Struct({
  checks: Schema.Finite,
  firstAt: Schema.Finite,
  lastAt: Schema.Finite,
  deadlineAt: Schema.Finite,
})
export type NodePoll = Schema.Schema.Type<typeof NodePollSchema>

export const NodeStateSchema = Schema.Struct({
  status: NodeStatusSchema,
  result: Schema.NullOr(Schema.Json),
  error: Schema.NullOr(Schema.String),
  attempts: Schema.optional(Schema.Finite),
  branch: Schema.optional(Schema.String),
  /** Policy skips (skip/fallback) still satisfy dependents; inactive skips propagate. */
  skipCause: Schema.optional(Schema.Union([Schema.Literal('inactive'), Schema.Literal('policy')])),
  iteration: Schema.optional(Schema.Struct({ index: Schema.Finite, previous: Schema.Json })),
  /** Why it failed, for a node that failed or that a policy skipped after it failed. */
  failure: Schema.optional(WorkflowFailureSchema),
  /** Set while a running node is parked on a child, a map, a sleep, a poll, or a wait. */
  waiting: Schema.optional(Schema.Boolean),
  /** Set while a node polls with `ctx.poll`. */
  poll: Schema.optional(NodePollSchema),
})
export type NodeState = Schema.Schema.Type<typeof NodeStateSchema>

export interface WorkflowChild {
  readonly kind: string
  readonly name: string
  readonly version?: string
}

export interface WorkflowIteration {
  /** Zero-based index of the loop iteration about to run. */
  readonly index: number
  /** Output of the previous iteration's child. */
  readonly previous: JsonValue
}

/**
 * A step of the workflow as another step reads it. `completed` is a step that ran and returned,
 * whatever its value (null included); `skipped` one that did not run, because no active branch
 * led to it (`skipCause: 'inactive'`) or because a policy held it back after it failed
 * (`'policy'`); `waiting` one that is running and parked on a child, a sleep, a poll, or a wait.
 */
export interface WorkflowStep {
  readonly status: 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'skipped'
  readonly skipCause: 'inactive' | 'policy' | null
  /** How many times it started. More than one is a retry. */
  readonly attempts: number
  /** Why it failed, for a step that failed or that a policy skipped after it failed. */
  readonly failure: WorkflowFailure | null
}

/** Where a polling node stands when it runs again after `ctx.poll`. */
export interface WorkflowPolling {
  /** How many checks it made before this one. */
  readonly checks: number
  /** When it first asked to poll, and when its latest check ran, in epoch milliseconds. */
  readonly firstAt: number
  readonly lastAt: number
  /** When polling stops: `firstAt` plus the timeout the first request gave. */
  readonly deadlineAt: number
  /**
   * True on the check that runs at the deadline. The node should return its final value: asking
   * to poll again fails the node.
   */
  readonly expired: boolean
}

export interface WorkflowPollOptions {
  /** How long to wait between checks, in milliseconds. */
  readonly intervalMs: number
  /** How long to keep polling from the first check, in milliseconds. */
  readonly timeoutMs: number
}

/** What to do with the other items when one item of a map or fan-out fails. */
export interface WorkflowMapOptions {
  /**
   * `stop` (the default) fails the node at the first failed item and cancels the items still
   * running. `continue` runs every item, then fails the node with every item's outcome.
   */
  readonly onItemFailure?: 'stop' | 'continue'
}

export interface WorkflowNodeContext<TInput = JsonValue> {
  readonly threadId: string
  readonly nodeId: string
  /** Which attempt of this node is running: above 1 when a retry policy runs it again. */
  readonly attempt: number
  readonly input: TInput
  /** Each node's output. A node that did not run reads as null; `steps` tells the two apart. */
  readonly results: { [nodeId: string]: JsonValue | null }
  /** Each node's status: whether it ran, was skipped, failed, or is still running or waiting. */
  readonly steps: { readonly [nodeId: string]: WorkflowStep }
  /** Set when a `loop` node is re-run after one of its iterations completed. */
  readonly iteration: WorkflowIteration | undefined
  /** Set when a node runs again after asking to `poll`. */
  readonly polling: WorkflowPolling | undefined
  /**
   * Run one child and finish with its output. `execution` overrides the workflow's
   * `childExecution` for this child alone: `run` launches it as a run of its own.
   */
  spawn(
    child: WorkflowChild,
    input: JsonValue,
    options?: { readonly execution?: 'thread' | 'run' },
  ): NodeResult
  sleep(ms: number): NodeResult
  effects(effects: RuntimeEffect[]): NodeResult
  /** Run one child per item, one at a time, and finish with the ordered outputs. */
  map(child: WorkflowChild, items: readonly JsonValue[], options?: WorkflowMapOptions): NodeResult
  /** Run one child per item with bounded concurrency and finish with the ordered outputs. */
  fanout(
    child: WorkflowChild,
    items: readonly JsonValue[],
    concurrency?: number,
    options?: WorkflowMapOptions,
  ): NodeResult
  /**
   * Run one child iteration, then re-run this node with `ctx.iteration`. Returning a value
   * instead ends the loop; reaching `maxIterations` ends it with the last iteration's output.
   */
  loop(child: WorkflowChild, input: JsonValue, options: { maxIterations: number }): NodeResult
  /**
   * Run this node again after `intervalMs` on a durable timer, in the same run, until it returns a
   * value. Each re-run sees `ctx.polling`; the check at the deadline sees `expired: true` and
   * should return its final value. The node's state keeps only the first and latest check and a
   * count, whatever the number of checks.
   */
  poll(options: WorkflowPollOptions): NodeResult
}

export type NodeResult =
  | { type: 'value'; value: JsonValue }
  | {
      type: 'spawn'
      kind: string
      name: string
      version: string
      input: JsonValue
      childThreadId?: string
      execution?: 'thread' | 'run'
    }
  | { type: 'sleep'; ms: number }
  | { type: 'effects'; effects: RuntimeEffect[] }
  | { type: 'switch'; branch: string; value?: JsonValue }
  | {
      type: 'map'
      kind: string
      name: string
      version: string
      items: readonly JsonValue[]
      concurrency: number
      onItemFailure?: 'stop' | 'continue'
    }
  | {
      type: 'loop'
      kind: string
      name: string
      version: string
      input: JsonValue
      maxIterations: number
    }
  | { type: 'poll'; intervalMs: number; timeoutMs: number }

export type WorkflowFailurePolicy =
  | { readonly type: 'fail' }
  | { readonly type: 'skip' }
  | { readonly type: 'retry'; readonly maxAttempts: number }
  | { readonly type: 'fallback'; readonly nodeId: string }

export interface WorkflowNodeDefinition<TInput = JsonValue> {
  id: string
  deps?: string[]
  type?: 'task' | 'switch' | 'workflow'
  failure?: WorkflowFailurePolicy
  run(ctx: WorkflowNodeContext<TInput>): Promise<JsonValue | NodeResult> | JsonValue | NodeResult
}

export interface WorkflowDefinition<
  TName extends string = string,
  TInput = JsonValue,
  TOutput extends JsonValue = JsonValue,
> {
  readonly kind: 'workflow'
  readonly name: TName
  readonly version: string
  readonly description?: string
  readonly input?: StandardSchemaV1<any, TInput> | Schema.ConstraintDecoder<TInput>
  readonly nodes: WorkflowNodeDefinition<TInput>[]
  readonly edges?: readonly WorkflowEdge[]
  readonly concurrency?: number
  readonly inputLimitBytes?: number
  readonly outputLimitBytes?: number
  readonly checkpointLimitBytes?: number
  /**
   * `thread` keeps spawned, mapped, and looped children in this run.
   * `run` launches each child as its own run.
   */
  readonly childExecution?: 'thread' | 'run'
  /**
   * When this run is cancelled, `terminate` cancels child runs immediately and `wait` cancels
   * this run only after those children have finished cancelling. Ignored when children are threads.
   */
  readonly childClose?: 'terminate' | 'wait'
  output?(ctx: { input: TInput; results: { [nodeId: string]: JsonValue | null } }): TOutput
}

export interface WorkflowChildMode {
  readonly execution: 'thread' | 'run'
  readonly close: 'terminate' | 'wait'
}

export type AnyWorkflowDefinition = WorkflowDefinition

function compatibleNodeStatus(status: string | undefined): NodeStatus {
  switch (status) {
    case 'pending':
    case 'running':
    case 'completed':
    case 'failed':
    case 'skipped':
      return status
    default:
      return 'pending'
  }
}

export function defineWorkflow<
  TName extends string,
  TInput = JsonValue,
  TOutput extends JsonValue = JsonValue,
>(
  def: Omit<WorkflowDefinition<TName, TInput, TOutput>, 'kind' | 'version'> & {
    readonly version?: string
  },
): WorkflowDefinition<TName, TInput, TOutput> {
  const definition = {
    kind: 'workflow' as const,
    ...def,
    version: def.version ?? DEFAULT_DEFINITION_VERSION,
    concurrency: resolveGraphConcurrency(def.concurrency),
  }

  topologicalSort(definition.nodes, workflowEdges(definition))

  for (const node of definition.nodes) {
    const failure = node.failure

    if (
      failure?.type === 'retry' &&
      (!Number.isInteger(failure.maxAttempts) ||
        failure.maxAttempts < 1 ||
        failure.maxAttempts > 64)
    ) {
      throw new Error(`Node "${node.id}" retry maxAttempts must be between 1 and 64`)
    }

    if (
      failure?.type === 'fallback' &&
      !definition.nodes.some((candidate) => candidate.id === failure.nodeId)
    ) {
      throw new Error(`Node "${node.id}" references unknown fallback "${failure.nodeId}"`)
    }
  }

  return definition
}

export function readyNodes(
  workflow: WorkflowDefinition,
  nodeStates: { [nodeId: string]: { status: string } },
): string[] {
  const states: Record<string, NodeState> = {}

  for (const node of workflow.nodes) {
    const state = nodeStates[node.id]

    states[node.id] = {
      status: compatibleNodeStatus(state?.status),
      result: null,
      error: null,
    }
  }

  return getReadyNodeIds(workflow, states)
}

/** Each node's status as another step reads it in `ctx.steps`. */
export function workflowSteps(nodes: Readonly<Record<string, NodeState>>): {
  [nodeId: string]: WorkflowStep
} {
  return Object.fromEntries(
    Object.entries(nodes).map(([nodeId, node]) => {
      const step: WorkflowStep = {
        status: node.status === 'running' && node.waiting === true ? 'waiting' : node.status,
        skipCause: node.status === 'skipped' ? (node.skipCause ?? 'inactive') : null,
        attempts: node.attempts ?? 0,
        failure: node.failure ?? null,
      }

      return [nodeId, step]
    }),
  )
}

function childRef(child: WorkflowChild) {
  return {
    kind: child.kind,
    name: child.name,
    version: child.version ?? DEFAULT_DEFINITION_VERSION,
  }
}

function iterations(
  child: WorkflowChild,
  items: readonly JsonValue[],
  concurrency: number,
  options: WorkflowMapOptions | undefined,
): NodeResult {
  const result: NodeResult = {
    type: 'map',
    ...childRef(child),
    items,
    concurrency: resolveGraphConcurrency(concurrency),
  }

  return options?.onItemFailure === undefined
    ? result
    : { ...result, onItemFailure: options.onItemFailure }
}

/** Builds the helpers a node's `run` uses to describe durable work. */
export function nodeResultBuilders(): Pick<
  WorkflowNodeContext,
  'spawn' | 'sleep' | 'effects' | 'map' | 'fanout' | 'loop' | 'poll'
> {
  return {
    spawn: (child, input, options) =>
      options?.execution === undefined
        ? { type: 'spawn', ...childRef(child), input }
        : { type: 'spawn', ...childRef(child), input, execution: options.execution },
    sleep: (ms) => ({ type: 'sleep', ms }),
    effects: (effects) => ({ type: 'effects', effects }),
    map: (child, items, options) => iterations(child, items, 1, options),
    fanout: (child, items, concurrency = DEFAULT_GRAPH_CONCURRENCY, options) =>
      iterations(child, items, concurrency, options),
    loop: (child, input, { maxIterations }) => {
      if (!Number.isInteger(maxIterations) || maxIterations < 0) {
        throw new Error('loop maxIterations must be a non-negative integer')
      }

      return { type: 'loop', ...childRef(child), input, maxIterations }
    },
    poll: ({ intervalMs, timeoutMs }) => {
      if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw new Error('poll intervalMs must be a positive number of milliseconds')
      }

      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        throw new Error('poll timeoutMs must be a non-negative number of milliseconds')
      }

      return { type: 'poll', intervalMs, timeoutMs }
    },
  }
}
