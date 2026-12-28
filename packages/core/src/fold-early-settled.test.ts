import { describe, expect, test } from 'bun:test'

import { launch, wait } from './effects'
import { createEvent, type EventInput } from './envelope'
import { foldRun } from './fold'
import { composeModules, defineRuntimeModule } from './index'
import { childSettledKey } from './launcher'
import type { RunState } from './state'
import { defineThread } from './thread'

const CHILD = 'child-run'
const WAIT = 'wait-child'

/** Launches a child and waits for it, for as long as it runs. */
const launcher = defineThread({
  kind: 'launcher',
  initialState: () => ({}),
  step: (state) => state,
  effects: () => [
    launch({ runId: CHILD, kind: 'job', definitionName: 'job', close: 'wait', tag: 'launch' }),
    wait({ waitId: WAIT, on: { type: 'runtime.child.settled', match: { runId: CHILD } } }),
  ],
})

const registry = composeModules([
  defineRuntimeModule({
    namespace: 'jobs',
    protocolVersion: '1.0.0',
    events: { namespace: 'jobs', entries: {} },
    threads: { launcher },
  }),
])

const thread = { kind: 'launcher', definitionName: 'launcher', input: null }

const started: EventInput[] = [
  { type: 'runtime.run.started', payload: { ...thread, rootThreadId: 'root' } },
  {
    type: 'runtime.thread.started',
    payload: { ...thread, threadId: 'root', parentThreadId: null },
    threadId: 'root',
  },
]

const settled = (runId: string): EventInput => ({
  type: 'runtime.child.settled',
  payload: { runId, status: 'completed', output: 7, error: null },
  threadId: 'root',
  idempotencyKey: childSettledKey(runId),
})

const launched: EventInput = {
  type: 'runtime.run.launched',
  payload: { runId: CHILD, close: 'wait' },
  threadId: 'root',
}

const registered: EventInput = {
  type: 'runtime.wait.registered',
  payload: { waitId: WAIT, on: { type: 'runtime.child.settled', match: { runId: CHILD } } },
  threadId: 'root',
  effectId: `root:${WAIT}`,
}

function fold(...inputs: EventInput[]): RunState {
  return foldRun(
    inputs.map((input, index) => ({
      ...createEvent('parent', { origin: { type: 'system' }, ...input }),
      seq: index + 1,
    })),
    registry,
  )
}

describe('a child settling before the wait for it is registered', () => {
  test('is kept until that wait is satisfied', () => {
    const waiting = fold(...started, settled(CHILD), launched, registered)

    expect(waiting.earlySettlements[WAIT]?.payload).toMatchObject({ runId: CHILD, output: 7 })
    expect(Object.keys(waiting.waits)).toEqual([WAIT])

    const satisfied: EventInput = {
      type: 'runtime.wait.satisfied',
      payload: { waitId: WAIT },
      threadId: 'root',
    }

    const done = fold(...started, settled(CHILD), launched, registered, satisfied)

    expect(done.earlySettlements).toEqual({})
    expect(done.waits).toEqual({})
  })

  test('leaves no launched run for the parent to close', () => {
    expect(fold(...started, settled(CHILD), launched).launchedRuns).toEqual([])
    expect(fold(...started, launched).launchedRuns).toEqual([{ runId: CHILD, close: 'wait' }])
  })

  test('is not kept when no wait was asked for, or once its thread has ended', () => {
    const cancelled: EventInput = {
      type: 'runtime.thread.cancelled',
      payload: { threadId: 'root' },
      threadId: 'root',
    }

    expect(fold(...started, settled('another-run')).earlySettlements).toEqual({})
    expect(fold(...started, settled(CHILD), cancelled).earlySettlements).toEqual({})
  })
})
