import { Option, Schema } from 'effect'

import type { EventEnvelope } from './envelope'
import { stringifyJson, type JsonValue } from './types'

/** What one event of a run adds to a view of it. */
export interface RunViewStep {
  /** What the subscriber is sent for the event, in order. Empty when it shows nothing. */
  readonly items: readonly JsonValue[]
  /** Whether the view is over: the subscriber is sent nothing more and its socket is closed. */
  readonly ended: boolean
}

/**
 * Reads a run's events in order and says what a subscriber is sent for each. It is given every
 * retained event, ephemeral ones included, and may keep what it needs between them. A host reads
 * the log again with a new reader after it slept or when a subscriber comes back, so the same
 * events must always give the same steps.
 */
export type RunViewReader = (event: EventEnvelope) => RunViewStep

/**
 * The views a host offers of its runs, by the name an authorizer or a grant gives. A name it does
 * not know opens nothing.
 */
export type RunViews = (view: string) => RunViewReader | undefined

/** One message on a view's socket. */
export interface RunViewFrame {
  readonly type: 'view'
  /** The last event read for this frame. A subscriber that comes back asks from the one after. */
  readonly seq: number
  readonly items: readonly JsonValue[]
  readonly ended: boolean
}

const RunViewFrameSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal('view'),
    seq: Schema.Finite,
    items: Schema.Array(Schema.Json),
    ended: Schema.Boolean,
  }),
)

const decodeFrame = Schema.decodeUnknownOption(RunViewFrameSchema)

export function encodeRunViewFrame(frame: RunViewFrame): string {
  return stringifyJson({
    type: frame.type,
    seq: frame.seq,
    items: frame.items,
    ended: frame.ended,
  })
}

/** Reads a message from a view's socket, or gives undefined when it is not one. */
export function decodeRunViewFrame(data: string): RunViewFrame | undefined {
  return Option.getOrUndefined(decodeFrame(data))
}
