import { Predicate, Schema } from 'effect'

import type { EventInput, JsonValue } from '@looms/core'

import { InboxMessageSubmittedPayloadSchema } from './events'
import { agentModule } from './scope'
import { AttachmentSchema, userLine } from './types'
import type { AgentMessageDelivery, InboxActiveTurn } from './types'

const UserMessageInputSchema = Schema.Struct({
  content: Schema.String,
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
  /**
   * The caller's id for the message. A message sent again under the same id is appended once,
   * and the `agent.reply` that answers it lists the id in `answered`.
   */
  id: Schema.optional(Schema.String),
})

const SteerInputSchema = Schema.Struct({
  content: Schema.String,
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
  interrupt: Schema.optional(Schema.Boolean),
  /** Names the message, so its reply says it answered it and the steer can be withdrawn. */
  messageId: Schema.optional(Schema.String),
})

const WithdrawSteerInputSchema = Schema.Struct({
  messageId: Schema.String,
})

const CancelAgentTurnInputSchema = Schema.Struct({
  childThreadId: Schema.String,
})

/**
 * Build the `agent.message.received` event for a conversational agent.
 * Send it with `looms.signal(runId, [userMessage({ id: 'msg_1', content: 'Also greet Maya' })])`,
 * and wait for the `agent.reply` whose `answered` holds `msg_1`.
 */
export const userMessage = agentModule.signal({
  description: 'Append a user message to a conversational agent.',
  input: UserMessageInputSchema,
  build: ({ content, attachments, id }) =>
    id === undefined
      ? agentModule.input('message.received', { message: userLine(content, attachments) })
      : agentModule.input(
          'message.received',
          { message: userLine(content, attachments), messageId: id },
          { idempotencyKey: `agent-message:${id}` },
        ),
})

/**
 * Build the `agent.steered` event: inject a user message mid-run.
 *
 * With `interrupt: true` (the default), the current turn is abandoned and a new
 * LLM call starts immediately. With `interrupt: false`, the message is queued
 * for the next turn — and if the agent is already idle, that next turn starts
 * now so the steer cannot sit forever.
 */
export const steer = agentModule.signal({
  description:
    'Inject a user message mid-run. Interrupt abandons the current turn; otherwise the message waits for the next turn (which starts immediately if the agent is idle).',
  input: SteerInputSchema,
  build: ({ content, attachments, interrupt, messageId }) => {
    const steered = {
      turn: 0,
      interrupt: interrupt ?? true,
      message: userLine(content, attachments),
    }

    return agentModule.input(
      'steered',
      messageId === undefined ? steered : { ...steered, messageId },
    )
  },
})

/**
 * Take back a steer before any model call reads it. The agent answers with `agent.steer.withdrawn`,
 * or with `agent.steer.withdraw_refused` once a call was asked to read it. To edit a steer,
 * withdraw it and steer again.
 */
export const withdrawSteer = agentModule.signal({
  description: 'Take back a steer the agent has not sent to its model yet.',
  input: WithdrawSteerInputSchema,
  build: ({ messageId }) => agentModule.input('steer.withdraw.requested', { messageId }),
})

/**
 * Build the `agent.turn.stopped` event. A conversational agent aborts its in-flight turn and
 * waits for the next message; an inbox cancels its active turn and stays open.
 */
export const stopAgentTurn = agentModule.signal({
  description: 'Stop the in-flight agent turn without ending the run.',
  build: () => agentModule.input('turn.stopped', {}),
})

export interface InboxMessageOptions {
  readonly threadId?: string
  readonly delivery?: AgentMessageDelivery
  /** Set by the client helper when a steer is aimed at an active child. */
  readonly activeChildThreadId?: string
}

export const submitAgentMessage = agentModule.signal({
  description: 'Submit a message to an inbox.',
  input: InboxMessageSubmittedPayloadSchema,
  build: (input) =>
    agentModule.input('inbox.message.submitted', input, {
      idempotencyKey: `inbox-message:${input.messageId}`,
    }),
})

export const cancelAgentTurn = agentModule.signal({
  description: 'Cancel the active child turn of an inbox.',
  input: CancelAgentTurnInputSchema,
  build: ({ childThreadId }) => [
    agentModule.input('inbox.cancel.requested', {}),
    {
      type: 'runtime.thread.cancel.requested' as const,
      payload: { threadId: childThreadId },
    },
  ],
})

interface InboxSignalClient<Result> {
  getRun(runId: string): Promise<{
    rootThreadId: string | null
    threads: { [threadId: string]: { state: JsonValue } }
  }>
  signal(runId: string, events: ReadonlyArray<EventInput>): Promise<Result>
  cancel?(runId: string, threadId?: string): Promise<Result>
}

function activeTurnFrom(value: JsonValue | undefined): InboxActiveTurn | null {
  if (!Predicate.isObject(value) || !Predicate.isObject(value.activeTurn)) {
    return null
  }

  const activeTurn = value.activeTurn

  return Predicate.isString(activeTurn.messageId) &&
    Predicate.isString(activeTurn.childThreadId) &&
    Predicate.isString(activeTurn.text)
    ? {
        messageId: activeTurn.messageId,
        childThreadId: activeTurn.childThreadId,
        text: activeTurn.text,
      }
    : null
}

/** Events for one inbox message. A steer aimed at `activeChildThreadId` interrupts that turn in the same batch. */
export const inboxMessageEvents = agentModule.signal({
  description: 'Submit an inbox message, and steer the active child when delivery is steer.',
  input: InboxMessageSubmittedPayloadSchema,
  build: (input) => {
    const submitted = agentModule.input('inbox.message.submitted', input, {
      idempotencyKey: `inbox-message:${input.messageId}`,
    })

    if (input.delivery === 'steer' && input.activeChildThreadId) {
      return [
        submitted,
        agentModule.input(
          'steered',
          {
            turn: 0,
            messageId: input.messageId,
            message: userLine(input.text, input.attachments),
            interrupt: true,
          },
          { threadId: input.activeChildThreadId },
        ),
      ]
    }

    return [submitted]
  },
})

export function sendInboxMessage<Result>(
  client: InboxSignalClient<Result>,
  runId: string,
  messageId: string,
  text: string,
  options: Omit<InboxMessageOptions, 'activeChildThreadId'> = {},
): Promise<Result> {
  return client.getRun(runId).then((run) => {
    const threadId = options.threadId ?? run.rootThreadId ?? undefined

    const active =
      options.delivery === 'steer' && threadId ? activeTurnFrom(run.threads[threadId]?.state) : null

    return client.signal(
      runId,
      inboxMessageEvents(
        {
          messageId,
          text,
          delivery: options.delivery,
          activeChildThreadId: active?.childThreadId,
        },
        { threadId },
      ),
    )
  })
}

export function cancelActiveAgentTurn<Result>(
  client: InboxSignalClient<Result>,
  runId: string,
  options: { readonly threadId?: string } = {},
): Promise<Result | Awaited<ReturnType<InboxSignalClient<Result>['getRun']>>> {
  return client.getRun(runId).then((run) => {
    const threadId = options.threadId ?? run.rootThreadId ?? undefined
    const active = threadId ? activeTurnFrom(run.threads[threadId]?.state) : null

    if (!active) {
      return run
    }

    if (client.cancel) {
      const cancel = (targetRunId: string, childThreadId: string) =>
        client.cancel!(targetRunId, childThreadId)

      const requested = client.signal(runId, [
        agentModule.input('inbox.cancel.requested', {}, { threadId }),
      ])

      const cancelled = cancel(runId, active.childThreadId)

      return Promise.all([requested, cancelled]).then(([, result]) => result)
    }

    return client.signal(
      runId,
      cancelAgentTurn({ childThreadId: active.childThreadId }, { threadId }),
    )
  })
}
