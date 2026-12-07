import { describe, expect, test } from 'bun:test'

import {
  agent,
  conversation,
  defineAgent,
  defineInbox,
  defineTool,
  LlmCallError,
  sendInboxMessage,
  steer,
  stepCountIs,
  stopAgentTurn,
  userMessage,
} from '@looms/agent'
import type { Message } from '@looms/agent'

import { createLooms } from './looms'

const WORDS = ['one ', 'two ', 'three ', 'four ', 'five ', 'six']

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (!predicate() && Date.now() < deadline) {
    await Bun.sleep(5)
  }

  if (!predicate()) {
    throw new Error('timed out waiting for condition')
  }
}

interface LlmProbe {
  /** Calls that have emitted at least one delta. */
  streaming: number
  /** Calls that have returned or thrown. */
  settled: number
  aborts: unknown[]
}

/** Streams six words 20ms apart and checks the abort signal before each, like a real adapter. */
function streamingLlm() {
  const probe: LlmProbe = { streaming: 0, settled: 0, aborts: [] }

  const llm = {
    async complete(args: {
      messages: readonly Message[]
      signal?: AbortSignal
      onTextDelta?: (delta: string) => void | Promise<void>
    }) {
      args.signal?.addEventListener('abort', () => probe.aborts.push(args.signal?.reason), {
        once: true,
      })

      let content = ''

      try {
        for (const word of WORDS) {
          if (args.signal?.aborted) {
            throw args.signal.reason
          }

          await Bun.sleep(20)
          content += word
          await args.onTextDelta?.(word)

          if (content === word) {
            probe.streaming += 1
          }
        }

        return { message: { role: 'assistant' as const, content: content.trim() }, done: true }
      } finally {
        probe.settled += 1
      }
    },
  }

  return { llm, probe }
}

describe('conversational agent turns', () => {
  test('the turn after a stopped turn streams and replies', async () => {
    const chat = defineAgent({ name: 'chat', instructions: 'x', conversational: true })
    const { llm, probe } = streamingLlm()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId, threadId } = await looms.start(chat, 'q1')

    const stoppedTurn = looms.signal(runId, [userMessage({ content: 'q2' })])
    stoppedTurn.catch(() => {})
    await waitFor(() => probe.streaming === 2)
    await looms.signal(runId, [stopAgentTurn({ threadId })])
    // The stopped call emits the delta it was already waiting to send, then sees the abort.
    await waitFor(() => probe.settled === 2)

    const answered = await looms.signal(runId, [userMessage({ content: 'q3' })])
    const events = await looms.getEvents(runId)

    expect(events.filter((event) => event.type === 'runtime.effect.failed')).toEqual([])
    expect(answered.status).toBe('running')

    expect((await looms.project(runId, conversation)).lines.map((line) => line.content)).toEqual([
      'q1',
      'one two three four five six',
      'q2',
      'q3',
      'one two three four five six',
    ])

    await looms.stop()
  })

  test('stopAgentTurn() without a thread id aborts the root agent turn', async () => {
    const chat = defineAgent({ name: 'chat', instructions: 'x', conversational: true })
    const { llm, probe } = streamingLlm()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId } = await looms.start(chat, 'q1')

    const stoppedTurn = looms.signal(runId, [userMessage({ content: 'q2' })])
    stoppedTurn.catch(() => {})
    await waitFor(() => probe.streaming === 2)
    await looms.signal(runId, [stopAgentTurn()])
    await stoppedTurn.catch(() => {})
    await waitFor(() => probe.settled === 2)

    expect(probe.aborts).toHaveLength(1)

    expect((await looms.project(runId, conversation)).lines.map((line) => line.content)).toEqual([
      'q1',
      'one two three four five six',
      'q2',
    ])

    await looms.stop()
  })

  test('stopAgentTurn() without a thread id aborts the active turn of an inbox', async () => {
    const assistant = defineAgent({ name: 'inbox-chat', instructions: 'x' })
    const inbox = defineInbox({ name: 'chat-inbox', agent: assistant })
    const { llm, probe } = streamingLlm()
    const looms = createLooms({ modules: [agent({ definitions: [assistant, inbox], llm })] })

    const { runId } = await looms.start(inbox)
    const stoppedTurn = sendInboxMessage(looms, runId, 'msg-1', 'q1')
    await waitFor(() => probe.streaming === 1)
    const stopped = await looms.signal(runId, [stopAgentTurn()])
    await stoppedTurn
    await waitFor(() => probe.settled === 1)

    const events = await looms.getEvents(runId)

    expect(probe.aborts).toHaveLength(1)
    expect(events.filter((event) => event.type === 'agent.message')).toEqual([])
    expect(stopped.status).toBe('running')
    await looms.stop()
  })

  test('maxTurns bounds the model turns spent on one message, not the whole conversation', async () => {
    const chat = defineAgent({
      name: 'bounded-chat',
      instructions: 'x',
      conversational: true,
      maxTurns: 3,
      runTurn: ({ messages }) => ({
        message: { role: 'assistant', content: `re: ${messages.at(-1)?.content}` },
        done: true,
      }),
    })

    const looms = createLooms({ modules: [agent({ definitions: [chat] })] })
    const { runId } = await looms.start(chat, 'q1')

    for (const content of ['q2', 'q3', 'q4']) {
      await looms.signal(runId, [userMessage({ content })])
    }

    expect((await looms.getRun(runId)).status).toBe('running')

    expect((await looms.project(runId, conversation)).lines.map((line) => line.content)).toEqual([
      'q1',
      're: q1',
      'q2',
      're: q2',
      'q3',
      're: q3',
      'q4',
      're: q4',
    ])

    await looms.stop()
  })

  test('maxTurns ends the exchange of a conversational agent that loops, and keeps it open', async () => {
    let calls = 0
    const noop = defineTool({ name: 'noop', description: 'does nothing', handler: () => ({}) })

    const chat = defineAgent({
      name: 'looping-chat',
      instructions: 'x',
      conversational: true,
      maxTurns: 3,
      tools: [noop],
      runTurn: ({ messages }) => {
        calls += 1
        const loops = messages.findLast((line) => line.role === 'user')?.content === 'loop'
        const toolCalls = loops ? [{ id: `call-${calls}`, name: 'noop', arguments: {} }] : []
        return { message: { role: 'assistant', content: 'ok', toolCalls }, toolCalls }
      },
    })

    const looms = createLooms({ modules: [agent({ definitions: [chat] })] })
    const { runId, threadId } = await looms.start(chat, 'q1')
    await looms.signal(runId, [userMessage({ content: 'q2' })])
    const looped = await looms.signal(runId, [userMessage({ content: 'loop' })])

    // Two turns answered q1 and q2; the loop then gets its own three before the limit trips.
    expect(calls).toBe(5)
    // The conversation outlives the reply it could not give, and says why.
    expect(looped.status).toBe('running')
    expect(looped.threads[threadId]?.status).toBe('running')

    const replies = (await looms.getEvents(runId)).filter((event) => event.type === 'agent.reply')

    expect(replies.at(-1)?.payload).toMatchObject({
      status: 'failed',
      error:
        'The agent stopped after 3 turns without answering this message: its limit is maxTurns: 3 per message',
    })

    const after = await looms.signal(runId, [userMessage({ content: 'q3' })])
    expect(after.status).toBe('running')
    expect(calls).toBe(6)
    await looms.stop()
  })

  test('stopWhen counts steps from the latest user message', async () => {
    let calls = 0
    let toolRuns = 0

    const noop = defineTool({
      name: 'noop',
      description: 'does nothing',
      handler: () => {
        toolRuns += 1
        return {}
      },
    })

    const chat = defineAgent({
      name: 'stepped-chat',
      instructions: 'x',
      conversational: true,
      stopWhen: stepCountIs(2),
      tools: [noop],
      runTurn: ({ messages }) => {
        calls += 1
        const loops = messages.findLast((line) => line.role === 'user')?.content === 'loop'
        const toolCalls = loops ? [{ id: `call-${calls}`, name: 'noop', arguments: {} }] : []
        return { message: { role: 'assistant', content: 'ok', toolCalls }, toolCalls }
      },
    })

    const looms = createLooms({ modules: [agent({ definitions: [chat] })] })
    const { runId } = await looms.start(chat, 'q1')
    await looms.signal(runId, [userMessage({ content: 'q2' })])
    const looped = await looms.signal(runId, [userMessage({ content: 'loop' })])

    // The third message gets two steps of its own: one that runs the tool, one that stops.
    expect(toolRuns).toBe(1)
    expect(calls).toBe(4)
    expect(looped.status).toBe('running')
    await looms.stop()
  })
})

/** `promise`, or a failure naming `label` when it has not settled within `timeoutMs`. */
async function within<T>(promise: Promise<T>, label: string, timeoutMs = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not come to rest`)), timeoutMs)
  })

  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** A conversational agent that has answered `q1`, with helpers to stop its turns. */
async function startChat() {
  const chat = defineAgent({ name: 'stop-chat', instructions: 'x', conversational: true })
  const { llm, probe } = streamingLlm()
  const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
  const { runId, threadId } = await looms.start(chat, 'q1')

  /** Send `messages` while the model is answering, then stop that turn. */
  async function stopWhileAnswering(messages: { id?: string; content: string }[]) {
    const calls = probe.streaming

    for (const message of messages) {
      looms.signal(runId, [userMessage(message)]).catch(() => {})
    }

    await waitFor(() => probe.streaming === calls + 1)
    await within(looms.signal(runId, [stopAgentTurn({ threadId })]), 'the stop')
    await waitFor(() => probe.settled === calls + 1)
  }

  /** The replies after the one that answered `q1`. */
  async function replies() {
    const all = (await looms.getEvents(runId)).filter((event) => event.type === 'agent.reply')
    return all.slice(1)
  }

  /** Whether the run's log stays the same length for a while: nothing is still emitting. */
  async function atRest() {
    const before = (await looms.getEvents(runId)).length
    await Bun.sleep(100)
    return (await looms.getEvents(runId)).length === before
  }

  return { looms, runId, probe, stopWhileAnswering, replies, atRest }
}

describe('stopping a turn that owes a reply', () => {
  test('the stopped reply is emitted once, and the next message is answered', async () => {
    const { looms, runId, stopWhileAnswering, replies, atRest } = await startChat()

    try {
      await stopWhileAnswering([{ id: 'm1', content: 'q2' }])

      const answered = await within(
        looms.signal(runId, [userMessage({ id: 'm2', content: 'q3' })]),
        'the message after the stop',
      )

      expect(answered.status).toBe('running')
      expect(await atRest()).toBe(true)

      expect((await replies()).map((event) => event.payload)).toMatchObject([
        { status: 'stopped', answered: ['m1'], replyTo: 'm1' },
        {
          status: 'answered',
          answered: ['m2'],
          replyTo: 'm2',
          text: 'one two three four five six',
        },
      ])
    } finally {
      await looms.stop()
    }
  })

  test('a stop with nothing waiting for a reply emits no reply', async () => {
    const { looms, runId, stopWhileAnswering, replies, atRest } = await startChat()

    try {
      await stopWhileAnswering([{ content: 'q2' }])
      await within(looms.signal(runId, [userMessage({ id: 'm2', content: 'q3' })]), 'the message')
      expect(await atRest()).toBe(true)

      expect((await replies()).map((event) => event.payload)).toMatchObject([
        { status: 'answered', answered: ['m2'] },
      ])
    } finally {
      await looms.stop()
    }
  })

  test('one stopped reply answers every message that was waiting', async () => {
    const { looms, runId, stopWhileAnswering, replies, atRest } = await startChat()

    try {
      await stopWhileAnswering([
        { id: 'm1', content: 'q2' },
        { id: 'm2', content: 'q3' },
      ])

      await within(looms.signal(runId, [userMessage({ id: 'm3', content: 'q4' })]), 'the message')
      expect(await atRest()).toBe(true)

      expect((await replies()).map((event) => event.payload)).toMatchObject([
        { status: 'stopped', answered: ['m1', 'm2'], replyTo: 'm2' },
        { status: 'answered', answered: ['m3'] },
      ])
    } finally {
      await looms.stop()
    }
  })

  test('a second stop after a message gets its own reply, once', async () => {
    const { looms, runId, stopWhileAnswering, replies, atRest } = await startChat()

    try {
      await stopWhileAnswering([{ id: 'm1', content: 'q2' }])
      await stopWhileAnswering([{ id: 'm2', content: 'q3' }])

      const after = await within(
        looms.signal(runId, [userMessage({ id: 'm3', content: 'q4' })]),
        'the message after two stops',
      )

      expect(after.status).toBe('running')
      expect(await atRest()).toBe(true)

      expect((await replies()).map((event) => event.payload)).toMatchObject([
        { status: 'stopped', answered: ['m1'] },
        { status: 'stopped', answered: ['m2'] },
        { status: 'answered', answered: ['m3'] },
      ])
    } finally {
      await looms.stop()
    }
  })
})

/**
 * Why a model provider refuses `messages`, or null when it takes them. The Anthropic and OpenAI
 * APIs both answer 400 to a conversation in which a tool call is not answered by a tool result
 * directly after it, before any other message.
 */
function providerRefusal(messages: readonly Message[]): string | null {
  for (const [index, line] of messages.entries()) {
    const calls = line.role === 'assistant' ? (line.toolCalls ?? []) : []
    const answered = new Set<string>()

    for (const next of messages.slice(index + 1)) {
      if (next.role !== 'tool') {
        break
      }

      answered.add(next.toolCallId ?? '')
    }

    const unanswered = calls.filter((call) => !answered.has(call.id))

    if (unanswered.length > 0) {
      return `messages.${index}: tool calls with no result directly after them: ${unanswered.map((call) => call.id).join(', ')}`
    }
  }

  return null
}

describe('stopping a turn that waits on a tool', () => {
  test('a message that came while the tool ran is answered after the stop', async () => {
    const running = { tools: 0 }

    // A tool that runs until its call is abandoned, as a long shell command does.
    const slow = defineTool({
      name: 'slow',
      description: 'runs until stopped',
      handler: async (_input: Record<string, never>, ctx) => {
        running.tools += 1

        await new Promise<void>((resolve) => {
          ctx.signal?.addEventListener('abort', () => resolve(), { once: true })
          setTimeout(resolve, 2_000)
        })

        return {}
      },
    })

    const calls: Message[][] = []
    const refused: string[] = []

    const llm = {
      async complete(args: { messages: readonly Message[] }) {
        const said = args.messages.filter((line) => line.role !== 'system')
        const refusal = providerRefusal(said)

        calls.push(said)

        if (refusal !== null) {
          refused.push(refusal)

          throw new LlmCallError(refusal, { retryable: false, status: 400 })
        }

        if (calls.length === 1) {
          const call = { id: 'call-slow', name: 'slow', arguments: {} }

          return {
            message: { role: 'assistant' as const, content: '', toolCalls: [call] },
            toolCalls: [call],
          }
        }

        return { message: { role: 'assistant' as const, content: 'answered' }, done: true }
      },
    }

    const chat = defineAgent({
      name: 'tool-chat',
      instructions: 'x',
      conversational: true,
      tools: [slow],
    })

    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })

    try {
      const runId = 'run_tool_stop'
      const threadId = 'thr_tool_stop'

      await looms.launch(chat, 'q1', { runId, threadId })
      await waitFor(() => running.tools === 1)

      // Asked something more while the tool runs: it waits for the turn after the tool.
      await looms.signal(runId, [steer({ content: 'q2', interrupt: false })], { wake: 'schedule' })
      await waitFor(() => calls.length === 1)
      await within(looms.signal(runId, [stopAgentTurn({ threadId })]), 'the stop')

      await within(
        looms.signal(runId, [userMessage({ id: 'm3', content: 'q3' })]),
        'the message after the stop',
      )

      await waitFor(() => calls.length === 2)

      expect(refused).toEqual([])

      // The stopped call's result sits directly after the call, ahead of what came while it ran.
      expect(calls[1]?.map((line) => [line.role, line.content])).toEqual([
        ['user', 'q1'],
        ['assistant', ''],
        ['tool', 'Stopped before the tool returned a result.'],
        ['user', 'q2'],
        ['user', 'q3'],
      ])

      const replies = (await looms.getEvents(runId)).filter((event) => event.type === 'agent.reply')

      expect(replies.at(-1)?.payload).toMatchObject({ status: 'answered', text: 'answered' })
    } finally {
      await looms.stop()
    }
  })
})
