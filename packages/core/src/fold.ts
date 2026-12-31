import { Option, Predicate, Schema, Stream, type Effect } from 'effect'

import {
  isPrimitiveEffect,
  isWithdrawnError,
  WaitConditionSchema,
  type RuntimeEffect,
  type WaitEffect,
} from './effects'
import type { EventEnvelope } from './envelope'
import { createEffectId, typeIds, type LoomsIds } from './ids'
import { interruptedThreadIds } from './interrupts'
import { childSettledKey, readRunLaunchSource } from './launcher'
import { matchesWait } from './match'
import { DEFAULT_DEFINITION_VERSION, type SignalInterruptRule } from './module'
import { readAttributes } from './run-context'
import type { ThreadRecord, OutstandingEffect, RunState, WaitRecord } from './state'
import { completedRunStatus, emptyRunState } from './state'
import { isTerminalStatus, type ThreadContext, type ThreadDefinition } from './thread'
import { readStoredTrace } from './trace'
import { asJson, isJsonObject, type JsonValue } from './types'

export interface FoldRegistry {
  readonly threads: ReadonlyMap<string, ThreadDefinition>
  /** The id format reducers see as `ctx.ids`. Defaults to `typeIds`. */
  readonly ids?: LoomsIds
  /** Which signals interrupt a thread's effects. An attempt a signal ended is not a lost one. */
  readonly interruptRules?: readonly SignalInterruptRule[]
}

const decodeWaitCondition = Schema.decodeUnknownOption(WaitConditionSchema)

function payloadObject(event: EventEnvelope): { [key: string]: JsonValue } {
  const payload = event.payload

  if (payload === null || Array.isArray(payload)) {
    return {}
  }

  if (Predicate.isReadonlyObject(payload)) {
    return payload
  }

  return {}
}

function readString(obj: { [key: string]: JsonValue }, key: string): string | undefined {
  const value = obj[key]
  return Predicate.isString(value) ? value : undefined
}

/** Heartbeat progress already recorded for this effect, if any. */
function priorHeartbeatDetails(state: RunState, effectId: string): JsonValue | null {
  return state.effectExecutions[effectId]?.heartbeatDetails ?? null
}

/**
 * A heartbeat that carries `details` replaces the saved progress. Every other execution event
 * keeps it, including the retry that starts the next attempt.
 */
function nextHeartbeatDetails(
  state: RunState,
  effectId: string,
  event: EventEnvelope,
  payload: { [key: string]: JsonValue },
): JsonValue | null {
  if (event.type === 'runtime.effect.heartbeat' && Object.hasOwn(payload, 'details')) {
    return payload.details ?? null
  }

  return priorHeartbeatDetails(state, effectId)
}

function cloneState(state: RunState): RunState {
  return {
    runId: state.runId,
    status: state.status,
    rootThreadId: state.rootThreadId,
    startIdentity: state.startIdentity,
    forkedFrom: state.forkedFrom,
    threads: { ...state.threads },
    waits: { ...state.waits },
    outstandingEffects: [...state.outstandingEffects],
    effectExecutions: { ...state.effectExecutions },
    completedEffectIds: state.completedEffectIds ? [...state.completedEffectIds] : [],
    processedIdempotencyKeys: state.processedIdempotencyKeys
      ? [...state.processedIdempotencyKeys]
      : [],
    launchedRuns: state.launchedRuns ? [...state.launchedRuns] : [],
    earlySettlements: state.earlySettlements ?? {},
    closeWaiting: state.closeWaiting ?? false,
    childCloseSent: state.childCloseSent ?? false,
    attributes: state.attributes ?? {},
  }
}

/**
 * Drop launched runs that have already settled. The fold no longer leaves one behind, but a
 * snapshot saved by a release that did still lists it. Its settlement was processed, so nothing
 * the child reports again would remove it, and closing the run would ask it to stop forever.
 */
export function withoutSettledRuns(state: RunState): RunState {
  if (state.launchedRuns.length === 0) {
    return state
  }

  const processed = new Set(state.processedIdempotencyKeys)
  const open = state.launchedRuns.filter((run) => !processed.has(childSettledKey(run.runId)))

  return open.length === state.launchedRuns.length ? state : { ...state, launchedRuns: open }
}

function completeEffect(state: RunState, effectId: string): RunState {
  const completed = state.completedEffectIds ?? []
  const { [effectId]: _completedExecution, ...effectExecutions } = state.effectExecutions ?? {}
  return {
    ...state,
    outstandingEffects: state.outstandingEffects.filter((item) => item.effectId !== effectId),
    effectExecutions,
    completedEffectIds: completed.includes(effectId) ? completed : [...completed, effectId],
  }
}

function putThread(state: RunState, record: ThreadRecord): RunState {
  return {
    ...state,
    threads: { ...state.threads, [record.threadId]: record },
  }
}

function addWait(state: RunState, record: WaitRecord): RunState {
  return {
    ...state,
    waits: { ...state.waits, [record.waitId]: record },
  }
}

function removeWait(state: RunState, waitId: string): RunState {
  const { [waitId]: _removed, ...rest } = state.waits
  const { [waitId]: _settlement, ...earlySettlements } = state.earlySettlements
  return { ...state, waits: rest, earlySettlements }
}

/** The waits a thread has asked for that are not registered yet. */
function requestedWaits(state: RunState): WaitEffect[] {
  return state.outstandingEffects.flatMap(({ effect }) =>
    isPrimitiveEffect(effect) && effect.type === 'runtime.wait' ? [effect] : [],
  )
}

/** Keep a child's settlement for each requested wait it answers, until that wait is registered. */
function keepForRequestedWaits(state: RunState, event: EventEnvelope): RunState {
  const settlement = { eventId: event.id, type: event.type, payload: event.payload }

  const answered = requestedWaits(state)
    .filter((effect) => matchesWait(event, effect.on))
    .map((effect) => [effect.waitId, settlement] as const)

  return answered.length === 0
    ? state
    : {
        ...state,
        earlySettlements: { ...Object.fromEntries(answered), ...state.earlySettlements },
      }
}

/** Drop settlements whose wait is gone, such as those of a thread that has ended. */
function dropUnwaitedSettlements(state: RunState): RunState {
  const waitIds = Object.keys(state.earlySettlements)

  if (waitIds.length === 0) {
    return state
  }

  const requested = new Set(requestedWaits(state).map((effect) => effect.waitId))
  const kept = waitIds.filter((waitId) => waitId in state.waits || requested.has(waitId))

  return kept.length === waitIds.length
    ? state
    : {
        ...state,
        earlySettlements: Object.fromEntries(
          Object.entries(state.earlySettlements).filter(([waitId]) => kept.includes(waitId)),
        ),
      }
}

function threadWaits(state: RunState, threadId: string): WaitRecord[] {
  return Object.values(state.waits).filter((record) => record.threadId === threadId)
}

function dropThreadWork(state: RunState, threadId: string): RunState {
  const waits: RunState['waits'] = {}

  for (const [waitId, record] of Object.entries(state.waits)) {
    if (record.threadId !== threadId) {
      waits[waitId] = record
    }
  }

  return {
    ...state,
    waits,
    outstandingEffects: state.outstandingEffects.filter((item) => item.threadId !== threadId),
  }
}

function applyProtocol(state: RunState, event: EventEnvelope, registry: FoldRegistry): RunState {
  const payload = payloadObject(event)

  switch (event.type) {
    case 'runtime.run.started': {
      const rootThreadId = readString(payload, 'rootThreadId')
      const kind = readString(payload, 'kind')
      const definitionName = readString(payload, 'definitionName')

      const definitionVersion =
        readString(payload, 'definitionVersion') ?? DEFAULT_DEFINITION_VERSION

      const startIdentity =
        rootThreadId && kind && definitionName && definitionVersion
          ? {
              kind,
              definitionName,
              definitionVersion,
              input: payload.input ?? null,
              requestedThreadId: readString(payload, 'requestedThreadId') ?? null,
              idempotencyKey: event.idempotencyKey ?? null,
              rootThreadId,
              launchedBy: readRunLaunchSource(payload.launchedBy),
              correlationId: event.correlationId ?? null,
              attributes: readAttributes(payload.attributes),
              trace: readStoredTrace(payload.trace),
              startedAt: event.ts,
            }
          : null

      return {
        ...state,
        runId: event.runId,
        rootThreadId: rootThreadId ?? null,
        startIdentity,
        attributes: startIdentity?.attributes ?? {},
        status: 'running',
      }
    }

    case 'runtime.run.completed':
      return { ...state, status: completedRunStatus(payload) }

    case 'runtime.run.cancelled':
      return { ...state, status: 'cancelled' }

    case 'runtime.run.forked': {
      const sourceRunId = readString(payload, 'sourceRunId')
      const sourceSeq = payload.sourceSeq

      // Attempts recorded in the copied history belong to the source run's processes.
      return sourceRunId && Predicate.isNumber(sourceSeq)
        ? { ...state, forkedFrom: { runId: sourceRunId, seq: sourceSeq }, effectExecutions: {} }
        : state
    }

    case 'runtime.thread.started': {
      const threadId = readString(payload, 'threadId') ?? event.threadId
      const kind = readString(payload, 'kind')
      const definitionName = readString(payload, 'definitionName')

      const definitionVersion =
        readString(payload, 'definitionVersion') ?? DEFAULT_DEFINITION_VERSION

      if (!threadId || !kind || !definitionName) {
        return state
      }

      const parent = payload.parentThreadId
      const parentThreadId = parent === null || Predicate.isString(parent) ? parent : null
      const input = payload.input ?? null
      const definition = registry.threads.get(kind)

      const record: ThreadRecord = {
        threadId,
        kind,
        definitionName,
        definitionVersion,
        parentThreadId,
        status: definition ? 'running' : 'failed',
        input,
        output: null,
        error: definition ? null : `Unsupported thread kind: ${kind}`,
        state: definition
          ? definition.initialState({
              runId: event.runId,
              threadId,
              parentThreadId,
              definitionName,
              definitionVersion,
              input,
              ids: registry.ids ?? typeIds,
            })
          : {},
      }

      let next = putThread(state, record)

      if (!next.rootThreadId) {
        next = { ...next, rootThreadId: threadId }
      }

      return next
    }

    case 'runtime.thread.completed': {
      const threadId = readString(payload, 'threadId') ?? event.threadId

      if (!threadId) {
        return state
      }

      const existing = state.threads[threadId]

      if (!existing) {
        return state
      }

      return putThread(state, {
        ...existing,
        status: 'completed',
        output: payload.output ?? null,
        error: null,
      })
    }

    case 'runtime.thread.failed': {
      const threadId = readString(payload, 'threadId') ?? event.threadId

      if (!threadId) {
        return state
      }

      const existing = state.threads[threadId]

      if (!existing) {
        return state
      }

      const failed: ThreadRecord = {
        ...existing,
        status: 'failed',
        error: readString(payload, 'error') ?? 'failed',
      }

      if (payload.cause !== undefined) {
        failed.cause = payload.cause
      }

      return dropThreadWork(putThread(state, failed), threadId)
    }

    case 'runtime.thread.cancelled': {
      const threadId = readString(payload, 'threadId') ?? event.threadId

      if (!threadId) {
        return state
      }

      const existing = state.threads[threadId]

      if (!existing || isTerminalStatus(existing.status)) {
        return state
      }

      return dropThreadWork(
        putThread(state, {
          ...existing,
          status: 'cancelled',
          error: readString(payload, 'reason') ?? existing.error,
        }),
        threadId,
      )
    }

    case 'runtime.effect.attempt.started': {
      const effectId = readString(payload, 'effectId')
      const attempt = payload.attempt

      if (!effectId || !Predicate.isNumber(attempt)) {
        return state
      }

      return {
        ...state,
        effectExecutions: {
          ...state.effectExecutions,
          [effectId]: {
            effectId,
            attempt,
            status: 'running',
            nextAttemptAt: null,
            deadlineAt: null,
            startedAt: event.ts,
            lastHeartbeatAt: null,
            heartbeatDetails: priorHeartbeatDetails(state, effectId),
            lastError: null,
            dispatchTry: 0,
          },
        },
      }
    }

    case 'runtime.effect.queued':
    case 'runtime.effect.dispatched':
    case 'runtime.effect.worker.started':
    case 'runtime.effect.heartbeat':
    case 'runtime.effect.cancel.requested':
    case 'runtime.effect.timed_out':

    case 'runtime.effect.ambiguous': {
      const effectId = readString(payload, 'effectId')
      const attempt = payload.attempt

      if (!effectId || !Predicate.isNumber(attempt)) {
        return state
      }

      const status =
        event.type === 'runtime.effect.queued'
          ? 'queued'
          : event.type === 'runtime.effect.dispatched'
            ? 'dispatched'
            : event.type === 'runtime.effect.worker.started'
              ? 'started'
              : event.type === 'runtime.effect.heartbeat'
                ? 'heartbeat'
                : event.type === 'runtime.effect.cancel.requested'
                  ? 'cancel_requested'
                  : event.type === 'runtime.effect.timed_out'
                    ? 'timed_out'
                    : 'ambiguous'

      const deadlineAt = payload.deadlineAt
      const heartbeatAt = payload.heartbeatAt
      const previous = state.effectExecutions[effectId]
      const sameAttempt = previous?.attempt === attempt

      return {
        ...state,
        effectExecutions: {
          ...state.effectExecutions,
          [effectId]: {
            effectId,
            attempt,
            status,
            nextAttemptAt: null,
            deadlineAt: Predicate.isNumber(deadlineAt) ? deadlineAt : null,
            startedAt:
              event.type === 'runtime.effect.worker.started'
                ? event.ts
                : sameAttempt
                  ? previous.startedAt
                  : null,
            lastHeartbeatAt: Predicate.isNumber(heartbeatAt)
              ? heartbeatAt
              : sameAttempt
                ? previous.lastHeartbeatAt
                : null,
            heartbeatDetails: nextHeartbeatDetails(state, effectId, event, payload),
            lastError: readString(payload, 'error') ?? null,
            dispatchTry: sameAttempt ? previous.dispatchTry : 0,
          },
        },
      }
    }

    case 'runtime.effect.dispatch.deferred': {
      const effectId = readString(payload, 'effectId')
      const attempt = payload.attempt
      const retryAt = payload.retryAt
      const dispatchTry = payload.try

      if (
        !effectId ||
        !Predicate.isNumber(attempt) ||
        !Predicate.isNumber(retryAt) ||
        !Predicate.isNumber(dispatchTry)
      ) {
        return state
      }

      const previous = state.effectExecutions[effectId]

      return {
        ...state,
        effectExecutions: {
          ...state.effectExecutions,
          [effectId]: {
            effectId,
            attempt,
            status: 'dispatch_wait',
            nextAttemptAt: retryAt,
            deadlineAt: retryAt,
            startedAt: null,
            lastHeartbeatAt: null,
            heartbeatDetails: previous?.heartbeatDetails ?? null,
            lastError: readString(payload, 'error') ?? 'worker dispatch deferred',
            dispatchTry,
          },
        },
      }
    }

    case 'runtime.effect.cancelled': {
      const effectId = readString(payload, 'effectId')
      return effectId ? completeEffect(state, effectId) : state
    }

    case 'runtime.effect.retry.scheduled': {
      const effectId = readString(payload, 'effectId')
      const attempt = payload.attempt
      const nextAttemptAt = payload.nextAttemptAt

      if (!effectId || !Predicate.isNumber(attempt) || !Predicate.isNumber(nextAttemptAt)) {
        return state
      }

      return {
        ...state,
        effectExecutions: {
          ...state.effectExecutions,
          [effectId]: {
            effectId,
            attempt,
            status: 'retry_wait',
            nextAttemptAt,
            deadlineAt: nextAttemptAt,
            startedAt: null,
            lastHeartbeatAt: null,
            heartbeatDetails: priorHeartbeatDetails(state, effectId),
            lastError: readString(payload, 'error') ?? 'effect failed',
            dispatchTry: 0,
          },
        },
      }
    }

    case 'runtime.wait.registered': {
      const waitId = readString(payload, 'waitId')
      const threadId = readString(payload, 'threadId') ?? event.threadId
      const on = payload.on

      if (!waitId || !threadId || !on || !Predicate.isObject(on)) {
        return state
      }

      const waitCondition = decodeWaitCondition(on)

      if (Option.isNone(waitCondition)) {
        return state
      }

      const record: WaitRecord = {
        waitId,
        threadId,
        on: waitCondition.value,
      }

      if (payload.tag !== undefined) {
        record.tag = payload.tag
      }

      let next = addWait(state, record)
      const existing = next.threads[threadId]

      if (existing && !isTerminalStatus(existing.status)) {
        next = putThread(next, { ...existing, status: 'waiting' })
      }

      return next
    }

    case 'runtime.wait.satisfied': {
      const waitId = readString(payload, 'waitId')

      if (!waitId) {
        return state
      }

      const existingWait = state.waits[waitId]
      let next = removeWait(state, waitId)
      const existingTag = Predicate.isObject(existingWait?.tag) ? existingWait.tag : undefined

      const raceId =
        existingTag && Predicate.isString(existingTag.raceId) ? existingTag.raceId : undefined

      if (raceId) {
        for (const sibling of Object.values(next.waits)) {
          const siblingTag = Predicate.isObject(sibling.tag) ? sibling.tag : undefined

          if (siblingTag?.raceId === raceId) {
            next = removeWait(next, sibling.waitId)
          }
        }
      }

      const threadId = existingWait?.threadId ?? event.threadId

      if (!threadId) {
        return next
      }

      const existing = next.threads[threadId]

      if (existing && existing.status === 'waiting' && threadWaits(next, threadId).length === 0) {
        next = putThread(next, { ...existing, status: 'running' })
      }

      return next
    }

    case 'runtime.run.launched': {
      const childRunId = readString(payload, 'runId')

      if (!childRunId || state.launchedRuns.some((run) => run.runId === childRunId)) {
        return state
      }

      // A child quick enough to settle before its launch was recorded is not running any more.
      if (state.processedIdempotencyKeys.includes(childSettledKey(childRunId))) {
        return state
      }

      const close = readString(payload, 'close')

      if (close !== 'terminate' && close !== 'wait') {
        return state
      }

      return {
        ...state,
        launchedRuns: [...state.launchedRuns, { runId: childRunId, close }],
      }
    }

    case 'runtime.child.settled': {
      const childRunId = readString(payload, 'runId')

      if (!childRunId) {
        return state
      }

      return keepForRequestedWaits(
        {
          ...state,
          launchedRuns: state.launchedRuns.filter((run) => run.runId !== childRunId),
        },
        event,
      )
    }

    case 'runtime.child.close.requested':
      return {
        ...state,
        childCloseSent: true,
        closeWaiting: readString(payload, 'policy') === 'wait' ? true : state.closeWaiting,
      }

    case 'runtime.snapshot.taken':
    case 'runtime.thread.cancel.requested':
    case 'runtime.timer.set':
    case 'runtime.timer.fired':
    case 'runtime.effect.failed':
    case 'runtime.effect.completed':
    case 'runtime.signal.received':
      return state
    default:
      return state
  }
}

/** The id an effect keeps across folds when it names itself by tag, wait id, or child thread. */
export function stableEffectId(threadId: string, effect: RuntimeEffect): string | undefined {
  if ('tag' in effect && Predicate.isString(effect.tag)) {
    return createEffectId(threadId, effect.tag)
  }

  if ('waitId' in effect && Predicate.isString(effect.waitId)) {
    return createEffectId(threadId, effect.waitId)
  }

  if ('childThreadId' in effect && Predicate.isString(effect.childThreadId)) {
    return createEffectId(threadId, `spawn_${effect.childThreadId}`)
  }

  if (
    effect.type === 'runtime.cancel' &&
    'threadId' in effect &&
    Predicate.isString(effect.threadId)
  ) {
    return createEffectId(threadId, `cancel_${effect.threadId}`)
  }

  if (effect.type === 'runtime.launch' && 'runId' in effect && Predicate.isString(effect.runId)) {
    return createEffectId(threadId, `launch_${effect.runId}`)
  }

  if (
    effect.type === 'runtime.cancelRun' &&
    'runId' in effect &&
    Predicate.isString(effect.runId)
  ) {
    return createEffectId(threadId, `cancel_${effect.runId}`)
  }

  return undefined
}

function jsonEquals(left: JsonValue, right: JsonValue): boolean {
  if (left === right) {
    return true
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => jsonEquals(item, right[index] ?? null))
    )
  }

  if (!isJsonObject(left) || !isJsonObject(right)) {
    return false
  }

  const leftKeys = Object.keys(left)

  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => key in right && jsonEquals(left[key] ?? null, right[key] ?? null))
  )
}

/**
 * An untagged effect that `runtime.effect.completed` just settled with no outcome. The thread
 * re-emitting the same effect from that very event asks nothing new, so it is not re-issued;
 * any later event for the thread gives it a fresh id again.
 */
function settledWithoutOutcome(
  state: RunState,
  event: EventEnvelope,
): OutstandingEffect | undefined {
  if (event.type !== 'runtime.effect.completed' || !event.effectId) {
    return undefined
  }

  const item = state.outstandingEffects.find((candidate) => candidate.effectId === event.effectId)
  return item && stableEffectId(item.threadId, item.effect) === undefined ? item : undefined
}

function mapEffects(
  threadId: string,
  event: EventEnvelope,
  effects: RuntimeEffect[],
  completed: readonly string[],
  existingForThread: readonly OutstandingEffect[],
  settled: OutstandingEffect | undefined,
): OutstandingEffect[] {
  const remainingExisting = [...existingForThread]
  return effects
    .flatMap((effect, index) => {
      const stableId = stableEffectId(threadId, effect)

      const matchIndex = remainingExisting.findIndex((item) =>
        stableId === undefined ? item.effect.type === effect.type : item.effectId === stableId,
      )

      const existing = matchIndex >= 0 ? remainingExisting.splice(matchIndex, 1)[0] : undefined

      if (
        existing === undefined &&
        stableId === undefined &&
        settled?.threadId === threadId &&
        jsonEquals(asJson(settled.effect), asJson(effect))
      ) {
        return []
      }

      const effectId = stableId ?? existing?.effectId ?? createEffectId(threadId, event.seq, index)
      return [
        existing ?? {
          effectId,
          threadId,
          causingSeq: event.seq,
          causingEventId: event.id,
          effect,
        },
      ]
    })
    .filter((item) => !completed.includes(item.effectId))
}

/** Reconcile a thread's outstanding effects with enabled work from `effects()`. */
function reconcileEffects(
  state: RunState,
  threadId: string,
  event: EventEnvelope,
  effects: RuntimeEffect[],
  settled: OutstandingEffect | undefined,
): RunState {
  const record = state.threads[threadId]

  if (record && isTerminalStatus(record.status)) {
    return {
      ...state,
      outstandingEffects: state.outstandingEffects.filter((item) => item.threadId !== threadId),
    }
  }

  const completed = state.completedEffectIds ?? []
  const existingForThread = state.outstandingEffects.filter((item) => item.threadId === threadId)
  const mapped = mapEffects(threadId, event, effects, completed, existingForThread, settled)
  const otherThreadEffects = state.outstandingEffects.filter((item) => item.threadId !== threadId)

  return {
    ...state,
    outstandingEffects: [...otherThreadEffects, ...mapped],
  }
}

function deliver(
  state: RunState,
  event: EventEnvelope,
  registry: FoldRegistry,
  settled: OutstandingEffect | undefined,
): RunState {
  const threadId = event.threadId ?? (event.origin.type === 'external' ? state.rootThreadId : null)

  if (!threadId) {
    return state
  }

  const record = state.threads[threadId]

  if (!record) {
    return state
  }

  if (isTerminalStatus(record.status)) {
    return state
  }

  const definition = registry.threads.get(record.kind)

  if (!definition) {
    return state
  }

  const ctx: ThreadContext = {
    runId: state.runId,
    threadId,
    parentThreadId: record.parentThreadId,
    ids: registry.ids ?? typeIds,
  }

  const nextState = definition.step(record.state, event, ctx)
  const enabled = definition.effects(nextState, ctx)

  let next = putThread(state, { ...record, state: nextState })
  next = reconcileEffects(next, threadId, event, enabled, settled)

  if (definition.forgetsCompletedEffects) {
    next = forgetCompletedEffects(next, threadId, enabled)
  }

  return next
}

/** Drop completed effect ids this thread no longer returns from `effects()`. */
function forgetCompletedEffects(
  state: RunState,
  threadId: string,
  enabled: readonly RuntimeEffect[],
): RunState {
  const enabledIds = new Set(
    enabled.flatMap((effect) => {
      const effectId = stableEffectId(threadId, effect)
      return effectId === undefined ? [] : [effectId]
    }),
  )

  const prefix = `${threadId}:`

  const completedEffectIds = state.completedEffectIds.filter(
    (effectId) => !effectId.startsWith(prefix) || enabledIds.has(effectId),
  )

  return completedEffectIds.length === state.completedEffectIds.length
    ? state
    : { ...state, completedEffectIds }
}

/**
 * Start the attempt count again for each effect this event made new work of: one its thread asks
 * for after having dropped it, as a stopped agent does with its next message, and one whose
 * running attempt a signal interrupted. Attempt numbers go on rising, so a late report from an
 * earlier attempt is still told apart.
 */
function renewAttempts(
  state: RunState,
  event: EventEnvelope,
  registry: FoldRegistry,
  effectIdsBeforeDeliver: ReadonlySet<string>,
): RunState {
  const interrupted =
    event.origin.type === 'external'
      ? interruptedThreadIds([event], registry.interruptRules ?? [], state)
      : new Set<string>()

  const renewed = new Map(
    state.outstandingEffects.flatMap(({ effectId, threadId }) => {
      const execution = state.effectExecutions[effectId]

      return execution &&
        (!effectIdsBeforeDeliver.has(effectId) ||
          (execution.status === 'running' && interrupted.has(threadId)))
        ? [[effectId, execution.attempt] as const]
        : []
    }),
  )

  if (renewed.size === 0) {
    return state
  }

  return {
    ...state,
    outstandingEffects: state.outstandingEffects.map((item) => {
      const priorAttempts = renewed.get(item.effectId)
      return priorAttempts === undefined ? item : { ...item, priorAttempts }
    }),
  }
}

/**
 * Fail the thread whose effect failed when nothing took the failure in hand: its reducer enabled
 * no new effect, and its definition does not declare `handlesEffectFailures`.
 */
function failUnhandledEffect(
  state: RunState,
  event: EventEnvelope,
  registry: FoldRegistry,
  effectIdsBeforeDeliver: ReadonlySet<string>,
): RunState {
  if (event.type !== 'runtime.effect.failed') {
    return state
  }

  const payload = payloadObject(event)
  const error = readString(payload, 'error') ?? 'effect failed'

  if (isWithdrawnError(error)) {
    return state
  }

  const handled = state.outstandingEffects.some(
    (item) => !effectIdsBeforeDeliver.has(item.effectId),
  )

  if (handled) {
    return state
  }

  const threadId = event.threadId

  if (!threadId) {
    return state
  }

  const existing = state.threads[threadId]

  if (
    !existing ||
    isTerminalStatus(existing.status) ||
    registry.threads.get(existing.kind)?.handlesEffectFailures === true
  ) {
    return state
  }

  return dropThreadWork(
    putThread(state, {
      ...existing,
      status: 'failed',
      error,
    }),
    threadId,
  )
}

export function foldEvent(state: RunState, event: EventEnvelope, registry: FoldRegistry): RunState {
  if (event.ephemeral) {
    return state
  }

  let next = cloneState(state)

  if (event.runId && next.runId !== event.runId) {
    next = { ...next, runId: event.runId }
  }

  const settled = settledWithoutOutcome(next, event)

  if (event.effectId) {
    next = completeEffect(next, event.effectId)
  }

  if (event.idempotencyKey) {
    const keys = next.processedIdempotencyKeys ?? []

    if (!keys.includes(event.idempotencyKey)) {
      next = { ...next, processedIdempotencyKeys: [...keys, event.idempotencyKey] }
    }
  }

  next = applyProtocol(next, event, registry)
  const effectIdsBeforeDeliver = new Set(next.outstandingEffects.map((item) => item.effectId))
  next = deliver(next, event, registry, settled)
  next = renewAttempts(next, event, registry, effectIdsBeforeDeliver)
  next = failUnhandledEffect(next, event, registry, effectIdsBeforeDeliver)
  return dropUnwaitedSettlements(next)
}

export function foldRun(
  events: readonly EventEnvelope[],
  registry: FoldRegistry,
  options?: { runId?: string; initial?: RunState },
): RunState {
  const base = options?.initial ? cloneState(options.initial) : emptyRunState(options?.runId ?? '')
  return events.reduce((acc, event) => foldEvent(acc, event, registry), base)
}

/**
 * Folds an Effect Stream of events into RunState without buffering all events into memory.
 */
export function foldStream<E = never, R = never>(
  stream: Stream.Stream<EventEnvelope, E, R>,
  registry: FoldRegistry,
  options?: { runId?: string; initial?: RunState },
): Effect.Effect<RunState, E, R> {
  const getBase = () =>
    options?.initial ? cloneState(options.initial) : emptyRunState(options?.runId ?? '')

  return Stream.runFold(stream, getBase, (acc, event) => foldEvent(acc, event, registry))
}
