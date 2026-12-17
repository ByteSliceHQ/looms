import { describe, expect, test } from 'bun:test'

import { Predicate } from 'effect'

import {
  agent,
  conversation,
  defineAgent,
  defineTool,
  foldAgentConversation,
  stepCountIs,
  stopAgentTurn,
  tokenUsage,
  userMessage,
  type AgentTurnResult,
  type LlmAdapter,
  type LlmCompleteArgs,
} from '@looms/agent'
import type { EventEnvelope, RunState } from '@looms/core'

import { createLooms } from './looms'

const of = (events: readonly EventEnvelope[], type: string) =>
  events.filter((event) => event.type === type)

const payloadOf = (event: EventEnvelope | undefined) =>
  event !== undefined && Predicate.isObject(event.payload) ? event.payload : {}

function rootOutput(state: RunState) {
  return state.rootThreadId ? state.threads[state.rootThreadId]?.output : undefined
}

/** A reply that stopped at the output limit after `content`. */
const cut = (content = ''): AgentTurnResult => ({
  message: { role: 'assistant', content },
  finishReason: 'length',
  usage: { input: 10, output: 5 },
})

const said = (content: string): AgentTurnResult => ({
  message: { role: 'assistant', content },
  finishReason: 'stop',
  usage: { input: 10, output: 5 },
})

function calls(id: string, finishReason: AgentTurnResult['finishReason']): AgentTurnResult {
  const toolCalls = [{ id, name: 'write', arguments: { part: id } }]
  return { message: { role: 'assistant', content: '', toolCalls }, toolCalls, finishReason }
}

/** A model that gives these replies, one a call, and keeps what it was asked. */
function replying(replies: readonly AgentTurnResult[]) {
  const seen: LlmCompleteArgs[] = []

  const llm: LlmAdapter = {
    complete: async (args) => {
      seen.push(args)
      const reply = replies[seen.length - 1]

      if (reply === undefined) {
        throw new Error(`the model was asked ${seen.length} times`)
      }

      return reply
    },
  }

  /** The conversation the model was given on call `n`, without the instructions. */
  const asked = (n: number) =>
    (seen[n - 1]?.messages ?? [])
      .filter((message) => message.role !== 'system')
      .map((message) => ({ role: message.role, content: message.content }))

  return { llm, seen, asked }
}

function writer() {
  const written: string[] = []

  const write = defineTool({
    name: 'write',
    description: 'writes a part',
    handler: (_input, ctx) => {
      written.push(ctx.toolCallId)
      return { ok: true }
    },
  })

  return { write, written }
}

const LIMIT_ERROR =
  'The model reached its output limit 3 times in a row without finishing a reply or a tool call'

describe('a reply cut off at the output limit', () => {
  test('with no text goes on to another turn that is told why', async () => {
    const { write, written } = writer()
    const coder = defineAgent({ name: 'cut-blank', instructions: 'x', tools: [write] })
    const { llm, asked } = replying([cut(), calls('part_1', 'tool-calls'), said('built')])
    const looms = createLooms({ modules: [agent({ definitions: [coder], llm })] })
    const { runId, state } = await looms.start(coder, 'build it')
    const events = await looms.getEvents(runId)

    expect(state.status).toBe('completed')
    expect(rootOutput(state)).toEqual({ text: 'built' })
    expect(written).toEqual(['part_1'])

    // The empty reply is not sent back: model APIs refuse an assistant message with no content.
    const second = asked(2)
    expect(second.map((message) => message.role)).toEqual(['user', 'user'])
    const note = second.at(-1)?.content
    expect(note).toContain('reached the output limit')
    expect(note).toContain('Nothing of it was kept')
    expect(note).toContain('was not run, and the same call would be cut off again')
    expect(note).toContain('Think briefly and do less in this reply')
    expect(note).toContain('write only its first part now')
    expect(note).toContain('add the rest in later calls')

    // The note is for the one call that follows the cut.
    expect(asked(3).map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])

    expect(of(events, 'agent.turn.cut_off').map(payloadOf)).toEqual([
      { turn: 1, count: 1, continues: true },
    ])

    expect(of(events, 'agent.reply').map(payloadOf)).toEqual([
      { turn: 3, status: 'answered', text: 'built', answered: [] },
    ])

    await looms.stop()
  })

  test('with text keeps it, and the answer is the whole text', async () => {
    const talker = defineAgent({ name: 'cut-text', instructions: 'x', outputText: true })
    const { llm, asked } = replying([cut('The scheduler is bu'), said('ilt.')])
    const looms = createLooms({ modules: [agent({ definitions: [talker], llm })] })
    const { runId, state } = await looms.start(talker, 'build it')
    const events = await looms.getEvents(runId)

    expect(rootOutput(state)).toBe('The scheduler is built.')

    expect(payloadOf(of(events, 'agent.reply')[0])).toMatchObject({
      status: 'answered',
      text: 'The scheduler is built.',
    })

    expect(asked(2).slice(0, 2)).toEqual([
      { role: 'user', content: 'build it' },
      { role: 'assistant', content: 'The scheduler is bu' },
    ])

    expect(asked(2).at(-1)?.role).toBe('user')
    expect(asked(2).at(-1)?.content).toContain('go on from exactly where it stops')

    // Every call's usage counts, and the note is never part of the conversation.
    expect(await looms.project(runId, tokenUsage)).toMatchObject({ input: 20, output: 10 })

    expect((await looms.project(runId, conversation)).lines.map((line) => line.content)).toEqual([
      'build it',
      'The scheduler is bu',
      'ilt.',
    ])

    await looms.stop()
  })

  test('runs the tool calls it finished before the cut', async () => {
    const { write, written } = writer()
    const coder = defineAgent({ name: 'cut-calls', instructions: 'x', tools: [write] })
    const { llm, asked } = replying([calls('part_1', 'length'), said('built')])
    const looms = createLooms({ modules: [agent({ definitions: [coder], llm })] })
    const { runId, state } = await looms.start(coder, 'build it')

    expect(state.status).toBe('completed')
    expect(written).toEqual(['part_1'])
    expect(asked(2).map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(of(await looms.getEvents(runId), 'agent.turn.cut_off')).toEqual([])
    await looms.stop()
  })

  test('every time fails the run and says why', async () => {
    const coder = defineAgent({ name: 'cut-always', instructions: 'x' })
    const { llm, seen } = replying([cut('a'), cut(), cut('b')])
    const looms = createLooms({ modules: [agent({ definitions: [coder], llm })] })
    const { runId, state } = await looms.start(coder, 'build it')
    const events = await looms.getEvents(runId)

    expect(seen).toHaveLength(3)
    expect(state.status).toBe('failed')

    expect(of(events, 'agent.reply').map(payloadOf)).toEqual([
      { turn: 3, status: 'failed', text: '', answered: [], error: LIMIT_ERROR },
    ])

    expect(of(events, 'agent.turn.cut_off').map(payloadOf)).toEqual([
      { turn: 1, count: 1, continues: true },
      { turn: 2, count: 2, continues: true },
      { turn: 3, count: 3, continues: false },
    ])

    expect(payloadOf(of(events, 'runtime.thread.failed')[0])).toMatchObject({ error: LIMIT_ERROR })
    await looms.stop()
  })

  test('every time ends the exchange of a conversation, which starts afresh on the next message', async () => {
    const chat = defineAgent({ name: 'cut-chat', instructions: 'x', conversational: true })
    const { llm, asked } = replying([cut(), cut(), cut(), cut(), said('hello')])
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId, state } = await looms.start(chat, { text: 'q1', messageId: 'm1' })

    expect(state.status).toBe('running')

    expect(payloadOf(of(await looms.getEvents(runId), 'agent.reply')[0])).toMatchObject({
      status: 'failed',
      answered: ['m1'],
      error: LIMIT_ERROR,
    })

    await looms.signal(runId, [userMessage({ id: 'm2', content: 'q2' })])

    // No note is left over, and no empty reply is sent back to the model.
    expect(asked(4)).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'user', content: 'q2' },
    ])

    const events = await looms.getEvents(runId)

    expect(payloadOf(of(events, 'agent.turn.cut_off').at(-1))).toMatchObject({ count: 1 })

    expect(payloadOf(of(events, 'agent.reply').at(-1))).toMatchObject({
      status: 'answered',
      text: 'hello',
      answered: ['m2'],
    })

    const view = foldAgentConversation(events)
    expect(view.status).toBe('idle')

    expect(view.items.map((item) => (item.kind === 'reply' ? item.status : item.text))).toEqual([
      'q1',
      'failed',
      'q2',
      'hello',
      'answered',
    ])

    await looms.stop()
  })

  test('counts only cuts in a row', async () => {
    const { write } = writer()
    const coder = defineAgent({ name: 'cut-between', instructions: 'x', tools: [write] })

    const { llm, seen } = replying([
      cut(),
      cut('thinking '),
      calls('part_1', 'tool-calls'),
      cut(),
      cut(),
      said('built'),
    ])

    const looms = createLooms({ modules: [agent({ definitions: [coder], llm })] })
    const { state } = await looms.start(coder, 'build it')

    expect(seen).toHaveLength(6)
    expect(state.status).toBe('completed')
    expect(rootOutput(state)).toEqual({ text: 'built' })
    await looms.stop()
  })

  test('counts against maxTurns', async () => {
    const coder = defineAgent({ name: 'cut-bounded', instructions: 'x', maxTurns: 1 })
    const { llm, seen } = replying([cut('half')])
    const looms = createLooms({ modules: [agent({ definitions: [coder], llm })] })
    const { runId, state } = await looms.start(coder, 'build it')

    expect(seen).toHaveLength(1)
    expect(state.status).toBe('failed')

    expect(payloadOf(of(await looms.getEvents(runId), 'agent.reply')[0])).toMatchObject({
      status: 'failed',
      error: 'The agent stopped after 1 turn without finishing: its limit is maxTurns: 1',
    })

    await looms.stop()
  })

  test('ends where stopWhen says to', async () => {
    const coder = defineAgent({ name: 'cut-stop', instructions: 'x', stopWhen: stepCountIs(1) })
    const { llm, seen } = replying([cut('half')])
    const looms = createLooms({ modules: [agent({ definitions: [coder], llm })] })
    const { state } = await looms.start(coder, 'build it')

    expect(seen).toHaveLength(1)
    expect(state.status).toBe('completed')
    expect(rootOutput(state)).toEqual({ text: 'half' })
    await looms.stop()
  })

  test('can be stopped while it goes on, and the next message is not told of the cut', async () => {
    const chat = defineAgent({ name: 'cut-stopped', instructions: 'x', conversational: true })
    const seen: LlmCompleteArgs[] = []
    const goingOn = Promise.withResolvers<void>()

    const llm: LlmAdapter = {
      complete: async (args) => {
        seen.push(args)

        if (seen.length === 1) {
          return said('hi')
        }

        if (seen.length === 2) {
          return cut('half ')
        }

        if (seen.length === 3) {
          const aborted = Promise.withResolvers<never>()

          args.signal?.addEventListener('abort', () => aborted.reject(args.signal?.reason), {
            once: true,
          })

          goingOn.resolve()

          return aborted.promise
        }

        return said('whole')
      },
    }

    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId } = await looms.start(chat, 'q1')
    const stopped = looms.signal(runId, [userMessage({ id: 'm2', content: 'q2' })])
    stopped.catch(() => {})
    await goingOn.promise
    await looms.signal(runId, [stopAgentTurn()])
    await stopped.catch(() => {})
    await looms.signal(runId, [userMessage({ id: 'm3', content: 'q3' })])

    const replies = of(await looms.getEvents(runId), 'agent.reply').map(payloadOf)

    expect(replies.map((reply) => [reply.status, reply.text])).toEqual([
      ['answered', 'hi'],
      ['stopped', ''],
      ['answered', 'whole'],
    ])

    expect(seen[3]?.messages.at(-1)?.content).toBe('q3')
    await looms.stop()
  })
})
