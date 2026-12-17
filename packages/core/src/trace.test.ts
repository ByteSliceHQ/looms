import { describe, expect, test } from 'bun:test'

import {
  attemptSpanId,
  childTraceContext,
  effectAttempt,
  effectAttemptAttributes,
  isSpanId,
  parentSpanIdOf,
  readTraceContext,
  readTraceHeaders,
  traceHeaders,
  traceIdOf,
} from './trace'

const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'

describe('trace context', () => {
  test('reads a version-00 traceparent and its tracestate', () => {
    expect(readTraceContext(` ${TRACEPARENT} `, 'congo=t61rcWkgMzE')).toEqual({
      traceparent: TRACEPARENT,
      tracestate: 'congo=t61rcWkgMzE',
    })
  })

  test('drops values that are not a W3C traceparent', () => {
    expect(readTraceContext(undefined)).toBeUndefined()
    expect(readTraceContext('not-a-trace')).toBeUndefined()
    expect(readTraceContext(TRACEPARENT.toUpperCase())).toBeUndefined()
    expect(readTraceContext(TRACEPARENT.replace(/^00/, '01'))).toBeUndefined()
    expect(readTraceContext(`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`)).toBeUndefined()

    expect(readTraceContext(`00-4bf92f3577b34da6a3ce929d0e0e4736-${'0'.repeat(16)}-01`)).toBe(
      undefined,
    )
  })

  test('drops a tracestate over the W3C length limit but keeps the traceparent', () => {
    expect(readTraceContext(TRACEPARENT, `a=${'b'.repeat(600)}`)).toEqual({
      traceparent: TRACEPARENT,
    })
  })

  test('round-trips through request headers', () => {
    const trace = { traceparent: TRACEPARENT, tracestate: 'k=v' }

    expect(readTraceHeaders(new Headers(traceHeaders(trace)))).toEqual(trace)
    expect(traceHeaders(undefined)).toEqual({})
  })
})

describe('effect attempt span', () => {
  const run = { traceparent: TRACEPARENT, tracestate: 'congo=t61rcWkgMzE' }
  const ids = { runId: 'run_1', effectId: 'eff_1', attempt: 1 }

  test('reads the trace and parent span ids', () => {
    expect(traceIdOf(run)).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(parentSpanIdOf(run)).toBe('00f067aa0ba902b7')
  })

  test('derives a valid span id that is stable per attempt', () => {
    const first = attemptSpanId(traceIdOf(run), ids)

    expect(isSpanId(first)).toBe(true)
    expect(attemptSpanId(traceIdOf(run), ids)).toBe(first)
    expect(attemptSpanId(traceIdOf(run), { ...ids, attempt: 2 })).not.toBe(first)
    expect(attemptSpanId(traceIdOf(run), { ...ids, effectId: 'eff_2' })).not.toBe(first)
    expect(attemptSpanId(traceIdOf(run), { ...ids, runId: 'run_2' })).not.toBe(first)
  })

  test('makes the attempt a child of the run and the parent of the handler spans', () => {
    const attempt = effectAttempt({ ...ids, type: 'demo.work', tag: 'work', trace: run })
    const spanId = attemptSpanId(traceIdOf(run), ids)

    expect(attempt.span).toEqual({
      traceId: traceIdOf(run),
      spanId,
      parentSpanId: '00f067aa0ba902b7',
      sampled: true,
      context: {
        traceparent: `00-4bf92f3577b34da6a3ce929d0e0e4736-${spanId}-01`,
        tracestate: 'congo=t61rcWkgMzE',
      },
      run,
    })

    expect(readTraceContext(attempt.span?.context.traceparent)).toBeDefined()
  })

  test('keeps a dispatched span id, and derives one when it is not a span id', () => {
    const kept = effectAttempt({ ...ids, type: 't', trace: run, spanId: 'b7ad6b7169203331' })
    const derived = effectAttempt({ ...ids, type: 't', trace: run, spanId: '0'.repeat(16) })

    expect(kept.span?.spanId).toBe('b7ad6b7169203331')
    expect(derived.span?.spanId).toBe(attemptSpanId(traceIdOf(run), ids))
  })

  test('keeps the sampled flag', () => {
    const unsampled = { traceparent: TRACEPARENT.replace(/-01$/, '-00') }
    const attempt = effectAttempt({ ...ids, type: 't', trace: unsampled })

    expect(attempt.span?.sampled).toBe(false)
    expect(attempt.span?.context.traceparent.endsWith('-00')).toBe(true)

    expect(childTraceContext(unsampled, 'b7ad6b7169203331')).toEqual({
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-00',
    })
  })

  test('has no span without a run trace, and names the attempt in span attributes', () => {
    const attempt = effectAttempt({ ...ids, type: 'demo.work', trace: null })

    expect(attempt).toEqual({ ...ids, type: 'demo.work', span: null })

    expect(effectAttemptAttributes({ ...attempt, tag: 'work' })).toEqual({
      'looms.run_id': 'run_1',
      'looms.effect_id': 'eff_1',
      'looms.attempt': 1,
      'looms.effect_type': 'demo.work',
      'looms.effect_tag': 'work',
    })
  })
})
