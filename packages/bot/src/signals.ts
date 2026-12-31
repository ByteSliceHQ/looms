import { Schema } from 'effect'

import { AttachmentSchema } from '@looms/agent'
import { JsonValueSchema } from '@looms/core'
import { ScheduleSpecSchema } from '@looms/schedule'

import { BotAgentRefSchema, TurnConcurrencyPolicySchema } from './definitions'
import { DelegationStatusSchema } from './delegations'
import { botModule } from './scope'

/** Send a user message to a bot. */
export const send = botModule.signal({
  description:
    'Deliver a user message (with optional attachments and ephemeral context) to the bot.',
  input: Schema.Struct({
    /** Optional caller-supplied id for idempotency. Defaults to a generated id. */
    messageId: Schema.optional(Schema.String),
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(AttachmentSchema)),
    /** Ephemeral per-turn situational context (e.g. active page, timezone). Never stored in memory. */
    context: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    by: Schema.optional(Schema.String),
  }),
  build: (input) =>
    botModule.input('message.received', {
      messageId: input.messageId ?? crypto.randomUUID(),
      text: input.text,
      attachments: input.attachments,
      context: input.context,
      by: input.by,
    }),
})

/** Wake a bot with an external event or notification (webhook, inbox decision, monitor alert). */
export const notify = botModule.signal({
  description: 'Deliver an external event or notification that can wake the bot proactively.',
  input: Schema.Struct({
    notificationId: Schema.optional(Schema.String),
    source: Schema.String,
    text: Schema.String,
    data: Schema.optional(JsonValueSchema),
    /** Whether the bot may choose to stay silent if nothing warrants interrupting the user. */
    silentAllowed: Schema.optional(Schema.Boolean),
  }),
  build: (input) =>
    botModule.input('notification.received', {
      notificationId: input.notificationId ?? crypto.randomUUID(),
      source: input.source,
      text: input.text,
      data: input.data,
      silentAllowed: input.silentAllowed,
    }),
})

/** Report a lifecycle update from an external delegation (e.g. a coding session finishing or blocking). */
export const delegationUpdated = botModule.signal({
  description: 'Update a tracked delegation status and optionally wake the bot.',
  input: Schema.Struct({
    delegationId: Schema.String,
    status: DelegationStatusSchema,
    summary: Schema.optional(Schema.NullOr(Schema.String)),
    error: Schema.optional(Schema.NullOr(Schema.String)),
    /** Wake the bot with this update. Defaults to true for waiting, completed, and failed updates. */
    wake: Schema.optional(Schema.Boolean),
    silentAllowed: Schema.optional(Schema.Boolean),
  }),
  build: (input) => botModule.input('delegation.updated', input),
})

/** Start a background delegation directly from the host (same durable path as `bot_delegate_start`). */
export const startDelegation = botModule.signal({
  description: 'Start a tracked asynchronous background delegation on the bot.',
  input: Schema.Struct({
    delegationId: Schema.optional(Schema.String),
    kind: Schema.String,
    title: Schema.String,
    prompt: Schema.String,
    input: Schema.optional(JsonValueSchema),
  }),
  build: (input) =>
    botModule.input('delegation.requested', {
      delegationId: input.delegationId ?? crypto.randomUUID(),
      kind: input.kind,
      title: input.title,
      prompt: input.prompt,
      input: input.input,
    }),
})

/** Send a message or follow-up instruction to an active delegation from the host. */
export const messageDelegation = botModule.signal({
  description: 'Send a follow-up message to an active delegation.',
  input: Schema.Struct({
    delegationId: Schema.String,
    messageId: Schema.optional(Schema.String),
    message: Schema.String,
  }),
  build: (input) =>
    botModule.input('delegation.message.requested', {
      delegationId: input.delegationId,
      messageId: input.messageId ?? crypto.randomUUID(),
      message: input.message,
    }),
})

/** Cancel an active delegation from the host. */
export const cancelDelegation = botModule.signal({
  description: 'Cancel an active background delegation.',
  input: Schema.Struct({
    delegationId: Schema.String,
    reason: Schema.optional(Schema.String),
  }),
  build: (input) => botModule.input('delegation.cancel.requested', input),
})

/** Schedule a recurring or one-shot watch/reminder on the bot. */
export const scheduleWatch = botModule.signal({
  description: 'Create or replace a scheduled watch or reminder on the bot.',
  input: Schema.Struct({
    watchId: Schema.optional(Schema.String),
    label: Schema.String,
    spec: ScheduleSpecSchema,
    prompt: Schema.String,
    silentAllowed: Schema.optional(Schema.Boolean),
    maxFires: Schema.optional(Schema.NullOr(Schema.Finite)),
  }),
  build: (input) =>
    botModule.input('watch.scheduled', {
      watchId: input.watchId ?? crypto.randomUUID(),
      label: input.label,
      spec: input.spec,
      prompt: input.prompt,
      silentAllowed: input.silentAllowed,
      maxFires: input.maxFires,
    }),
})

/** Cancel a scheduled watch on the bot. */
export const cancelWatch = botModule.signal({
  description: 'Cancel an active watch or reminder on the bot.',
  input: Schema.Struct({
    watchId: Schema.String,
    reason: Schema.optional(Schema.String),
  }),
  build: (input) => botModule.input('watch.cancelled', input),
})

/** Cancel the currently running turn, if any. */
export const cancelTurn = botModule.signal({
  description: 'Cancel the bot turn currently in progress.',
  input: Schema.Struct({ reason: Schema.optional(Schema.String) }),
  build: (input) => botModule.input('turn.cancel.requested', { reason: input.reason }),
})

/** Pause the bot: stops starting new turns or firing watches while keeping its queue. */
export const pause = botModule.signal({
  description: 'Pause the bot while preserving queued triggers and watches.',
  build: () => botModule.input('paused', {}),
})

/** Resume a paused bot. */
export const resume = botModule.signal({
  description: 'Resume a paused bot.',
  build: () => botModule.input('resumed', {}),
})

/** Stop the bot and drop queued triggers. Active turns finish on their own. */
export const stop = botModule.signal({
  description: 'Stop the bot and clear queued triggers.',
  build: () => botModule.input('stopped', {}),
})

/** Start a new generation of a running, paused, stopped, or halted bot. */
export const restart = botModule.signal({
  description: 'Start a fresh bot generation, optionally rebinding transcript or memory ids.',
  input: Schema.Struct({
    transcript: Schema.optional(Schema.String),
    memory: Schema.optional(Schema.String),
  }),
  build: (input) =>
    botModule.input('restarted', {
      transcript: input.transcript,
      memory: input.memory,
    }),
})

/** Update a running bot's configuration in place without dropping its queue, active turn, or watches. */
export const reconfigure = botModule.signal({
  description:
    'Update the bot turn agent, instructions, concurrency policy, or watch floor in place.',
  input: Schema.Struct({
    agent: Schema.optional(BotAgentRefSchema),
    instructions: Schema.optional(Schema.NullOr(Schema.String)),
    onConcurrentMessage: Schema.optional(TurnConcurrencyPolicySchema),
    transcriptWindow: Schema.optional(Schema.Finite),
    silentProactiveTurns: Schema.optional(Schema.Boolean),
    minWatchIntervalMs: Schema.optional(Schema.Finite),
    revision: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  build: (input) => {
    if (
      input.transcriptWindow !== undefined &&
      (!Number.isInteger(input.transcriptWindow) || input.transcriptWindow <= 0)
    ) {
      throw new Error('Bot transcriptWindow must be a positive integer')
    }

    if (
      input.minWatchIntervalMs !== undefined &&
      (!Number.isFinite(input.minWatchIntervalMs) || input.minWatchIntervalMs < 0)
    ) {
      throw new Error('Bot minWatchIntervalMs must be a non-negative finite number')
    }

    return botModule.input('reconfigured', input)
  },
})
