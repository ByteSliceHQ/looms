import { describe, expect, test } from 'bun:test'

import { createEvent, type JsonObject } from '@looms/core'

import { agentThread } from './threads'
import type { AgentState } from './types'

const ctx = { threadId: 'thr_1', runId: 'run_1' }

function apply(state: AgentState, type: string, payload: JsonObject): AgentState {
  return agentThread.step(
    state,
    createEvent('run_1', { type, payload, threadId: 'thr_1', origin: { type: 'system' } }),
    ctx,
  )
}

describe('a tool result an interruption came before', () => {
  test('is not read, and wakes nothing, when it comes in after the agent answered', () => {
    const call = { id: 'call_1', name: 'bash', arguments: { command: 'sleep 45' } }

    const steps: readonly [string, JsonObject][] = [
      ['runtime.thread.started', { definitionName: 'a', definitionVersion: 'v1', input: 'go' }],
      ['agent.turn.started', { turn: 1, messageCount: 1 }],
      [
        'agent.message',
        { turn: 1, message: { role: 'assistant', content: '', toolCalls: [call] } },
      ],
      ['agent.tool_call.requested', { turn: 1, toolCall: call }],
      ['agent.turn.settled', { turn: 1 }],
      [
        'agent.steered',
        { turn: 0, message: { role: 'user', content: 'skip it' }, interrupt: true },
      ],
      ['agent.turn.started', { turn: 2, messageCount: 4 }],
      ['agent.message', { turn: 2, message: { role: 'assistant', content: 'skipped' } }],
      ['agent.turn.settled', { turn: 2 }],
    ]

    const initial = agentThread.initialState({
      definitionName: 'a',
      definitionVersion: 'v1',
      input: 'go',
    })

    const answered = steps.reduce((state, [type, payload]) => apply(state, type, payload), initial)

    expect(answered.needsLlmCall).toBe(false)

    const late = apply(answered, 'agent.tool.result', {
      turn: 1,
      toolCallId: 'call_1',
      name: 'bash',
      result: { exitCode: 0 },
      error: null,
    })

    expect(late.needsLlmCall).toBe(false)
    expect(late.lines).toEqual(answered.lines)
  })
})
