import { describe, expect, test } from 'bun:test'

import { Schema } from 'effect'

import { composeModules, createEvent, foldRun } from '@looms/core'

import { defineAgent } from './definitions'
import { agent } from './module'
import { steer, stopAgentTurn } from './signals'

/** The outstanding effects that emit an `agent.reply`. */
function replyEmits(state: ReturnType<typeof foldRun>) {
  return state.outstandingEffects.filter(
    (item) =>
      item.effect.type === 'runtime.emit' && JSON.stringify(item.effect).includes('"agent.reply"'),
  )
}

describe('@looms/agent module', () => {
  test('started thread requests callLLM', () => {
    const registry = composeModules([agent()])
    const runId = 'run_a'
    const threadId = 'thr_a'

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'echo',
              input: { text: 'hi' },
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
      ],
      registry,
    )

    expect(state.outstandingEffects[0]?.effect.type).toBe('agent.callLLM')
    expect(state.threads[threadId]?.kind).toBe('agent')
  })

  test('keeps tool calls on the assistant line for later LLM turns', () => {
    const registry = composeModules([agent()])
    const runId = 'run_b'
    const threadId = 'thr_b'

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'assistant',
              input: 'hi',
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
        {
          ...createEvent(runId, {
            type: 'agent.message',
            payload: {
              turn: 1,
              message: {
                role: 'assistant',
                content: '',
                toolCalls: [{ id: 'tc1', name: 'greet', arguments: { name: 'Dylan' } }],
              },
            },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 2,
        },
        {
          ...createEvent(runId, {
            type: 'agent.tool_call.requested',
            payload: {
              turn: 1,
              toolCall: { id: 'tc1', name: 'greet', arguments: { name: 'Dylan' } },
            },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 3,
        },
      ],
      registry,
    )

    const lines = state.threads[threadId]?.state
    expect(JSON.stringify(lines)).toContain('"name":"greet"')
  })

  test('defineAgent sets kind', () => {
    const def = defineAgent({ name: 'echo', instructions: 'echo' })
    expect(def.kind).toBe('agent')
    expect(def.name).toBe('echo')
  })

  test('effect.failed during an effects-tool step emits tool.result', () => {
    const registry = composeModules([agent()])
    const runId = 'run_fx'
    const threadId = 'thr_fx'

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'assistant',
              input: 'hi',
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
        {
          ...createEvent(runId, {
            type: 'agent.tool_call.requested',
            payload: {
              turn: 1,
              toolCall: { id: 'tc1', name: 'ask_approval', arguments: {} },
            },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 2,
        },
        {
          ...createEvent(runId, {
            type: 'agent.effects.requested',
            payload: {
              toolCallId: 'tc1',
              effects: [],
              waitOn: { type: 'approval.decided' },
            },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 3,
        },
        {
          ...createEvent(runId, {
            type: 'runtime.effect.failed',
            payload: { effectId: `${threadId}:3:0`, error: 'approval handler down' },
            threadId,
            effectId: `${threadId}:3:0`,
            origin: { type: 'system' },
          }),
          seq: 4,
        },
      ],
      registry,
    )

    expect(state.threads[threadId]?.status).toBe('running')
    const emitted = state.outstandingEffects.find((item) => item.effect.type === 'runtime.emit')
    expect(emitted).toBeDefined()
    expect(JSON.stringify(emitted?.effect)).toContain('agent.tool.result')
    expect(JSON.stringify(emitted?.effect)).toContain('approval handler down')
  })

  test('started thread extracts task or topic from input object as user line', () => {
    const registry = composeModules([agent()])
    const runId = 'run_task'
    const threadId = 'thr_task'

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'specialist',
              input: { task: 'number of lakes in minnesota' },
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
      ],
      registry,
    )

    const threadState = Schema.decodeUnknownSync(
      Schema.Struct({
        lines: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })),
      }),
    )(state.threads[threadId]?.state)

    expect(threadState.lines[0]?.role).toBe('user')
    expect(threadState.lines[0]?.content).toBe('number of lakes in minnesota')
  })

  test('a message keeps its attachments from input and from a steer', () => {
    const registry = composeModules([agent()])
    const runId = 'run_attachments'
    const threadId = 'thr_attachments'
    const screenshot = { id: 'a1', mediaType: 'image/png', name: 'shot.png', size: 4 }
    const recording = { id: 'a2', mediaType: 'video/mp4' }

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'echo',
              input: { text: 'Fix this layout', attachments: [screenshot, { bogus: true }] },
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
        {
          ...createEvent(runId, {
            ...steer(
              { content: 'And this', attachments: [recording], interrupt: false },
              { threadId },
            ),
            origin: { type: 'external' },
          }),
          seq: 2,
        },
      ],
      registry,
    )

    expect(state.threads[threadId]?.state).toMatchObject({
      lines: [
        { role: 'user', content: 'Fix this layout', attachments: [screenshot] },
        { role: 'user', content: 'And this', attachments: [recording] },
      ],
    })
  })

  test('registers a signal interrupt rule for interrupting steers', () => {
    const [rule] = composeModules([agent()]).interruptRules

    expect(rule?.(steer({ content: 'stop' }, { threadId: 'thr_a' }))).toEqual(['thr_a'])
    expect(rule?.(steer({ content: 'later', interrupt: false }, { threadId: 'thr_a' }))).toEqual([])
    expect(rule?.(stopAgentTurn({ threadId: 'thr_a' }))).toEqual(['thr_a'])
  })

  test('a non-interrupt steer wakes an idle agent for another LLM turn', () => {
    const registry = composeModules([agent()])
    const runId = 'run_steer_idle'
    const threadId = 'thr_steer_idle'

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'assistant',
              input: 'hi',
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
        {
          ...createEvent(runId, {
            type: 'agent.turn.started',
            payload: { turn: 1 },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 2,
        },
        {
          ...createEvent(runId, {
            type: 'agent.message',
            payload: {
              turn: 1,
              message: { role: 'assistant', content: 'done for now' },
            },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 3,
        },
        {
          ...createEvent(runId, {
            type: 'agent.steered',
            payload: {
              turn: 0,
              interrupt: false,
              messageId: 'msg_1',
              message: { role: 'user', content: 'keep going' },
            },
            threadId,
            origin: { type: 'external' },
          }),
          seq: 4,
        },
      ],
      registry,
    )

    expect(state.outstandingEffects.some((item) => item.effect.type === 'agent.callLLM')).toBe(true)

    const threadState = Schema.decodeUnknownSync(
      Schema.Struct({
        needsLlmCall: Schema.Boolean,
        pendingSteer: Schema.NullOr(Schema.Struct({ role: Schema.String, content: Schema.String })),
        lines: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.String })),
      }),
    )(state.threads[threadId]?.state)

    expect(threadState.needsLlmCall).toBe(true)
    expect(threadState.pendingSteer).toEqual({ role: 'user', content: 'keep going' })
    expect(threadState.lines.at(-1)).toEqual({ role: 'user', content: 'keep going' })
  })

  test('a non-interrupt steer waits for open tool calls instead of starting an LLM turn', () => {
    const registry = composeModules([agent()])
    const runId = 'run_steer_busy'
    const threadId = 'thr_steer_busy'

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'assistant',
              input: 'hi',
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
        {
          ...createEvent(runId, {
            type: 'agent.turn.started',
            payload: { turn: 1 },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 2,
        },
        {
          ...createEvent(runId, {
            type: 'agent.message',
            payload: {
              turn: 1,
              message: {
                role: 'assistant',
                content: '',
                toolCalls: [{ id: 'tc1', name: 'greet', arguments: { name: 'Dylan' } }],
              },
            },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 3,
        },
        {
          ...createEvent(runId, {
            type: 'agent.tool_call.requested',
            payload: {
              turn: 1,
              toolCall: { id: 'tc1', name: 'greet', arguments: { name: 'Dylan' } },
            },
            threadId,
            origin: { type: 'thread', threadId },
          }),
          seq: 4,
        },
        {
          ...createEvent(runId, {
            type: 'agent.steered',
            payload: {
              turn: 0,
              interrupt: false,
              messageId: 'msg_2',
              message: { role: 'user', content: 'after the tool' },
            },
            threadId,
            origin: { type: 'external' },
          }),
          seq: 5,
        },
      ],
      registry,
    )

    expect(state.outstandingEffects.some((item) => item.effect.type === 'agent.callLLM')).toBe(
      false,
    )

    const threadState = Schema.decodeUnknownSync(
      Schema.Struct({
        needsLlmCall: Schema.Boolean,
        pendingSteer: Schema.NullOr(Schema.Struct({ role: Schema.String, content: Schema.String })),
      }),
    )(state.threads[threadId]?.state)

    expect(threadState.needsLlmCall).toBe(false)
    expect(threadState.pendingSteer).toEqual({ role: 'user', content: 'after the tool' })
  })

  test('a steer that arrives during an open tool call lands after the tool result', () => {
    const registry = composeModules([agent()])
    const runId = 'run_steer_order'
    const threadId = 'thr_steer_order'
    const origin = { type: 'thread', threadId } as const

    const state = foldRun(
      [
        {
          ...createEvent(runId, {
            type: 'runtime.thread.started',
            payload: {
              threadId,
              kind: 'agent',
              definitionName: 'assistant',
              input: 'hi',
              parentThreadId: null,
            },
            threadId,
            origin: { type: 'system' },
          }),
          seq: 1,
        },
        {
          ...createEvent(runId, {
            type: 'agent.turn.started',
            payload: { turn: 1 },
            threadId,
            origin,
          }),
          seq: 2,
        },
        {
          ...createEvent(runId, {
            type: 'agent.message',
            payload: {
              turn: 1,
              message: {
                role: 'assistant',
                content: '',
                toolCalls: [
                  { id: 'tc1', name: 'greet', arguments: { name: 'Dylan' } },
                  { id: 'tc2', name: 'greet', arguments: { name: 'Ada' } },
                ],
              },
            },
            threadId,
            origin,
          }),
          seq: 3,
        },
        {
          ...createEvent(runId, {
            type: 'agent.tool_call.requested',
            payload: {
              turn: 1,
              toolCall: { id: 'tc1', name: 'greet', arguments: { name: 'Dylan' } },
            },
            threadId,
            origin,
          }),
          seq: 4,
        },
        {
          ...createEvent(runId, {
            type: 'agent.tool_call.requested',
            payload: {
              turn: 1,
              toolCall: { id: 'tc2', name: 'greet', arguments: { name: 'Ada' } },
            },
            threadId,
            origin,
          }),
          seq: 5,
        },
        {
          ...createEvent(runId, {
            type: 'agent.steered',
            payload: {
              turn: 0,
              interrupt: false,
              messageId: 'msg_2',
              message: { role: 'user', content: 'after the tool' },
            },
            threadId,
            origin: { type: 'external' },
          }),
          seq: 6,
        },
        {
          ...createEvent(runId, {
            type: 'agent.tool.result',
            payload: { turn: 1, toolCallId: 'tc2', name: 'greet', result: 'hello Ada' },
            threadId,
            origin,
          }),
          seq: 7,
        },
        {
          ...createEvent(runId, {
            type: 'agent.tool.result',
            payload: { turn: 1, toolCallId: 'tc1', name: 'greet', result: 'hello Dylan' },
            threadId,
            origin,
          }),
          seq: 8,
        },
      ],
      registry,
    )

    const threadState = Schema.decodeUnknownSync(
      Schema.Struct({
        needsLlmCall: Schema.Boolean,
        lines: Schema.Array(
          Schema.Struct({ role: Schema.String, toolCallId: Schema.optional(Schema.String) }),
        ),
      }),
    )(state.threads[threadId]?.state)

    // A user message between a tool call and its result is rejected by model APIs.
    expect(threadState.lines.map((line) => line.toolCallId ?? line.role)).toEqual([
      'user',
      'assistant',
      'tc2',
      'tc1',
      'user',
    ])

    expect(threadState.needsLlmCall).toBe(true)
  })

  test('the reply a stopped turn owes is emitted until it lands, then no more', () => {
    const registry = composeModules([agent()])
    const runId = 'run_stop'
    const threadId = 'thr_stop'

    const event = (seq: number, input: Omit<Parameters<typeof createEvent>[1], 'threadId'>) => ({
      ...createEvent(runId, { ...input, threadId }),
      seq,
    })

    const started = event(1, {
      type: 'runtime.thread.started',
      payload: {
        threadId,
        kind: 'agent',
        definitionName: 'chat',
        input: 'hi',
        parentThreadId: null,
      },
      origin: { type: 'system' },
    })

    const received = event(2, {
      type: 'agent.message.received',
      payload: { message: { role: 'user', content: 'and then?' }, messageId: 'm1' },
      origin: { type: 'external' },
    })

    const stopped = event(3, {
      type: 'agent.turn.stopped',
      payload: {},
      origin: { type: 'external' },
    })

    const owed = foldRun([started, received, stopped], registry)
    const [emitted] = replyEmits(owed)

    expect(emitted?.effect).toMatchObject({
      event: { type: 'agent.reply', payload: { status: 'stopped', answered: ['m1'] } },
    })

    const reply = event(4, {
      type: 'agent.reply',
      payload: { turn: 0, status: 'stopped', text: '', answered: ['m1'], replyTo: 'm1' },
      origin: { type: 'thread', threadId },
    })

    const next = event(5, {
      type: 'agent.message.received',
      payload: { message: { role: 'user', content: 'again' }, messageId: 'm2' },
      origin: { type: 'external' },
    })

    const settled = foldRun([started, received, stopped, reply, next], registry)

    expect(replyEmits(settled)).toEqual([])
    expect(settled.outstandingEffects.map((item) => item.effect.type)).toEqual(['agent.callLLM'])
  })
})
