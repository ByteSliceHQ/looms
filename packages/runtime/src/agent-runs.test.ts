import { describe, expect, test } from 'bun:test'

import { Effect, Predicate } from 'effect'

import {
  agent,
  agentReplies,
  foldAgentConversation,
  asEffectsTool,
  asRunTool,
  AGENT_DEPTH_ATTRIBUTE,
  childRunIdFor,
  conversation,
  COMPACTION_SUMMARY_INSTRUCTIONS,
  defineAgent,
  defineTool,
  LlmCallError,
  userMessage,
  type LlmAdapter,
  type LlmCompleteArgs,
  type Message,
} from '@looms/agent'
import {
  makeMemoryEventStore,
  typeIds,
  type EventEnvelope,
  type JsonValue,
  type RunState,
} from '@looms/core'
import { defineWorkflow, workflow } from '@looms/workflow'

import { createLooms } from './looms'

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs

  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting')
    }

    await Bun.sleep(5)
  }
}

const of = (events: readonly EventEnvelope[], type: string) =>
  events.filter((event) => event.type === type)

const payloadOf = (event: EventEnvelope | undefined) =>
  event !== undefined && Predicate.isObject(event.payload) ? event.payload : {}

function rootOutput(state: RunState) {
  return state.rootThreadId ? state.threads[state.rootThreadId]?.output : undefined
}

/** A model that answers `re: <latest user line>`, and calls `tool` once when asked for it. */
function scripted(options: { readonly tool?: string } = {}) {
  const seen: LlmCompleteArgs[] = []

  const llm: LlmAdapter = {
    complete: async (args) => {
      seen.push(args)
      const last = args.messages.at(-1)

      if (options.tool !== undefined && last?.role === 'user' && last.content === 'use the tool') {
        const toolCalls = [{ id: `call_${seen.length}`, name: options.tool, arguments: { n: 2 } }]
        return { message: { role: 'assistant', content: '', toolCalls }, toolCalls }
      }

      const lastUser = args.messages.findLast((line) => line.role === 'user')

      const content =
        last?.role === 'tool' ? `tool said ${last.content}` : `re: ${lastUser?.content}`

      await args.onTextDelta?.(content)

      return {
        message: { role: 'assistant', content },
        usage: { input: 10, output: 3, cacheRead: 4, model: 'probe-1' },
      }
    },
  }

  return { llm, seen }
}

describe('agent replies', () => {
  test('a message sent with an id gets one reply naming it, however often it is sent', async () => {
    const chat = defineAgent({ name: 'reply-chat', instructions: 'x', conversational: true })
    const { llm, seen } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId } = await looms.start(chat, 'hello')

    await looms.signal(runId, [userMessage({ id: 'msg_1', content: 'q1' })])
    await looms.signal(runId, [userMessage({ id: 'msg_1', content: 'q1' })])

    const events = await looms.getEvents(runId)
    const replies = of(events, 'agent.reply').map(payloadOf)

    expect(of(events, 'agent.message.received')).toHaveLength(1)
    expect(seen).toHaveLength(2)
    expect(replies).toHaveLength(2)
    expect(replies[0]).toMatchObject({ status: 'answered', text: 're: hello', answered: [] })

    expect(replies[1]).toMatchObject({
      status: 'answered',
      text: 're: q1',
      answered: ['msg_1'],
      replyTo: 'msg_1',
    })

    const kept = await looms.project(runId, agentReplies)
    expect(kept.byMessage['msg_1']).toMatchObject({ status: 'answered', text: 're: q1' })
    expect(kept.last?.text).toBe('re: q1')

    expect((await looms.getRun(runId)).status).toBe('running')
    await looms.stop()
  })

  test('the first reply names the message the run was started on', async () => {
    const chat = defineAgent({ name: 'first-reply', instructions: 'x', conversational: true })
    const { llm } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId } = await looms.start(chat, { text: 'hello', messageId: 'msg_0' })
    const events = await looms.getEvents(runId)

    expect(payloadOf(of(events, 'agent.reply')[0])).toMatchObject({
      text: 're: hello',
      answered: ['msg_0'],
      replyTo: 'msg_0',
    })

    await looms.stop()
  })

  test('an agent with text output completes with the reply text', async () => {
    const texty = defineAgent({ name: 'texty', instructions: 'x', outputText: true })
    const looms = createLooms({ modules: [agent({ definitions: [texty] })] })
    const { state } = await looms.start(texty, 'hello')

    expect(rootOutput(state)).toBe('hello')
    await looms.stop()
  })

  test('a non-conversational agent replies before its thread completes', async () => {
    const once = defineAgent({ name: 'reply-once', instructions: 'x' })
    const { llm } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [once], llm })] })
    const { runId, state } = await looms.start(once, 'hello')
    const events = await looms.getEvents(runId)

    expect(state.status).toBe('completed')

    expect(of(events, 'agent.reply').map(payloadOf)).toEqual([
      { turn: 1, status: 'answered', text: 're: hello', answered: [] },
    ])

    await looms.stop()
  })
})

describe('agent model calls', () => {
  test('instructions are built from the run, and settings reach the adapter', async () => {
    const built = defineAgent<'built', { text: string; tone: string }>({
      name: 'built',
      instructions: ({ input, attributes, turn }) =>
        `Answer ${input.tone} for ${attributes.tenant ?? 'nobody'} on turn ${turn}.`,
      settings: { temperature: 0.2, maxTokens: 512 },
    })

    const { llm, seen } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [built], llm })] })

    await looms.start(built, { text: 'hi', tone: 'briefly' }, { attributes: { tenant: 'acme' } })

    expect(seen[0]?.instructions).toBe('Answer briefly for acme on turn 1.')

    expect(seen[0]?.messages[0]).toEqual({
      role: 'system',
      content: 'Answer briefly for acme on turn 1.',
    })

    expect(seen[0]?.settings).toEqual({ temperature: 0.2, maxTokens: 512 })
    await looms.stop()
  })

  test('a transient model failure is made again, and the void text is announced', async () => {
    const chat = defineAgent({ name: 'flaky', instructions: 'x' })
    let calls = 0

    const llm: LlmAdapter = {
      complete: async (args) => {
        calls += 1

        if (calls < 3) {
          await args.onTextDelta?.('partial')
          throw new LlmCallError('overloaded', { status: 529, retryAfterMs: 1 })
        }

        return { message: { role: 'assistant', content: 'done' } }
      },
    }

    const looms = createLooms({
      modules: [
        agent({
          definitions: [chat],
          llm,
          llmRetry: { maxAttempts: 3, backoffMs: 1, maxBackoffMs: 5 },
        }),
      ],
    })

    const { runId, state } = await looms.start(chat, 'go')
    const events = await looms.getEvents(runId)

    expect(calls).toBe(3)
    expect(state.status).toBe('completed')

    expect(of(events, 'agent.turn.retrying').map(payloadOf)).toEqual([
      { turn: 1, attempt: 1, error: 'overloaded', delayMs: 1 },
      { turn: 1, attempt: 2, error: 'overloaded', delayMs: 2 },
    ])

    const view = foldAgentConversation(events)
    const assistant = view.items.find((item) => item.kind === 'assistant')
    expect(assistant).toMatchObject({ text: 'done', streaming: false })
    await looms.stop()
  })

  test('a model a conversation cannot reach ends the exchange and leaves the conversation open', async () => {
    const chat = defineAgent({ name: 'unreachable', instructions: 'x', conversational: true })
    let refuse = true

    const llm: LlmAdapter = {
      complete: async () => {
        if (refuse) {
          throw new LlmCallError('invalid api key', { retryable: false, status: 401 })
        }

        return { message: { role: 'assistant', content: 'back' } }
      },
    }

    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId, state } = await looms.start(chat, 'hi')

    expect(state.status).toBe('running')

    expect(payloadOf(of(await looms.getEvents(runId), 'agent.reply')[0])).toMatchObject({
      status: 'failed',
      error: 'Model call failed: invalid api key',
    })

    refuse = false
    await looms.signal(runId, [userMessage({ id: 'm2', content: 'again' })])

    expect(payloadOf(of(await looms.getEvents(runId), 'agent.reply').at(-1))).toMatchObject({
      status: 'answered',
      text: 'back',
      answered: ['m2'],
    })

    await looms.stop()
  })

  test('a one-task agent whose model cannot be reached fails with the reason', async () => {
    const once = defineAgent({ name: 'unreachable-once', instructions: 'x' })

    const llm: LlmAdapter = {
      complete: async () => {
        throw new LlmCallError('bad request', { retryable: false })
      },
    }

    const looms = createLooms({ modules: [agent({ definitions: [once], llm })] })
    const { state } = await looms.start(once, 'hi')

    expect(state.status).toBe('failed')
    expect(state.threads[state.rootThreadId ?? '']?.error).toBe('Model call failed: bad request')
    await looms.stop()
  })

  test('usage carries cache tokens and the model, per turn and in total', async () => {
    const once = defineAgent({ name: 'usage', instructions: 'x' })
    const { llm } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [once], llm })] })
    const { runId } = await looms.start(once, 'hi')
    const events = await looms.getEvents(runId)

    expect(payloadOf(of(events, 'agent.turn.usage')[0])).toEqual({
      turn: 1,
      input: 10,
      output: 3,
      cacheRead: 4,
      model: 'probe-1',
    })

    expect(foldAgentConversation(events).usage).toEqual({
      input: 10,
      output: 3,
      cacheRead: 4,
    })

    await looms.stop()
  })
})

describe('agent tools', () => {
  test('a function tool knows its call and reports progress live', async () => {
    const seenCtx: { toolCallId: string; effectId: string }[] = []

    const counter = defineTool({
      name: 'count',
      description: 'counts',
      handler: async (_input, ctx) => {
        seenCtx.push({ toolCallId: ctx.toolCallId, effectId: ctx.effectId })
        await ctx.progress({ message: 'half way', data: { done: 1 } })
        return { counted: 2 }
      },
    })

    const counting = defineAgent({
      name: 'counting',
      instructions: 'x',
      conversational: true,
      tools: [counter],
    })

    const { llm } = scripted({ tool: 'count' })
    const looms = createLooms({ modules: [agent({ definitions: [counting], llm })] })
    const { runId } = await looms.start(counting, 'use the tool')
    const events = await looms.getEvents(runId)

    expect(seenCtx).toHaveLength(1)
    expect(seenCtx[0]?.toolCallId).toBe('call_1')
    expect(seenCtx[0]?.effectId).toContain('tool_call_1')

    const progress = of(events, 'agent.tool.progress')

    expect(progress.map(payloadOf)).toEqual([
      { turn: 1, toolCallId: 'call_1', name: 'count', message: 'half way', data: { done: 1 } },
    ])

    expect(progress[0]?.ephemeral).toBe(true)

    const view = foldAgentConversation(events)
    const call = view.items.flatMap((item) => (item.kind === 'assistant' ? item.toolCalls : []))[0]

    expect(call).toMatchObject({
      id: 'call_1',
      name: 'count',
      status: 'done',
      result: { counted: 2 },
      progress: [{ message: 'half way', data: { done: 1 } }],
    })

    expect(view.status).toBe('idle')
    await looms.stop()
  })

  test('an effects tool builds its wait from the call', async () => {
    const asked: string[] = []

    const ask = asEffectsTool({
      name: 'ask',
      description: 'asks a person',
      effects: (_input, ctx) => {
        asked.push(ctx.toolCallId)
        return []
      },
      waitOn: (ctx) => ({ type: 'probe.answered', match: { callId: ctx.toolCallId } }),
    })

    const asking = defineAgent({ name: 'asking', instructions: 'x', tools: [ask] })
    const { llm } = scripted({ tool: 'ask' })
    const looms = createLooms({ modules: [agent({ definitions: [asking], llm })] })
    const { runId, state } = await looms.start(asking, 'use the tool')

    expect(state.status).toBe('running')
    expect(asked).toEqual(['call_1'])

    const answered = await looms.signal(runId, [
      { type: 'probe.answered', payload: { callId: 'call_1', answer: 'yes' } },
    ])

    await waitFor(async () => (await looms.getRun(runId)).status === 'completed')
    expect(answered.status).not.toBe('failed')
    await looms.stop()
  })
})

const doubler = defineWorkflow({
  name: 'doubler',
  nodes: [
    { id: 'twice', run: (ctx) => (Predicate.isObject(ctx.input) ? Number(ctx.input.n) * 2 : 0) },
  ],
  output: ({ results }) => results.twice,
})

describe('run tools', () => {
  test('a run tool launches a run of its own under an id derived from the call', async () => {
    const runner = defineAgent({
      name: 'runner',
      instructions: 'x',
      conversational: true,
      tools: [asRunTool({ name: 'double', child: { kind: 'workflow', name: 'doubler' } })],
    })

    const { llm } = scripted({ tool: 'double' })

    const looms = createLooms({
      modules: [agent({ definitions: [runner], llm }), workflow({ definitions: [doubler] })],
    })

    const { runId } = await looms.start(runner, 'use the tool', { attributes: { tenant: 'acme' } })

    await waitFor(async () =>
      of(await looms.getEvents(runId), 'agent.reply').some(
        (event) => payloadOf(event).text === 'tool said 4',
      ),
    )

    const events = await looms.getEvents(runId)
    const spawn = payloadOf(of(events, 'agent.spawn.requested')[0])
    const expected = childRunIdFor(typeIds, runId, 'call_1')

    expect(spawn).toMatchObject({ execution: 'run', childRunId: expected })

    expect(payloadOf(of(events, 'agent.tool.result')[0])).toMatchObject({
      name: 'double',
      result: 4,
      error: null,
    })

    const child = await looms.getRun(expected)
    expect(child.status).toBe('completed')
    expect(child.startIdentity?.launchedBy?.runId).toBe(runId)

    expect(child.startIdentity?.attributes).toEqual({
      tenant: 'acme',
      [AGENT_DEPTH_ATTRIBUTE]: '1',
    })

    await looms.stop()
  })

  test('a run its tool cannot start answers the call with why, and the agent goes on', async () => {
    const runner = defineAgent({
      name: 'missing-runner',
      instructions: 'x',
      conversational: true,
      tools: [asRunTool({ name: 'double', child: { kind: 'workflow', name: 'not-registered' } })],
    })

    const { llm } = scripted({ tool: 'double' })
    const looms = createLooms({ modules: [agent({ definitions: [runner], llm })] })
    const { runId } = await looms.start(runner, 'use the tool')

    await waitFor(async () => of(await looms.getEvents(runId), 'agent.reply').length === 1)

    const events = await looms.getEvents(runId)
    expect((await looms.getRun(runId)).status).toBe('running')

    expect(payloadOf(of(events, 'agent.tool.result')[0])).toMatchObject({
      name: 'double',
      result: null,
      error: expect.stringContaining('not-registered'),
    })

    await looms.stop()
  })

  test('a run tool survives a restart while its run is under way', async () => {
    const sleepy = defineWorkflow({
      name: 'sleepy-doubler',
      nodes: [
        { id: 'nap', run: (ctx) => ctx.sleep(200) },
        { id: 'twice', deps: ['nap'], run: () => 8 },
      ],
      output: ({ results }) => results.twice,
    })

    const runner = defineAgent({
      name: 'restart-runner',
      instructions: 'x',
      conversational: true,
      tools: [asRunTool({ name: 'double', child: { kind: 'workflow', name: 'sleepy-doubler' } })],
    })

    const store = await Effect.runPromise(makeMemoryEventStore)

    const boot = () => {
      const { llm } = scripted({ tool: 'double' })

      return createLooms({
        modules: [agent({ definitions: [runner], llm }), workflow({ definitions: [sleepy] })],
        store,
      })
    }

    const first = boot()
    const { runId } = await first.start(runner, 'use the tool')

    const childRunId = childRunIdFor(typeIds, runId, 'call_1')

    // The process stops while the child run sleeps, with the agent waiting on it.
    await waitFor(
      async () => of(await first.getEvents(childRunId), 'runtime.timer.set').length === 1,
    )

    await first.stop()

    const second = boot()
    await second.rescanTimers()

    await waitFor(async () =>
      of(await second.getEvents(runId), 'agent.reply').some(
        (event) => payloadOf(event).text === 'tool said 8',
      ),
    )

    const events = await second.getEvents(runId)
    expect(of(events, 'runtime.run.launched')).toHaveLength(1)

    expect(of(events, 'agent.tool.result').map(payloadOf)).toMatchObject([
      { result: 8, error: null },
    ])

    await second.stop()
  })

  test('a tool call lost with its process runs again on the next wake, once', async () => {
    const never = Promise.withResolvers<{ written: string }>()
    const keys: string[] = []

    const write = defineTool({
      name: 'write',
      description: 'writes a record',
      handler: (_input, ctx) => {
        keys.push(ctx.effectId)
        // The first process never finishes the call, as a process that dies mid-call would not.
        return keys.length === 1 ? never.promise : { written: ctx.toolCallId }
      },
    })

    const writer = defineAgent({
      name: 'writer',
      instructions: 'x',
      conversational: true,
      tools: [write],
    })

    const store = await Effect.runPromise(makeMemoryEventStore)

    const boot = () =>
      createLooms({
        modules: [agent({ definitions: [writer], llm: scripted({ tool: 'write' }).llm })],
        store,
      })

    const lost = boot()
    const starting = lost.start(writer, 'use the tool', { runId: 'run_lost_tool' })
    starting.catch(() => {})
    await waitFor(() => keys.length === 1)

    const next = boot()
    await next.wake('run_lost_tool')

    await waitFor(async () =>
      of(await next.getEvents('run_lost_tool'), 'agent.reply').some(
        (event) => payloadOf(event).text === 'tool said {"written":"call_1"}',
      ),
    )

    const events = await next.getEvents('run_lost_tool')

    // The same effect ran twice, so a handler can key an idempotent write on it.
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    expect(of(events, 'agent.tool.result')).toHaveLength(1)

    never.resolve({ written: 'late' })
    await next.stop()
  })

  test('a workflow node can run one child as a run of its own', async () => {
    const answering = defineAgent({ name: 'node-agent', instructions: 'x' })

    const parent = defineWorkflow({
      name: 'agent-node-parent',
      nodes: [
        {
          id: 'ask',
          run: (ctx) => ctx.spawn(answering, { prompt: 'hello' }, { execution: 'run' }),
        },
      ],
      output: ({ results }) => results.ask,
    })

    const { llm } = scripted()

    const looms = createLooms({
      modules: [agent({ definitions: [answering], llm }), workflow({ definitions: [parent] })],
    })

    const { runId } = await looms.start(parent, {})
    await waitFor(async () => (await looms.getRun(runId)).status === 'completed')

    const events = await looms.getEvents(runId)
    expect(of(events, 'runtime.run.launched')).toHaveLength(1)
    expect(rootOutput(await looms.getRun(runId))).toEqual({ text: 're: hello' })
    await looms.stop()
  })
})

/** One event of a run `run_1`, on thread `thr_1`, for folding without a runtime. */
function envelope(seq: number, type: string, payload: JsonValue, ephemeral = false): EventEnvelope {
  return {
    id: `e${seq}`,
    runId: 'run_1',
    seq,
    type,
    payload,
    threadId: 'thr_1',
    ts: seq,
    origin: { type: 'system' },
    ephemeral: ephemeral || undefined,
  }
}

const STRAY_CALL = '<|calls|><|invoke name="bash"|>cat apps/status/fns.ts</|invoke|></|calls|>'

/**
 * A model that answers `re: <latest user line>`, reports 30 input tokens per message it was
 * sent, and writes `summary of <n> messages` when asked to summarize. The first `strays` times it
 * is asked, it makes the conversation's next tool call instead, written out as text.
 */
function sizing(options: { readonly refuseAt?: number; readonly strays?: number } = {}) {
  const calls: LlmCompleteArgs[] = []
  const summaries: LlmCompleteArgs[] = []

  const llm: LlmAdapter = {
    complete: async (args) => {
      if (args.instructions === COMPACTION_SUMMARY_INSTRUCTIONS) {
        summaries.push(args)

        if (summaries.length <= (options.strays ?? 0)) {
          return { message: { role: 'assistant', content: STRAY_CALL } }
        }

        const request = args.messages.at(-1)?.content ?? ''
        const transcript = request.slice(0, request.indexOf('</transcript>')).trim()

        return {
          message: {
            role: 'assistant',
            content: `<summary>summary of ${transcript.split('\n\n').length} messages</summary>`,
          },
        }
      }

      calls.push(args)
      const summarized = args.messages.some((line) => line.content.startsWith('Summary of'))

      if (
        options.refuseAt !== undefined &&
        !summarized &&
        args.messages.length >= options.refuseAt
      ) {
        throw new LlmCallError('the model refused the request (400): prompt is too long', {
          retryable: false,
          status: 400,
        })
      }

      const lastUser = args.messages.findLast((line) => line.role === 'user')

      return {
        message: { role: 'assistant', content: `re: ${lastUser?.content}` },
        usage: { input: args.messages.length * 30, output: 3 },
      }
    },
  }

  return { llm, calls, summaries }
}

const chatter = async (looms: ReturnType<typeof createLooms>, runId: string, count: number) => {
  for (let index = 1; index <= count; index++) {
    await looms.signal(runId, [userMessage({ id: `m${index}`, content: `q${index}` })])
  }
}

describe('agent compaction', () => {
  test('a conversation past compactAt is summarized by its model before the next call', async () => {
    const chat = defineAgent({
      name: 'compact-at',
      instructions: 'x',
      conversational: true,
      compactAt: { inputTokens: 200 },
    })

    const model = sizing()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm: model.llm })] })
    const { runId } = await looms.start(chat, 'hello')

    await chatter(looms, runId, 4)

    const events = await looms.getEvents(runId)
    const compactions = of(events, 'agent.context.compacted').map(payloadOf)

    expect(compactions).toHaveLength(1)
    expect(compactions[0]).toMatchObject({ turn: 5, reason: 'threshold', originalCount: 9 })

    // The summarizing call has no tools and reads the dropped messages as a transcript.
    expect(model.summaries).toHaveLength(1)
    expect(model.summaries[0]?.tools).toEqual([])

    expect(model.summaries[0]?.messages.at(-1)?.content).toStartWith(
      '<transcript>\nAssistant: re: hello\n\nUser: q1\n</transcript>\n\n',
    )

    // The call after compaction sees the task, the summary and the recent messages.
    expect(model.calls.at(-1)?.messages.slice(1, 3)).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'system', content: 'Summary of the conversation so far:\nsummary of 2 messages' },
    ])

    expect(payloadOf(of(events, 'agent.reply').at(-1))).toMatchObject({ text: 're: q4' })

    // A later turn builds on the compacted conversation instead of compacting it again.
    await chatter(looms, runId, 1)
    expect(of(await looms.getEvents(runId), 'agent.context.compacted')).toHaveLength(1)

    await looms.stop()
  })

  test.each([
    { strays: 1, asked: 2, kept: 'summary of 2 messages' },
    {
      strays: 2,
      asked: 2,
      kept: '2 earlier messages were left out to fit the context window.\n\nUser: q1',
    },
  ])('a tool call in place of a summary is never kept ($strays times)', async (expected) => {
    const chat = defineAgent({
      name: 'stray-summary',
      instructions: 'x',
      conversational: true,
      compactAt: { inputTokens: 200 },
    })

    const model = sizing({ strays: expected.strays })
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm: model.llm })] })
    const { runId } = await looms.start(chat, 'hello')

    await chatter(looms, runId, 4)

    const events = await looms.getEvents(runId)

    expect(model.summaries).toHaveLength(expected.asked)

    expect(of(events, 'agent.context.compacted').map(payloadOf)).toEqual([
      expect.objectContaining({ summary: expected.kept }),
    ])

    expect(payloadOf(of(events, 'agent.reply').at(-1))).toMatchObject({ text: 're: q4' })
    await looms.stop()
  })

  test('an adapter reporting an overflow gets the conversation summarized and the call made again', async () => {
    const chat = defineAgent({ name: 'overflowing', instructions: 'x', conversational: true })
    const model = sizing({ refuseAt: 10 })
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm: model.llm })] })
    const { runId } = await looms.start(chat, 'hello')

    await chatter(looms, runId, 4)

    const events = await looms.getEvents(runId)

    expect(of(events, 'agent.context.compacted').map(payloadOf)).toEqual([
      expect.objectContaining({ turn: 5, reason: 'overflow' }),
    ])

    expect(payloadOf(of(events, 'agent.reply').at(-1))).toMatchObject({
      status: 'answered',
      text: 're: q4',
    })

    await looms.stop()
  })
})

describe('conversations that close', () => {
  test('a conversation idle past idleTimeoutMs completes, and a message before then keeps it open', async () => {
    const chat = defineAgent({
      name: 'closing',
      instructions: 'x',
      conversational: true,
      idleTimeoutMs: 300,
    })

    const { llm } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId } = await looms.start(chat, 'hello')

    const first = payloadOf(of(await looms.getEvents(runId), 'agent.reply')[0])
    expect(first['closesAt']).toBeNumber()

    // A message inside the window: the run stays open, and the earlier timer is spent for nothing.
    await Bun.sleep(150)
    await looms.signal(runId, [userMessage({ id: 'm1', content: 'still here' })])
    await Bun.sleep(200)
    expect((await looms.getRun(runId)).status).toBe('running')

    await waitFor(async () => (await looms.getRun(runId)).status === 'completed')
    expect(rootOutput(await looms.getRun(runId))).toEqual({ closed: 'idle' })

    await looms.stop()
  })

  test('a new run carries an earlier conversation in its input, and keeps carrying it', async () => {
    const chat = defineAgent({ name: 'carrying', instructions: 'x', conversational: true })
    const { llm, seen } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })

    const history: Message[] = [
      { role: 'user', content: 'my order is A-1042' },
      { role: 'assistant', content: 'noted' },
    ]

    const { runId } = await looms.start(chat, { text: 'where is it?', messageId: 'm2', history })

    expect(seen[0]?.messages.slice(1)).toEqual([
      ...history,
      { role: 'user', content: 'where is it?' },
    ])

    expect((await looms.project(runId, conversation)).lines).toEqual([
      ...history,
      { role: 'user', content: 'where is it?' },
      { role: 'assistant', content: 're: where is it?' },
    ])

    await looms.stop()
  })
})

describe('agent conversation view', () => {
  test('folds a conversation with streamed text, tools and replies', async () => {
    const chat = defineAgent({ name: 'view-chat', instructions: 'x', conversational: true })
    const { llm } = scripted()
    const looms = createLooms({ modules: [agent({ definitions: [chat], llm })] })
    const { runId } = await looms.start(chat, 'hello')
    await looms.signal(runId, [userMessage({ id: 'm1', content: 'again' })])

    const view = foldAgentConversation(await looms.getEvents(runId))

    expect(view.status).toBe('idle')

    expect(
      view.items.map((item) =>
        item.kind === 'reply' ? `reply:${item.answered.join(',')}` : `${item.kind}:${item.text}`,
      ),
    ).toEqual([
      'user:hello',
      'assistant:re: hello',
      'reply:',
      'user:again',
      'assistant:re: again',
      'reply:m1',
    ])

    await looms.stop()
  })

  test('keeps streamed text until the durable message replaces it', () => {
    const events = [
      envelope(1, 'runtime.run.started', { rootThreadId: 'thr_1' }),
      envelope(2, 'runtime.thread.started', { threadId: 'thr_1', kind: 'agent', input: 'hi' }),
      envelope(3, 'agent.turn.started', { turn: 1 }),
      envelope(4, 'agent.turn.text_delta', { turn: 1, delta: 'Hel' }, true),
      envelope(5, 'agent.turn.text_delta', { turn: 1, delta: 'lo' }, true),
    ]

    const streaming = foldAgentConversation(events)
    expect(streaming.status).toBe('working')

    expect(streaming.items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'Hello',
      streaming: true,
    })

    const settled = foldAgentConversation([
      ...events,
      envelope(6, 'agent.message', { turn: 1, message: { role: 'assistant', content: 'Hello!' } }),
    ])

    expect(settled.items.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'Hello!',
      streaming: false,
    })
  })

  test('shows thinking as it streams, drops it when the call is made again, and keeps the final one', () => {
    const events = [
      envelope(1, 'runtime.run.started', { rootThreadId: 'thr_1' }),
      envelope(2, 'agent.turn.started', { turn: 1 }),
      envelope(3, 'agent.turn.thinking_delta', { turn: 1, delta: 'Let me ' }, true),
      envelope(4, 'agent.turn.thinking_delta', { turn: 1, delta: 'see' }, true),
    ]

    expect(foldAgentConversation(events).items.at(-1)).toMatchObject({ thinking: 'Let me see' })

    const again = [
      ...events,
      envelope(5, 'agent.turn.retrying', { turn: 1, attempt: 1, error: 'busy', delayMs: 1 }, true),
      envelope(6, 'agent.turn.thinking_delta', { turn: 1, delta: 'Hm' }, true),
    ]

    expect(foldAgentConversation(again).items.at(-1)).toMatchObject({ thinking: 'Hm' })

    const said = (reasoning?: readonly { readonly text: string }[]) =>
      envelope(7, 'agent.message', {
        turn: 1,
        message: { role: 'assistant', content: 'Hi', ...(reasoning ? { reasoning } : null) },
      })

    expect(foldAgentConversation([...again, said([{ text: 'Hmm.' }])]).items.at(-1)).toMatchObject({
      text: 'Hi',
      thinking: 'Hmm.',
    })

    expect(foldAgentConversation([...again, said()]).items.at(-1)).toMatchObject({ thinking: 'Hm' })
  })
})
