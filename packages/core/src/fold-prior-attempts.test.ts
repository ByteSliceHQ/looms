import { describe, expect, test } from 'bun:test'

import { Schema } from 'effect'

import { defineEventCatalog } from './catalog'
import { invoke } from './effects'
import { createEvent, type EventInput } from './envelope'
import { foldRun } from './fold'
import { composeModules, defineRuntimeModule } from './index'
import { RunStateSchema, type RunState } from './state'
import { defineThread } from './thread'

const RUN_ID = 'run_1'
const THREAD_ID = 'thr_1'
const EFFECT_ID = `${THREAD_ID}:work`

const catalog = defineEventCatalog('job', {
  asked: Schema.Struct({}),
  noted: Schema.Struct({}),
  redirected: Schema.Struct({}),
  stopped: Schema.Struct({}),
})

const thread = defineThread({
  kind: 'job',
  initialState: () => ({ wanted: false }),
  step(state, event) {
    switch (event.type) {
      case 'job.asked':
      case 'job.redirected':
        return { wanted: true }
      case 'job.stopped':
        return { wanted: false }
      default:
        return state
    }
  },
  effects: (state) => (state.wanted ? [invoke('job.work', null, 'work')] : []),
})

const registry = composeModules([
  defineRuntimeModule({
    namespace: 'job',
    protocolVersion: '1.0.0',
    events: catalog,
    threads: { job: thread },
    interruptsOnSignal: (event) =>
      event.type === 'job.redirected' && event.threadId ? [event.threadId] : [],
  }),
])

const system = (type: string, payload: EventInput['payload']) =>
  createEvent(RUN_ID, { type, payload, threadId: THREAD_ID, origin: { type: 'system' } })

const signal = (type: 'asked' | 'noted' | 'redirected' | 'stopped') =>
  createEvent(RUN_ID, {
    type: `job.${type}`,
    payload: {},
    threadId: THREAD_ID,
    origin: { type: 'external' },
  })

const attempt = (number: number) =>
  system('runtime.effect.attempt.started', { effectId: EFFECT_ID, attempt: number })

const job = { kind: 'job', definitionName: 'job', input: null }

const started = foldRun(
  [
    system('runtime.run.started', { ...job, rootThreadId: THREAD_ID }),
    system('runtime.thread.started', { ...job, threadId: THREAD_ID, definitionVersion: 'v1' }),
  ],
  registry,
  { runId: RUN_ID },
)

const fold = (events: Parameters<typeof foldRun>[0], initial: RunState = started) =>
  foldRun(events, registry, { runId: RUN_ID, initial })

/** The state as a store gives it back from a saved snapshot. */
const reload = (state: RunState): RunState =>
  Schema.decodeSync(Schema.fromJsonString(RunStateSchema))(JSON.stringify(state))

/** The attempts of the outstanding effect that do not count, and the latest attempt's number. */
const counted = (state: RunState) => ({
  prior: state.outstandingEffects.find((item) => item.effectId === EFFECT_ID)?.priorAttempts ?? 0,
  attempt: state.effectExecutions[EFFECT_ID]?.attempt ?? 0,
})

describe('prior attempts', () => {
  test('lost attempts of one request all count', () => {
    expect(counted(fold([signal('asked'), attempt(1), attempt(2), attempt(3)]))).toEqual({
      prior: 0,
      attempt: 3,
    })
  })

  test('a request made after the thread dropped the effect counts from there', () => {
    const state = fold([
      signal('asked'),
      attempt(1),
      attempt(2),
      signal('stopped'),
      signal('asked'),
      attempt(3),
    ])

    expect(counted(state)).toEqual({ prior: 2, attempt: 3 })
  })

  test('an attempt recorded after the stop that ended it does not count', () => {
    const state = fold([signal('asked'), signal('stopped'), attempt(1), signal('asked')])

    expect(counted(state)).toEqual({ prior: 1, attempt: 1 })
  })

  test('a stop and a request delivered twice change nothing more', () => {
    const state = fold([
      signal('asked'),
      attempt(1),
      signal('stopped'),
      signal('stopped'),
      signal('asked'),
      attempt(2),
      signal('asked'),
    ])

    expect(counted(state)).toEqual({ prior: 1, attempt: 2 })
  })

  test('a signal that interrupts the running attempt counts from there', () => {
    const interrupted = fold([signal('asked'), attempt(1), attempt(2), signal('redirected')])
    expect(counted(interrupted)).toEqual({ prior: 2, attempt: 2 })

    expect(counted(fold([signal('redirected'), attempt(3)], interrupted))).toEqual({
      prior: 2,
      attempt: 3,
    })
  })

  test('a signal that interrupts nothing leaves the count alone', () => {
    const state = fold([signal('asked'), attempt(1), attempt(2), signal('noted')])

    expect(counted(state)).toEqual({ prior: 0, attempt: 2 })
  })

  test('the same event from within the run is no interrupt', () => {
    const state = fold([signal('asked'), attempt(1), system('job.redirected', {})])

    expect(counted(state)).toEqual({ prior: 0, attempt: 1 })
  })

  test('a stopped state saved with its attempts used up counts the next request from there', () => {
    const saved = fold([signal('asked'), attempt(1), attempt(2), attempt(3), signal('stopped')])

    expect(saved.outstandingEffects).toEqual([])
    expect(counted(fold([signal('asked')], reload(saved)))).toEqual({ prior: 3, attempt: 3 })
  })

  test('the count survives a snapshot', () => {
    const state = fold([signal('asked'), attempt(1), signal('stopped'), signal('asked')])

    expect(counted(reload(state))).toEqual({ prior: 1, attempt: 1 })
  })
})
