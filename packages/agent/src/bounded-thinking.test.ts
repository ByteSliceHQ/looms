import { describe, expect, test } from 'bun:test'

import { boundedThinking } from './bounded-thinking'
import type { AgentTurnResult } from './definitions'
import type { LlmAdapter, LlmCompleteArgs } from './llm'

const ask = (given: Partial<LlmCompleteArgs> = {}): LlmCompleteArgs => ({
  agent: { name: 'reviewer', version: '1' },
  turn: 1,
  input: null,
  instructions: 'Review it.',
  messages: [{ role: 'user', content: 'Is this right?' }],
  tools: [],
  run: { runId: 'run_1', threadId: 'thr_1', tenantId: null, attributes: {} },
  ...given,
})

const answer = (content: string): AgentTurnResult => ({
  message: { role: 'assistant', content },
  usage: { input: 100, output: 10 },
})

/** What the adapter needs beside the thinking to send it back. */
const KEPT = { acme: { field: 'thoughts' } }

/** A model that thinks in steps of ten characters, and hears when its call is given up on. */
function thinker(steps: (call: number, args: LlmCompleteArgs) => number) {
  const calls: LlmCompleteArgs[] = []

  const llm: LlmAdapter = {
    complete: async (args) => {
      calls.push(args)

      const count = steps(calls.length, args)

      for (let step = 0; step < count; step += 1) {
        args.signal?.throwIfAborted()
        await args.onThinkingDelta?.('hmm, again', KEPT)
      }

      args.signal?.throwIfAborted()
      await args.onTextDelta?.('Looks right.')

      return answer('Looks right.')
    },
  }

  return { llm, calls }
}

describe('boundedThinking', () => {
  test('leaves a call that thinks within the limit alone', async () => {
    const { llm, calls } = thinker(() => 3)
    const result = await boundedThinking(llm, { maxChars: 30 }).complete(ask())

    expect(calls).toHaveLength(1)
    expect(result).toEqual(answer('Looks right.'))
  })

  test('stops a model that thinks on, and asks it to answer from what it thought', async () => {
    const { llm, calls } = thinker((call) => (call === 1 ? 1_000 : 0))
    const heard: string[] = []

    const result = await boundedThinking(llm, { maxChars: 30 }).complete(
      ask({ onThinkingDelta: (delta) => void heard.push(delta) }),
    )

    const thought = 'hmm, again'.repeat(4)

    expect(heard.join('')).toBe(thought)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.thinking).toBe('off')

    expect(calls[1]?.messages).toEqual([
      { role: 'user', content: 'Is this right?' },
      { role: 'assistant', content: `<thinking>\n${thought}\n</thinking>` },
      { role: 'user', content: expect.stringContaining('already settled') },
    ])

    // The next turn is shown the thinking too, and its tokens are counted. The context is not.
    expect(result.message).toEqual({
      role: 'assistant',
      content: 'Looks right.',
      reasoning: [{ text: thought, metadata: KEPT }],
    })

    expect(result.usage).toEqual({ input: 100, output: 20, reasoning: 10 })
  })

  test('lets the third call finish when the adapter cannot turn thinking off', async () => {
    const { llm, calls } = thinker(() => 6)
    const result = await boundedThinking(llm, { maxChars: 30 }).complete(ask())

    expect(calls).toHaveLength(3)
    expect(calls[2]?.messages).toHaveLength(3)
    expect(calls[2]?.messages[1]?.content).toContain('hmm, again'.repeat(8))
    expect(result.message.content).toBe('Looks right.')
  })

  test('does not stop a model that has started to reply', async () => {
    const llm: LlmAdapter = {
      complete: async (args) => {
        await args.onTextDelta?.('It is ')
        await args.onThinkingDelta?.('x'.repeat(100))
        args.signal?.throwIfAborted()

        return answer('It is right.')
      },
    }

    expect(await boundedThinking(llm, { maxChars: 30 }).complete(ask())).toEqual(
      answer('It is right.'),
    )
  })

  test("passes on the caller's abort and the model's own failures", async () => {
    const caller = new AbortController()

    const { llm, calls } = thinker(() => {
      caller.abort(new Error('stopped by a person'))

      return 1_000
    })

    const stopped = boundedThinking(llm, { maxChars: 30 }).complete(ask({ signal: caller.signal }))

    expect(stopped).rejects.toThrow('stopped by a person')
    await stopped.catch(() => {})
    expect(calls).toHaveLength(1)

    const failing = boundedThinking({ complete: () => Promise.reject(new Error('no key')) })

    expect(failing.complete(ask())).rejects.toThrow('no key')
  })
})
