import { describe, expect, test } from 'bun:test'

import { agent, defineAgent, steer, withdrawSteer, type Message } from '@looms/agent'
import { wait } from '@looms/core'
import { defineWorkflow, workflow } from '@looms/workflow'

import { createLooms } from './looms'

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (!predicate() && Date.now() < deadline) {
    await Bun.sleep(5)
  }

  if (!predicate()) {
    throw new Error('timed out waiting for condition')
  }
}

/** Wait until the run's log has an event of this type, while the model call is still running. */
async function waitForEvent(
  looms: ReturnType<typeof createLooms>,
  runId: string,
  type: string,
): Promise<void> {
  const deadline = Date.now() + 1_000

  while (Date.now() < deadline) {
    const events = await looms.getEvents(runId)

    if (events.some((event) => event.type === type)) {
      return
    }

    await Bun.sleep(5)
  }

  throw new Error(`timed out waiting for ${type}`)
}

/** A job that holds until the test releases it, so a tool call stays open. */
const job = defineWorkflow({
  name: 'long_job',
  nodes: [
    {
      id: 'hold',
      run: (ctx) => ctx.effects([wait({ waitId: 'hold', on: { type: 'job.release' } })]),
    },
  ],
})

function busyAgent(seen: Message[][]) {
  return defineAgent({
    name: 'busy-assistant',
    instructions: 'answer',
    conversational: true,
    tools: [job],
    runTurn: ({ turn, messages }) => {
      seen.push(messages)
      const toolCalls = turn === 1 ? [{ id: 'job-1', name: 'long_job', arguments: {} }] : []
      return { message: { role: 'assistant', content: turn === 1 ? '' : 'done' }, toolCalls }
    },
  })
}

describe('withdrawing a steer', () => {
  test('a steer waiting behind an open tool call is taken back and never read', async () => {
    const seen: Message[][] = []
    const assistant = busyAgent(seen)

    const looms = createLooms({
      modules: [agent({ definitions: [assistant] }), workflow({ definitions: [job] })],
    })

    const { runId, threadId } = await looms.start(assistant, 'start the job')

    await looms.signal(runId, [
      steer(
        { content: 'use the other branch', interrupt: false, messageId: 'msg_1' },
        { threadId },
      ),
    ])

    await looms.signal(runId, [withdrawSteer({ messageId: 'msg_1' }, { threadId })])

    const events = await looms.getEvents(runId)
    const types = events.map((event) => event.type)

    expect(types).toContain('agent.steer.withdrawn')
    expect(types).not.toContain('agent.steer.sent')
    expect(seen.flat().some((line) => line.content === 'use the other branch')).toBe(false)

    await looms.stop()
  })

  test('a steer a model call was asked to read is not taken back', async () => {
    const seen: string[] = []

    const assistant = defineAgent({
      name: 'idle-assistant',
      instructions: 'answer',
      conversational: true,
      runTurn: ({ messages }) => {
        const content = messages.findLast((message) => message.role === 'user')?.content ?? ''
        seen.push(content)
        return { message: { role: 'assistant', content: `heard: ${content}` }, done: true }
      },
    })

    const looms = createLooms({ modules: [agent({ definitions: [assistant] })] })
    const { runId, threadId } = await looms.start(assistant, 'hello')

    await looms.signal(runId, [
      steer({ content: 'keep going', interrupt: false, messageId: 'msg_2' }, { threadId }),
    ])

    await waitFor(() => seen.includes('keep going'))
    await looms.signal(runId, [withdrawSteer({ messageId: 'msg_2' }, { threadId })])

    const events = await looms.getEvents(runId)
    const sent = events.find((event) => event.type === 'agent.steer.sent')
    const refused = events.find((event) => event.type === 'agent.steer.withdraw_refused')

    expect(sent?.payload).toMatchObject({ messageIds: ['msg_2'] })
    expect(refused?.payload).toEqual({ messageId: 'msg_2', reason: 'sent' })

    await looms.stop()
  })

  test('a steer that arrived during a model call is taken back before the next one', async () => {
    const seen: string[][] = []
    let release: (() => void) | undefined

    const assistant = defineAgent({
      name: 'slow-assistant',
      instructions: 'answer',
      conversational: true,
      runTurn: ({ messages }) => {
        seen.push(messages.map((line) => line.content))

        if (seen.length > 1) {
          return { message: { role: 'assistant', content: 'again' }, done: true }
        }

        return new Promise((resolve) => {
          release = () => resolve({ message: { role: 'assistant', content: 'hi' }, done: true })
        })
      },
    })

    const looms = createLooms({ modules: [agent({ definitions: [assistant] })] })
    const starting = looms.start(assistant, 'hello')

    await waitFor(() => release !== undefined)

    const [runId] = await looms.listRuns()
    const run = await looms.getRun(runId!)
    const threadId = run.rootThreadId!

    void looms
      .signal(runId!, [
        steer({ content: 'never mind', interrupt: false, messageId: 'msg_5' }, { threadId }),
      ])
      .catch(() => undefined)

    await waitForEvent(looms, runId!, 'agent.steered')

    void looms
      .signal(runId!, [withdrawSteer({ messageId: 'msg_5' }, { threadId })])
      .catch(() => undefined)

    await waitForEvent(looms, runId!, 'agent.steer.withdrawn')
    release?.()
    await starting
    await Bun.sleep(20)

    const types = (await looms.getEvents(runId!)).map((event) => event.type)

    expect(types).toContain('agent.steer.withdrawn')
    expect(seen).toEqual([['hello']])

    await looms.stop()
  })

  test('a steer the agent never had is refused as unknown', async () => {
    const assistant = busyAgent([])

    const looms = createLooms({
      modules: [agent({ definitions: [assistant] }), workflow({ definitions: [job] })],
    })

    const { runId, threadId } = await looms.start(assistant, 'start the job')

    await looms.signal(runId, [withdrawSteer({ messageId: 'msg_missing' }, { threadId })])

    const refused = (await looms.getEvents(runId)).find(
      (event) => event.type === 'agent.steer.withdraw_refused',
    )

    expect(refused?.payload).toEqual({ messageId: 'msg_missing', reason: 'unknown' })

    await looms.stop()
  })
})

describe('a steer the model read during its call', () => {
  test('takes no further turn when the adapter says it was delivered', async () => {
    let turns = 0
    let release: (() => void) | undefined

    const assistant = defineAgent({
      name: 'cli-assistant',
      instructions: 'answer',
      conversational: true,
      runTurn: () => {
        turns += 1

        if (turns > 1) {
          return { message: { role: 'assistant', content: 'again' }, done: true }
        }

        return new Promise((resolve) => {
          release = () =>
            resolve({
              message: { role: 'assistant', content: 'took it on board' },
              done: true,
              deliveredMessageIds: ['msg_3'],
            })
        })
      },
    })

    const looms = createLooms({ modules: [agent({ definitions: [assistant] })] })
    const starting = looms.start(assistant, 'hello')

    await waitFor(() => release !== undefined)

    const [runId] = await looms.listRuns()
    const run = await looms.getRun(runId!)

    void looms
      .signal(runId!, [
        steer(
          { content: 'also run the tests', interrupt: false, messageId: 'msg_3' },
          { threadId: run.rootThreadId! },
        ),
      ])
      .catch(() => undefined)

    await waitForEvent(looms, runId!, 'agent.steered')

    release?.()
    await starting
    await Bun.sleep(20)

    expect(turns).toBe(1)

    await looms.stop()
  })

  test('takes a turn for a steer the adapter did not deliver', async () => {
    let turns = 0
    let release: (() => void) | undefined

    const assistant = defineAgent({
      name: 'plain-assistant',
      instructions: 'answer',
      conversational: true,
      runTurn: () => {
        turns += 1

        if (turns > 1) {
          return { message: { role: 'assistant', content: 'on it' }, done: true }
        }

        return new Promise((resolve) => {
          release = () => resolve({ message: { role: 'assistant', content: 'hi' }, done: true })
        })
      },
    })

    const looms = createLooms({ modules: [agent({ definitions: [assistant] })] })
    const starting = looms.start(assistant, 'hello')

    await waitFor(() => release !== undefined)

    const [runId] = await looms.listRuns()
    const run = await looms.getRun(runId!)

    void looms
      .signal(runId!, [
        steer(
          { content: 'also run the tests', interrupt: false, messageId: 'msg_4' },
          { threadId: run.rootThreadId! },
        ),
      ])
      .catch(() => undefined)

    await waitForEvent(looms, runId!, 'agent.steered')

    release?.()
    await starting
    await waitFor(() => turns === 2)

    await looms.stop()
  })
})
