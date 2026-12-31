import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import {
  agent,
  conversation,
  defineAgent,
  steer,
  stopAgentTurn,
  userMessage,
  type Message,
} from '@looms/agent'
import { makeMemoryEventStore } from '@looms/core'

import { createLooms } from './looms'

const RUN_ID = 'run_stopped_attempts'

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (!predicate() && Date.now() < deadline) {
    await Bun.sleep(5)
  }

  if (!predicate()) {
    throw new Error('timed out waiting for condition')
  }
}

function lastUserText(messages: readonly Message[]): string {
  return messages.findLast((message) => message.role === 'user')?.content ?? ''
}

/**
 * One conversation on one store, driven by a series of processes. A model call answers a message
 * that starts with `quick` and holds any other until it is aborted. A process is lost by leaving
 * its wake where it is and waking the run in a new runtime, as a host's liveness wake would.
 */
async function startConversation() {
  const store = await Effect.runPromise(makeMemoryEventStore)
  const left: Promise<unknown>[] = []
  const aborts: Array<() => void> = []
  let calls = 0

  const assistant = defineAgent({
    name: 'assistant',
    instructions: 'answer',
    conversational: true,
    runTurn: ({ messages, signal }) => {
      calls += 1
      const text = lastUserText(messages)

      if (text.startsWith('quick')) {
        return { message: { role: 'assistant', content: `re: ${text}` }, done: true }
      }

      return new Promise((_, reject) => {
        const abort = () => reject(new Error('aborted'))
        aborts.push(abort)
        signal?.addEventListener('abort', abort, { once: true })
      })
    },
  })

  const boot = () => createLooms({ modules: [agent({ definitions: [assistant] })], store })

  let looms = boot()

  /** Runs `wake` until it ends or its model call is under way. */
  const untilCalled = async (wake: Promise<unknown>) => {
    const before = calls

    const ended = wake.then(
      () => true,
      () => true,
    )

    left.push(ended)
    await Promise.race([ended, waitFor(() => calls > before)])
  }

  await untilCalled(looms.start(assistant, 'slow 1', { runId: RUN_ID }))

  const threadId = (await looms.getRun(RUN_ID)).rootThreadId!

  return {
    calls: () => calls,
    state: () => looms.getRun(RUN_ID),
    lines: async () =>
      (await looms.project(RUN_ID, conversation)).lines.map((line) => line.content),
    failures: async () =>
      (await looms.getEvents(RUN_ID))
        .filter((event) => event.type === 'runtime.effect.failed')
        .map((event) => event.payload),
    stop: () => looms.signal(RUN_ID, [stopAgentTurn({ threadId })]),
    say: (content: string) =>
      untilCalled(looms.signal(RUN_ID, [userMessage({ content }, { threadId })])),
    interrupt: (content: string) =>
      untilCalled(looms.signal(RUN_ID, [steer({ content }, { threadId })])),
    restart: async () => {
      looms = boot()
      await untilCalled(looms.wake(RUN_ID))
    },
    finish: async () => {
      aborts.forEach((abort) => abort())
      await Promise.all(left)
    },
  }
}

describe('attempts of a stopped agent turn', () => {
  test('a conversation stopped again and again still answers', async () => {
    const chat = await startConversation()

    for (const message of ['slow 2', 'slow 3', 'slow 4', 'slow 5']) {
      await chat.stop()
      await chat.say(message)
      expect((await chat.state()).status).toBe('running')
    }

    await chat.stop()
    await chat.say('quick')

    expect(await chat.failures()).toEqual([])
    expect((await chat.state()).status).toBe('running')
    expect((await chat.lines()).at(-1)).toBe('re: quick')
    await chat.finish()
  })

  test('restarts before a stop do not count against the turn after it', async () => {
    const chat = await startConversation()

    await chat.restart()
    await chat.stop()
    await chat.say('slow 2')
    await chat.restart()
    await chat.stop()
    await chat.say('slow 3')
    await chat.restart()
    await chat.restart()
    expect(chat.calls()).toBe(7)
    expect((await chat.state()).status).toBe('running')

    await chat.stop()
    await chat.say('quick')

    expect(await chat.failures()).toEqual([])
    expect((await chat.lines()).at(-1)).toBe('re: quick')
    await chat.finish()
  })

  test('a stop that reaches a new process first ends the lost attempt too', async () => {
    const chat = await startConversation()

    await chat.restart()
    await chat.restart()
    await chat.stop()
    await chat.say('quick')

    expect(await chat.failures()).toEqual([])
    expect((await chat.lines()).at(-1)).toBe('re: quick')
    await chat.finish()
  })

  test('a turn that loses its process every time still fails after a stop', async () => {
    const chat = await startConversation()

    await chat.stop()
    await chat.say('slow 2')
    await chat.restart()
    await chat.restart()
    expect(chat.calls()).toBe(4)
    expect((await chat.state()).status).toBe('running')

    await chat.restart()

    expect(chat.calls()).toBe(4)
    expect((await chat.state()).status).toBe('failed')

    expect(await chat.failures()).toMatchObject([
      { error: 'attempt 4 was lost before it finished, and no attempts remain' },
    ])

    await chat.finish()
  })

  test('attempts an interrupting steer ended do not count when the process is then lost', async () => {
    const chat = await startConversation()

    await chat.interrupt('slow 2')
    await chat.interrupt('slow 3')
    expect(chat.calls()).toBe(3)

    await chat.restart()
    expect(chat.calls()).toBe(4)
    expect(await chat.failures()).toEqual([])
    expect((await chat.state()).status).toBe('running')

    await chat.finish()
  })
})
