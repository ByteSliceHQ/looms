import { describe, expect, test } from 'bun:test'

import {
  BotMemoryError,
  memoryConformance,
  memoryHandler,
  remoteMemory,
  rollingSummaryMemory,
  windowMemory,
} from './memory'
import type { TranscriptEntry } from './transcript'

function makeEntries(count: number): TranscriptEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `entry_${idx + 1}`,
    cursor: `cur_${idx + 1}`,
    role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
    content: `message ${idx + 1}`,
    attachments: [],
    createdAt: 1_000 + idx * 100,
  }))
}

describe('BotMemory', () => {
  test('windowMemory passes memoryConformance', async () => {
    expect(await memoryConformance(() => windowMemory())).toEqual([])
  })

  test('rollingSummaryMemory passes memoryConformance', async () => {
    expect(await memoryConformance(() => rollingSummaryMemory())).toEqual([])
  })

  test('remoteMemory over memoryHandler passes memoryConformance for both built-in memories', async () => {
    expect(
      await memoryConformance(() => {
        const local = windowMemory()
        const handler = memoryHandler(() => local)

        return remoteMemory({
          url: 'https://memory.example.test/m1',
          fetch: handler,
        })
      }),
    ).toEqual([])

    expect(
      await memoryConformance(() => {
        const local = rollingSummaryMemory({ maxRecentMessages: 2 })
        const handler = memoryHandler(() => local)

        return remoteMemory({
          url: 'https://memory.example.test/m2',
          fetch: handler,
        })
      }),
    ).toEqual([])
  })

  test('memoryHandler surfaces BotMemoryError refusals, not_supported, and masks faults as 500', async () => {
    const deniedHandler = memoryHandler(() => {
      throw new BotMemoryError({ code: 'memory_denied', message: 'forbidden' })
    })

    const deniedClient = remoteMemory({
      url: 'https://memory.example.test/denied',
      fetch: deniedHandler,
    })

    let refusalCode: string | null = null

    try {
      await deniedClient.assemble({
        botId: 'op',
        runId: 'bot_1',
        attributes: {},
        turn: 1,
        triggerKind: 'message',
        recentEntries: [],
        queryText: 'hi',
      })
    } catch (error) {
      refusalCode = error instanceof BotMemoryError ? error.code : null
    }

    expect(refusalCode).toBe('memory_denied')

    // Minimal memory without remember/recall/forget returns not_supported cleanly.
    const minimalHandler = memoryHandler(() => ({
      assemble: async () => ({ sections: [], history: [] }),
    }))

    const minimalClient = remoteMemory({
      url: 'https://memory.example.test/min',
      fetch: minimalHandler,
    })

    let notSupportedCode: string | null = null

    try {
      await minimalClient.remember?.({ content: 'fact' })
    } catch (error) {
      notSupportedCode = error instanceof BotMemoryError ? error.code : null
    }

    expect(notSupportedCode).toBe('not_supported')

    const faultHandler = memoryHandler(() => {
      throw new Error('vector store timeout')
    })

    const res = await faultHandler(
      new Request('https://memory.example.test/fault', {
        method: 'POST',
        body: JSON.stringify({ method: 'recall', input: {} }),
      }),
    )

    expect(res.status).toBe(500)

    const badMethod = await faultHandler(
      new Request('https://memory.example.test/fault', { method: 'GET' }),
    )

    expect(badMethod.status).toBe(405)
  })

  test('rollingSummaryMemory compacts older entries during consolidate and injects summary', async () => {
    const calls: string[][] = []

    const memory = rollingSummaryMemory({
      maxRecentMessages: 2,
      summarize: ({ previousSummary, droppedEntries }) => {
        calls.push(droppedEntries.map((entry) => entry.id))
        const added = droppedEntries.map((entry) => entry.content).join('; ')
        return previousSummary ? `${previousSummary} | ${added}` : added
      },
    })

    const entries = makeEntries(5)

    const res = await memory.consolidate?.({
      botId: 'operator',
      runId: 'bot_1',
      attributes: {},
      turn: 3,
      turnRunId: 'turn_3',
      triggerKind: 'message',
      userText: 'message 5',
      assistantText: 'reply 5',
      silent: false,
      recentEntries: entries,
    })

    expect(res?.summaryUpdated).toBe(true)
    expect(calls).toEqual([['entry_1', 'entry_2', 'entry_3']])

    // Second consolidate over the same entries does not re-summarize already compacted ids.
    const res2 = await memory.consolidate?.({
      botId: 'operator',
      runId: 'bot_1',
      attributes: {},
      turn: 3,
      turnRunId: 'turn_3',
      triggerKind: 'message',
      userText: 'message 5',
      assistantText: 'reply 5',
      silent: false,
      recentEntries: entries,
    })

    expect(res2?.summaryUpdated).toBe(false)
    expect(calls.length).toBe(1)

    const assembled = await memory.assemble({
      botId: 'operator',
      runId: 'bot_1',
      attributes: {},
      turn: 4,
      triggerKind: 'message',
      recentEntries: entries,
      queryText: 'what happened earlier?',
    })

    expect(assembled.history.map((msg) => msg.content)).toEqual(['message 4', 'message 5'])

    expect(assembled.sections).toEqual([
      { title: 'Conversation summary', content: 'message 1; message 2; message 3' },
    ])
  })
})
