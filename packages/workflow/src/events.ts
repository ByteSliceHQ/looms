import { Effect, Schema } from 'effect'

import { DEFAULT_DEFINITION_VERSION, defineEventCatalog, RuntimeEffectSchema } from '@looms/core'

import { WorkflowFailureSchema } from './failures'

export const WorkflowNodeStartedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
})

export const WorkflowNodeFinishedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
  result: Schema.NullOr(Schema.Json),
  error: Schema.NullOr(Schema.String),
  branch: Schema.optional(Schema.String),
  /** Why it failed, when it failed: the step, item and child that failed, as data. */
  failure: Schema.optional(WorkflowFailureSchema),
})

export const WorkflowSkipCauseSchema = Schema.Union([
  Schema.Literal('inactive'),
  Schema.Literal('policy'),
])

export const WorkflowNodeSkippedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
  reason: Schema.String,
  cause: WorkflowSkipCauseSchema.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('inactive' as const)),
  ),
  /** For a policy skip, the failure the policy held back. */
  failure: Schema.optional(WorkflowFailureSchema),
})

const attempt = Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1)))

const definitionVersion = Schema.String.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
)

export const WorkflowSpawnRequestedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
  attempt,
  childThreadId: Schema.String,
  kind: Schema.String,
  definitionName: Schema.String,
  definitionVersion,
  input: Schema.Json,
  /** Set for `loop` iterations: the node re-runs after this child instead of finishing. */
  loopIndex: Schema.NullOr(Schema.Finite).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  execution: Schema.Union([Schema.Literal('thread'), Schema.Literal('run')]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('thread' as const)),
  ),
  close: Schema.Union([Schema.Literal('terminate'), Schema.Literal('wait')]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed('terminate' as const)),
  ),
})

export const WorkflowMapRequestedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
  attempt,
  kind: Schema.String,
  definitionName: Schema.String,
  definitionVersion,
  items: Schema.Array(Schema.Json),
  concurrency: Schema.Finite,
  limitBytes: Schema.Finite,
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

export const WorkflowSleepRequestedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
  waitId: Schema.String,
  wakeAt: Schema.Finite,
})

/** A node asked to run again after a durable timer, as `ctx.poll` does. */
export const WorkflowPollRequestedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
  attempt,
  waitId: Schema.String,
  wakeAt: Schema.Finite,
  /** How many checks it has made, this one included. */
  checks: Schema.Finite,
  firstAt: Schema.Finite,
  lastAt: Schema.Finite,
  deadlineAt: Schema.Finite,
})

export const WorkflowEffectsRequestedPayloadSchema = Schema.Struct({
  nodeId: Schema.String,
  effects: Schema.Array(RuntimeEffectSchema),
})

export const workflowCatalog = defineEventCatalog('workflow', {
  'node.started': WorkflowNodeStartedPayloadSchema,
  'node.finished': WorkflowNodeFinishedPayloadSchema,
  'node.skipped': WorkflowNodeSkippedPayloadSchema,
  'spawn.requested': WorkflowSpawnRequestedPayloadSchema,
  'map.requested': WorkflowMapRequestedPayloadSchema,
  'sleep.requested': WorkflowSleepRequestedPayloadSchema,
  'poll.requested': WorkflowPollRequestedPayloadSchema,
  'effects.requested': WorkflowEffectsRequestedPayloadSchema,
})
