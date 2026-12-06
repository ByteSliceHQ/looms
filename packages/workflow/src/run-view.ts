import { Option, Predicate, Schema } from 'effect'

import {
  dropSupersededAttempts,
  protocolCatalog,
  type AnyEventEnvelope,
  type JsonValue,
} from '@looms/core'
// Type only: the workflow package's main entry runs on servers, which do not load React.
import type { LiveFoldDefinition } from '@looms/react'

import type { NodePoll } from './definitions'
import {
  WorkflowEffectsRequestedPayloadSchema,
  WorkflowMapRequestedPayloadSchema,
  WorkflowNodeFinishedPayloadSchema,
  WorkflowNodeSkippedPayloadSchema,
  WorkflowNodeStartedPayloadSchema,
  WorkflowPollRequestedPayloadSchema,
  WorkflowSleepRequestedPayloadSchema,
  WorkflowSpawnRequestedPayloadSchema,
} from './events'
import { readWorkflowFailure, type WorkflowFailure } from './failures'

/** One workflow node as a page shows it, from its first start to how it ended. */
export interface WorkflowViewNode {
  readonly nodeId: string
  /** `waiting` is a running node parked on a child, a map, a sleep, a poll, or a wait. */
  readonly status: 'running' | 'waiting' | 'completed' | 'failed' | 'skipped'
  readonly result: JsonValue | null
  readonly error: string | null
  /** Why it failed, as data: the step, item and child that failed. Set for a policy skip too. */
  readonly failure: WorkflowFailure | null
  /** Where a polling node stands: its checks, first and latest check, and deadline. */
  readonly poll: NodePoll | null
  /** The case a router chose, for a node that branches; null otherwise. */
  readonly branch: string | null
  /** Why it was skipped: no active branch led to it (`inactive`), or a policy held it back. */
  readonly skipCause: 'inactive' | 'policy' | null
  /** How many times it started. More than one is a retry. */
  readonly attempts: number
  /** When it first started and when it ended, as the events' times in milliseconds. */
  readonly startedAt: number | null
  readonly finishedAt: number | null
  /** The run the node launched, for a node that runs its child as a run of its own; null otherwise. */
  readonly childRunId: string | null
}

/**
 * A workflow run as a page renders it: what it was given, each node as it starts and ends, and
 * how the run ended. Durable events only, so a page that opens late sees the same view.
 */
export interface WorkflowRunView {
  /** The workflow thread followed: the one asked for, or the run's root once the run has started. */
  readonly threadId: string | null
  readonly status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  readonly input: JsonValue | null
  readonly output: JsonValue | null
  readonly error: string | null
  /** Why the run failed, as data, when its root workflow failed with a recorded failure. */
  readonly failure: WorkflowFailure | null
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly nodes: Readonly<Record<string, WorkflowViewNode>>
  /** Node ids in the order they first started or were skipped. */
  readonly order: readonly string[]
  /** Spawn requests waiting for the run they launch, keyed by definition name. Internal. */
  readonly pendingChildren: Readonly<Record<string, readonly string[]>>
}

const EMPTY: WorkflowRunView = {
  threadId: null,
  status: 'pending',
  input: null,
  output: null,
  error: null,
  failure: null,
  startedAt: null,
  finishedAt: null,
  nodes: {},
  order: [],
  pendingChildren: {},
}

/** Reads an event's payload with `schema`, or gives undefined when it does not decode. */
function decode<T>(
  schema: Schema.ConstraintDecoder<T>,
): (event: AnyEventEnvelope) => T | undefined {
  const read = Schema.decodeUnknownOption(schema)
  return (event) => Option.getOrUndefined(read(event.payload))
}

const readRunStarted = decode(protocolCatalog.entries['run.started'])
const readRunCompleted = decode(protocolCatalog.entries['run.completed'])
const readRunLaunched = decode(protocolCatalog.entries['run.launched'])
const readNodeStarted = decode(WorkflowNodeStartedPayloadSchema)
const readNodeFinished = decode(WorkflowNodeFinishedPayloadSchema)
const readNodeSkipped = decode(WorkflowNodeSkippedPayloadSchema)
const readSpawn = decode(WorkflowSpawnRequestedPayloadSchema)
const readMap = decode(WorkflowMapRequestedPayloadSchema)
const readSleep = decode(WorkflowSleepRequestedPayloadSchema)
const readPoll = decode(WorkflowPollRequestedPayloadSchema)
const readEffects = decode(WorkflowEffectsRequestedPayloadSchema)
const readWaitSatisfied = decode(protocolCatalog.entries['wait.satisfied'])

/** Marks a running node as waiting, with its poll when it polls. A node not running is left alone. */
function asWaiting(view: WorkflowRunView, nodeId: string, poll?: NodePoll): WorkflowRunView {
  const node = view.nodes[nodeId]

  if (node === undefined || (node.status !== 'running' && node.status !== 'waiting')) {
    return view
  }

  return {
    ...view,
    nodes: { ...view.nodes, [nodeId]: { ...node, status: 'waiting', poll: poll ?? node.poll } },
  }
}

/** Whether an event belongs to the followed thread. Before the run starts, none does. */
const followed = (view: WorkflowRunView, event: AnyEventEnvelope): boolean =>
  view.threadId !== null && event.threadId === view.threadId

function withNode(
  view: WorkflowRunView,
  nodeId: string,
  next: (current: WorkflowViewNode | undefined) => WorkflowViewNode,
): WorkflowRunView {
  const current = view.nodes[nodeId]

  return {
    ...view,
    nodes: { ...view.nodes, [nodeId]: next(current) },
    order: current === undefined ? [...view.order, nodeId] : view.order,
  }
}

function reduceView(view: WorkflowRunView, event: AnyEventEnvelope): WorkflowRunView {
  switch (event.type) {
    case 'runtime.run.started': {
      const started = readRunStarted(event)

      if (started === undefined) {
        return view
      }

      return {
        ...view,
        threadId: view.threadId ?? started.rootThreadId ?? event.threadId ?? null,
        status: 'running',
        input: started.input,
        startedAt: event.ts,
      }
    }

    case 'runtime.run.completed': {
      const completed = readRunCompleted(event)

      if (completed === undefined) {
        return view
      }

      const failed = Predicate.isString(completed.error) && completed.error.length > 0

      return {
        ...view,
        status: failed ? 'failed' : 'completed',
        output: completed.output,
        error: failed ? completed.error : null,
        failure: failed ? readWorkflowFailure(completed.cause) : null,
        finishedAt: event.ts,
      }
    }

    case 'runtime.run.cancelled':
      return { ...view, status: 'cancelled', finishedAt: event.ts }

    case 'workflow.node.started': {
      const started = followed(view, event) ? readNodeStarted(event) : undefined

      if (started === undefined) {
        return view
      }

      return withNode(view, started.nodeId, (current) => ({
        nodeId: started.nodeId,
        status: 'running',
        result: null,
        error: null,
        failure: null,
        poll: null,
        attempts: (current?.attempts ?? 0) + 1,
        startedAt: current?.startedAt ?? event.ts,
        finishedAt: null,
        branch: null,
        skipCause: null,
        childRunId: current?.childRunId ?? null,
      }))
    }

    case 'workflow.node.finished': {
      const finished = followed(view, event) ? readNodeFinished(event) : undefined

      if (finished === undefined) {
        return view
      }

      const failed = Predicate.isString(finished.error) && finished.error.length > 0

      return withNode(view, finished.nodeId, (current) => ({
        nodeId: finished.nodeId,
        status: failed ? 'failed' : 'completed',
        result: finished.result,
        error: failed ? finished.error : null,
        failure: failed ? (finished.failure ?? null) : null,
        poll: current?.poll ?? null,
        attempts: Math.max(1, current?.attempts ?? 0),
        startedAt: current?.startedAt ?? event.ts,
        finishedAt: event.ts,
        branch: finished.branch ?? null,
        skipCause: null,
        childRunId: current?.childRunId ?? null,
      }))
    }

    case 'workflow.node.skipped': {
      const skipped = followed(view, event) ? readNodeSkipped(event) : undefined

      if (skipped === undefined) {
        return view
      }

      return withNode(view, skipped.nodeId, (current) => ({
        nodeId: skipped.nodeId,
        status: 'skipped',
        result: null,
        error: null,
        failure: skipped.failure ?? null,
        poll: null,
        branch: null,
        skipCause: skipped.cause,
        attempts: current?.attempts ?? 0,
        startedAt: current?.startedAt ?? event.ts,
        finishedAt: event.ts,
        childRunId: current?.childRunId ?? null,
      }))
    }

    case 'workflow.map.requested': {
      const map = followed(view, event) ? readMap(event) : undefined

      return map === undefined ? view : asWaiting(view, map.nodeId)
    }

    case 'workflow.sleep.requested': {
      const sleep = followed(view, event) ? readSleep(event) : undefined

      return sleep === undefined ? view : asWaiting(view, sleep.nodeId)
    }

    case 'workflow.poll.requested': {
      const poll = followed(view, event) ? readPoll(event) : undefined

      if (poll === undefined) {
        return view
      }

      const { checks, firstAt, lastAt, deadlineAt } = poll

      return asWaiting(view, poll.nodeId, { checks, firstAt, lastAt, deadlineAt })
    }

    case 'workflow.effects.requested': {
      const requested = followed(view, event) ? readEffects(event) : undefined

      return requested !== undefined &&
        requested.effects.some((effect) => effect.type === 'runtime.wait')
        ? asWaiting(view, requested.nodeId)
        : view
    }

    case 'runtime.wait.satisfied': {
      const satisfied = followed(view, event) ? readWaitSatisfied(event) : undefined
      const tag = satisfied?.tag
      const nodeId = Predicate.isObject(tag) && Predicate.isString(tag.nodeId) ? tag.nodeId : null
      const node = nodeId === null ? undefined : view.nodes[nodeId]

      if (nodeId === null || node === undefined || node.status !== 'waiting') {
        return view
      }

      // A poll's timer wakes the node to check again; any other wait it was parked on is answered.
      return { ...view, nodes: { ...view.nodes, [nodeId]: { ...node, status: 'running' } } }
    }

    case 'workflow.spawn.requested': {
      const spawn = followed(view, event) ? readSpawn(event) : undefined

      if (spawn === undefined) {
        return view
      }

      const parked = asWaiting(view, spawn.nodeId)

      if (spawn.execution !== 'run') {
        return parked
      }

      return {
        ...parked,
        pendingChildren: {
          ...parked.pendingChildren,
          [spawn.definitionName]: [
            ...(view.pendingChildren[spawn.definitionName] ?? []),
            spawn.nodeId,
          ],
        },
      }
    }

    case 'runtime.run.launched': {
      const launched = readRunLaunched(event)

      const waiting =
        launched === undefined ? undefined : view.pendingChildren[launched.definitionName]

      const nodeId = waiting?.[0]

      if (launched === undefined || waiting === undefined || nodeId === undefined) {
        return view
      }

      const node = view.nodes[nodeId]

      const withChild =
        node === undefined
          ? view
          : { ...view, nodes: { ...view.nodes, [nodeId]: { ...node, childRunId: launched.runId } } }

      return {
        ...withChild,
        pendingChildren: {
          ...view.pendingChildren,
          [launched.definitionName]: waiting.slice(1),
        },
      }
    }

    default:
      return view
  }
}

const folds = new Map<string, LiveFoldDefinition<WorkflowRunView, AnyEventEnvelope>>()

/**
 * A workflow run, live: its input, each node as it starts and ends with its result, error, branch
 * and timing, the run a node launched, and how the run ended. Without `threadId` it follows the
 * run's root thread. The same options give the same definition, so a store folds it once however
 * many components read it.
 */
export function workflowRunFold(
  options: { readonly threadId?: string } = {},
): LiveFoldDefinition<WorkflowRunView, AnyEventEnvelope> {
  const key = options.threadId ?? ''
  const held = folds.get(key)

  if (held !== undefined) {
    return held
  }

  const initialState: WorkflowRunView = Predicate.isString(options.threadId)
    ? { ...EMPTY, threadId: options.threadId }
    : EMPTY

  // What `defineLiveFold` builds, made here so this module needs nothing of React at run time.
  const fold: LiveFoldDefinition<WorkflowRunView, AnyEventEnvelope> = {
    kind: 'liveFold',
    name: options.threadId === undefined ? 'workflowRun' : `workflowRun:${key}`,
    initialState,
    reduce: reduceView,
  }

  folds.set(key, fold)

  return fold
}

/** Folds a list of events into a workflow run's view, as `workflowRunFold` does live. For servers and tests. */
export function foldWorkflowRun(
  events: readonly AnyEventEnvelope[],
  options: { readonly threadId?: string } = {},
): WorkflowRunView {
  const fold = workflowRunFold(options)

  return dropSupersededAttempts(events).reduce(
    (state, event) => fold.reduce(state, event),
    fold.initialState,
  )
}
