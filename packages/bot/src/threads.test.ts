import { describe, expect, test } from 'bun:test'

import { defineAgent } from '@looms/agent'
import { makeDefinitionStore, typeIds, type EventEnvelope, type JsonValue } from '@looms/core'
import { every, once } from '@looms/schedule'

import { defineBot } from './definitions'
import { TRIGGER_QUEUE_LIMIT, createBotThread, type BotState } from './threads'

const turnAgent = defineAgent({
  name: 'turn-agent',
  instructions: 'Test agent.',
})

function makeThread(overrides: Partial<Parameters<typeof defineBot>[0]> = {}) {
  const def = defineBot({
    name: 'operator',
    agent: turnAgent,
    minWatchIntervalMs: 1_000,
    ...overrides,
  })

  const store = makeDefinitionStore('bot', [def])
  const thread = createBotThread(store)

  const initial = thread.initialState({
    runId: 'bot_1',
    threadId: 'thr_1',
    definitionName: def.name,
    definitionVersion: def.version,
    input: {},
  })

  return { thread, initial }
}

let seq = 0

function env(
  type: string,
  payload: JsonValue,
  opts: { ts?: number; effectId?: string; threadId?: string } = {},
): EventEnvelope {
  seq += 1

  return {
    id: `evt_${seq}`,
    runId: 'bot_1',
    seq,
    ts: opts.ts ?? 10_000 + seq * 10,
    type,
    payload,
    threadId: opts.threadId ?? 'thr_1',
    effectId: opts.effectId,
  }
}

const stepCtx = { runId: 'bot_1', threadId: 'thr_1', ids: typeIds }

describe('bot thread reducer', () => {
  test('deduplicates duplicate messages and respects coalesce vs queue policies', () => {
    const { thread, initial } = makeThread({ onConcurrentMessage: 'coalesce' })

    // First message starts turn 1.
    let s: BotState = thread.step(
      initial,
      env('bot.message.received', { messageId: 'm1', text: 'first' }),
      stepCtx,
    )

    expect(s.activeTurn?.turn).toBe(1)
    expect(s.queue.length).toBe(0)

    // Duplicate m1 is ignored.
    s = thread.step(s, env('bot.message.received', { messageId: 'm1', text: 'first' }), stepCtx)

    expect(s.queue.length).toBe(0)

    // Two concurrent messages arrive mid-turn.
    s = thread.step(s, env('bot.message.received', { messageId: 'm2', text: 'second' }), stepCtx)
    s = thread.step(s, env('bot.message.received', { messageId: 'm3', text: 'third' }), stepCtx)
    expect(s.queue.length).toBe(2)

    // Turn 1 starts and settles.
    s = thread.step(
      s,
      env('bot.turn.started', {
        generation: 1,
        turn: 1,
        runId: 'run_t1',
        triggerKind: 'message',
        triggerCount: 1,
        at: 11_000,
      }),
      stepCtx,
    )

    s = thread.step(
      s,
      env('bot.turn.settled', {
        generation: 1,
        turn: 1,
        runId: 'run_t1',
        triggerKind: 'message',
        status: 'completed',
        entryId: 'e1',
        error: null,
        at: 11_500,
      }),
      stepCtx,
    )

    // Coalesce packs both m2 and m3 into turn 2.
    expect(s.activeTurn?.turn).toBe(2)
    expect(s.activeTurn?.triggers.map((t) => t.id)).toEqual(['m2', 'm3'])
    expect(s.queue.length).toBe(0)
  })

  test('queue policy processes queued messages one per turn', () => {
    const { thread, initial } = makeThread({ onConcurrentMessage: 'queue' })

    let s = thread.step(
      initial,
      env('bot.message.received', { messageId: 'm1', text: 'one' }),
      stepCtx,
    )

    s = thread.step(s, env('bot.message.received', { messageId: 'm2', text: 'two' }), stepCtx)
    s = thread.step(s, env('bot.message.received', { messageId: 'm3', text: 'three' }), stepCtx)

    s = thread.step(
      s,
      env('bot.turn.settled', {
        generation: 1,
        turn: 1,
        runId: 'run_t1',
        triggerKind: 'message',
        status: 'completed',
        entryId: 'e1',
        error: null,
        at: 12_000,
      }),
      stepCtx,
    )

    expect(s.activeTurn?.turn).toBe(2)
    expect(s.activeTurn?.triggers.map((t) => t.id)).toEqual(['m2'])
    expect(s.queue.map((t) => t.id)).toEqual(['m3'])
  })

  test('steer and interrupt policies act on an active turn', () => {
    const steerCase = makeThread({ onConcurrentMessage: 'steer' })

    let s1 = steerCase.thread.step(
      steerCase.initial,
      env('bot.message.received', { messageId: 'm1', text: 'start' }),
      stepCtx,
    )

    s1 = steerCase.thread.step(
      s1,
      env('bot.turn.started', {
        generation: 1,
        turn: 1,
        runId: 'run_t1',
        triggerKind: 'message',
        triggerCount: 1,
        at: 11_000,
      }),
      stepCtx,
    )

    s1 = steerCase.thread.step(
      s1,
      env('bot.message.received', { messageId: 'm2', text: 'actually focus on billing' }),
      stepCtx,
    )

    expect(s1.pendingSteers.length).toBe(1)
    expect(s1.pendingSteers[0]?.messageId).toBe('m2')
    expect(s1.queue.length).toBe(0)

    const interruptCase = makeThread({ onConcurrentMessage: 'interrupt' })

    let s2 = interruptCase.thread.step(
      interruptCase.initial,
      env('bot.message.received', { messageId: 'm1', text: 'old task' }),
      stepCtx,
    )

    s2 = interruptCase.thread.step(
      s2,
      env('bot.turn.started', {
        generation: 1,
        turn: 1,
        runId: 'run_t1',
        triggerKind: 'message',
        triggerCount: 1,
        at: 11_000,
      }),
      stepCtx,
    )

    s2 = interruptCase.thread.step(
      s2,
      env('bot.message.received', { messageId: 'm2', text: 'stop, do this instead' }),
      stepCtx,
    )

    expect(s2.activeTurn?.cancelling).toBe(true)
    expect(s2.queue.map((t) => t.id)).toEqual(['m2'])
  })

  test('handles out-of-order runtime.child.settled arriving before turn.started and delegation.started', () => {
    const { thread, initial } = makeThread()

    // Turn 1 cut, runId not yet recorded.
    let s = thread.step(
      initial,
      env('bot.message.received', { messageId: 'm1', text: 'hi' }),
      stepCtx,
    )

    // Child settles BEFORE bot.turn.started arrives.
    s = thread.step(
      s,
      env('runtime.child.settled', {
        runId: 'run_early_turn',
        status: 'completed',
        output: { text: 'hello!' },
        error: null,
      }),
      stepCtx,
    )

    expect(s.earlyChildSettlements.length).toBe(1)

    // Now bot.turn.started arrives -> immediately transitions to pendingSettlement.
    s = thread.step(
      s,
      env('bot.turn.started', {
        generation: 1,
        turn: 1,
        runId: 'run_early_turn',
        triggerKind: 'message',
        triggerCount: 1,
        at: 12_000,
      }),
      stepCtx,
    )

    expect(s.pendingSettlement?.assistantText).toBe('hello!')
    expect(s.earlyChildSettlements.length).toBe(0)

    // Same for delegation: child settles before bot.delegation.started.
    s = thread.step(
      s,
      env('bot.delegation.requested', {
        delegationId: 'del_1',
        kind: 'research',
        title: 'Audit',
        prompt: 'Check logs',
      }),
      stepCtx,
    )

    s = thread.step(
      s,
      env('runtime.child.settled', {
        runId: 'run_early_del',
        status: 'completed',
        output: { text: 'All clear' },
        error: null,
      }),
      stepCtx,
    )

    s = thread.step(
      s,
      env('bot.delegation.started', {
        delegationId: 'del_1',
        kind: 'research',
        ref: 'run_early_del',
        loomsRunId: 'run_early_del',
        summary: 'started',
        at: 13_000,
      }),
      stepCtx,
    )

    expect(s.delegations[0]?.status).toBe('completed')
    expect(s.delegations[0]?.summary).toBe('All clear')
    expect(s.queue.some((t) => t.kind === 'delegation' && t.delegationId === 'del_1')).toBe(true)
  })

  test('bounds trigger queue overflow and schedules earliest watch alarm', () => {
    const { thread, initial } = makeThread()

    let s = thread.step(
      initial,
      env('bot.message.received', { messageId: 'm0', text: 'active' }),
      stepCtx,
    )

    for (let i = 1; i <= TRIGGER_QUEUE_LIMIT + 5; i += 1) {
      s = thread.step(
        s,
        env('bot.message.received', { messageId: `m${i}`, text: `msg ${i}` }),
        stepCtx,
      )
    }

    expect(s.queue.length).toBe(TRIGGER_QUEUE_LIMIT)
    expect(s.droppedTriggers).toBe(5)

    // Schedule two watches; effects() arms only the earliest alarm.
    s = thread.step(
      s,
      env(
        'bot.watch.scheduled',
        { watchId: 'w_late', label: 'late', spec: once(50_000), prompt: 'later' },
        { ts: 20_000 },
      ),
      stepCtx,
    )

    s = thread.step(
      s,
      env(
        'bot.watch.scheduled',
        {
          watchId: 'w_soon',
          label: 'soon',
          spec: every(5_000, { anchor: 20_000 }),
          prompt: 'soon',
        },
        { ts: 20_000 },
      ),
      stepCtx,
    )

    const effects = thread.effects(s, stepCtx)
    const watchEffects = effects.filter((eff) => !('kind' in eff) && eff.type === 'bot.watch.fire')

    expect(watchEffects.length).toBe(1)
    expect(watchEffects[0] && !('kind' in watchEffects[0]) ? watchEffects[0].at : null).toBe(25_000)

    // Firing the watch advances nextAt and enqueues a watch trigger.
    s = thread.step(
      s,
      env('bot.watch.fired', { watchId: 'w_soon', scheduledAt: 25_000, firedAt: 25_001 }),
      stepCtx,
    )

    const soonWatch = s.watches.find((w) => w.id === 'w_soon')
    expect(soonWatch?.fireCount).toBe(1)
    expect(soonWatch?.nextAt).toBe(30_000)
  })

  test('non-retryable prepare failure halts bot; restart begins next generation', () => {
    const { thread, initial } = makeThread()

    let s = thread.step(
      initial,
      env('bot.message.received', { messageId: 'm1', text: 'hi' }),
      stepCtx,
    )

    s = thread.step(
      s,
      env(
        'runtime.effect.failed',
        { error: 'transcript_denied: forbidden', nonRetryable: true },
        { effectId: 'thr_1:prepare:1:1' },
      ),
      stepCtx,
    )

    expect(s.invalid).toBe('transcript_denied: forbidden')
    expect(s.activeTurn).toBeNull()

    s = thread.step(s, env('bot.restarted', { transcript: 't_new' }), stepCtx)
    expect(s.generation).toBe(2)
    expect(s.invalid).toBeNull()
    expect(s.transcriptId).toBe('t_new')
  })
})
