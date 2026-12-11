import type { RuntimeEffect } from './effects'
import type { EventEnvelope } from './envelope'
import type { LoomsIds } from './ids'
import type { InferDefinedSchema, InferSchemaOutput, SchemaInput } from './schema'
import type { ThreadStatus, JsonValue } from './types'

export interface StartContext<TInput = JsonValue> {
  readonly runId: string
  readonly threadId: string
  readonly parentThreadId: string | null
  readonly definitionName: string
  readonly definitionVersion: string
  readonly input: TInput
  /** The id format this registry was composed with. */
  readonly ids: LoomsIds
}

export interface ThreadContext {
  readonly runId: string
  readonly threadId: string
  readonly parentThreadId: string | null
  /**
   * The id format this registry was composed with. Name a child with `ids.derive`, never
   * `ids.create`: a reducer runs again on every replay.
   */
  readonly ids: LoomsIds
}

export interface ThreadDefinition<S = any> {
  readonly kind: string
  readonly shape?: SchemaInput
  readonly input?: SchemaInput
  /**
   * Drop this thread's completed effect ids once it stops enabling them. Safe only for threads
   * whose effect tags are never reused, such as a schedule generation counter.
   */
  readonly forgetsCompletedEffects?: boolean
  /**
   * This thread's reducer decides what each of its failed effects means. Without it, a
   * `runtime.effect.failed` that leaves the thread no new outstanding effect fails the thread.
   * With it, the thread stays as its reducer left it, so the reducer must record the failure and
   * enable whatever should happen next.
   */
  readonly handlesEffectFailures?: boolean
  initialState(ctx: StartContext): S
  step(state: S, event: EventEnvelope, ctx: ThreadContext): S
  effects(state: S, ctx: ThreadContext): RuntimeEffect[]
}

export function defineThread<
  S = JsonValue,
  TInputSchema extends SchemaInput | undefined = undefined,
>(def: {
  readonly kind: string
  readonly shape?: undefined
  readonly input?: TInputSchema
  readonly forgetsCompletedEffects?: boolean
  readonly handlesEffectFailures?: boolean
  initialState(ctx: StartContext<InferDefinedSchema<TInputSchema>>): S
  step(state: S, event: EventEnvelope, ctx: ThreadContext): S
  effects?(state: S, ctx: ThreadContext): RuntimeEffect[]
}): ThreadDefinition<S>
export function defineThread<
  TShape extends SchemaInput,
  TInputSchema extends SchemaInput | undefined = undefined,
>(def: {
  readonly kind: string
  readonly shape: TShape
  readonly input?: TInputSchema
  readonly forgetsCompletedEffects?: boolean
  readonly handlesEffectFailures?: boolean
  initialState(ctx: StartContext<InferDefinedSchema<TInputSchema>>): InferSchemaOutput<TShape>
  step(
    state: NoInfer<InferSchemaOutput<TShape>>,
    event: EventEnvelope,
    ctx: ThreadContext,
  ): InferSchemaOutput<TShape>
  effects?(state: NoInfer<InferSchemaOutput<TShape>>, ctx: ThreadContext): RuntimeEffect[]
}): ThreadDefinition<InferSchemaOutput<TShape>>

export function defineThread(def: {
  readonly kind: string
  readonly shape?: SchemaInput
  readonly input?: SchemaInput
  readonly forgetsCompletedEffects?: boolean
  readonly handlesEffectFailures?: boolean
  initialState(ctx: StartContext): any
  step(state: any, event: EventEnvelope, ctx: ThreadContext): any
  effects?(state: any, ctx: ThreadContext): RuntimeEffect[]
}): ThreadDefinition {
  return {
    kind: def.kind,
    shape: def.shape,
    input: def.input,
    forgetsCompletedEffects: def.forgetsCompletedEffects,
    handlesEffectFailures: def.handlesEffectFailures,
    initialState: (ctx) => def.initialState(ctx),
    step: (state, event, ctx) => def.step(state, event, ctx),
    effects: def.effects ? (state, ctx) => def.effects!(state, ctx) : () => [],
  }
}

export function isTerminalStatus(status: ThreadStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}
