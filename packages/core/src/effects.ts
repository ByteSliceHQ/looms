import { Data, Effect, Predicate, Schema, type Context } from 'effect'

import { DEFAULT_DEFINITION_VERSION } from './definition-version'
import { EventInputSchema, type EventInput } from './envelope'
import type { LoomsIds } from './ids'
import type { RunAttributes, SecretContext } from './run-context'
import {
  validateInputEffect,
  type InferDefinedSchema,
  type InvalidInputError,
  type SchemaInput,
} from './schema'
import type { EffectAttempt, TraceContext } from './trace'
import { asJson, type JsonValue } from './types'

export type WaitOnEvent = {
  type: string | readonly string[]
  match?: JsonValue
}

export type WaitOnTimer = {
  timerAt: number
}

export type WaitCondition = WaitOnEvent | WaitOnTimer

export type SpawnEffect = {
  type: 'runtime.spawn'
  childThreadId: string
  kind: string
  definitionName: string
  definitionVersion: string
  input: JsonValue
}

export type WaitEffect = {
  type: 'runtime.wait'
  waitId: string
  on: WaitCondition
  tag?: JsonValue
}

export type EmitEffect<E extends EventInput = EventInput> = {
  type: 'runtime.emit'
  event: E
  /** Stable identity, so the emit survives reordering of the thread's effects. */
  tag?: string
}

export type CompleteEffect = {
  type: 'runtime.complete'
  output: JsonValue
}

export type FailEffect = {
  type: 'runtime.fail'
  error: string
  /** A structured record of why the thread failed, carried on `runtime.thread.failed`. */
  cause?: JsonValue
}

export type CancelEffect = {
  type: 'runtime.cancel'
  threadId: string
  tag?: string
}

export type LaunchEffect = {
  type: 'runtime.launch'
  runId: string
  kind: string
  definitionName: string
  definitionVersion: string
  input: JsonValue
  close: 'terminate' | 'wait'
  /** Attributes the child run carries over the launching run's, which it otherwise inherits. */
  attributes?: { [key: string]: string }
  tag?: string
}

export type CancelRunEffect = {
  type: 'runtime.cancelRun'
  runId: string
  tag?: string
}

export interface RetryPolicy {
  readonly maxAttempts: number
  readonly backoffMs?: number
  readonly maxBackoffMs?: number
  readonly backoffMultiplier?: number
  readonly scheduleToStartTimeoutMs?: number
  readonly startToCloseTimeoutMs?: number
  readonly heartbeatTimeoutMs?: number
  readonly cancellationTimeoutMs?: number
}

export type InvokeEffect = {
  type: string
  input: JsonValue
  tag?: string
  /** Epoch milliseconds. The host waits until this instant before running the effect. */
  at?: number
}

export type PrimitiveEffect =
  | SpawnEffect
  | WaitEffect
  | EmitEffect
  | CompleteEffect
  | FailEffect
  | CancelEffect
  | LaunchEffect
  | CancelRunEffect

export type RuntimeEffect = PrimitiveEffect | InvokeEffect

export const WaitConditionSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    match: Schema.optional(Schema.Json),
  }),
  Schema.Struct({ timerAt: Schema.Finite }),
])

export const RuntimeEffectSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('runtime.spawn'),
    childThreadId: Schema.String,
    kind: Schema.String,
    definitionName: Schema.String,
    definitionVersion: Schema.String.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
    ),
    input: Schema.Json,
  }),
  Schema.Struct({
    type: Schema.Literal('runtime.wait'),
    waitId: Schema.String,
    on: WaitConditionSchema,
    tag: Schema.optional(Schema.Json),
  }),
  Schema.Struct({
    type: Schema.Literal('runtime.emit'),
    event: EventInputSchema,
    tag: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('runtime.complete'),
    output: Schema.Json,
  }),
  Schema.Struct({
    type: Schema.Literal('runtime.fail'),
    error: Schema.String,
    cause: Schema.optional(Schema.Json),
  }),
  Schema.Struct({
    type: Schema.Literal('runtime.cancel'),
    threadId: Schema.String,
    tag: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('runtime.launch'),
    runId: Schema.String,
    kind: Schema.String,
    definitionName: Schema.String,
    definitionVersion: Schema.String.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
    ),
    input: Schema.Json,
    close: Schema.Union([Schema.Literal('terminate'), Schema.Literal('wait')]).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed('terminate' as const)),
    ),
    attributes: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    tag: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('runtime.cancelRun'),
    runId: Schema.String,
    tag: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.String,
    input: Schema.Json,
    tag: Schema.optional(Schema.String),
    at: Schema.optional(Schema.Finite),
  }),
])

export function isPrimitiveEffect(effect: RuntimeEffect): effect is PrimitiveEffect {
  switch (effect.type) {
    case 'runtime.spawn':
    case 'runtime.wait':
    case 'runtime.emit':
    case 'runtime.complete':
    case 'runtime.fail':
    case 'runtime.cancel':
    case 'runtime.launch':
    case 'runtime.cancelRun':
      return true
    default:
      return false
  }
}

export function isWaitOnTimer(on: WaitCondition): on is WaitOnTimer {
  return 'timerAt' in on
}

export function isWaitOnEvent(on: WaitCondition): on is WaitOnEvent {
  return 'type' in on
}

/** The effect's tag when it is a string: an invoke's tag, which workflows set per node run. */
export function effectTag(effect: RuntimeEffect): string | undefined {
  return 'tag' in effect && Predicate.isString(effect.tag) ? effect.tag : undefined
}

/** When a deferred invoke becomes runnable, or undefined for effects that run immediately. */
export function deferredUntil(effect: RuntimeEffect): number | undefined {
  if (isPrimitiveEffect(effect) || effect.at === undefined) {
    return undefined
  }

  return effect.at
}

export const WITHDRAWN_ERROR_PREFIX = 'withdrawn:'

export function withdrawnError(siblingEffectId: string): string {
  return `${WITHDRAWN_ERROR_PREFIX} sibling effect ${siblingEffectId} failed`
}

export function isWithdrawnError(error: string): boolean {
  return error.startsWith(WITHDRAWN_ERROR_PREFIX)
}

/** Shared identity and credentials for an effect attempt. */
export interface EffectContextBase {
  readonly effectId: string
  readonly runId: string
  readonly threadId: string
  readonly causingEventId: string
  readonly signal: AbortSignal
  /** Labels safe for every reader of the run. */
  readonly attributes: RunAttributes
  /**
   * Bearer material for this attempt. Never copy it into an emitted event.
   * On a durable worker transport this is loaded before the handler runs (same shape as local).
   */
  readonly secrets: SecretContext
  /**
   * The W3C trace context to open the handler's spans under: the run's trace, with this attempt's
   * span as the parent. Null when the run has no trace context. `attempt.span` has both ids.
   */
  readonly trace: TraceContext | null
  /** This attempt and the ids to tag its spans with. */
  readonly attempt: EffectAttempt
  /** The id format the host was configured with. */
  readonly ids: LoomsIds
}

/**
 * Context for an effect that runs in the host actor cell (for example a Durable Object).
 * `emit` appends live so subscribers see events as they happen.
 */
export interface LocalEffectContext extends EffectContextBase {
  readonly placement: 'local'
  /** No-op locally; present so local handlers can call the same progress API as workers. */
  heartbeat(details?: JsonValue): Promise<void>
  /** Appended to the run log immediately. */
  emit(event: EventInput): Promise<void>
}

/**
 * Context for an effect that runs on an external effect worker (for example a Cloudflare Queue consumer).
 * `emit` is buffered until the attempt completes — not a live stream.
 */
export interface WorkerEffectContext extends EffectContextBase {
  readonly placement: 'worker'
  /** Extends the heartbeat deadline on the host. */
  heartbeat(details?: JsonValue): Promise<void>
  /** Buffered until `complete`; subscribers do not see the event until then. */
  emit(event: EventInput): Promise<void>
}

/** Either placement's context. Prefer {@link LocalEffectContext} or {@link WorkerEffectContext}. */
export type EffectContext = LocalEffectContext | WorkerEffectContext

export interface ScopedLocalEffectContext<E extends EventInput = EventInput> extends Omit<
  LocalEffectContext,
  'emit'
> {
  emit(event: E): Promise<void>
}

/** @deprecated Use {@link ScopedLocalEffectContext}. */
export type ScopedEffectContext<E extends EventInput = EventInput> = ScopedLocalEffectContext<E>

export type EffectInputSchema = SchemaInput

export class EffectHandlerError extends Data.TaggedError('EffectHandlerError')<{
  readonly cause: unknown
  readonly message: string
}> {
  constructor(cause: unknown) {
    super({
      cause,
      message: cause instanceof Error ? cause.message : String(cause),
    })

    this.name = 'EffectHandlerError'
  }
}

export interface EffectFailureOptions {
  readonly error: string
  /** Fail the attempt even when the retry policy has attempts remaining. */
  readonly nonRetryable?: boolean
  /** Wait at least this long before the next attempt. Does not shorten the policy backoff. */
  readonly retryAfterMs?: number
}

/** A handler's deliberate attempt failure, distinct from an unexpected thrown error. */
export class EffectFailure extends Data.TaggedError('EffectFailure')<{
  readonly error: string
  readonly nonRetryable: boolean
  readonly retryAfterMs?: number
}> {
  constructor(options: EffectFailureOptions) {
    const error = options.error
    const nonRetryable = options.nonRetryable === true

    if (options.retryAfterMs === undefined) {
      super({ error, nonRetryable })
    } else {
      super({ error, nonRetryable, retryAfterMs: options.retryAfterMs })
    }

    this.name = 'EffectFailure'
  }
}

/** Fail the current attempt. The retry policy decides whether another attempt is scheduled. */
export function failEffect(options: EffectFailureOptions): Effect.Effect<never, EffectFailure> {
  return Effect.fail(new EffectFailure(options))
}

/** Unwrap a handler failure, including one wrapped by `EffectHandlerError`. */
export function readEffectFailure(cause: unknown): EffectFailure | null {
  if (cause instanceof EffectFailure) {
    return cause
  }

  if (cause instanceof EffectHandlerError) {
    return readEffectFailure(cause.cause)
  }

  return null
}

export type EffectHandlerResult<
  R = never,
  E extends EventInput = EventInput,
  HandlerError = never,
> = ReadonlyArray<E> | Promise<ReadonlyArray<E>> | Effect.Effect<ReadonlyArray<E>, HandlerError, R>

declare const effectInputType: unique symbol
declare const effectEventType: unique symbol

/** Where an effect attempt runs. Declared with `placement` on `m.effect` / {@link defineEffect}. */
export type EffectPlacement = 'local' | 'worker'

/** @deprecated Use {@link EffectPlacement}. */
export type EffectExecution = EffectPlacement

interface EffectDefinitionFields<TInput> {
  readonly type: string
  readonly input?: SchemaInput
  readonly retry?: RetryPolicy
  /**
   * The outcome follows from the input alone, like scheduling from state already folded. Forking
   * a failed run retries the effect that produced the failure, not a deterministic one passing it on.
   */
  readonly deterministic?: boolean
  readonly [effectInputType]?: (input: TInput) => TInput
}

/**
 * An effect that runs in the host actor cell. Requires `execute`. Live `emit` / local middleware apply.
 */
export interface LocalEffectDefinition<
  TInput = JsonValue,
  R = Context.Service.Any,
  E extends EventInput = EventInput,
> extends EffectDefinitionFields<TInput> {
  readonly placement: 'local'
  execute(
    input: JsonValue,
    ctx: LocalEffectContext,
  ): Effect.Effect<ReadonlyArray<E>, InvalidInputError | EffectHandlerError, R>
}

/**
 * An effect that only an external effect worker completes. Declare it with `placement: 'worker'`
 * and implement the handler via `workerHandlers` (or an equivalent consumer). The host never runs it.
 */
export interface WorkerEffectDefinition<
  TInput = JsonValue,
  E extends EventInput = EventInput,
> extends EffectDefinitionFields<TInput> {
  readonly placement: 'worker'
  readonly [effectEventType]?: E
}

/**
 * Either placement's definition. `R` is the host services a local handler needs; worker
 * definitions never run on the host, so they contribute none.
 */
export type EffectDefinition<
  TInput = JsonValue,
  R = Context.Service.Any,
  E extends EventInput = EventInput,
> = LocalEffectDefinition<TInput, R, E> | WorkerEffectDefinition<TInput, E>

export function isLocalEffectDefinition(
  definition: EffectDefinition,
): definition is LocalEffectDefinition {
  return definition.placement === 'local'
}

export function isWorkerEffectDefinition(
  definition: EffectDefinition,
): definition is WorkerEffectDefinition {
  return definition.placement === 'worker'
}

function liftHandlerResult<R, E extends EventInput, HandlerError>(
  result: EffectHandlerResult<R, E, HandlerError>,
): Effect.Effect<ReadonlyArray<E>, EffectHandlerError, R> {
  if (Effect.isEffect(result)) {
    return result.pipe(Effect.mapError((cause) => new EffectHandlerError(cause)))
  }

  if (result instanceof Promise) {
    return Effect.tryPromise({
      try: () => result,
      catch: (cause) => new EffectHandlerError(cause),
    })
  }

  return Effect.succeed(result)
}

function invokeHandler<R, E extends EventInput, HandlerError>(
  handler: (input: JsonValue, ctx: LocalEffectContext) => EffectHandlerResult<R, E, HandlerError>,
  input: JsonValue,
  ctx: LocalEffectContext,
): Effect.Effect<ReadonlyArray<E>, EffectHandlerError, R> {
  try {
    return liftHandlerResult(handler(input, ctx))
  } catch (cause) {
    return Effect.fail(new EffectHandlerError(cause))
  }
}

/**
 * `execute` is required for `placement: 'local'` and rejected for `placement: 'worker'`. A worker
 * handler lives with the worker (`workerHandlers`), so the host bundle never imports its
 * dependencies.
 */
export type PlacementHandler<P extends EffectPlacement, THandler> = P extends 'local'
  ? { readonly execute: THandler }
  : {
      readonly execute?: 'Worker effects have no execute; implement the handler with workerHandlers'
    }

/** The definition type `defineEffect` / `m.effect` return for a given placement. */
export type PlacedEffectDefinition<
  P extends EffectPlacement,
  TInput,
  R,
  E extends EventInput,
> = P extends 'local' ? LocalEffectDefinition<TInput, R, E> : WorkerEffectDefinition<TInput, E>

interface EffectDefinitionInput<TPlacement extends EffectPlacement, TSchema> {
  readonly type: string
  readonly placement: TPlacement
  readonly input?: TSchema
  readonly retry?: RetryPolicy
  readonly deterministic?: boolean
}

type LocalEffectInput<
  R = any,
  E extends EventInput = any,
  HandlerError = any,
> = EffectDefinitionInput<'local', SchemaInput | undefined> & {
  readonly execute: (input: any, ctx: LocalEffectContext) => EffectHandlerResult<R, E, HandlerError>
}

type WorkerEffectInput = EffectDefinitionInput<'worker', SchemaInput | undefined> &
  PlacementHandler<'worker', never>

function defineLocalEffect<R, E extends EventInput, HandlerError>(
  def: LocalEffectInput<R, E, HandlerError>,
): LocalEffectDefinition<any, R, E> {
  const schema = def.input
  const handler = def.execute

  return {
    type: def.type,
    input: schema,
    retry: def.retry,
    placement: 'local',
    deterministic: def.deterministic,
    execute: (raw, ctx) =>
      Effect.gen(function* () {
        const input = schema ? yield* validateInputEffect(schema, raw) : raw
        return yield* invokeHandler(handler, input, ctx)
      }),
  }
}

function defineWorkerEffect(def: WorkerEffectInput): WorkerEffectDefinition<any> {
  return {
    type: def.type,
    input: def.input,
    retry: def.retry,
    placement: 'worker',
    deterministic: def.deterministic,
  }
}

/**
 * Low-level effect constructor without a module namespace. Inside a module, prefer the scoped
 * `m.effect` / `scope.effect`, which also checks the type prefix and the catalog.
 *
 * `placement: 'local'` runs `execute` in the host actor cell with live `emit`.
 * `placement: 'worker'` has no `execute`; implement it on the worker with `workerHandlers`.
 */
export function defineEffect<
  const P extends EffectPlacement,
  TSchema extends SchemaInput | undefined = undefined,
  R = never,
  E extends EventInput = EventInput,
  HandlerError = never,
>(
  def: EffectDefinitionInput<P, TSchema> &
    PlacementHandler<
      P,
      (
        input: InferDefinedSchema<TSchema>,
        ctx: LocalEffectContext,
      ) => EffectHandlerResult<R, E, HandlerError>
    >,
): PlacedEffectDefinition<P, InferDefinedSchema<TSchema>, R, E>

export function defineEffect(
  def: LocalEffectInput | WorkerEffectInput,
): EffectDefinition<any, any, any> {
  switch (def.placement) {
    case 'local':
      return defineLocalEffect(def)

    case 'worker':
      return defineWorkerEffect(def)

    default: {
      const exhaustive: never = def
      return exhaustive
    }
  }
}

export function spawn(args: {
  childThreadId?: string
  kind: string
  definitionName: string
  definitionVersion?: string
  input: JsonValue
}): SpawnEffect {
  const childThreadId = args.childThreadId ?? ''
  return {
    type: 'runtime.spawn',
    childThreadId,
    kind: args.kind,
    definitionName: args.definitionName,
    definitionVersion: args.definitionVersion ?? DEFAULT_DEFINITION_VERSION,
    input: args.input,
  }
}

export function wait(args: { waitId: string; on: WaitCondition; tag?: JsonValue }): WaitEffect {
  const effect: WaitEffect = {
    type: 'runtime.wait',
    waitId: args.waitId,
    on: args.on,
  }

  if (args.tag !== undefined) {
    effect.tag = args.tag
  }

  return effect
}

export interface WaitOutcome {
  readonly result: JsonValue | null
  readonly error: string | null
  /** The structured cause a failed thread or child run carried, when the wait failed with one. */
  readonly cause: JsonValue | null
}

/**
 * Reads the outcome of a satisfied wait. The wait fails when the satisfying event's payload has an
 * `error`, or when the waiter put an `error` on the wait's tag (such as a timeout that loses a
 * race); the payload's `cause` comes with that error. Otherwise the result is the payload's
 * `output` when the payload has one, null included, else the whole payload.
 */
export function waitOutcome(
  satisfied: JsonValue | undefined,
  tag: JsonValue | undefined,
  fallback: JsonValue | null = null,
): WaitOutcome {
  const payload =
    Predicate.isObject(satisfied) && Predicate.isObject(satisfied.payload) ? satisfied.payload : {}

  const tagError = Predicate.isObject(tag) && Predicate.isString(tag.error) ? tag.error : null
  const error = Predicate.isString(payload.error) ? payload.error : tagError

  if (error !== null) {
    const cause = Predicate.isString(payload.error) ? asJson(payload.cause) : null

    return { result: null, error, cause }
  }

  const result =
    'output' in payload
      ? payload.output
      : Predicate.isObject(satisfied)
        ? satisfied.payload
        : fallback

  // SAFETY: wait results are persisted JSON event payloads.
  return { result: asJson(result) ?? null, error: null, cause: null }
}

export function emit<E extends EventInput = EventInput>(event: E, tag?: string): EmitEffect<E> {
  return tag === undefined ? { type: 'runtime.emit', event } : { type: 'runtime.emit', event, tag }
}

export function complete(output: JsonValue): CompleteEffect {
  return { type: 'runtime.complete', output }
}

export function fail(error: string, cause?: JsonValue): FailEffect {
  return cause === undefined
    ? { type: 'runtime.fail', error }
    : { type: 'runtime.fail', error, cause }
}

export function cancel(threadId: string, tag?: string): CancelEffect {
  return tag === undefined
    ? { type: 'runtime.cancel', threadId }
    : { type: 'runtime.cancel', threadId, tag }
}

export function launch(args: {
  runId: string
  kind: string
  definitionName: string
  definitionVersion?: string
  input: JsonValue
  close?: 'terminate' | 'wait'
  /** Attributes the child run carries over the launching run's. */
  attributes?: { readonly [key: string]: string }
  tag?: string
}): LaunchEffect {
  const effect: LaunchEffect = {
    type: 'runtime.launch',
    runId: args.runId,
    kind: args.kind,
    definitionName: args.definitionName,
    definitionVersion: args.definitionVersion ?? DEFAULT_DEFINITION_VERSION,
    input: args.input,
    close: args.close ?? 'terminate',
  }

  if (args.attributes !== undefined) {
    effect.attributes = { ...args.attributes }
  }

  if (args.tag !== undefined) {
    effect.tag = args.tag
  }

  return effect
}

export function cancelRun(runId: string, tag?: string): CancelRunEffect {
  return tag === undefined
    ? { type: 'runtime.cancelRun', runId }
    : { type: 'runtime.cancelRun', runId, tag }
}

export interface InvokeOptions {
  /** Wait until this epoch millisecond before the host runs the effect. */
  readonly at?: number
}

export function invoke<TInput>(
  definition: EffectDefinition<TInput, any, any>,
  input: TInput,
  tag?: string,
  options?: InvokeOptions,
): InvokeEffect

export function invoke(
  type: string,
  input: JsonValue,
  tag?: string,
  options?: InvokeOptions,
): InvokeEffect

export function invoke(
  typeOrDef: string | EffectDefinition<any, any, any>,
  input: JsonValue,
  tag?: string,
  options?: InvokeOptions,
): InvokeEffect {
  const type = Predicate.isString(typeOrDef) ? typeOrDef : typeOrDef.type
  const jsonInput = asJson(input)
  const at = options?.at

  if (at !== undefined && !Number.isFinite(at)) {
    throw new Error('invoke at must be a finite epoch timestamp')
  }

  const effect: InvokeEffect = { type, input: jsonInput }

  if (tag !== undefined) {
    effect.tag = tag
  }

  if (at !== undefined) {
    effect.at = at
  }

  return effect
}

/**
 * What an `EffectWorker.dispatch` rejects with when its transport can never take the task, such as
 * one that is over its size limit. The effect fails at once. Any other rejection is taken as an
 * outage, and the same attempt is sent again later.
 */
export class EffectDispatchRefused extends Data.TaggedError('EffectDispatchRefused')<{
  readonly message: string
}> {}
