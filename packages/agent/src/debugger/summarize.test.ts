import { describe, expect, test } from 'bun:test'

import { createEvent, type JsonValue } from '@looms/core'
import { debuggerConformance } from '@looms/debugger'

import { agent } from '../module'
import { agentDebugger } from './index'
import { summarizeAgentEvent } from './summarize'

function event(type: string, payload: JsonValue) {
  return createEvent('run_agent', { type, payload, threadId: 'thr_a', id: 'evt_1', ts: 10 })
}

describe('agent debugger', () => {
  test('covers the agent module', () => {
    expect(debuggerConformance(agent(), agentDebugger)).toEqual([])
  })
})

describe('summarizeAgentEvent', () => {
  test('summarizes user and agent messages', () => {
    expect(
      summarizeAgentEvent(
        event('agent.message.received', { message: { role: 'user', content: 'charge 42' } }),
      ),
    ).toEqual({ title: 'user message', detail: 'charge 42' })

    expect(
      summarizeAgentEvent(
        event('agent.message', { message: { role: 'assistant', content: 'done' } }),
      ),
    ).toEqual({ title: 'agent message', detail: 'done' })
  })

  test('summarizes a reply cut off at the output limit', () => {
    expect(
      summarizeAgentEvent(event('agent.turn.cut_off', { turn: 4, count: 2, continues: true })),
    ).toEqual({ title: 'reply cut off', detail: 'turn 4, 2 in a row' })
  })

  test('ignores events from other modules', () => {
    expect(summarizeAgentEvent(event('workflow.node.started', { nodeId: 'pay' }))).toBeUndefined()
  })
})
