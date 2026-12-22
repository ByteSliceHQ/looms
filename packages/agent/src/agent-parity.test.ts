import { describe, expect, test } from 'bun:test'

import { createEvent } from '@looms/core'

import {
  compactionTranscript,
  defaultAgentCompactor,
  readCompactionSummary,
  isContextOverflowError,
  STRUCTURED_OUTPUT_TOOL_NAME,
} from './definitions'
import { agentThread } from './threads'
import type { Message } from './types'

const toolExchange = (id: string, result: string): Message[] => [
  { role: 'assistant', content: '', toolCalls: [{ id, name: 'lookup', arguments: { id } }] },
  { role: 'tool', content: result, toolCallId: id, name: 'lookup' },
]

const summarizing = (summary: string) => {
  const asked: (readonly Message[])[] = []

  return {
    asked,
    summarize: (messages: readonly Message[]) => {
      asked.push(messages)
      return Promise.resolve(summary)
    },
  }
}

describe('agent parity', () => {
  describe('structured output', () => {
    test('agent thread records structured output when submit_output succeeds', () => {
      let state = agentThread.initialState({
        definitionName: 'structured-agent',
        definitionVersion: 'v1',
        input: 'solve problem',
      })

      state = agentThread.step(
        state,
        createEvent('run_1', {
          type: 'runtime.thread.started',
          payload: {
            definitionName: 'structured-agent',
            definitionVersion: 'v1',
            input: 'solve problem',
          },
          threadId: 'thr_1',
          origin: { type: 'system' },
        }),
        { threadId: 'thr_1', runId: 'run_1' },
      )

      state = agentThread.step(
        state,
        createEvent('run_1', {
          type: 'agent.tool.result',
          payload: {
            turn: 1,
            toolCallId: 'call_1',
            name: STRUCTURED_OUTPUT_TOOL_NAME,
            result: { accepted: true, output: { answer: '42', confidence: 0.99 } },
            error: null,
          },
          threadId: 'thr_1',
          origin: { type: 'system' },
        }),
        { threadId: 'thr_1', runId: 'run_1' },
      )

      expect(state.structuredOutput).toEqual({ answer: '42', confidence: 0.99 })
    })
  })

  describe('context compaction', () => {
    test('detects context overflow errors', () => {
      expect(isContextOverflowError(new Error('context window exceeded'))).toBe(true)
      expect(isContextOverflowError(new Error('maximum context length is 4096 tokens'))).toBe(true)
      expect(isContextOverflowError(new Error('Prompt too long for this model'))).toBe(true)
      expect(isContextOverflowError(new Error('rate limit reached'))).toBe(false)

      expect(isContextOverflowError(new Error('Maximum call stack size: stack overflow'))).toBe(
        false,
      )
    })

    test('step updates lines when agent.context.compacted event is applied', () => {
      let state = agentThread.initialState({
        definitionName: 'agent_1',
        definitionVersion: 'v1',
        input: 'hello',
      })

      state = agentThread.step(
        state,
        createEvent('run_1', {
          type: 'runtime.thread.started',
          payload: {
            definitionName: 'agent_1',
            definitionVersion: 'v1',
            input: 'hello',
          },
          threadId: 'thr_1',
          origin: { type: 'system' },
        }),
        { threadId: 'thr_1', runId: 'run_1' },
      )

      // Add messages
      state = agentThread.step(
        state,
        createEvent('run_1', {
          type: 'agent.message',
          payload: {
            turn: 1,
            message: { role: 'assistant', content: 'hello back' },
          },
          threadId: 'thr_1',
          origin: { type: 'system' },
        }),
        { threadId: 'thr_1', runId: 'run_1' },
      )

      expect(state.lines).toHaveLength(2)

      // Apply context compacted event
      state = agentThread.step(
        state,
        createEvent('run_1', {
          type: 'agent.context.compacted',
          payload: {
            turn: 2,
            originalCount: 2,
            compactedCount: 1,
            summary: '[compacted]',
            reason: 'overflow',
            messages: [{ role: 'system', content: '[compacted]' }],
          },
          threadId: 'thr_1',
          origin: { type: 'system' },
        }),
        { threadId: 'thr_1', runId: 'run_1' },
      )

      expect(state.lines).toEqual([{ role: 'system', content: '[compacted]' }])
      expect(state.alreadyCompactedTurns).toEqual([2])
    })
  })

  describe('default compactor', () => {
    test('keeps the task and the recent messages, and summarizes the rest with the model', async () => {
      const messages: Message[] = [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'second question' },
        ...toolExchange('a', 'one'),
        { role: 'assistant', content: 'second answer' },
        { role: 'user', content: 'third question' },
        ...toolExchange('b', 'two'),
        { role: 'assistant', content: 'third answer' },
        { role: 'user', content: 'follow up' },
      ]

      const model = summarizing('The user asked three questions.')

      const compacted = await defaultAgentCompactor({
        threadId: 'thr_1',
        turn: 5,
        messages,
        reason: 'overflow',
        summarize: model.summarize,
      })

      expect(model.asked).toEqual([messages.slice(1, 5)])
      expect(compacted.summary).toBe('The user asked three questions.')

      expect(compacted.messages).toEqual([
        { role: 'user', content: 'task' },
        {
          role: 'system',
          content: 'Summary of the conversation so far:\nThe user asked three questions.',
        },
        ...messages.slice(5),
      ])
    })

    test('keeps the request being answered when a long tool chain pushes it out of the window', async () => {
      const messages: Message[] = [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'look these up' },
        ...toolExchange('a', 'one'),
        ...toolExchange('b', 'two'),
        ...toolExchange('c', 'three'),
        ...toolExchange('d', 'four'),
      ]

      const compacted = await defaultAgentCompactor({
        threadId: 'thr_1',
        turn: 6,
        messages,
        reason: 'threshold',
        summarize: summarizing('Looked up a.').summarize,
      })

      expect(compacted.messages.slice(0, 3)).toEqual([
        { role: 'user', content: 'task' },
        { role: 'user', content: 'look these up' },
        { role: 'system', content: 'Summary of the conversation so far:\nLooked up a.' },
      ])

      // The window starts on the assistant message that asked for the first kept result.
      expect(compacted.messages[3]?.role).toBe('assistant')
      expect(compacted.messages.slice(3)).toEqual(messages.slice(5))
    })

    test("keeps the latest request when another agent's report came after it", async () => {
      const messages: Message[] = [
        { role: 'user', content: 'build a prototype' },
        { role: 'assistant', content: 'built' },
        { role: 'user', content: 'now build it for real' },
        ...toolExchange('a', 'one'),
        { role: 'user', content: 'the review found nothing', report: true },
        ...toolExchange('b', 'two'),
        ...toolExchange('c', 'three'),
        ...toolExchange('d', 'four'),
      ]

      const model = summarizing('Built and reviewed.')

      const compacted = await defaultAgentCompactor({
        threadId: 'thr_1',
        turn: 6,
        messages,
        reason: 'threshold',
        summarize: model.summarize,
      })

      expect(compacted.messages.slice(0, 2)).toEqual([
        { role: 'user', content: 'build a prototype' },
        { role: 'user', content: 'now build it for real' },
      ])

      expect(compactionTranscript(model.asked[0] ?? [])).toContain(
        'Report: the review found nothing',
      )
    })

    test('keeps what was asked and the earlier summary when the model cannot summarize', async () => {
      const messages: Message[] = [
        { role: 'user', content: 'task' },
        { role: 'system', content: 'Summary of the conversation so far:\nBooking page is done.' },
        { role: 'user', content: 'use the blue logo' },
        { role: 'user', content: 'and launch it' },
        ...toolExchange('a', 'one'),
        ...toolExchange('b', 'two'),
        ...toolExchange('c', 'three'),
        ...toolExchange('d', 'four'),
      ]

      const compacted = await defaultAgentCompactor({
        threadId: 'thr_1',
        turn: 5,
        messages,
        reason: 'overflow',
        summarize: () => Promise.reject(new Error('model unreachable')),
      })

      expect(compacted.messages[1]).toEqual({ role: 'user', content: 'and launch it' })

      expect(compacted.messages[2]).toEqual({
        role: 'system',
        content:
          'Summary of the conversation so far:\n4 earlier messages were left out to fit the context window.\n\nEarlier summary: Summary of the conversation so far:\nBooking page is done.\n\nUser: use the blue logo',
      })
    })

    test('leaves a short conversation unchanged without asking the model', async () => {
      const messages: Message[] = [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: 'answer' },
      ]

      const model = summarizing('unused')

      expect(
        await defaultAgentCompactor({
          threadId: 'thr_1',
          turn: 1,
          messages,
          reason: 'overflow',
          summarize: model.summarize,
        }),
      ).toEqual({ messages })

      expect(model.asked).toEqual([])
    })

    test('the transcript the model reads names tools and clips long messages', () => {
      const transcript = compactionTranscript([
        { role: 'system', content: `Earlier things happened. ${'y'.repeat(9_000)}` },
        ...toolExchange('a', 'x'.repeat(3_000)),
      ])

      // An earlier summary is all that is left of what it covers, so it is not cut like a result.
      expect(transcript).toContain('y'.repeat(9_000))

      expect(transcript).toContain('Earlier summary: Earlier things happened.')
      expect(transcript).toContain('Assistant:  [called lookup({"id":"a"})]')
      expect(transcript).toContain(`Result of lookup: ${'x'.repeat(2_000)} […]`)
      expect(transcript).not.toContain('x'.repeat(2_001))
    })

    test('reads a summary only from an answer that holds one', () => {
      expect(readCompactionSummary('Sure.\n<summary>\nAsked to launch.\n</summary>')).toBe(
        'Asked to launch.',
      )

      expect(readCompactionSummary('<summary>Cut off at the lim')).toBe('Cut off at the lim')
      expect(readCompactionSummary('<summary> </summary>')).toBeUndefined()
      expect(readCompactionSummary('')).toBeUndefined()

      expect(
        readCompactionSummary('<|calls|><|invoke name="bash"|>cat apps/fns.ts</|invoke|>'),
      ).toBeUndefined()
    })
  })

  describe('team member depth', () => {
    test('depth comes from agent.lineage and the input is left untouched', () => {
      const input = { task: 'subtask' }
      const ctx = { threadId: 'thr_child', runId: 'run_1', parentThreadId: 'thr_lead' }

      let state = agentThread.initialState({
        definitionName: 'subagent',
        definitionVersion: 'v1',
        input,
      })

      state = agentThread.step(
        state,
        createEvent('run_1', {
          type: 'runtime.thread.started',
          payload: { definitionName: 'subagent', definitionVersion: 'v1', input },
          threadId: 'thr_child',
          origin: { type: 'system' },
        }),
        ctx,
      )

      state = agentThread.step(
        state,
        createEvent('run_1', {
          type: 'agent.lineage',
          payload: { depth: 2 },
          threadId: 'thr_child',
          origin: { type: 'system' },
        }),
        ctx,
      )

      expect(state.depth).toBe(2)
      expect(state.input).toEqual(input)
      expect(state.lines).toEqual([{ role: 'user', content: 'subtask' }])
    })
  })
})
