import { describe, expect, test } from 'bun:test'

import { Effect, Predicate, Schema } from 'effect'

import { agent, asEffectsTool, callLlmEffect, defineAgent } from '@looms/agent'
import {
  defineEffect,
  defineModule,
  defineRuntimeModule,
  defineThread,
  failEffect,
  invoke,
  makeMemoryEventStore,
  onAdmit,
  onEffect,
  wait,
  type EventStore,
  type JsonValue,
} from '@looms/core'
import { defineWorkflow, workflow } from '@looms/workflow'

import { createLooms } from './looms'

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (!(await predicate()) && Date.now() < deadline) {
    await Bun.sleep(10)
  }
}

describe('createLooms runtime', () => {
  test('runs a deterministic echo agent to completion', async () => {
    const echo = defineAgent({
      name: 'echo',
      instructions: 'echo',
      runTurn: ({ input }) => ({
        message: { role: 'assistant', content: JSON.stringify(input) },
        done: true,
        output: input,
      }),
    })

    const looms = createLooms({ modules: [agent({ definitions: [echo] })] })
    const result = await looms.start(echo, { text: 'hi' })
    expect(result.state.status).toBe('completed')

    const root = result.state.rootThreadId
      ? result.state.threads[result.state.rootThreadId]
      : undefined

    expect(root?.status).toBe('completed')
    expect(root?.output).toEqual({ text: 'hi' })
  })

  test('keeps runs pinned when definition versions share a name', async () => {
    const v1 = defineWorkflow({
      name: 'versioned',
      version: 'v1',
      nodes: [{ id: 'result', run: () => 'from-v1' }],
    })

    const v2 = defineWorkflow({
      name: 'versioned',
      version: 'v2',
      nodes: [{ id: 'result', run: () => 'from-v2' }],
    })

    const agentV1 = defineAgent({
      name: 'versioned-agent',
      version: 'v1',
      instructions: 'v1',
      runTurn: () => ({
        message: { role: 'assistant', content: 'agent-v1' },
        done: true,
        output: 'agent-v1',
      }),
    })

    const agentV2 = defineAgent({
      name: 'versioned-agent',
      version: 'v2',
      instructions: 'v2',
      runTurn: () => ({
        message: { role: 'assistant', content: 'agent-v2' },
        done: true,
        output: 'agent-v2',
      }),
    })

    const looms = createLooms({
      modules: [workflow({ definitions: [v1, v2] }), agent({ definitions: [agentV1, agentV2] })],
    })

    const v1Result = await looms.start(v1, {})
    const v2Result = await looms.start(v2, {})
    const agentV1Result = await looms.start(agentV1, {})
    const agentV2Result = await looms.start(agentV2, {})

    const v1Root = v1Result.state.rootThreadId
      ? v1Result.state.threads[v1Result.state.rootThreadId]
      : undefined

    const v2Root = v2Result.state.rootThreadId
      ? v2Result.state.threads[v2Result.state.rootThreadId]
      : undefined

    const agentV1Root = agentV1Result.state.rootThreadId
      ? agentV1Result.state.threads[agentV1Result.state.rootThreadId]
      : undefined

    const agentV2Root = agentV2Result.state.rootThreadId
      ? agentV2Result.state.threads[agentV2Result.state.rootThreadId]
      : undefined

    expect(v1Root?.definitionVersion).toBe('v1')
    expect(v1Root?.output).toEqual({ result: 'from-v1' })
    expect(v2Root?.definitionVersion).toBe('v2')
    expect(v2Root?.output).toEqual({ result: 'from-v2' })
    expect(agentV1Root?.output).toBe('agent-v1')
    expect(agentV2Root?.output).toBe('agent-v2')

    const events = await looms.getEvents(v1Result.runId)
    const started = events.find((event) => event.type === 'runtime.run.started')
    expect(started?.payload).toMatchObject({ definitionVersion: 'v1' })
    await looms.stop()
  })

  test('resumes a parked v1 run with v1 semantics after a v2 deployment', async () => {
    const v1 = defineWorkflow({
      name: 'deployed-version',
      version: 'v1',
      nodes: [
        {
          id: 'park',
          run: (ctx) =>
            ctx.effects([wait({ waitId: 'deploy-resume', on: { type: 'deploy.resume' } })]),
        },
        { id: 'result', deps: ['park'], run: () => 'from-v1' },
      ],
    })

    const v2 = defineWorkflow({
      name: 'deployed-version',
      version: 'v2',
      nodes: [{ id: 'result', run: () => 'from-v2' }],
    })

    const store = await Effect.runPromise(makeMemoryEventStore)

    const beforeDeploy = createLooms({
      store,
      modules: [workflow({ definitions: [v1] })],
    })

    const parked = await beforeDeploy.start(v1, {})
    expect(parked.state.status).toBe('running')
    await beforeDeploy.stop()

    const afterDeploy = createLooms({
      store,
      modules: [workflow({ definitions: [v1, v2] })],
    })

    const resumed = await afterDeploy.signal(parked.runId, [
      { type: 'deploy.resume', payload: {}, threadId: parked.threadId },
    ])

    const root = resumed.rootThreadId ? resumed.threads[resumed.rootThreadId] : undefined

    expect(resumed.status).toBe('completed')
    expect(root?.definitionVersion).toBe('v1')
    expect(root?.output).toEqual({ park: {}, result: 'from-v1' })
    await afterDeploy.stop()
  })

  test('rejects unknown definitions before writing run events', async () => {
    const checkout = defineWorkflow({
      name: 'checkout',
      nodes: [{ id: 'done', run: () => ({}) }],
    })

    const looms = createLooms({ modules: [workflow()] })
    expect(looms.start(checkout, {})).rejects.toThrow(/Unknown definition workflow:checkout/)

    const store = await looms.store
    expect(await Effect.runPromise(store.listRuns)).toEqual([])
    await looms.stop()
  })

  test('withdraws sibling waits when an invoke fails', async () => {
    const boom = defineWorkflow({
      name: 'boom',
      nodes: [
        {
          id: 'charge',
          run: (ctx) =>
            ctx.effects([
              invoke('no.such.effect', {}),
              wait({ waitId: 'w_auth', on: { type: 'payments.charge.authorized' } }),
              wait({ waitId: 'w_decl', on: { type: 'payments.charge.declined' } }),
            ]),
        },
      ],
    })

    const looms = createLooms({ modules: [workflow({ definitions: [boom] })] })
    const { runId, state } = await looms.start(boom, {})
    expect(state.status).toBe('failed')
    const root = state.rootThreadId ? state.threads[state.rootThreadId] : undefined
    expect(root?.status).toBe('failed')
    expect(Object.keys(state.waits)).toEqual([])
    const events = await looms.getEvents(runId)
    expect(events.some((event) => event.type === 'runtime.wait.registered')).toBe(false)

    expect(
      events.some(
        (event) =>
          event.type === 'runtime.effect.failed' &&
          Predicate.isObject(event.payload) &&
          Predicate.isString(event.payload.error) &&
          event.payload.error.startsWith('withdrawn:'),
      ),
    ).toBe(true)
  })

  test('applies definition defaults when spawning a child with empty input', async () => {
    const DefaultN = {
      '~standard': {
        version: 1 as const,
        vendor: 'looms-test',
        validate(value: JsonValue) {
          const obj = Predicate.isObject(value) ? value : {}
          const n = obj.n

          if (n !== undefined && !Predicate.isNumber(n)) {
            return { issues: [{ message: 'expected number' }] }
          }

          return { value: { n: Predicate.isNumber(n) ? n : 7 } }
        },
      },
    }

    const child = defineWorkflow({
      name: 'defaults',
      input: DefaultN,
      nodes: [{ id: 'out', run: (ctx) => ctx.input }],
    })

    const parent = defineWorkflow({
      name: 'spawner',
      nodes: [
        {
          id: 'spawn',
          run: (ctx) => ctx.spawn(child, {}),
        },
      ],
    })

    const looms = createLooms({ modules: [workflow({ definitions: [child, parent] })] })
    const { runId, state } = await looms.start(parent, {})
    expect(state.status).toBe('completed')

    const childThread = Object.values(state.threads).find(
      (thread) => thread.definitionName === 'defaults',
    )

    expect(childThread?.input).toEqual({ n: 7 })
    const events = await looms.getEvents(runId)

    const started = events.find(
      (event) =>
        event.type === 'runtime.thread.started' &&
        Predicate.isObject(event.payload) &&
        event.payload.definitionName === 'defaults',
    )

    expect(started && Predicate.isObject(started.payload) ? started.payload.input : null).toEqual({
      n: 7,
    })
  })

  test('invalid spawn input fails the child and unblocks the parent', async () => {
    const RequiredN = Schema.Struct({ n: Schema.Finite })

    const child = defineWorkflow({
      name: 'needs_n',
      input: RequiredN,
      nodes: [{ id: 'out', run: (ctx) => ctx.input }],
    })

    const parent = defineWorkflow({
      name: 'bad_spawner',
      nodes: [
        {
          id: 'spawn',
          run: (ctx) => ctx.spawn(child, { n: 'nope' }),
        },
      ],
    })

    const looms = createLooms({ modules: [workflow({ definitions: [child, parent] })] })
    const { state } = await looms.start(parent, {})
    expect(state.status).toBe('failed')

    const childThread = Object.values(state.threads).find(
      (thread) => thread.definitionName === 'needs_n',
    )

    expect(childThread?.status).toBe('failed')
    expect(childThread?.error).toBeTruthy()
    const parentThread = state.rootThreadId ? state.threads[state.rootThreadId] : undefined
    expect(parentThread?.status).toBe('failed')
  })

  test('invalid thread-tool args return a tool error without spawning', async () => {
    const RequiredN = Schema.Struct({ n: Schema.Finite })

    const child = defineWorkflow({
      name: 'needs_n',
      input: RequiredN,
      nodes: [{ id: 'out', run: (ctx) => ctx.input }],
    })

    const caller = defineAgent({
      name: 'caller',
      instructions: 'call',
      tools: [child],
      runTurn: ({ turn }) => {
        if (turn === 1) {
          return {
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 't1', name: 'needs_n', arguments: { n: 'nope' } }],
            },
            toolCalls: [{ id: 't1', name: 'needs_n', arguments: { n: 'nope' } }],
          }
        }

        return {
          message: { role: 'assistant', content: 'handled' },
          done: true,
          output: { ok: true },
        }
      },
    })

    const looms = createLooms({
      modules: [agent({ definitions: [caller] }), workflow({ definitions: [child] })],
    })

    const { runId, state } = await looms.start(caller, 'go')
    expect(state.status).toBe('completed')

    expect(Object.values(state.threads).some((thread) => thread.definitionName === 'needs_n')).toBe(
      false,
    )

    const events = await looms.getEvents(runId)
    const toolResult = events.find((event) => event.type === 'agent.tool.result')
    expect(toolResult).toBeDefined()

    expect(
      toolResult && Predicate.isObject(toolResult.payload) ? toolResult.payload.error : null,
    ).toBeTruthy()
  })

  test('effects-tool handler failure does not park the agent', async () => {
    const failing = defineRuntimeModule({
      namespace: 'boom',
      protocolVersion: '1.0.0',
      effects: {
        explode: defineEffect({
          type: 'boom.explode',
          placement: 'local',
          execute: () => Effect.fail(new Error('boom handler down')),
        }),
      },
    })

    const asker = defineAgent({
      name: 'asker',
      instructions: 'ask',
      tools: [
        asEffectsTool({
          name: 'explode',
          description: 'explode',
          effects: () => [
            invoke('boom.explode', {}),
            wait({ waitId: 'w_boom', on: { type: 'boom.done' } }),
          ],
          waitOn: { type: 'boom.done' },
        }),
      ],
      runTurn: ({ turn }) => {
        if (turn === 1) {
          return {
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 't1', name: 'explode', arguments: {} }],
            },
            toolCalls: [{ id: 't1', name: 'explode', arguments: {} }],
          }
        }

        return {
          message: { role: 'assistant', content: 'recovered' },
          done: true,
          output: { text: 'recovered' },
        }
      },
    })

    const looms = createLooms({
      modules: [agent({ definitions: [asker] }), workflow(), failing],
    })

    const { runId, state } = await looms.start(asker, 'go')
    const events = await looms.getEvents(runId)
    const types = events.map((event) => event.type)
    expect(state.status).toBe('completed')
    expect(Object.keys(state.waits)).toEqual([])
    expect(types.some((type) => type === 'runtime.wait.registered')).toBe(false)
    expect(types).toContain('agent.tool.result')
    const toolResult = events.find((event) => event.type === 'agent.tool.result')

    expect(
      toolResult &&
        Predicate.isObject(toolResult.payload) &&
        Predicate.isString(toolResult.payload.error)
        ? toolResult.payload.error
        : '',
    ).toContain('boom handler down')
  })

  test('streams text deltas in order before the assistant message', async () => {
    const llm = {
      async complete(args: { onTextDelta?: (delta: string) => void | Promise<void> }) {
        await args.onTextDelta?.('hel')
        await args.onTextDelta?.('lo')
        return {
          message: { role: 'assistant', content: 'hello' },
          done: true,
          output: { text: 'hello' },
        }
      },
    }

    const bot = defineAgent({
      name: 'streamer',
      instructions: 'stream',
    })

    const looms = createLooms({
      modules: [agent({ definitions: [bot], llm })],
    })

    const { runId } = await looms.start(bot, 'hi')
    const events = await looms.getEvents(runId)
    const deltas = events.filter((event) => event.type === 'agent.turn.text_delta')

    expect(
      deltas.map((event) => (Predicate.isObject(event.payload) ? event.payload.delta : '')),
    ).toEqual(['hel', 'lo'])

    const firstDelta = events.findIndex((event) => event.type === 'agent.turn.text_delta')
    const message = events.findIndex((event) => event.type === 'agent.message')
    expect(firstDelta).toBeGreaterThan(-1)
    expect(message).toBeGreaterThan(firstDelta)
    expect(deltas.every((event) => event.ephemeral === true)).toBe(true)
  })

  test('streams what the model thinks as live events of its own', async () => {
    const llm = {
      async complete(args: { onThinkingDelta?: (delta: string) => void | Promise<void> }) {
        await args.onThinkingDelta?.('The user ')
        await args.onThinkingDelta?.('')
        await args.onThinkingDelta?.('said hi')

        return {
          message: { role: 'assistant', content: 'hello' },
          done: true,
          output: { text: 'hello' },
        }
      },
    }

    const bot = defineAgent({ name: 'thinker', instructions: 'think' })
    const looms = createLooms({ modules: [agent({ definitions: [bot], llm })] })
    const { runId } = await looms.start(bot, 'hi')

    const thoughts = (await looms.getEvents(runId)).filter(
      (event) => event.type === 'agent.turn.thinking_delta',
    )

    expect(thoughts.map((event) => event.payload)).toEqual([
      { turn: 1, delta: 'The user ' },
      { turn: 1, delta: 'said hi' },
    ])

    expect(thoughts.every((event) => event.ephemeral === true)).toBe(true)
  })

  test('coalesces live text deltas instead of appending one token at a time', async () => {
    const tokens = Array.from({ length: 50 }, (_, i) => `t${i}`)

    const llm = {
      async complete(args: { onTextDelta?: (delta: string) => void | Promise<void> }) {
        for (const delta of tokens) {
          await args.onTextDelta?.(delta)
        }

        return {
          message: { role: 'assistant', content: tokens.join('') },
          done: true,
          output: { text: tokens.join('') },
        }
      },
    }

    const inner = await Effect.runPromise(makeMemoryEventStore)
    let appendCalls = 0

    const delayed: EventStore = {
      append: (runId, events, options) =>
        Effect.gen(function* () {
          appendCalls += 1
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
          return yield* inner.append(runId, events, options)
        }),
      read: inner.read,
      tail: inner.tail,
      subscribe: inner.subscribe,
      listRuns: inner.listRuns,
    }

    const bot = defineAgent({
      name: 'coalesced-streamer',
      instructions: 'stream',
    })

    const looms = createLooms({
      modules: [agent({ definitions: [bot], llm })],
      store: delayed,
    })

    const started = Date.now()
    const { runId } = await looms.start(bot, 'hi')
    const elapsed = Date.now() - started
    const events = await looms.getEvents(runId)
    const deltas = events.filter((event) => event.type === 'agent.turn.text_delta')
    const message = events.findIndex((event) => event.type === 'agent.message')
    const lastDelta = events.findLastIndex((event) => event.type === 'agent.turn.text_delta')

    expect(
      deltas.map((event) => (Predicate.isObject(event.payload) ? event.payload.delta : '')),
    ).toEqual(tokens)

    expect(lastDelta).toBeGreaterThan(-1)
    expect(message).toBeGreaterThan(lastDelta)
    expect(elapsed).toBeLessThan(50 * 20)
    expect(appendCalls).toBeLessThan(20)
  })

  test('middleware intercepts effects across modules', async () => {
    const intercepted: string[] = []

    const auditModule = defineRuntimeModule({
      namespace: 'audit',
      protocolVersion: '1.0.0',
      middleware: [
        (effect, ctx, next) => {
          intercepted.push(effect.type)
          return next(effect, ctx)
        },
      ],
    })

    const bot = defineAgent({
      name: 'echo',
      instructions: 'echo',
      runTurn: () => ({
        message: { role: 'assistant', content: 'done' },
        done: true,
      }),
    })

    const looms = createLooms({
      modules: [agent({ definitions: [bot] }), auditModule],
    })

    const { runId } = await looms.start(bot, 'test')
    expect(intercepted).toContain('agent.callLLM')
    const events = await looms.getEvents(runId)
    expect(events.some((e) => e.type === 'agent.message')).toBe(true)
  })

  test('middleware failEffect becomes a non-retryable effect failure', async () => {
    const bot = defineAgent({
      name: 'gated',
      instructions: 'echo',
      runTurn: () => ({
        message: { role: 'assistant', content: 'should not run' },
        done: true,
      }),
    })

    const looms = createLooms({
      modules: [
        agent({ definitions: [bot] }),
        defineRuntimeModule({
          namespace: 'billing',
          protocolVersion: '1.0.0',
          middleware: [
            onEffect(callLlmEffect, (_input, _ctx, _next) =>
              failEffect({ error: 'credits exhausted', nonRetryable: true }),
            ),
          ],
        }),
      ],
    })

    const { runId } = await looms.start(bot, 'hi', { attributes: { orgId: 'org_1' } })

    await waitFor(async () => {
      const events = await looms.getEvents(runId)
      return events.some((e) => e.type === 'runtime.run.completed')
    })

    const events = await looms.getEvents(runId)
    const failed = events.find((e) => e.type === 'runtime.effect.failed')

    expect(failed?.payload).toMatchObject({
      error: 'credits exhausted',
      nonRetryable: true,
    })

    expect(events.some((e) => e.type === 'agent.message')).toBe(false)

    expect(
      events.some(
        (e) =>
          e.type === 'runtime.thread.failed' &&
          Predicate.isObject(e.payload) &&
          e.payload.error === 'credits exhausted',
      ),
    ).toBe(true)
  })

  test('onEffect only wraps the matched effect type', async () => {
    const seen: string[] = []

    const other = defineEffect({
      type: 'audit.other',
      placement: 'local',
      execute: () => Effect.succeed([{ type: 'audit.noted', payload: { ok: true } }]),
    })

    const bot = defineAgent({
      name: 'echo',
      instructions: 'echo',
      runTurn: () => ({
        message: { role: 'assistant', content: 'done' },
        done: true,
      }),
    })

    const looms = createLooms({
      modules: [
        agent({ definitions: [bot] }),
        defineRuntimeModule({
          namespace: 'audit',
          protocolVersion: '1.0.0',
          effects: { other },
          middleware: [
            onEffect(other, (_input, _ctx, next) => {
              seen.push('other')
              return next()
            }),
            onEffect(callLlmEffect, (input, _ctx, next) => {
              seen.push(`llm:${String(input.turn)}`)
              return next()
            }),
          ],
        }),
      ],
    })

    const { runId } = await looms.start(bot, 'hi')

    await waitFor(async () => {
      const events = await looms.getEvents(runId)
      return events.some((e) => e.type === 'runtime.run.completed')
    })

    expect(seen).toEqual(['llm:1'])
  })

  test('admission failEffect rejects a local attempt under the retry policy', async () => {
    const bot = defineAgent({
      name: 'admitted',
      instructions: 'echo',
      runTurn: () => ({
        message: { role: 'assistant', content: 'should not run' },
        done: true,
      }),
    })

    const looms = createLooms({
      modules: [
        agent({ definitions: [bot] }),
        defineRuntimeModule({
          namespace: 'billing',
          protocolVersion: '1.0.0',
          admission: [
            onAdmit(callLlmEffect, (_input, _ctx) =>
              failEffect({ error: 'credits exhausted', nonRetryable: true }),
            ),
          ],
        }),
      ],
    })

    const { runId } = await looms.start(bot, 'hi', { attributes: { orgId: 'org_1' } })

    await waitFor(async () => {
      const events = await looms.getEvents(runId)
      return events.some((e) => e.type === 'runtime.run.completed')
    })

    const events = await looms.getEvents(runId)
    const failed = events.find((e) => e.type === 'runtime.effect.failed')

    expect(failed?.payload).toMatchObject({
      error: 'credits exhausted',
      nonRetryable: true,
    })

    expect(events.some((e) => e.type === 'agent.message')).toBe(false)
  })

  test('admission and middleware hooks receive the decoded input', async () => {
    const seen: JsonValue[] = []

    const charge = defineEffect({
      type: 'billing.charge',
      placement: 'local',
      input: Schema.Struct({
        amount: Schema.Finite,
        currency: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed('USD'))),
      }),
      execute: (input) => {
        seen.push({ hook: 'execute', ...input })
        return []
      },
    })

    const looms = createLooms({
      modules: [
        defineModule({ namespace: 'billing', protocolVersion: '1.0.0' }, () => ({
          effects: { charge },
          admission: [
            onAdmit(charge, (input) =>
              Effect.sync(() => {
                seen.push({ hook: 'admit', ...input })
              }),
            ),
          ],
          middleware: [
            onEffect(charge, (input, _ctx, next) => {
              seen.push({ hook: 'middleware', ...input })
              return next()
            }),
          ],
          threads: {
            billing: defineThread({
              kind: 'billing',
              initialState: () => ({}),
              step: (state) => state,
              effects: () => [invoke('billing.charge', { amount: 5 }, 'charge')],
            }),
          },
          definitions: [{ kind: 'billing', name: 'billing', version: 'v1' }],
        })),
      ],
    })

    const { runId } = await looms.start({ kind: 'billing', name: 'billing', version: 'v1' }, null)

    await waitFor(async () => {
      const events = await looms.getEvents(runId)
      return events.some((e) => e.type === 'runtime.effect.completed')
    })

    expect(seen).toEqual([
      { hook: 'admit', amount: 5, currency: 'USD' },
      { hook: 'middleware', amount: 5, currency: 'USD' },
      { hook: 'execute', amount: 5, currency: 'USD' },
    ])

    await looms.stop()
  })

  test('admission fails the attempt when the input does not decode', async () => {
    const admitted: JsonValue[] = []

    const charge = defineEffect({
      type: 'billing.charge',
      placement: 'local',
      input: Schema.Struct({ amount: Schema.Finite }),
      retry: { maxAttempts: 1 },
      execute: () => [],
    })

    const looms = createLooms({
      modules: [
        defineModule({ namespace: 'billing', protocolVersion: '1.0.0' }, () => ({
          effects: { charge },
          admission: [
            onAdmit(charge, (input) =>
              Effect.sync(() => {
                admitted.push(input)
              }),
            ),
          ],
          threads: {
            billing: defineThread({
              kind: 'billing',
              initialState: () => ({}),
              step: (state) => state,
              effects: () => [invoke('billing.charge', { amount: 'five' }, 'charge')],
            }),
          },
          definitions: [{ kind: 'billing', name: 'billing', version: 'v1' }],
        })),
      ],
    })

    const { runId } = await looms.start({ kind: 'billing', name: 'billing', version: 'v1' }, null)

    await waitFor(async () => {
      const events = await looms.getEvents(runId)
      return events.some((e) => e.type === 'runtime.effect.failed')
    })

    const events = await looms.getEvents(runId)
    const failed = events.find((e) => e.type === 'runtime.effect.failed')

    expect(admitted).toEqual([])
    expect(JSON.stringify(failed?.payload)).toContain('amount')

    await looms.stop()
  })

  test('admission rejects a worker dispatch before it is queued', async () => {
    const dispatched: string[] = []

    const work = defineEffect({
      type: 'gate.work',
      placement: 'worker',
      retry: { maxAttempts: 1, scheduleToStartTimeoutMs: 60_000, startToCloseTimeoutMs: 60_000 },
    })

    const looms = createLooms({
      modules: [
        defineRuntimeModule({
          namespace: 'gate',
          protocolVersion: '1.0.0',
          effects: { work },
          admission: [
            onAdmit(work, (_input, _ctx) => failEffect({ error: 'flag off', nonRetryable: true })),
          ],
          threads: {
            gate: defineThread({
              kind: 'gate',
              initialState: () => ({ done: false }),
              step: (state) => state,
              effects: () => [invoke(work, {}, 'work')],
            }),
          },
          definitions: [{ kind: 'gate', name: 'gate', version: 'v1' }],
        }),
      ],
      worker: {
        handles: ['gate.work'],
        dispatch: (task) => {
          dispatched.push(task.type)
        },
      },
    })

    const { runId } = await looms.start({ kind: 'gate', name: 'gate', version: 'v1' }, null)

    await waitFor(async () => {
      const events = await looms.getEvents(runId)
      return events.some((e) => e.type === 'runtime.effect.failed')
    })

    const events = await looms.getEvents(runId)

    expect(dispatched).toEqual([])
    expect(events.some((e) => e.type === 'runtime.effect.queued')).toBe(false)

    expect(events.find((e) => e.type === 'runtime.effect.failed')?.payload).toMatchObject({
      error: 'flag off',
      nonRetryable: true,
    })

    await looms.stop()
  })

  test('retries transient effect failures according to retry policy', async () => {
    let attempts = 0

    const flakyEffect = defineEffect({
      type: 'test.flaky',
      placement: 'local',
      retry: { maxAttempts: 3, backoffMs: 5 },
      execute: () => {
        attempts += 1

        if (attempts < 3) {
          return Effect.fail(new Error('transient network glitch'))
        }

        return Effect.succeed([{ type: 'test.flaky.succeeded', payload: { attempts } }])
      },
    })

    const workerDef = {
      kind: 'worker',
      name: 'flaky_worker',
      value: { kind: 'worker', name: 'flaky_worker' },
    }

    const testModule = defineRuntimeModule({
      definitions: [workerDef],
      namespace: 'test',
      protocolVersion: '1.0.0',
      effects: { flaky: flakyEffect },
      threads: {
        worker: defineThread({
          kind: 'worker',
          initialState: () => ({}),
          step: (state) => state,
          effects: () => [invoke('test.flaky', {}, 'flaky-call')],
        }),
      },
    })

    const looms = createLooms({
      modules: [testModule],
    })

    const { runId } = await looms.start(workerDef, {})

    // attempts hits 3 when the final execute starts, before success events are committed.
    await waitFor(async () =>
      (await looms.getEvents(runId)).some((e) => e.type === 'test.flaky.succeeded'),
    )

    expect(attempts).toBe(3)

    const events = await looms.getEvents(runId)

    expect(events.filter((e) => e.type === 'runtime.effect.retry.scheduled')).toHaveLength(2)
    expect(events.some((e) => e.type === 'test.flaky.succeeded')).toBe(true)

    await looms.stop()
  })
})
