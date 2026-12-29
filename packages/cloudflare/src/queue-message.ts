import { Option, Schema } from 'effect'

import {
  isBlobRef,
  RunAttributesSchema,
  TraceContextSchema,
  type BlobRef,
  type JsonValue,
  type RunAttributes,
  type TraceContext,
} from '@looms/core'
import type { EffectWorkerDeadlines } from '@looms/runtime'

const QueueEffectMessageSchema = Schema.Struct({
  v: Schema.Literal(1),
  runId: Schema.String,
  effectId: Schema.String,
  attempt: Schema.Finite,
  type: Schema.String,
  input: Schema.optional(Schema.Json),
  inputRef: Schema.optional(Schema.Json),
  threadId: Schema.String,
  causingEventId: Schema.String,
  attributes: Schema.optional(RunAttributesSchema),
  details: Schema.optional(Schema.Json),
  tag: Schema.optional(Schema.String),
  trace: Schema.optional(TraceContextSchema),
  spanId: Schema.optional(Schema.String),
  sentAt: Schema.optional(Schema.Finite),
  deadlines: Schema.optional(
    Schema.Struct({
      scheduleToStartAt: Schema.optional(Schema.Finite),
      startToCloseTimeoutMs: Schema.optional(Schema.Finite),
      heartbeatTimeoutMs: Schema.optional(Schema.Finite),
    }),
  ),
})

const decodeMessage = Schema.decodeUnknownOption(QueueEffectMessageSchema)

/**
 * One effect attempt on a Cloudflare Queue. It never carries the run's secrets; the consumer reads
 * them through the worker callback API. Exactly one of `input` and `inputRef` is set.
 */
export interface QueueEffectMessage {
  readonly v: 1
  readonly runId: string
  readonly effectId: string
  readonly attempt: number
  readonly type: string
  readonly input?: JsonValue
  /** Set instead of `input` when the input would push the message over the queue's size limit. */
  readonly inputRef?: BlobRef
  readonly threadId: string
  readonly causingEventId: string
  readonly attributes?: RunAttributes
  /** Progress from the previous attempt's last heartbeat. */
  readonly details?: JsonValue
  /** The invoke tag when the effect has one. */
  readonly tag?: string
  /** The run's W3C trace context: its parent is the run's span. */
  readonly trace?: TraceContext
  /** The attempt's own span id, a child of the run's span. Present with `trace`. */
  readonly spanId?: string
  /**
   * When the host sent the message, in epoch milliseconds. Its gap to the consumer's start is the
   * time the attempt waited in the queue. Absent on messages from hosts older than 0.40.0.
   */
  readonly sentAt?: number
  readonly deadlines?: EffectWorkerDeadlines
}

/** A delivered message, shaped like a Cloudflare `Message`. */
export interface QueueMessageLike {
  readonly body: unknown
  readonly attempts: number
  ack(): void
  retry(options?: { readonly delaySeconds?: number }): void
}

/** `undefined` unless the body is a version 1 message with exactly one of `input` and `inputRef`. */
export function readQueueEffectMessage(
  message: Pick<QueueMessageLike, 'body'>,
): QueueEffectMessage | undefined {
  return Option.match(decodeMessage(message.body), {
    onNone: () => undefined,
    onSome: ({ inputRef, ...decoded }) => {
      if (inputRef === undefined) {
        return decoded.input === undefined ? undefined : decoded
      }

      return decoded.input === undefined && isBlobRef(inputRef)
        ? { ...decoded, inputRef }
        : undefined
    },
  })
}
