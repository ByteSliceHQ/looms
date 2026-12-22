import { describe, expect, test } from 'bun:test'

import { generateText, simulateReadableStream } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'

import type { AgentRunContext, LlmCompleteArgs, Message } from '@looms/agent'

import { resolveAttachments, toLoomsReasoning, toModelMessages } from './messages'
import { vercelLlm } from './vercel-llm'

const run: AgentRunContext = {
  runId: 'run_1',
  threadId: 'thread_1',
  attributes: { tenant: 'acme' },
  secrets: {},
}

function modelUsage(input: number, output: number) {
  return {
    inputTokens: {
      total: input,
      noCache: input,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: output,
      text: output,
      reasoning: undefined,
    },
  }
}

function finishReason(unified: 'stop' | 'tool-calls' | 'length') {
  return { unified, raw: undefined }
}

describe('toModelMessages', () => {
  test('sends resolved attachments as image and file parts beside the text', async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const pdf = new Uint8Array([37, 80, 68, 70])

    const lines = [
      {
        role: 'user' as const,
        content: 'What is in these?',
        attachments: [
          { id: 'a1', mediaType: 'image/png', name: 'shot.png' },
          { id: 'a2', mediaType: 'application/pdf', name: 'spec.pdf' },
        ],
      },
    ]

    const attachments = await resolveAttachments(
      lines,
      (attachment) => (attachment.id === 'a1' ? png : pdf),
      run,
    )

    expect(toModelMessages(lines, { attachments })).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in these?' },
          { type: 'image', image: png, mediaType: 'image/png' },
          { type: 'file', data: pdf, mediaType: 'application/pdf', filename: 'spec.pdf' },
        ],
      },
    ])
  })

  test('names an attachment it cannot send and falls back to its url', async () => {
    const lines = [
      {
        role: 'user' as const,
        content: 'Listen',
        attachments: [
          { id: 'gone', mediaType: 'audio/mpeg', name: 'memo.mp3' },
          { id: 'hosted', mediaType: 'image/jpeg', url: 'https://example.com/cat.jpg' },
        ],
      },
    ]

    const attachments = await resolveAttachments(lines, () => null, run)

    expect(toModelMessages(lines, { attachments })).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Listen\n\n[Attached, not shown to the model: memo.mp3 (audio/mpeg)]',
          },
          { type: 'image', image: new URL('https://example.com/cat.jpg'), mediaType: 'image/jpeg' },
        ],
      },
    ])
  })

  test('maps system, user, assistant tool calls, and tool results', () => {
    const messages = toModelMessages([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc1', name: 'greet', arguments: { name: 'Ada' } }],
      },
      { role: 'tool', content: '{"greeting":"Hello, Ada!"}', toolCallId: 'tc1', name: 'greet' },
    ])

    expect(messages[0]).toEqual({ role: 'user', content: 'hi' })

    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'tc1', toolName: 'greet', input: { name: 'Ada' } },
      ],
    })

    expect(messages[2]).toEqual({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'tc1',
          toolName: 'greet',
          output: { type: 'json', value: { greeting: 'Hello, Ada!' } },
        },
      ],
    })
  })
})

test('sends the files on a tool result beside its text', async () => {
  const png = new Uint8Array([1, 2, 3])
  const content = '{"attachments":[{"id":"a1","mediaType":"image/png","name":"shot.png"}]}'

  const lines: Message[] = [
    {
      role: 'tool',
      content,
      toolCallId: 'tc1',
      name: 'board_view',
      attachments: [
        { id: 'a1', mediaType: 'image/png', name: 'shot.png' },
        { id: 'a2', mediaType: 'video/mp4', url: 'https://files.example/a2' },
        { id: 'a3', mediaType: 'audio/mpeg' },
      ],
    },
  ]

  const attachments = await resolveAttachments(
    lines,
    (attachment) => (attachment.id === 'a1' ? png : null),
    run,
  )

  expect(toModelMessages(lines, { attachments })).toEqual([
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'tc1',
          toolName: 'board_view',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: content },
              {
                type: 'file',
                data: { type: 'data', data: png },
                mediaType: 'image/png',
                filename: 'shot.png',
              },
              {
                type: 'file',
                data: { type: 'url', url: new URL('https://files.example/a2') },
                mediaType: 'video/mp4',
              },
            ],
          },
        },
      ],
    },
  ])
})

test('tells the resolver which run the files are read for', async () => {
  const seen: Array<string | undefined> = []

  await resolveAttachments(
    [{ role: 'user', content: 'look', attachments: [{ id: 'a1', mediaType: 'image/png' }] }],
    (attachment, caller) => {
      seen.push(`${caller.attributes.tenant}/${attachment.id}`)

      return null
    },
    run,
  )

  expect(seen).toEqual(['acme/a1'])
})

const thinkingArgs = (messages: Message[]): LlmCompleteArgs => ({
  run,
  agent: { name: 'helper', version: '1' },
  turn: 1,
  input: null,
  instructions: 'Fix it.',
  messages,
  tools: [],
  toolSpecs: [{ name: 'read', description: 'Read', inputJsonSchema: { type: 'object' } }],
})

describe("the model's own thinking", () => {
  const signed = { anthropic: { signature: 'sig_1' } }

  const thinker = () =>
    new MockLanguageModelV3({
      doGenerate: async () => ({
        finishReason: finishReason('tool-calls'),
        usage: modelUsage(10, 5),
        content: [
          { type: 'reasoning', text: 'The total is off by one.', providerMetadata: signed },
          { type: 'tool-call', toolCallId: 'c1', toolName: 'read', input: '{}' },
        ],
        warnings: [],
      }),
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start' as const, warnings: [] },
            { type: 'reasoning-start' as const, id: 'r' },
            { type: 'reasoning-delta' as const, id: 'r', delta: 'The total is ' },
            { type: 'reasoning-delta' as const, id: 'r', delta: 'off by one.' },
            { type: 'reasoning-end' as const, id: 'r', providerMetadata: signed },
            { type: 'tool-call' as const, toolCallId: 'c1', toolName: 'read', input: '{}' },
            {
              type: 'finish' as const,
              finishReason: finishReason('tool-calls'),
              usage: modelUsage(10, 5),
            },
          ],
        }),
      }),
    })

  const ask = { role: 'user' as const, content: 'Fix the total.' }

  for (const stream of [true, false]) {
    test(`is kept with the reply and sent back on the next call (stream: ${stream})`, async () => {
      const model = thinker()
      const llm = vercelLlm({ model, stream })
      const first = await llm.complete({ ...thinkingArgs([ask]), onTextDelta: () => {} })

      expect(first.message.reasoning).toEqual([
        { text: 'The total is off by one.', metadata: signed },
      ])

      await llm.complete(
        thinkingArgs([
          ask,
          first.message,
          { role: 'tool', content: '"ok"', toolCallId: 'c1', name: 'read' },
        ]),
      )

      const sent = model.doGenerateCalls.at(-1)?.prompt.find((line) => line.role === 'assistant')

      expect(sent?.content).toMatchObject([
        { type: 'reasoning', text: 'The total is off by one.', providerOptions: signed },
        { type: 'tool-call', toolCallId: 'c1' },
      ])
    })
  }

  test('is heard as it streams, and can be turned off', async () => {
    const model = thinker()
    const heard: string[] = []

    await vercelLlm({ model }).complete({
      ...thinkingArgs([ask]),
      thinking: 'off',
      onThinkingDelta: (delta) => void heard.push(delta),
    })

    expect(heard).toEqual(['The total is ', 'off by one.'])
    expect(model.doStreamCalls[0]?.reasoning).toBe('none')

    await vercelLlm({ model, stream: false }).complete(thinkingArgs([ask]))
    expect(model.doGenerateCalls.at(-1)?.reasoning).not.toBe('none')
  })

  test('is left off a reply that had none', () => {
    expect(toModelMessages([{ role: 'assistant', content: 'Done.' }])).toEqual([
      { role: 'assistant', content: 'Done.' },
    ])

    expect(toLoomsReasoning([{ type: 'reasoning', text: '' }])).toEqual([])
  })
})

describe('vercelLlm', () => {
  test('maps generateText text and tool calls', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        finishReason: finishReason('tool-calls'),
        usage: modelUsage(1, 1),
        content: [
          { type: 'text', text: '' },
          {
            type: 'tool-call',
            toolCallId: 'tc1',
            toolName: 'greet',
            input: JSON.stringify({ name: 'Ada' }),
          },
        ],
        warnings: [],
      }),
    })

    const adapter = vercelLlm({ model, stream: false })

    const result = await adapter.complete({
      run,
      agent: { name: 'helper', version: '1' },
      turn: 1,
      input: null,
      instructions: 'help',
      messages: [{ role: 'user', content: 'greet Ada' }],
      tools: [],
      toolSpecs: [
        {
          name: 'greet',
          description: 'Return a greeting',
          inputJsonSchema: {
            type: 'object',
            properties: { name: { type: 'string' } },
          },
        },
      ],
    })

    expect(result.toolCalls).toEqual([{ id: 'tc1', name: 'greet', arguments: { name: 'Ada' } }])
    expect(result.message.role).toBe('assistant')
  })

  test('forwards stream text deltas', async () => {
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'hel' },
            { type: 'text-delta', id: 't', delta: 'lo' },
            { type: 'text-end', id: 't' },
            {
              type: 'finish',
              finishReason: finishReason('stop'),
              usage: modelUsage(1, 2),
              totalUsage: modelUsage(1, 2),
            },
          ],
        }),
      }),
    })

    const adapter = vercelLlm({ model, stream: true })
    const deltas: string[] = []

    const result = await adapter.complete({
      run,
      agent: { name: 'helper', version: '1' },
      turn: 1,
      input: null,
      instructions: 'help',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onTextDelta: (delta) => {
        deltas.push(delta)
      },
    })

    expect(deltas).toEqual(['hel', 'lo'])
    expect(result.message.content).toBe('hello')
    expect(result.toolCalls).toEqual([])
  })

  test('mock model is accepted by generateText', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        finishReason: finishReason('stop'),
        usage: modelUsage(1, 1),
        content: [{ type: 'text', text: 'ok' }],
        warnings: [],
      }),
    })

    const { text } = await generateText({ model, prompt: 'hi' })
    expect(text).toBe('ok')
  })
})

interface ScriptedCall {
  readonly id: string
  /** Default `write`, the one tool the model is given. */
  readonly tool?: string
  /** The call's input as the provider sent it, which is not whole JSON when it was cut off. */
  readonly input: string
}

/** A model that gives one reply, streamed or not, and ends it for `end`. */
function ending(reply: {
  readonly text?: string
  readonly calls?: readonly ScriptedCall[]
  readonly end: 'stop' | 'tool-calls' | 'length'
}) {
  const toolCalls = (reply.calls ?? []).map((call) => ({
    type: 'tool-call' as const,
    toolCallId: call.id,
    toolName: call.tool ?? 'write',
    input: call.input,
  }))

  return new MockLanguageModelV3({
    doGenerate: async () => ({
      finishReason: finishReason(reply.end),
      usage: modelUsage(1, 1),
      content: [
        ...(reply.text === undefined ? [] : [{ type: 'text' as const, text: reply.text }]),
        ...toolCalls,
      ],
      warnings: [],
    }),
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          ...(reply.text === undefined
            ? []
            : [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: reply.text },
                { type: 'text-end' as const, id: 't' },
              ]),
          ...toolCalls,
          {
            type: 'finish' as const,
            finishReason: finishReason(reply.end),
            usage: modelUsage(1, 1),
          },
        ],
      }),
    }),
  })
}

describe.each([
  ['streamed', true],
  ['not streamed', false],
] as const)('why a reply ended, %s', (_name, stream) => {
  const complete = (model: MockLanguageModelV3) =>
    vercelLlm({ model, stream }).complete({
      run,
      agent: { name: 'helper', version: '1' },
      turn: 1,
      input: null,
      instructions: 'help',
      messages: [{ role: 'user', content: 'write it' }],
      tools: [],
      toolSpecs: [
        { name: 'write', description: 'Write a file', inputJsonSchema: { type: 'object' } },
      ],
      onTextDelta: () => undefined,
    })

  test('is reported for a finished reply', async () => {
    expect(await complete(ending({ text: 'done', end: 'stop' }))).toMatchObject({
      message: { content: 'done' },
      finishReason: 'stop',
    })
  })

  test('is the output limit for a reply cut off before any text', async () => {
    const model = ending({ end: 'length' })

    expect(await complete(model)).toMatchObject({
      message: { content: '' },
      toolCalls: [],
      finishReason: 'length',
    })

    expect(model.doStreamCalls.length + model.doGenerateCalls.length).toBe(1)
  })

  test('is the output limit for a reply cut off in its text', async () => {
    expect(await complete(ending({ text: 'hal', end: 'length' }))).toMatchObject({
      message: { content: 'hal' },
      toolCalls: [],
      finishReason: 'length',
    })
  })

  test('keeps the tool calls finished before the cut and drops the one it cut', async () => {
    const result = await complete(
      ending({
        calls: [
          { id: 'whole', input: '{"path":"a.ts"}' },
          { id: 'half', input: '{"path":"b.ts","content":"expo' },
        ],
        end: 'length',
      }),
    )

    const kept = [{ id: 'whole', name: 'write', arguments: { path: 'a.ts' } }]

    expect(result.finishReason).toBe('length')
    expect(result.toolCalls).toEqual(kept)
    expect(result.message.toolCalls).toEqual(kept)
  })

  test('keeps a whole call to an unknown tool, which the agent answers with an error', async () => {
    const result = await complete(
      ending({ calls: [{ id: 'odd', tool: 'nope', input: '{"a":1}' }], end: 'length' }),
    )

    expect(result.toolCalls).toEqual([{ id: 'odd', name: 'nope', arguments: { a: 1 } }])
  })

  test('leaves a malformed call of a reply that was not cut off to fail as a tool call', async () => {
    const result = await complete(
      ending({ calls: [{ id: 'bad', input: '{"path":' }], end: 'tool-calls' }),
    )

    expect(result.toolCalls?.map((call) => call.id)).toEqual(['bad'])
  })
})

type ProviderUsage = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>['usage']

/** A model that answers `hello` and reports `usage`, and `modelId` when the provider names one. */
function reporting(usage: ProviderUsage, modelId?: string) {
  return new MockLanguageModelV3({
    modelId: 'asked-for',
    doGenerate: async () => ({
      finishReason: finishReason('stop'),
      usage,
      content: [{ type: 'text', text: 'hello' }],
      response: { modelId },
      warnings: [],
    }),
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          { type: 'response-metadata' as const, modelId },
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'hello' },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: finishReason('stop'), usage },
        ],
      }),
    }),
  })
}

describe.each([
  ['streamed', true],
  ['not streamed', false],
] as const)('settings and usage, %s', (_name, stream) => {
  const complete = (model: MockLanguageModelV3, args?: Partial<LlmCompleteArgs>) =>
    vercelLlm({ model, stream }).complete({
      run,
      agent: { name: 'helper', version: '1' },
      turn: 1,
      input: null,
      instructions: 'help',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      onTextDelta: () => undefined,
      ...args,
    })

  /** The one call the model got, by the path under test. */
  const callTo = (model: MockLanguageModelV3) => {
    expect(model.doStreamCalls).toHaveLength(stream ? 1 : 0)
    expect(model.doGenerateCalls).toHaveLength(stream ? 0 : 1)

    return stream ? model.doStreamCalls[0] : model.doGenerateCalls[0]
  }

  const settings = { temperature: 0.2, maxTokens: 512 }

  const toolSpecs = [
    { name: 'write', description: 'Write a file', inputJsonSchema: { type: 'object' } },
  ]

  test.each([
    ['without tools', undefined],
    ['with tools', toolSpecs],
  ])('sends the agent settings to the model %s', async (_tools, specs) => {
    const model = reporting(modelUsage(1, 1))
    await complete(model, { settings, toolSpecs: specs })

    expect(callTo(model)).toMatchObject({ temperature: 0.2, maxOutputTokens: 512 })
  })

  test('leaves the settings an agent does not have to the provider', async () => {
    const model = reporting(modelUsage(1, 1))
    await complete(model)

    expect(callTo(model)?.temperature).toBeUndefined()
    expect(callTo(model)?.maxOutputTokens).toBeUndefined()
  })

  test('reports the tokens, cache, reasoning and model of the call', async () => {
    const model = reporting(
      {
        inputTokens: { total: 1200, noCache: 150, cacheRead: 1000, cacheWrite: 50 },
        outputTokens: { total: 90, text: 30, reasoning: 60 },
      },
      'served-by',
    )

    expect((await complete(model)).usage).toStrictEqual({
      input: 1200,
      output: 90,
      cacheRead: 1000,
      cacheWrite: 50,
      reasoning: 60,
      model: 'served-by',
    })
  })

  test('leaves out the parts the provider does not report', async () => {
    expect((await complete(reporting(modelUsage(40, 7)))).usage).toStrictEqual({
      input: 40,
      output: 7,
      model: 'asked-for',
    })
  })

  test('reports no usage when the provider reports no tokens', async () => {
    const model = reporting({
      inputTokens: {
        total: undefined,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    })

    const result = await complete(model)

    expect(result.message.content).toBe('hello')
    expect(result.usage).toBeUndefined()
  })
})
