import { Effect, Predicate, Schema } from 'effect'

import {
  cancel,
  cancelRun,
  createWaitId,
  DEFAULT_DEFINITION_VERSION,
  EventInputSchema,
  emit,
  fail,
  invoke,
  isJsonObject,
  isWithdrawnError,
  launch,
  RuntimeEffectSchema,
  spawn,
  stableEffectId,
  wait,
  type EventInput,
  type JsonValue,
  type RuntimeEffect,
  utf8JsonBytes,
  waitOutcome,
  type ThreadContext,
} from '@looms/core'

import { NodeStateSchema, type NodeState, type WorkflowChildMode } from './definitions'
import { runNodeEffect, scheduleEffect } from './effects'
import {
  itemOutcomes,
  readWorkflowFailure,
  stepFailure,
  WorkflowFailureSchema,
  type WorkflowChildFailure,
  type WorkflowFailure,
  type WorkflowItemFailure,
} from './failures'
import { iterationChildWorkflowId, nodeRunKey, WorkflowValueTooLargeError } from './graph'
import { workflowModule } from './scope'

export { NodeStateSchema, NodeStatusSchema, type NodeState, type NodeStatus } from './definitions'

const attemptNumber = Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1)))

export const WorkflowPendingSpawnSchema = Schema.Struct({
  childThreadId: Schema.String,
  kind: Schema.String,
  definitionName: Schema.String,
  definitionVersion: Schema.String,
  nodeId: Schema.String,
  attempt: attemptNumber,
  input: Schema.Json,
  loopIndex: Schema.NullOr(Schema.Finite).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  execution: Schema.Union([Schema.Literal('thread'), Schema.Literal('run')]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('thread' as const)),
  ),
  close: Schema.Union([Schema.Literal('terminate'), Schema.Literal('wait')]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('terminate' as const)),
  ),
})
export type WorkflowPendingSpawn = Schema.Schema.Type<typeof WorkflowPendingSpawnSchema>

export const WorkflowPendingMapSchema = Schema.Struct({
  nodeId: Schema.String,
  attempt: attemptNumber,
  kind: Schema.String,
  definitionName: Schema.String,
  definitionVersion: Schema.String,
  items: Schema.Array(Schema.Json),
  concurrency: Schema.Finite,
  limitBytes: Schema.Finite,
  /** Items before this index have been started; later ones wait for a free slot. */
  nextIndex: Schema.Finite,
  outputs: Schema.Record(Schema.String, Schema.Json),
  /** Items that failed, by index, kept while `onItemFailure` is `continue`. */
  failures: Schema.Record(
    Schema.String,
    Schema.Struct({
      index: Schema.Finite,
      threadId: Schema.String,
      runId: Schema.NullOr(Schema.String),
      message: Schema.String,
      cause: Schema.NullOr(WorkflowFailureSchema),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  onItemFailure: Schema.Literals(['stop', 'continue']).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('stop' as const)),
  ),
  execution: Schema.Union([Schema.Literal('thread'), Schema.Literal('run')]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('thread' as const)),
  ),
  close: Schema.Union([Schema.Literal('terminate'), Schema.Literal('wait')]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('terminate' as const)),
  ),
})
export type WorkflowPendingMap = Schema.Schema.Type<typeof WorkflowPendingMapSchema>

/** A child to cancel: a thread of this run, or a run of its own. */
export const WorkflowPendingCancelSchema = Schema.Struct({
  target: Schema.String,
  execution: Schema.Union([Schema.Literal('thread'), Schema.Literal('run')]),
})
export type WorkflowPendingCancel = Schema.Schema.Type<typeof WorkflowPendingCancelSchema>

export const WorkflowPendingSleepSchema = Schema.Struct({
  waitId: Schema.String,
  wakeAt: Schema.Finite,
  nodeId: Schema.String,
  /** Set for a poll's timer: the attempt and check it wakes, so the node runs again instead of finishing. */
  attempt: Schema.optional(Schema.Finite),
  poll: Schema.optional(Schema.Finite),
})
export type WorkflowPendingSleep = Schema.Schema.Type<typeof WorkflowPendingSleepSchema>

export const WorkflowPendingEffectsSchema = Schema.Struct({
  nodeId: Schema.String,
  effects: Schema.mutable(Schema.Array(RuntimeEffectSchema)),
})
export type WorkflowPendingEffects = Schema.Schema.Type<typeof WorkflowPendingEffectsSchema>

export const WorkflowPendingEmitSchema = Schema.Struct({
  id: Schema.String,
  event: EventInputSchema,
})
export type WorkflowPendingEmit = Schema.Schema.Type<typeof WorkflowPendingEmitSchema>

export const WorkflowStateSchema = Schema.Struct({
  definitionName: Schema.optional(Schema.String),
  definitionVersion: Schema.optional(Schema.String),
  nodes: Schema.Record(Schema.String, NodeStateSchema),
  concurrency: Schema.Finite,
  input: Schema.Json,
  nodeIds: Schema.mutable(Schema.Array(Schema.String)),
  needsSchedule: Schema.Boolean,
  runningNodes: Schema.mutable(Schema.Array(Schema.String)),
  pendingSpawns: Schema.mutable(Schema.Array(WorkflowPendingSpawnSchema)),
  pendingMaps: Schema.mutable(Schema.Array(WorkflowPendingMapSchema)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  pendingSleeps: Schema.mutable(Schema.Array(WorkflowPendingSleepSchema)),
  pendingEffects: Schema.mutable(Schema.Array(WorkflowPendingEffectsSchema)),
  pendingEmits: Schema.mutable(Schema.Array(WorkflowPendingEmitSchema)),
  /** Children of stopped nodes that were still running; each is cancelled once. */
  pendingCancels: Schema.mutable(Schema.Array(WorkflowPendingCancelSchema)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  status: Schema.Union([
    Schema.Literal('running'),
    Schema.Literal('completed'),
    Schema.Literal('failed'),
  ]),
  error: Schema.NullOr(Schema.String),
  /** The failure of the node that failed last, as data. */
  failure: Schema.NullOr(WorkflowFailureSchema).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
})
export type WorkflowState = Schema.Schema.Type<typeof WorkflowStateSchema>

const initialWorkflowStatus: WorkflowState['status'] = 'running'

function scheduleInvocation(state: WorkflowState) {
  return invoke(scheduleEffect, {
    definitionName: state.definitionName,
    definitionVersion: state.definitionVersion ?? DEFAULT_DEFINITION_VERSION,
    nodes: state.nodes,
    input: state.input,
  })
}

/**
 * The poll check a node's current run belongs to. While its poll timer is pending the node is
 * still on the run that asked to poll, so the check it asked for runs only once the timer fires.
 */
function runCheck(node: NodeState | undefined): number | undefined {
  const poll = node?.poll

  if (poll === undefined) {
    return undefined
  }

  const check = node?.waiting === true ? poll.checks - 1 : poll.checks

  return check > 0 ? check : undefined
}

function runNodeInvocation(state: WorkflowState, nodeId: string) {
  const node = state.nodes[nodeId]
  const attempts = node?.attempts ?? 1
  const key = nodeRunKey(nodeId, attempts, node?.iteration?.index, runCheck(node))

  return invoke(
    runNodeEffect,
    {
      definitionName: state.definitionName,
      definitionVersion: state.definitionVersion ?? DEFAULT_DEFINITION_VERSION,
      nodeId,
      attempt: attempts,
      iteration: node?.iteration,
      input: state.input,
      nodes: state.nodes,
    },
    `runNode_${key}`,
  )
}

function spawnAndWait(
  ctx: ThreadContext,
  child: Pick<
    WorkflowPendingSpawn,
    'kind' | 'definitionName' | 'definitionVersion' | 'execution' | 'close'
  >,
  childThreadId: string,
  input: JsonValue,
  tag: { readonly [key: string]: JsonValue },
): RuntimeEffect[] {
  if (child.execution === 'run') {
    const childRunId = childTarget(ctx, childThreadId, 'run')

    return [
      launch({
        runId: childRunId,
        kind: child.kind,
        definitionName: child.definitionName,
        definitionVersion: child.definitionVersion,
        input,
        close: child.close,
        tag: `launch_${childRunId}`,
      }),
      wait({
        waitId: createWaitId(ctx.threadId, `spawn_${childRunId}`),
        on: { type: 'runtime.child.settled', match: { runId: childRunId } },
        tag,
      }),
    ]
  }

  return [
    spawn({
      childThreadId,
      kind: child.kind,
      definitionName: child.definitionName,
      definitionVersion: child.definitionVersion,
      input,
    }),
    wait({
      waitId: createWaitId(ctx.threadId, `spawn_${childThreadId}`),
      on: {
        type: ['runtime.thread.completed', 'runtime.thread.failed'],
        match: { threadId: childThreadId },
      },
      tag,
    }),
  ]
}

function childMode(
  execution: JsonValue | undefined,
  close: JsonValue | undefined,
): WorkflowChildMode {
  return {
    execution: execution === 'run' ? 'run' : 'thread',
    close: close === 'wait' ? 'wait' : 'terminate',
  }
}

function mapChildThreadId(ctx: ThreadContext, map: WorkflowPendingMap, index: number): string {
  return iterationChildWorkflowId(ctx.threadId, map.nodeId, 'map', map.attempt, index, ctx.ids)
}

interface NodeEffect {
  readonly nodeId: string
  readonly effect: RuntimeEffect
}

/** Every effect a node currently needs, attributed to that node. */
function nodeEffects(state: WorkflowState, ctx: ThreadContext): NodeEffect[] {
  const effects: NodeEffect[] = []

  const add = (nodeId: string, items: readonly RuntimeEffect[]) => {
    for (const effect of items) {
      effects.push({ nodeId, effect })
    }
  }

  for (const nodeId of state.runningNodes) {
    add(nodeId, [runNodeInvocation(state, nodeId)])
  }

  for (const item of state.pendingSpawns) {
    const tag = { nodeId: item.nodeId, attempt: item.attempt }

    add(
      item.nodeId,
      spawnAndWait(ctx, item, item.childThreadId, item.input, {
        ...tag,
        loopIndex: item.loopIndex,
      }),
    )
  }

  for (const map of state.pendingMaps) {
    for (let index = 0; index < map.nextIndex; index++) {
      if (!itemSettled(map, index)) {
        add(
          map.nodeId,
          spawnAndWait(ctx, map, mapChildThreadId(ctx, map, index), map.items[index] ?? null, {
            nodeId: map.nodeId,
            attempt: map.attempt,
            index,
          }),
        )
      }
    }
  }

  for (const sleep of state.pendingSleeps) {
    const tag: JsonValue =
      sleep.poll === undefined
        ? { nodeId: sleep.nodeId }
        : { nodeId: sleep.nodeId, attempt: sleep.attempt ?? 1, poll: sleep.poll }

    add(sleep.nodeId, [wait({ waitId: sleep.waitId, on: { timerAt: sleep.wakeAt }, tag })])
  }

  for (const pending of state.pendingEffects) {
    add(pending.nodeId, pending.effects)
  }

  return effects
}

function nodeIdForEffect(
  state: WorkflowState,
  ctx: ThreadContext,
  effectId: string,
): string | null {
  const match = nodeEffects(state, ctx).find(
    (item) => stableEffectId(ctx.threadId, item.effect) === effectId,
  )

  return match?.nodeId ?? null
}

interface UnsettledChild {
  readonly key: string
  readonly target: string
  readonly execution: 'thread' | 'run'
  readonly close: 'terminate' | 'wait'
}

function childTarget(
  ctx: ThreadContext,
  childThreadId: string,
  execution: 'thread' | 'run',
): string {
  return execution === 'run' ? ctx.ids.derive('run', [ctx.runId, childThreadId]) : childThreadId
}

/** Children a node started that have not reported back yet. */
function unsettledChildren(
  state: WorkflowState,
  nodeId: string,
  ctx: ThreadContext,
): UnsettledChild[] {
  const children: UnsettledChild[] = []

  for (const item of state.pendingSpawns) {
    if (item.nodeId !== nodeId) {
      continue
    }

    const execution = item.execution === 'run' ? 'run' : 'thread'

    children.push({
      key: item.childThreadId,
      target: childTarget(ctx, item.childThreadId, execution),
      execution,
      close: item.close === 'wait' ? 'wait' : 'terminate',
    })
  }

  for (const map of state.pendingMaps) {
    if (map.nodeId !== nodeId) {
      continue
    }

    const execution = map.execution === 'run' ? 'run' : 'thread'
    const close = map.close === 'wait' ? 'wait' : 'terminate'

    for (let index = 0; index < map.nextIndex; index++) {
      if (itemSettled(map, index)) {
        continue
      }

      const key = mapChildThreadId(ctx, map, index)

      children.push({
        key,
        target: childTarget(ctx, key, execution),
        execution,
        close,
      })
    }
  }

  return children
}

/**
 * Drops a node's pending work and cancels the children it leaves running. `settled` is the child
 * whose result is finishing the node, which must not be cancelled. Wait-policy child runs are
 * cancelled here too; run-level `childClose: 'wait'` is enforced by the runtime's launched-run
 * bookkeeping, not by leaving stale entries in workflow pending state.
 */
function withoutPendingWork(
  state: WorkflowState,
  nodeId: string,
  ctx: ThreadContext,
  settled: string | null = null,
): WorkflowState {
  const children = unsettledChildren(state, nodeId, ctx)

  const cancels = children
    .filter(
      (child) =>
        child.target !== settled &&
        !state.pendingCancels.some((pending) => pending.target === child.target),
    )
    .map((child) => ({ target: child.target, execution: child.execution }))

  return {
    ...state,
    pendingCancels:
      cancels.length === 0 ? state.pendingCancels : [...state.pendingCancels, ...cancels],
    pendingSpawns: state.pendingSpawns.filter((item) => item.nodeId !== nodeId),
    pendingMaps: state.pendingMaps.filter((item) => item.nodeId !== nodeId),
    pendingSleeps: state.pendingSleeps.filter((item) => item.nodeId !== nodeId),
    pendingEffects: state.pendingEffects.filter((item) => item.nodeId !== nodeId),
  }
}

function stopNode(state: WorkflowState, nodeId: string, ctx: ThreadContext): WorkflowState {
  return {
    ...withoutPendingWork(state, nodeId, ctx),
    runningNodes: state.runningNodes.filter((id) => id !== nodeId),
  }
}

/** Drops a node's pending work and emits the event that durably finishes it. */
function finishNode(
  state: WorkflowState,
  nodeId: string,
  result: JsonValue | null,
  error: string | null,
  ctx: ThreadContext,
  settled: string | null = null,
  failure: WorkflowFailure | null = null,
): WorkflowState {
  const id = `finished_${nodeId}`

  const event: EventInput = {
    type: 'workflow.node.finished',
    payload: failure === null ? { nodeId, result, error } : { nodeId, result, error, failure },
    threadId: ctx.threadId,
  }

  return {
    ...withoutPendingWork(state, nodeId, ctx, settled),
    pendingEmits: [...state.pendingEmits.filter((item) => item.id !== id), { id, event }],
  }
}

/** Whether a map's item has reported back, with an output or a failure. */
function itemSettled(map: WorkflowPendingMap, index: number): boolean {
  return String(index) in map.outputs || String(index) in map.failures
}

/** The run or thread a map's item reports back from. */
function mapItemTarget(ctx: ThreadContext, map: WorkflowPendingMap, index: number) {
  const threadId = mapChildThreadId(ctx, map, index)
  const execution = map.execution === 'run' ? 'run' : 'thread'
  const target = childTarget(ctx, threadId, execution)

  return { threadId, target, runId: execution === 'run' ? target : null }
}

/** Fails a map node with how every item ended, naming the item whose failure is reported first. */
function failMap(
  state: WorkflowState,
  map: WorkflowPendingMap,
  failures: Readonly<Record<string, WorkflowItemFailure>>,
  first: WorkflowItemFailure,
  status: 'failed' | 'cancelled',
  ctx: ThreadContext,
  settled: string,
): WorkflowState {
  const items = itemOutcomes({
    total: map.items.length,
    started: map.nextIndex,
    outputs: map.outputs,
    failures: Object.values(failures),
  })

  const child: WorkflowChildFailure = {
    via: 'map',
    index: first.index,
    threadId: first.threadId,
    runId: first.runId,
    status,
    cause: first.cause,
  }

  const failure: WorkflowFailure = {
    nodeId: map.nodeId,
    attempt: map.attempt,
    message: first.message,
    child,
    items,
  }

  return finishNode(state, map.nodeId, null, first.message, ctx, settled, failure)
}

function recordMapOutput(
  state: WorkflowState,
  map: WorkflowPendingMap,
  index: number,
  output: JsonValue | null,
  ctx: ThreadContext,
): WorkflowState {
  if (itemSettled(map, index)) {
    return state
  }

  const { target: settled } = mapItemTarget(ctx, map, index)
  const outputs = { ...map.outputs, [String(index)]: output }
  const size = utf8JsonBytes(outputs)

  if (size > map.limitBytes) {
    const error = new WorkflowValueTooLargeError(`Node ${map.nodeId} outputs`, size, map.limitBytes)
    return finishNode(state, map.nodeId, null, error.message, ctx, settled)
  }

  return advanceMap(state, { ...map, outputs }, ctx, settled)
}

/** Records a failed item: fails the node now, or for `continue`, once every item has reported. */
function recordMapFailure(
  state: WorkflowState,
  map: WorkflowPendingMap,
  index: number,
  outcome: { readonly message: string; readonly cause: WorkflowFailure | null },
  status: 'failed' | 'cancelled',
  ctx: ThreadContext,
): WorkflowState {
  if (itemSettled(map, index)) {
    return state
  }

  const { threadId, target, runId } = mapItemTarget(ctx, map, index)
  const failure: WorkflowItemFailure = { index, threadId, runId, ...outcome }
  const failures = { ...map.failures, [String(index)]: failure }

  if (map.onItemFailure !== 'continue') {
    return failMap(state, map, failures, failure, status, ctx, target)
  }

  return advanceMap(state, { ...map, failures }, ctx, target)
}

/** Starts the next item of a map, or finishes the node once every item has reported. */
function advanceMap(
  state: WorkflowState,
  map: WorkflowPendingMap,
  ctx: ThreadContext,
  settled: string,
): WorkflowState {
  const failed = Object.values(map.failures).toSorted((a, b) => a.index - b.index)
  const done = Object.keys(map.outputs).length + failed.length

  if (done === map.items.length) {
    const [first] = failed

    if (first !== undefined) {
      return failMap(state, map, map.failures, first, 'failed', ctx, settled)
    }

    const ordered = map.items.map((_, i) => map.outputs[String(i)] ?? null)
    return finishNode(state, map.nodeId, ordered, null, ctx, settled)
  }

  const nextIndex = Math.min(map.items.length, map.nextIndex + 1)

  return {
    ...state,
    pendingMaps: state.pendingMaps.map((item) =>
      item.nodeId === map.nodeId ? { ...map, nextIndex } : item,
    ),
  }
}

/** What a satisfied child wait says about the child: its run or thread, status and own failure. */
function childOutcome(satisfied: JsonValue | undefined) {
  const type = Predicate.isObject(satisfied) ? satisfied.type : undefined
  const payload = Predicate.isObject(satisfied) ? satisfied.payload : undefined

  if (!Predicate.isObject(payload)) {
    return null
  }

  if (type === 'runtime.child.settled' && Predicate.isString(payload.runId)) {
    return {
      settled: payload.runId,
      status: payload.status === 'cancelled' ? ('cancelled' as const) : ('failed' as const),
    }
  }

  if (type === 'runtime.thread.failed' && Predicate.isString(payload.threadId)) {
    return { settled: payload.threadId, status: 'failed' as const }
  }

  return null
}

/** Marks a running node as parked on a child, a sleep, a poll, or a wait. */
function parked(state: WorkflowState, nodeId: string): WorkflowState['nodes'] {
  const node = state.nodes[nodeId]

  return node === undefined ? state.nodes : { ...state.nodes, [nodeId]: { ...node, waiting: true } }
}

/**
 * Whether a node's outcome is decided and its `workflow.node.finished` is queued but not yet in the
 * log. The node still reads as running until that event lands, but nothing may settle it again.
 */
function settling(state: WorkflowState, nodeId: string): boolean {
  return state.pendingEmits.some((item) => item.id === `finished_${nodeId}`)
}

function isCurrentAttempt(state: WorkflowState, nodeId: string, attempt: JsonValue | undefined) {
  const node = state.nodes[nodeId]

  return (
    node?.status === 'running' &&
    (attempt === undefined || attempt === node.attempts) &&
    !settling(state, nodeId)
  )
}

export const workflowThread = workflowModule.thread({
  kind: 'workflow',
  shape: WorkflowStateSchema,
  initialState: (ctx) => ({
    definitionName: ctx.definitionName,
    definitionVersion: ctx.definitionVersion,
    nodes: {},
    concurrency: 8,
    input: ctx.input,
    nodeIds: [],
    needsSchedule: false,
    runningNodes: [],
    pendingSpawns: [],
    pendingMaps: [],
    pendingSleeps: [],
    pendingEffects: [],
    pendingEmits: [],
    pendingCancels: [],
    status: initialWorkflowStatus,
    error: null,
    failure: null,
  }),
  step(state, event, ctx) {
    switch (event.type) {
      case 'runtime.thread.started': {
        const payload = event.payload
        const defName = payload.definitionName || state.definitionName

        const defVersion =
          payload.definitionVersion ?? state.definitionVersion ?? DEFAULT_DEFINITION_VERSION

        const inputObj = Predicate.isObject(payload.input) ? payload.input : {}

        const nodeIds = Array.isArray(inputObj.nodeIds)
          ? inputObj.nodeIds.filter(Predicate.isString)
          : state.nodeIds

        const nodes: { [nodeId: string]: NodeState } = {}

        for (const nodeId of nodeIds) {
          nodes[nodeId] = { status: 'pending', result: null, error: null }
        }

        return {
          ...state,
          definitionName: defName,
          definitionVersion: defVersion,
          nodes,
          nodeIds,
          input: payload.input ?? state.input,
          needsSchedule: true,
        }
      }

      case 'workflow.node.started': {
        const nodeId = event.payload.nodeId

        if (!nodeId) {
          return state
        }

        return {
          ...state,
          nodes: {
            ...state.nodes,
            [nodeId]: {
              status: 'running',
              result: null,
              error: null,
              attempts: (state.nodes[nodeId]?.attempts ?? 0) + 1,
            } satisfies NodeState,
          },
          runningNodes: state.runningNodes.includes(nodeId)
            ? state.runningNodes
            : [...state.runningNodes, nodeId],
          needsSchedule: false,
        }
      }

      case 'workflow.node.finished': {
        const { nodeId, result, error, branch } = event.payload

        if (!nodeId) {
          return state
        }

        const failed = Predicate.isString(error) && error.length > 0
        const attempts = state.nodes[nodeId]?.attempts ?? 1

        const failure = failed
          ? (event.payload.failure ?? stepFailure(nodeId, attempts, error))
          : undefined

        return {
          ...stopNode(state, nodeId, ctx),
          nodes: {
            ...state.nodes,
            [nodeId]: {
              status: failed ? 'failed' : 'completed',
              result: result ?? null,
              error: failed ? error : null,
              attempts,
              branch,
              failure,
            } satisfies NodeState,
          },
          pendingEmits: state.pendingEmits.filter((item) => item.id !== `finished_${nodeId}`),
          error: failed ? error : state.error,
          failure: failure ?? state.failure,
          needsSchedule: true,
        }
      }

      case 'workflow.node.skipped': {
        const { nodeId, reason, cause, failure } = event.payload
        return {
          ...stopNode(state, nodeId, ctx),
          nodes: {
            ...state.nodes,
            [nodeId]: {
              status: 'skipped',
              result: null,
              error: reason,
              attempts: state.nodes[nodeId]?.attempts ?? 0,
              skipCause: cause,
              failure,
            } satisfies NodeState,
          },
          needsSchedule: true,
        }
      }

      case 'workflow.spawn.requested': {
        const { nodeId } = event.payload

        if (!isCurrentAttempt(state, nodeId, event.payload.attempt)) {
          return state
        }

        return {
          ...state,
          nodes: parked(state, nodeId),
          pendingSpawns: [
            ...state.pendingSpawns.filter((item) => item.nodeId !== nodeId),
            {
              ...event.payload,
              ...childMode(event.payload.execution, event.payload.close),
            },
          ],
        }
      }

      case 'workflow.map.requested': {
        const { nodeId } = event.payload

        if (!isCurrentAttempt(state, nodeId, event.payload.attempt)) {
          return state
        }

        return {
          ...state,
          nodes: parked(state, nodeId),
          pendingMaps: [
            ...state.pendingMaps.filter((item) => item.nodeId !== nodeId),
            {
              ...event.payload,
              ...childMode(event.payload.execution, event.payload.close),
              nextIndex: Math.min(event.payload.concurrency, event.payload.items.length),
              outputs: {},
              failures: {},
            },
          ],
        }
      }

      case 'workflow.sleep.requested': {
        const { waitId, wakeAt, nodeId } = event.payload

        if (!waitId || !Predicate.isNumber(wakeAt) || !nodeId || settling(state, nodeId)) {
          return state
        }

        return {
          ...state,
          nodes: parked(state, nodeId),
          pendingSleeps: [
            ...state.pendingSleeps.filter((item) => item.nodeId !== nodeId),
            { waitId, wakeAt, nodeId },
          ],
        }
      }

      case 'workflow.poll.requested': {
        const { nodeId, attempt, waitId, wakeAt, checks, firstAt, lastAt, deadlineAt } =
          event.payload

        const node = state.nodes[nodeId]

        if (node === undefined || !isCurrentAttempt(state, nodeId, attempt)) {
          return state
        }

        return {
          ...state,
          nodes: {
            ...state.nodes,
            [nodeId]: { ...node, waiting: true, poll: { checks, firstAt, lastAt, deadlineAt } },
          },
          pendingSleeps: [
            ...state.pendingSleeps.filter((item) => item.nodeId !== nodeId),
            { waitId, wakeAt, nodeId, attempt, poll: checks },
          ],
        }
      }

      case 'workflow.effects.requested': {
        const { nodeId, effects: rawEffects } = event.payload
        const effects: readonly RuntimeEffect[] = Array.isArray(rawEffects) ? rawEffects : []

        if (!nodeId || settling(state, nodeId)) {
          return state
        }

        const node = state.nodes[nodeId]
        const attempts = node?.attempts ?? 1
        const key = nodeRunKey(nodeId, attempts, node?.iteration?.index, runCheck(node))

        const taggedEffects = effects.map((effect, idx) => {
          if (effect.type === 'runtime.wait' && 'on' in effect) {
            const scope = { nodeId, attempt: attempts }
            const tag = Predicate.isObject(effect.tag) ? { ...effect.tag, ...scope } : scope
            return { ...effect, tag }
          }

          if (!('tag' in effect && Predicate.isString(effect.tag))) {
            return { ...effect, tag: `${key}_${effect.type}_${idx}` }
          }

          return effect
        })

        const waits = taggedEffects.some((effect) => effect.type === 'runtime.wait')

        return {
          ...state,
          nodes: waits ? parked(state, nodeId) : state.nodes,
          pendingEffects: [
            ...state.pendingEffects.filter((item) => item.nodeId !== nodeId),
            { nodeId, effects: taggedEffects },
          ],
        }
      }

      case 'runtime.effect.failed': {
        const error = event.payload.error || 'effect failed'

        if (isWithdrawnError(error)) {
          return state
        }

        const effectId = event.payload.effectId

        const nodeId = Predicate.isString(effectId) ? nodeIdForEffect(state, ctx, effectId) : null

        if (!nodeId) {
          return state
        }

        const message = `Node ${nodeId} failed: ${error}`
        const failure = stepFailure(nodeId, state.nodes[nodeId]?.attempts ?? 1, error)

        // The node is failed by the `workflow.node.finished` this queues, not here. A failure
        // policy that read the failure before that event landed would act first (skip, fall back
        // or retry), and the late event would then fail the node again over what it did.
        return finishNode(stopNode(state, nodeId, ctx), nodeId, null, message, ctx, null, failure)
      }

      case 'runtime.wait.satisfied': {
        const tag = event.payload.tag

        if (!isJsonObject(tag) || !Predicate.isString(tag.nodeId)) {
          return state
        }

        const nodeId = tag.nodeId

        if (!isCurrentAttempt(state, nodeId, tag.attempt)) {
          return state
        }

        const node = state.nodes[nodeId]

        if (node && Predicate.isNumber(tag.poll)) {
          return {
            ...state,
            nodes: { ...state.nodes, [nodeId]: { ...node, waiting: false } },
            pendingSleeps: state.pendingSleeps.filter((item) => item.nodeId !== nodeId),
          }
        }

        const satisfied = event.payload.event
        const { result, error, cause } = waitOutcome(satisfied, tag, { waited: true })
        const map = state.pendingMaps.find((item) => item.nodeId === nodeId)
        const child = childOutcome(satisfied)

        if (map && Predicate.isNumber(tag.index)) {
          if (error === null) {
            return recordMapOutput(state, map, tag.index, result, ctx)
          }

          const outcome = { message: error, cause: readWorkflowFailure(cause) }
          const status = child?.status ?? 'failed'

          return recordMapFailure(state, map, tag.index, outcome, status, ctx)
        }

        if (error === null && node && Predicate.isNumber(tag.loopIndex)) {
          return {
            ...state,
            nodes: {
              ...state.nodes,
              [nodeId]: { ...node, iteration: { index: tag.loopIndex + 1, previous: result } },
            },
            pendingSpawns: state.pendingSpawns.filter((item) => item.nodeId !== nodeId),
          }
        }

        const settled = Predicate.isObject(satisfied)
          ? Predicate.isObject(satisfied.payload)
            ? Predicate.isString(satisfied.payload.runId)
              ? satisfied.payload.runId
              : Predicate.isString(satisfied.payload.threadId)
                ? satisfied.payload.threadId
                : null
            : null
          : null

        if (error === null) {
          return finishNode(state, nodeId, result, null, ctx, settled)
        }

        const spawned = state.pendingSpawns.find((item) => item.nodeId === nodeId)
        const attempt = node?.attempts ?? 1

        const failure: WorkflowFailure =
          spawned === undefined || child === null
            ? stepFailure(nodeId, attempt, error)
            : {
                ...stepFailure(nodeId, attempt, error),
                child: {
                  via: Predicate.isNumber(tag.loopIndex) ? 'loop' : 'spawn',
                  index: Predicate.isNumber(tag.loopIndex) ? tag.loopIndex : null,
                  threadId: spawned.childThreadId,
                  runId: spawned.execution === 'run' ? child.settled : null,
                  status: child.status,
                  cause: readWorkflowFailure(cause),
                },
              }

        return finishNode(state, nodeId, null, error, ctx, settled, failure)
      }

      default:
        return state
    }
  },
  effects(state, ctx) {
    const effects: RuntimeEffect[] = []

    if (state.needsSchedule) {
      effects.push(scheduleInvocation(state))
    }

    for (const item of nodeEffects(state, ctx)) {
      effects.push(item.effect)
    }

    for (const emitReq of state.pendingEmits) {
      effects.push(emit(emitReq.event))
    }

    for (const child of state.pendingCancels) {
      effects.push(
        child.execution === 'run'
          ? cancelRun(child.target, `cancel_${child.target}`)
          : cancel(child.target),
      )
    }

    if (state.status === 'failed') {
      effects.push(fail(state.error ?? 'Workflow execution failed', state.failure ?? undefined))
    }

    return effects
  },
})
