import { Option, Schema } from 'effect'

import type { JsonValue } from './types'

/**
 * W3C trace context from the caller that started a run. The field names are the W3C header names,
 * so the object is also a carrier for OpenTelemetry `propagation.extract`.
 */
export const TraceContextSchema = Schema.Struct({
  traceparent: Schema.String,
  tracestate: Schema.optional(Schema.String),
})

export type TraceContext = Schema.Schema.Type<typeof TraceContextSchema>

const decodeTraceContext = Schema.decodeUnknownOption(TraceContextSchema)

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/
const INVALID_TRACE_ID = '0'.repeat(32)
const INVALID_PARENT_ID = '0'.repeat(16)
const MAX_TRACESTATE_LENGTH = 512

/**
 * A version-00 `traceparent`, with its `tracestate` when that is within the W3C length limit.
 * Anything else is not a trace context, so callers drop it rather than store it.
 */
export function readTraceContext(
  traceparent: string | null | undefined,
  tracestate?: string | null,
): TraceContext | undefined {
  const match = traceparent ? TRACEPARENT.exec(traceparent.trim()) : null

  if (!match || match[1] === INVALID_TRACE_ID || match[2] === INVALID_PARENT_ID) {
    return undefined
  }

  const parent = match[0]
  const state = tracestate?.trim()

  return state && state.length <= MAX_TRACESTATE_LENGTH
    ? { traceparent: parent, tracestate: state }
    : { traceparent: parent }
}

/** The trace context recorded on `runtime.run.started`, or null when the run has none. */
export function readStoredTrace(value: JsonValue | undefined): TraceContext | null {
  return value === undefined ? null : Option.getOrNull(decodeTraceContext(value))
}

export function readTraceHeaders(headers: Headers): TraceContext | undefined {
  return readTraceContext(headers.get('traceparent'), headers.get('tracestate'))
}

/** The W3C headers for an outgoing request. */
export function traceHeaders(trace: TraceContext | undefined): Record<string, string> {
  if (!trace) {
    return {}
  }

  return trace.tracestate
    ? { traceparent: trace.traceparent, tracestate: trace.tracestate }
    : { traceparent: trace.traceparent }
}

const SPAN_ID = /^[0-9a-f]{16}$/

/** A W3C span id: 16 lowercase hex characters, not all zero. */
export function isSpanId(value: string): boolean {
  return SPAN_ID.test(value) && value !== INVALID_PARENT_ID
}

/** The trace id of a trace context. */
export function traceIdOf(trace: TraceContext): string {
  return trace.traceparent.slice(3, 35)
}

/** The span a trace context names as the parent of the spans opened under it. */
export function parentSpanIdOf(trace: TraceContext): string {
  return trace.traceparent.slice(36, 52)
}

/** The same trace, flags and `tracestate`, with `spanId` as the parent of the spans opened under it. */
export function childTraceContext(trace: TraceContext, spanId: string): TraceContext {
  const traceparent = `00-${traceIdOf(trace)}-${spanId}-${trace.traceparent.slice(53)}`

  return trace.tracestate ? { traceparent, tracestate: trace.tracestate } : { traceparent }
}

const hex32 = (value: number) => (value >>> 0).toString(16).padStart(8, '0')

/**
 * The span id of one effect attempt. It is derived from the trace, run, effect and attempt, so a
 * redelivered attempt, or a host that rebuilds it, gets the same id.
 */
export function attemptSpanId(
  traceId: string,
  attempt: { readonly runId: string; readonly effectId: string; readonly attempt: number },
): string {
  const text = `${traceId}\u0000${attempt.runId}\u0000${attempt.effectId}\u0000${attempt.attempt}`
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }

  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)

  const id = `${hex32(h1)}${hex32(h2)}`

  return id === INVALID_PARENT_ID ? '0000000000000001' : id
}

/**
 * The span of one effect attempt. It is a child of the run's span (the parent the run's
 * `traceparent` names) and the parent of the spans the handler opens. Looms exports no spans: the
 * host that wants the attempt in its trace records a span with `spanId` under `parentSpanId`.
 */
export interface EffectAttemptSpan {
  readonly traceId: string
  /** The attempt's own span. */
  readonly spanId: string
  /** The run's span, the attempt span's parent. */
  readonly parentSpanId: string
  readonly sampled: boolean
  /** Open the handler's spans under this: its parent is the attempt span. */
  readonly context: TraceContext
  /** The run's trace context, the attempt span's parent. */
  readonly run: TraceContext
}

/** One effect attempt, with the ids a host tags its spans with. */
export interface EffectAttempt {
  readonly runId: string
  readonly effectId: string
  /** 1 for the first attempt. */
  readonly attempt: number
  /** The effect type: what the attempt runs, such as `workflow.runNode`. */
  readonly type: string
  /** The invoke tag when the effect has one. Workflows tag each node run with it. */
  readonly tag?: string
  /** Null when the run has no trace context. */
  readonly span: EffectAttemptSpan | null
}

/**
 * The attempt's span under the run's trace, or null when the run has none. A valid `spanId` from
 * the dispatch is kept; without one the id is derived with {@link attemptSpanId}.
 */
export function effectAttemptSpan(
  run: TraceContext | null | undefined,
  attempt: { readonly runId: string; readonly effectId: string; readonly attempt: number },
  spanId?: string,
): EffectAttemptSpan | null {
  if (!run) {
    return null
  }

  const traceId = traceIdOf(run)
  const id = spanId !== undefined && isSpanId(spanId) ? spanId : attemptSpanId(traceId, attempt)

  return {
    traceId,
    spanId: id,
    parentSpanId: parentSpanIdOf(run),
    sampled: (Number.parseInt(run.traceparent.slice(53), 16) & 1) === 1,
    context: childTraceContext(run, id),
    run,
  }
}

/** Builds an {@link EffectAttempt}; `span` is null when the run has no trace context. */
export function effectAttempt(input: {
  readonly runId: string
  readonly effectId: string
  readonly attempt: number
  readonly type: string
  readonly tag?: string | undefined
  readonly trace: TraceContext | null | undefined
  readonly spanId?: string | undefined
}): EffectAttempt {
  const span = effectAttemptSpan(input.trace, input, input.spanId)

  const base = {
    runId: input.runId,
    effectId: input.effectId,
    attempt: input.attempt,
    type: input.type,
    span,
  }

  return input.tag === undefined ? base : { ...base, tag: input.tag }
}

/** Span attributes that name an attempt. Plain strings and numbers, so any tracer takes them. */
export interface EffectAttemptAttributes {
  readonly 'looms.run_id': string
  readonly 'looms.effect_id': string
  readonly 'looms.attempt': number
  readonly 'looms.effect_type': string
  readonly 'looms.effect_tag'?: string
}

/** The attributes for the host's attempt span, or any span under it. */
export function effectAttemptAttributes(attempt: EffectAttempt): EffectAttemptAttributes {
  const attributes = {
    'looms.run_id': attempt.runId,
    'looms.effect_id': attempt.effectId,
    'looms.attempt': attempt.attempt,
    'looms.effect_type': attempt.type,
  }

  return attempt.tag === undefined ? attributes : { ...attributes, 'looms.effect_tag': attempt.tag }
}
