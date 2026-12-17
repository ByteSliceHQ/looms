import { describe, expect, test } from 'bun:test'

import { Effect, Schema } from 'effect'

import { defineEffect, waitOutcome, type EffectContext } from './effects'
import { validateInputEffect } from './schema'

const ctx: EffectContext = {
  placement: 'local',
  effectId: 'eff_1',
  runId: 'run_1',
  threadId: 'thr_1',
  causingEventId: 'evt_1',
  attributes: {},
  secrets: {},
  signal: new AbortController().signal,
  trace: null,
  attempt: { runId: 'run_1', effectId: 'eff_1', attempt: 1, type: 'demo.ping', span: null },
  heartbeat: async () => undefined,
  emit: async () => undefined,
}

describe('defineEffect', () => {
  test('accepts a synchronous handler', async () => {
    const effect = defineEffect({
      type: 'demo.ping',
      placement: 'local',
      execute: (_input, handlerCtx) => [
        { type: 'demo.pong', payload: { effectId: handlerCtx.effectId } },
      ],
    })

    const events = await Effect.runPromise(effect.execute({}, ctx))
    expect(events).toEqual([{ type: 'demo.pong', payload: { effectId: 'eff_1' } }])
  })

  test('accepts a promise handler', async () => {
    const effect = defineEffect({
      type: 'demo.ping',
      placement: 'local',
      execute: async (_input, handlerCtx) => [
        { type: 'demo.pong', payload: { effectId: handlerCtx.effectId } },
      ],
    })

    const events = await Effect.runPromise(effect.execute({}, ctx))
    expect(events).toEqual([{ type: 'demo.pong', payload: { effectId: 'eff_1' } }])
  })

  test('preserves validateInput error messages', async () => {
    const effect = defineEffect({
      type: 'demo.charge',
      placement: 'local',
      input: Schema.Struct({ amount: Schema.Finite }),
      execute: () => [],
    })

    let message = ''

    try {
      await Effect.runPromise(effect.execute({}, ctx))
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }

    expect(message).toContain('amount')
    expect(message).not.toContain('An error occurred in Effect.tryPromise')
  })

  test('infers input type from input schema', async () => {
    const effect = defineEffect({
      type: 'demo.charge',
      placement: 'local',
      input: Schema.Struct({ amount: Schema.Finite }),
      execute: (input) => [{ type: 'demo.charged', payload: { amount: input.amount } }],
    })

    expect(effect.input).toBeDefined()

    const events = await Effect.runPromise(effect.execute({ amount: 99 }, ctx))
    expect(events).toEqual([{ type: 'demo.charged', payload: { amount: 99 } }])
  })

  test('marks local placement from the placement field', () => {
    const effect = defineEffect({ type: 'demo.local', placement: 'local', execute: () => [] })

    expect(effect.placement).toBe('local')
  })

  test('a worker definition carries its schema and retry but no host handler', () => {
    const input = Schema.Struct({ url: Schema.String })

    const effect = defineEffect({
      type: 'demo.transcode',
      placement: 'worker',
      input,
      retry: { maxAttempts: 3 },
    })

    expect(effect).toEqual({
      type: 'demo.transcode',
      placement: 'worker',
      input,
      retry: { maxAttempts: 3 },
      deterministic: undefined,
    })

    expect('execute' in effect).toBe(false)
  })

  test('validateInputEffect returns typed InvalidInputError with issues catchable by catchTag', async () => {
    const schema = Schema.Struct({ name: Schema.String, age: Schema.Finite })

    const result = await Effect.runPromise(
      validateInputEffect(schema, { name: 'Alice', age: 'invalid' }).pipe(
        Effect.as('valid'),
        Effect.catchTag('InvalidInputError', (err) =>
          Effect.succeed({ tag: err._tag, issues: err.issues.length, msg: err.message }),
        ),
      ),
    )

    expect(result).toMatchObject({
      tag: 'InvalidInputError',
      issues: 1,
    })
  })
})

describe('waitOutcome', () => {
  test('returns the payload output of the satisfying event', () => {
    expect(waitOutcome({ type: 'x', payload: { output: 42 } }, { nodeId: 'a' })).toEqual({
      result: 42,
      error: null,
      cause: null,
    })
  })

  test('returns a null output as null, not the whole payload', () => {
    expect(waitOutcome({ type: 'x', payload: { nodeId: 'a', output: null } }, {})).toEqual({
      result: null,
      error: null,
      cause: null,
    })
  })

  test('returns the whole payload when it has no output', () => {
    expect(waitOutcome({ type: 'x', payload: { approved: true } }, {})).toEqual({
      result: { approved: true },
      error: null,
      cause: null,
    })
  })

  test('carries the cause of a failure', () => {
    const cause = { nodeId: 'charge', message: 'declined' }

    expect(waitOutcome({ type: 'x', payload: { error: 'declined', cause } }, {})).toEqual({
      result: null,
      error: 'declined',
      cause,
    })
  })

  test('fails with the payload error', () => {
    expect(waitOutcome({ type: 'x', payload: { error: 'boom' } }, {})).toEqual({
      result: null,
      error: 'boom',
      cause: null,
    })
  })

  test('fails with an error the waiter put on the tag', () => {
    const satisfied = { type: 'runtime.timer.fired', payload: { at: 1 } }

    expect(waitOutcome(satisfied, { error: 'Approval a timed out' })).toEqual({
      result: null,
      error: 'Approval a timed out',
      cause: null,
    })
  })

  test('uses the fallback when there is no satisfying event', () => {
    expect(waitOutcome(undefined, {}, { waited: true })).toEqual({
      result: { waited: true },
      error: null,
      cause: null,
    })
  })
})
