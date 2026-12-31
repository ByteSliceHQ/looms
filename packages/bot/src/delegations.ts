import { Data, Effect, Schema } from 'effect'

import { steer } from '@looms/agent'
import {
  DEFAULT_DEFINITION_VERSION,
  type DefinitionRef,
  type EventInput,
  type JsonValue,
  type LoomsIds,
  type RunAttributes,
  type RunLauncher,
} from '@looms/core'

export const DelegationStatusSchema = Schema.Union([
  Schema.Literal('starting'),
  Schema.Literal('running'),
  Schema.Literal('waiting'),
  Schema.Literal('completed'),
  Schema.Literal('failed'),
  Schema.Literal('cancelled'),
])
export type DelegationStatus = Schema.Schema.Type<typeof DelegationStatusSchema>

export const DelegationRecordSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  status: DelegationStatusSchema,
  ref: Schema.NullOr(Schema.String),
  loomsRunId: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  startedAt: Schema.Finite,
  updatedAt: Schema.Finite,
})
export type DelegationRecord = Schema.Schema.Type<typeof DelegationRecordSchema>

export const DelegationSummarySchema = Schema.Struct({
  kind: Schema.String,
  description: Schema.String,
})
export type DelegationSummary = Schema.Schema.Type<typeof DelegationSummarySchema>

export const DelegationErrorCodeSchema = Schema.Union([
  Schema.Literal('unknown_kind'),
  Schema.Literal('not_found'),
  Schema.Literal('not_supported'),
  Schema.Literal('already_settled'),
  Schema.Literal('invalid_input'),
  Schema.Literal('denied'),
])
export type DelegationErrorCode = Schema.Schema.Type<typeof DelegationErrorCodeSchema>

/** A refusal from a delegation adapter. Recorded and not retried. */
export class DelegationError extends Data.TaggedError('DelegationError')<{
  readonly code: DelegationErrorCode
  readonly message: string
}> {}

export interface DelegationStartContext {
  readonly botRunId: string
  readonly delegationId: string
  readonly kind: string
  readonly title: string
  readonly prompt: string
  readonly input?: JsonValue
  readonly attributes: RunAttributes
  readonly ids: LoomsIds
  readonly launcher: RunLauncher
}

export interface DelegationStartResult {
  /** External handle or child run id identifying the delegated work. */
  readonly ref: string
  /** Set when the work runs as a Looms child run so `runtime.child.settled` updates it automatically. */
  readonly loomsRunId?: string
  readonly summary?: string
}

export interface DelegationMessageContext {
  readonly botRunId: string
  readonly delegationId: string
  readonly kind: string
  readonly ref: string
  readonly loomsRunId: string | null
  readonly message: string
  readonly attributes: RunAttributes
  readonly ids: LoomsIds
  readonly launcher: RunLauncher
}

export interface DelegationCancelContext {
  readonly botRunId: string
  readonly delegationId: string
  readonly kind: string
  readonly ref: string
  readonly loomsRunId: string | null
  readonly reason?: string
  readonly attributes: RunAttributes
  readonly ids: LoomsIds
  readonly launcher: RunLauncher
}

/**
 * Pluggable worker backend that a bot can delegate asynchronous work to (e.g. a Looms agent,
 * workflow, swarm, or an external coding session).
 */
export interface DelegationAdapter {
  readonly kind: string
  readonly description: string
  readonly start: (ctx: DelegationStartContext) => Promise<DelegationStartResult>
  readonly message?: (
    ctx: DelegationMessageContext,
  ) => Promise<{ readonly summary?: string } | undefined | void>
  readonly cancel?: (ctx: DelegationCancelContext) => Promise<void>
}

export function isTerminalDelegationStatus(status: DelegationStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export interface LoomsDelegationOptions {
  readonly kind: string
  readonly description: string
  /** Any startable Looms definition: agent, workflow, or swarm. */
  readonly target: DefinitionRef
  /** Map delegation prompt/input into the target definition's start input. */
  readonly mapInput?: (args: {
    readonly title: string
    readonly prompt: string
    readonly input?: JsonValue
  }) => JsonValue
  /** Build signal events used when the bot messages an active child run. Defaults to agent `steer`. */
  readonly messageEvents?: (text: string) => readonly EventInput[]
}

/**
 * Built-in {@link DelegationAdapter} that launches any Looms definition (`agent`, `workflow`,
 * `swarm`) as a child run of the bot, automatically settling when `runtime.child.settled` arrives.
 */
export function loomsDelegation(options: LoomsDelegationOptions): DelegationAdapter {
  return {
    kind: options.kind,
    description: options.description,

    start(ctx) {
      const childRunId = ctx.ids.derive('run', [ctx.botRunId, 'delegation', ctx.delegationId])

      const input: JsonValue = options.mapInput
        ? options.mapInput({ title: ctx.title, prompt: ctx.prompt, input: ctx.input })
        : ctx.input !== undefined
          ? { title: ctx.title, prompt: ctx.prompt, input: ctx.input }
          : { title: ctx.title, prompt: ctx.prompt }

      return Effect.runPromise(
        ctx.launcher.launch({
          runId: childRunId,
          kind: options.target.kind,
          definitionName: options.target.name,
          definitionVersion: options.target.version ?? DEFAULT_DEFINITION_VERSION,
          input,
          idempotencyKey: childRunId,
        }),
      ).then(() => ({
        ref: childRunId,
        loomsRunId: childRunId,
        summary: `Started ${options.target.name}`,
      }))
    },

    message(ctx) {
      if (!ctx.loomsRunId) {
        return Promise.reject(
          new DelegationError({
            code: 'not_supported',
            message: `Delegation "${ctx.delegationId}" has no Looms child run to message`,
          }),
        )
      }

      const events = options.messageEvents
        ? options.messageEvents(ctx.message)
        : [steer({ content: ctx.message })]

      return Effect.runPromise(ctx.launcher.signal(ctx.loomsRunId, events)).then(() => ({
        summary: 'Message delivered',
      }))
    },

    cancel(ctx) {
      if (!ctx.loomsRunId) {
        return Promise.resolve()
      }

      return Effect.runPromise(ctx.launcher.cancel(ctx.loomsRunId))
    },
  }
}
