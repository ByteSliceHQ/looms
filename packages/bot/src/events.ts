import { Schema } from 'effect'

import { AttachmentSchema } from '@looms/agent'
import { defineEventCatalog, JsonValueSchema } from '@looms/core'
import { ScheduleSpecSchema } from '@looms/schedule'

import { DelegationStatusSchema } from './delegations'
import { MemoryConsolidateResultSchema, MemoryItemSchema } from './memory'

export const BotTriggerKindSchema = Schema.Union([
  Schema.Literal('message'),
  Schema.Literal('notification'),
  Schema.Literal('watch'),
  Schema.Literal('delegation'),
])
export type BotTriggerKind = Schema.Schema.Type<typeof BotTriggerKindSchema>

export const BotTriggerSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('message'),
    id: Schema.String,
    text: Schema.String,
    attachments: Schema.Array(AttachmentSchema),
    context: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    by: Schema.optional(Schema.String),
    receivedAt: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal('notification'),
    id: Schema.String,
    source: Schema.String,
    text: Schema.String,
    data: Schema.optional(JsonValueSchema),
    silentAllowed: Schema.Boolean,
    receivedAt: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal('watch'),
    id: Schema.String,
    watchId: Schema.String,
    label: Schema.String,
    prompt: Schema.String,
    silentAllowed: Schema.Boolean,
    receivedAt: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal('delegation'),
    id: Schema.String,
    delegationId: Schema.String,
    delegationKind: Schema.String,
    title: Schema.String,
    status: DelegationStatusSchema,
    summary: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
    silentAllowed: Schema.Boolean,
    receivedAt: Schema.Finite,
  }),
])
export type BotTrigger = Schema.Schema.Type<typeof BotTriggerSchema>

export const botCatalog = defineEventCatalog('bot', {
  'message.received': Schema.Struct({
    messageId: Schema.String,
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(AttachmentSchema)),
    context: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    by: Schema.optional(Schema.String),
  }),
  'notification.received': Schema.Struct({
    notificationId: Schema.String,
    source: Schema.String,
    text: Schema.String,
    data: Schema.optional(JsonValueSchema),
    silentAllowed: Schema.optional(Schema.Boolean),
  }),
  'turn.started': Schema.Struct({
    generation: Schema.Finite,
    turn: Schema.Finite,
    runId: Schema.String,
    triggerKind: BotTriggerKindSchema,
    triggerCount: Schema.Finite,
    at: Schema.Finite,
  }),
  'turn.steered': Schema.Struct({
    generation: Schema.Finite,
    turn: Schema.Finite,
    messageId: Schema.String,
    runId: Schema.String,
    at: Schema.Finite,
  }),
  'turn.silenced': Schema.Struct({
    generation: Schema.Finite,
    turn: Schema.Finite,
    reason: Schema.optional(Schema.String),
  }),
  'turn.cancel.requested': Schema.Struct({
    reason: Schema.optional(Schema.String),
  }),
  'turn.settled': Schema.Struct({
    generation: Schema.Finite,
    turn: Schema.Finite,
    runId: Schema.NullOr(Schema.String),
    triggerKind: BotTriggerKindSchema,
    status: Schema.Union([
      Schema.Literal('completed'),
      Schema.Literal('silent'),
      Schema.Literal('failed'),
      Schema.Literal('cancelled'),
    ]),
    entryId: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
    at: Schema.Finite,
  }),
  'memory.consolidated': Schema.Struct({
    generation: Schema.Finite,
    turn: Schema.Finite,
    result: Schema.optional(MemoryConsolidateResultSchema),
    at: Schema.Finite,
  }),
  'memory.failed': Schema.Struct({
    generation: Schema.Finite,
    turn: Schema.Finite,
    error: Schema.String,
    at: Schema.Finite,
  }),
  'memory.remembered': Schema.Struct({
    callId: Schema.String,
    item: MemoryItemSchema,
  }),
  'memory.recalled': Schema.Struct({
    callId: Schema.String,
    items: Schema.Array(MemoryItemSchema),
  }),
  'memory.forgotten': Schema.Struct({
    callId: Schema.String,
    id: Schema.String,
    deleted: Schema.Boolean,
  }),
  'delegation.requested': Schema.Struct({
    delegationId: Schema.String,
    kind: Schema.String,
    title: Schema.String,
    prompt: Schema.String,
    input: Schema.optional(JsonValueSchema),
  }),
  'delegation.started': Schema.Struct({
    delegationId: Schema.String,
    kind: Schema.String,
    ref: Schema.String,
    loomsRunId: Schema.NullOr(Schema.String),
    summary: Schema.NullOr(Schema.String),
    at: Schema.Finite,
  }),
  'delegation.updated': Schema.Struct({
    delegationId: Schema.String,
    status: DelegationStatusSchema,
    summary: Schema.optional(Schema.NullOr(Schema.String)),
    error: Schema.optional(Schema.NullOr(Schema.String)),
    wake: Schema.optional(Schema.Boolean),
    silentAllowed: Schema.optional(Schema.Boolean),
  }),
  'delegation.message.requested': Schema.Struct({
    delegationId: Schema.String,
    messageId: Schema.String,
    message: Schema.String,
  }),
  'delegation.messaged': Schema.Struct({
    delegationId: Schema.String,
    messageId: Schema.String,
    summary: Schema.NullOr(Schema.String),
    at: Schema.Finite,
  }),
  'delegation.cancel.requested': Schema.Struct({
    delegationId: Schema.String,
    reason: Schema.optional(Schema.String),
  }),
  'delegation.cancelled': Schema.Struct({
    delegationId: Schema.String,
    reason: Schema.NullOr(Schema.String),
    at: Schema.Finite,
  }),
  'watch.scheduled': Schema.Struct({
    watchId: Schema.String,
    label: Schema.String,
    spec: ScheduleSpecSchema,
    prompt: Schema.String,
    silentAllowed: Schema.optional(Schema.Boolean),
    maxFires: Schema.optional(Schema.NullOr(Schema.Finite)),
  }),
  'watch.cancelled': Schema.Struct({
    watchId: Schema.String,
    reason: Schema.optional(Schema.String),
  }),
  'watch.fired': Schema.Struct({
    watchId: Schema.String,
    scheduledAt: Schema.Finite,
    firedAt: Schema.Finite,
  }),
  'tool.accepted': Schema.Struct({
    callId: Schema.String,
    result: JsonValueSchema,
  }),
  'tool.rejected': Schema.Struct({
    callId: Schema.String,
    code: Schema.String,
    error: Schema.String,
  }),
  paused: Schema.Struct({}),
  resumed: Schema.Struct({}),
  stopped: Schema.Struct({}),
  restarted: Schema.Struct({
    transcript: Schema.optional(Schema.String),
    memory: Schema.optional(Schema.String),
  }),
  reconfigured: Schema.Struct({
    agent: Schema.optional(
      Schema.Struct({
        kind: Schema.String,
        name: Schema.String,
        version: Schema.optional(Schema.String),
      }),
    ),
    instructions: Schema.optional(Schema.NullOr(Schema.String)),
    onConcurrentMessage: Schema.optional(
      Schema.Union([
        Schema.Literal('queue'),
        Schema.Literal('coalesce'),
        Schema.Literal('steer'),
        Schema.Literal('interrupt'),
      ]),
    ),
    transcriptWindow: Schema.optional(Schema.Finite),
    silentProactiveTurns: Schema.optional(Schema.Boolean),
    minWatchIntervalMs: Schema.optional(Schema.Finite),
    revision: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  halted: Schema.Struct({
    error: Schema.String,
    generation: Schema.Finite,
  }),
})
