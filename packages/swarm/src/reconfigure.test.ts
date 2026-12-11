import { describe, expect, test } from 'bun:test'

import { Effect, Predicate } from 'effect'

import {
  agent,
  defineAgent,
  type AgentDefinition,
  type AgentTurnResult,
  type LlmCompleteArgs,
} from '@looms/agent'
import {
  createEvent,
  foldRun,
  hashRunState,
  makeDefinitionStore,
  makeMemoryEventStore,
  makeMemorySnapshotStore,
  StaleSnapshotError,
  stringifyJson,
  typeIds,
  type DefinitionResolver,
  type ThreadContext,
} from '@looms/core'
import { createLooms } from '@looms/runtime'

import { defineSwarm, readActivation, toMemberConfig } from './definitions'
import { activationRunId } from './effects'
import { ensureSwarm } from './ensure'
import { createMemoryBoard } from './memory-board'
import { swarm } from './module'
import { swarmStatus } from './projections'
import { nudge, pause, reconfigure, restart, resume } from './signals'
import { createSwarmThread } from './threads'
import { memberTools } from './tools'

const RUN = 'swarm_reconfigure'

function deferred<T>() {
  let resolve!: (value: T) => void

  const promise = new Promise<T>((res) => {
    resolve = res
  })

  return { promise, resolve }
}

async function until(
  check: () => Promise<boolean>,
  what: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (await check()) {
      return
    }

    await Bun.sleep(10)
  }

  throw new Error(`timed out waiting until ${what}`)
}

async function readMemberActivation(
  looms: ReturnType<typeof createLooms>,
  swarmRunId: string,
  member: string,
  activation: number,
  generation = 1,
) {
  const runId = activationRunId({ swarmRunId, member, activation, generation })
  const run = await looms.getRun(runId)

  return readActivation(run.threads[run.rootThreadId ?? '']?.input)
}

function postedEvent(id: string, text: string, ts: number) {
  return {
    cursor: id,
    type: 'message.posted' as const,
    at: ts,
    by: 'dana',
    message: {
      id,
      channel: 'inbox',
      text,
      by: 'dana',
      re: null,
      mentions: [],
      labels: {},
      attachments: [],
      createdAt: ts,
    },
  }
}

describe('swarm reconfigure', () => {
  test('validates members and pollIntervalMs and strips non-serializable agent fields', () => {
    const helper = defineAgent({ name: 'helper', version: '2.0.0', instructions: 'helper' })

    expect(() => reconfigure({ members: [{ name: 'Bad Name', agent: helper }] })).toThrow(
      'lowercase',
    )

    expect(() =>
      reconfigure({
        members: [
          { name: 'helper', agent: helper },
          { name: 'helper', agent: helper },
        ],
      }),
    ).toThrow('twice')

    expect(() => reconfigure({ members: [{ name: 'helper', agent: helper, restMs: 0 }] })).toThrow(
      'restMs',
    )

    expect(() =>
      reconfigure({ members: [{ name: 'helper', agent: helper, retries: -1 }] }),
    ).toThrow('retries')

    expect(() =>
      reconfigure({ members: [{ name: 'helper', agent: helper, retries: 1.5 }] }),
    ).toThrow('retries')

    expect(() =>
      reconfigure({ members: [{ name: 'helper', agent: helper }], pollIntervalMs: 0 }),
    ).toThrow('pollIntervalMs')

    const stripped = toMemberConfig({
      name: 'helper',
      agent: helper,
      description: 'Assists',
      channels: ['support'],
      restMs: 500,
      retries: 1,
    })

    expect(stripped).toEqual({
      name: 'helper',
      agent: { kind: 'agent', name: 'helper', version: '2.0.0' },
      description: 'Assists',
      channels: ['support'],
      restMs: 500,
      retries: 1,
    })

    expect('input' in stripped.agent).toBe(false)

    const signal = reconfigure({
      members: [{ name: 'helper', agent: helper, channels: ['support'] }],
      revision: 'dep_1@abc',
    })

    expect(signal.type).toBe('swarm.reconfigured')

    expect(signal.payload).toEqual({
      members: [
        {
          name: 'helper',
          agent: { kind: 'agent', name: 'helper', version: '2.0.0' },
          channels: ['support'],
        },
      ],
      revision: 'dep_1@abc',
    })
  })

  test('adds a new member dynamically via DefinitionResolver, wakes it, and shows it to peers', async () => {
    const board = createMemoryBoard()
    const triage = defineAgent({ name: 'triage', version: '1.0.0', instructions: 'triage' })
    const billing = defineAgent({ name: 'billing', version: '1.0.0', instructions: 'billing' })

    const dynamicAgents = new Map<string, AgentDefinition>()

    const resolver: DefinitionResolver = {
      peek: (kind, name, version) =>
        kind === 'agent' ? dynamicAgents.get(`${name}@${version}`) : undefined,
      resolve: (kind, name, version) =>
        Effect.sync(() => (kind === 'agent' ? dynamicAgents.get(`${name}@${version}`) : undefined)),
    }

    const desk = defineSwarm({
      name: 'desk',
      pollIntervalMs: null,
      members: [
        { name: 'triage', agent: triage, channels: ['support'], description: 'Routes tickets' },
      ],
    })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      definitionResolver: resolver,
      modules: [agent({ definitions: [triage] }), swarm({ definitions: [desk], board })],
    })

    const status = () => looms.project(RUN, swarmStatus)

    try {
      await ensureSwarm(looms, desk, RUN)

      // Register the new agent dynamically on the host resolver (never in static definitions).
      dynamicAgents.set('billing@1.0.0', billing)

      await looms.signal(RUN, [
        reconfigure({
          revision: 'dep_2@hash',
          members: [
            { name: 'triage', agent: triage, channels: ['support'], description: 'Routes tickets' },
            {
              name: 'billing',
              agent: { kind: 'agent', name: 'billing', version: '1.0.0' },
              channels: ['invoices'],
              description: 'Handles invoices and refunds',
            },
          ],
        }),
      ])

      await until(
        () => status().then((view) => view.revision === 'dep_2@hash'),
        'reconfigure applied',
      )

      expect(await status()).toMatchObject({
        revision: 'dep_2@hash',
        roster: [
          { name: 'triage', description: 'Routes tickets', channels: ['support'] },
          { name: 'billing', description: 'Handles invoices and refunds', channels: ['invoices'] },
        ],
      })

      // Channel post wakes the dynamically added member.
      await board.post({ by: 'dana', channel: 'invoices', text: 'Invoice #42 is overdue' })
      await looms.signal(RUN, [nudge()])

      await until(
        () => status().then((view) => view.members.billing?.lastOutcome === 'completed'),
        'billing woke for channel post',
      )

      const billingFirst = await readMemberActivation(looms, RUN, 'billing', 1)

      expect(billingFirst?.prompt).toContain('You are "billing", a member of the "desk" swarm.')
      expect(billingFirst?.prompt).toContain('- @triage: Routes tickets')

      expect(billingFirst?.events.map((event) => event.message?.text)).toEqual([
        'Invoice #42 is overdue',
      ])

      // Mention wakes billing on another channel, and triage sees billing in its Other members list.
      await board.post({ by: 'dana', channel: 'support', text: 'Looping in @billing on this' })
      await looms.signal(RUN, [nudge()])

      await until(
        () =>
          status().then(
            (view) =>
              view.members.billing?.activations === 2 &&
              view.members.billing.status === 'idle' &&
              view.members.triage?.activations === 1 &&
              view.members.triage.status === 'idle',
          ),
        'both triage and billing woke',
      )

      const triageActivation = await readMemberActivation(looms, RUN, 'triage', 1)

      expect(triageActivation?.prompt).toContain('Other members:')
      expect(triageActivation?.prompt).toContain('- @billing: Handles invoices and refunds')
    } finally {
      await looms.stop()
    }
  })

  test('updates agent version, channels, restMs, instructions, and pollIntervalMs without losing cursor or inboxes', async () => {
    const board = createMemoryBoard()
    const seenInstructions: string[] = []

    const helperV1 = defineAgent({ name: 'helper', version: '1.0.0', instructions: 'v1-agent' })
    const helperV2 = defineAgent({ name: 'helper', version: '2.0.0', instructions: 'v2-agent' })

    const resolver: DefinitionResolver = {
      peek: (kind, name, version) =>
        kind === 'agent' && name === 'helper' && version === '2.0.0' ? helperV2 : undefined,
      resolve: (kind, name, version) =>
        Effect.sync(() =>
          kind === 'agent' && name === 'helper' && version === '2.0.0' ? helperV2 : undefined,
        ),
    }

    const desk = defineSwarm({
      name: 'desk',
      instructions: 'Initial shared rules',
      pollIntervalMs: null,
      members: [{ name: 'helper', agent: helperV1, channels: ['inbox'], restMs: 50 }],
    })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      definitionResolver: resolver,
      modules: [
        agent({
          definitions: [helperV1],
          llm: {
            complete: (args: LlmCompleteArgs): Promise<AgentTurnResult> => {
              seenInstructions.push(args.instructions)

              return Promise.resolve({
                message: { role: 'assistant', content: 'ok' },
                done: true,
                output: { text: 'ok' },
              })
            },
          },
        }),
        swarm({ definitions: [desk], board }),
      ],
    })

    const status = () => looms.project(RUN, swarmStatus)

    try {
      await ensureSwarm(looms, desk, RUN)
      await board.post({ by: 'dana', channel: 'inbox', text: 'first' })
      await looms.signal(RUN, [nudge()])

      await until(
        () => status().then((view) => view.members.helper?.lastOutcome === 'completed'),
        'v1 activation completed',
      )

      const cursorAfterFirst = (await status()).cursor

      expect(cursorAfterFirst).not.toBeNull()
      expect(seenInstructions).toEqual(['v1-agent'])

      const firstActivation = await readMemberActivation(looms, RUN, 'helper', 1)

      expect(firstActivation?.prompt).toContain('Initial shared rules')

      // Pause, queue a message in the member's inbox via a pull? While paused it doesn't pull,
      // so test preserving cursor + queued inbox by pausing right after a pull or resting:
      // Let's pause, reconfigure with v2, new channel, new instructions, and live polling, then resume.
      await looms.signal(RUN, [pause()])
      await until(() => status().then((view) => view.status === 'paused'), 'paused')

      await looms.signal(RUN, [
        reconfigure({
          revision: 'rev_2',
          instructions: 'Updated shared rules',
          pollIntervalMs: 25,
          members: [
            {
              name: 'helper',
              agent: { kind: 'agent', name: 'helper', version: '2.0.0' },
              channels: ['inbox', 'escalations'],
              restMs: 10,
            },
          ],
        }),
      ])

      // Cursor is preserved across reconfigure; no events re-read from before cursor.
      await board.post({ by: 'dana', channel: 'escalations', text: 'urgent issue' })
      await looms.signal(RUN, [resume()])

      // Notice: NO nudge() after posting! The new pollIntervalMs (25ms) + resume pull wakes helper.
      await until(
        () =>
          status().then(
            (view) =>
              view.members.helper?.activations === 2 && view.members.helper.status === 'idle',
          ),
        'v2 activation completed',
      )

      expect(seenInstructions).toEqual(['v1-agent', 'v2-agent'])

      const secondActivation = await readMemberActivation(looms, RUN, 'helper', 2)

      expect(secondActivation?.prompt).toContain('Updated shared rules')
      expect(secondActivation?.prompt).not.toContain('Initial shared rules')
      expect(secondActivation?.events.map((event) => event.message?.text)).toEqual(['urgent issue'])

      // Verify live polling continues without any nudge() thanks to pollIntervalMs: 25.
      await board.post({ by: 'dana', channel: 'escalations', text: 'polled automatically' })

      await until(
        () =>
          status().then(
            (view) =>
              view.members.helper?.activations === 3 && view.members.helper.status === 'idle',
          ),
        'third activation woken by new pollIntervalMs',
      )

      const thirdActivation = await readMemberActivation(looms, RUN, 'helper', 3)

      expect(thirdActivation?.events.map((event) => event.message?.text)).toEqual([
        'polled automatically',
      ])

      // Clearing instructions with null removes them from the prompt, and restart preserves roster.
      await looms.signal(RUN, [
        reconfigure({
          revision: 'rev_3',
          instructions: null,
          pollIntervalMs: null,
          members: [
            {
              name: 'helper',
              agent: { kind: 'agent', name: 'helper', version: '2.0.0' },
              channels: ['escalations'],
            },
          ],
        }),
      ])

      await looms.signal(RUN, [restart({})])
      await board.post({ by: 'dana', channel: 'escalations', text: 'after restart' })
      await looms.signal(RUN, [nudge()])

      await until(
        () =>
          status().then(
            (view) =>
              view.generation === 2 &&
              view.members.helper?.activations === 1 &&
              view.members.helper.status === 'idle',
          ),
        'generation 2 activation completed',
      )

      const gen2Activation = await readMemberActivation(looms, RUN, 'helper', 1, 2)

      expect(gen2Activation?.prompt).not.toContain('Updated shared rules')
      expect(seenInstructions).toEqual(['v1-agent', 'v2-agent', 'v2-agent', 'v2-agent'])
      expect((await status()).revision).toBe('rev_3')
    } finally {
      await looms.stop()
    }
  })

  test('preserves queued inbox of a resting member across reconfigure', () => {
    const alpha = defineAgent({ name: 'alpha', version: '1.0.0', instructions: 'alpha' })

    const desk = defineSwarm({
      name: 'desk',
      pollIntervalMs: null,
      members: [{ name: 'alpha', agent: alpha, channels: ['inbox'], restMs: 1_000 }],
    })

    const thread = createSwarmThread(makeDefinitionStore('swarm', [desk]))

    const ctx: ThreadContext = {
      runId: 'run_1',
      threadId: 'thr_1',
      parentThreadId: null,
      ids: typeIds,
    }

    let state = thread.initialState({
      ...ctx,
      definitionName: desk.name,
      definitionVersion: desk.version,
      input: {},
    })

    // Wake alpha once, activate, and settle so it enters restUntil = 1100.
    state = thread.step(
      state,
      createEvent('run_1', {
        type: 'swarm.board.pulled',
        payload: {
          board: 'run_1',
          pull: 0,
          cursor: 'c1',
          events: [postedEvent('msg_1', 'first', 50)],
          more: false,
          nextPullAt: null,
        },
        threadId: 'thr_1',
        ts: 50,
      }),
      ctx,
    )

    state = thread.step(
      state,
      createEvent('run_1', {
        type: 'swarm.member.activated',
        payload: {
          board: 'run_1',
          member: 'alpha',
          activation: 1,
          runId: 'child_1',
          events: 1,
          at: 60,
          generation: 1,
        },
        threadId: 'thr_1',
        ts: 60,
      }),
      ctx,
    )

    state = thread.step(
      state,
      createEvent('run_1', {
        type: 'runtime.child.settled',
        payload: { runId: 'child_1', status: 'completed', output: null, error: null },
        threadId: 'thr_1',
        ts: 100,
      }),
      ctx,
    )

    // Message arrives while alpha is resting (ts = 200 < 1100), so it queues in inbox.
    state = thread.step(
      state,
      createEvent('run_1', {
        type: 'swarm.board.pulled',
        payload: {
          board: 'run_1',
          pull: 1,
          cursor: 'c2',
          events: [postedEvent('msg_2', 'queued while resting', 200)],
          more: false,
          nextPullAt: null,
        },
        threadId: 'thr_1',
        ts: 200,
      }),
      ctx,
    )

    expect(state.members.alpha?.inbox.map((e) => e.message?.text)).toEqual(['queued while resting'])
    expect(state.members.alpha?.restUntil).toBe(1_100)

    // Reconfigure updates alpha's agent version while alpha is resting.
    state = thread.step(
      state,
      createEvent('run_1', {
        type: 'swarm.reconfigured',
        payload: {
          members: [
            {
              name: 'alpha',
              agent: { kind: 'agent', name: 'alpha', version: '2.0.0' },
              channels: ['inbox'],
              restMs: 500,
            },
          ],
          revision: 'rev_v2',
        },
        threadId: 'thr_1',
        ts: 300,
      }),
      ctx,
    )

    expect(state.members.alpha?.inbox.map((e) => e.message?.text)).toEqual(['queued while resting'])
    expect(state.members.alpha?.restUntil).toBe(1_100)
    expect(state.roster.alpha?.agent.version).toBe('2.0.0')
    expect(state.cursor).toBe('c2')
  })

  test('removes idle and mid-activation members cleanly, without retrying failed in-flight runs', async () => {
    const board = createMemoryBoard()
    const inFlightStarted = deferred<void>()
    const releaseInFlight = deferred<void>()
    const failingStarted = deferred<void>()
    const releaseFailing = deferred<void>()

    const keeper = defineAgent({ name: 'keeper', instructions: 'keeper' })
    const retiring = defineAgent({ name: 'retiring', instructions: 'retiring' })
    const idleGone = defineAgent({ name: 'idle-gone', instructions: 'idle-gone' })

    const failing = defineAgent({
      name: 'failing',
      instructions: 'failing',
      maxTurns: 1,
      resolveTools: memberTools,
    })

    const team = defineSwarm({
      name: 'team',
      pollIntervalMs: null,
      members: [
        { name: 'keeper', agent: keeper, channels: ['work'] },
        { name: 'retiring', agent: retiring, channels: ['work'] },
        { name: 'idle-gone', agent: idleGone, channels: ['idle-ch'] },
        { name: 'failing', agent: failing, channels: ['work'], retries: 3 },
      ],
    })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [
        agent({
          definitions: [keeper, retiring, idleGone, failing],
          llm: {
            complete: async (args: LlmCompleteArgs): Promise<AgentTurnResult> => {
              if (args.instructions === 'retiring') {
                inFlightStarted.resolve()
                await releaseInFlight.promise
              }

              if (args.instructions === 'failing') {
                failingStarted.resolve()
                await releaseFailing.promise

                // Return a tool call on turn 1 of maxTurns: 1 -> fails the run.
                return {
                  message: {
                    role: 'assistant',
                    content: '',
                    toolCalls: [{ id: 'f1', name: 'board_read', arguments: { channel: 'work' } }],
                  },
                  toolCalls: [{ id: 'f1', name: 'board_read', arguments: { channel: 'work' } }],
                }
              }

              return {
                message: { role: 'assistant', content: 'done' },
                done: true,
                output: { text: 'done' },
              }
            },
          },
        }),
        swarm({ definitions: [team], board }),
      ],
    })

    const status = () => looms.project(RUN, swarmStatus)

    try {
      await ensureSwarm(looms, team, RUN)

      // Wake idle-gone once and let it go idle before removing it.
      await board.post({ by: 'dana', channel: 'idle-ch', text: 'warmup' })
      await looms.signal(RUN, [nudge()])

      await until(
        () => status().then((view) => view.members['idle-gone']?.lastOutcome === 'completed'),
        'idle-gone finished its first run',
      )

      // Trigger retiring and failing so both are mid-activation.
      await board.post({ by: 'dana', channel: 'work', text: 'start work' })
      await looms.signal(RUN, [nudge()])

      await Promise.all([inFlightStarted.promise, failingStarted.promise])

      // Remove idle-gone (idle), retiring (active, will succeed), and failing (active, will fail).
      await looms.signal(RUN, [
        reconfigure({
          revision: 'slim',
          members: [{ name: 'keeper', agent: keeper, channels: ['work'] }],
        }),
      ])

      await until(() => status().then((view) => view.revision === 'slim'), 'slim roster applied')

      // Post new activity mentioning all removed members while retiring & failing are still running.
      await board.post({
        by: 'dana',
        channel: 'idle-ch',
        text: '@idle-gone @retiring @failing are you still here?',
      })

      await looms.signal(RUN, [nudge()])

      // Release both in-flight runs: retiring completes, failing hits maxTurns and fails.
      releaseInFlight.resolve()
      releaseFailing.resolve()

      await until(
        () =>
          status().then(
            (view) =>
              view.members.retiring?.lastOutcome === 'completed' &&
              view.members.failing?.lastOutcome === 'failed',
          ),
        'removed in-flight runs settled',
      )

      // Post more messages on their old channels & mention them directly to prove they never wake.
      await board.post({
        by: 'dana',
        channel: 'work',
        text: '@retiring @failing @idle-gone second wave',
      })

      await looms.signal(RUN, [nudge()])

      await until(
        () =>
          status().then(
            (view) =>
              view.members.keeper?.activations === 2 && view.members.keeper.status === 'idle',
          ),
        'keeper handled second wave',
      )

      await Bun.sleep(100)

      const view = await status()

      // None of the removed members were woken again, and failing was NOT retried despite retries: 3.
      expect(view.members['idle-gone']?.activations).toBe(1)
      expect(view.members.retiring?.activations).toBe(1)
      expect(view.members.failing?.activations).toBe(1)
      expect(view.members.failing?.lastOutcome).toBe('failed')
      expect(view.roster).toEqual([{ name: 'keeper', channels: ['work'] }])

      // Inspect internal SwarmState via foldRun: removed members are completely gone from state.members.
      const events = await looms.getEvents(RUN)
      const { runtime } = await looms.ready()
      const folded = foldRun(events, runtime.registry, { runId: RUN })
      const rootThread = folded.threads[folded.rootThreadId ?? '']

      expect(rootThread?.state).toMatchObject({
        revision: 'slim',
        roster: { keeper: { name: 'keeper', channels: ['work'] } },
      })

      const stateJson = stringifyJson(rootThread?.state)

      expect(stateJson).not.toContain('"retiring"')
      expect(stateJson).not.toContain('"failing"')
      expect(stateJson).not.toContain('"idle-gone"')

      // Replay determinism: folding the same event history twice yields byte-identical JSON.
      const replayed = foldRun(events, runtime.registry, { runId: RUN })

      expect(stringifyJson(folded)).toBe(stringifyJson(replayed))
    } finally {
      await looms.stop()
    }
  })

  test('replay determinism holds across interleaved pulls, reconfigures, and settlements', async () => {
    const board = createMemoryBoard()
    const alpha = defineAgent({ name: 'alpha', version: '1.0.0', instructions: 'alpha' })
    const beta = defineAgent({ name: 'beta', version: '1.0.0', instructions: 'beta' })

    const initial = defineSwarm({
      name: 'evolving',
      pollIntervalMs: null,
      instructions: 'phase 1',
      members: [{ name: 'alpha', agent: alpha, channels: ['ch1'] }],
    })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [agent({ definitions: [alpha, beta] }), swarm({ definitions: [initial], board })],
    })

    const status = () => looms.project(RUN, swarmStatus)

    try {
      await ensureSwarm(looms, initial, RUN)
      await board.post({ by: 'dana', channel: 'ch1', text: 'msg 1' })
      await looms.signal(RUN, [nudge()])

      await until(
        () => status().then((view) => view.members.alpha?.lastOutcome === 'completed'),
        'alpha ran in phase 1',
      )

      await looms.signal(RUN, [
        reconfigure({
          revision: 'p2',
          instructions: 'phase 2',
          members: [
            { name: 'alpha', agent: alpha, channels: ['ch1'] },
            { name: 'beta', agent: beta, channels: ['ch2'], description: 'handles ch2' },
          ],
        }),
      ])

      await board.post({ by: 'dana', channel: 'ch2', text: 'msg 2' })
      await looms.signal(RUN, [nudge()])

      await until(
        () => status().then((view) => view.members.beta?.lastOutcome === 'completed'),
        'beta ran in phase 2',
      )

      await looms.signal(RUN, [
        reconfigure({
          revision: 'p3',
          instructions: null,
          members: [{ name: 'beta', agent: beta, channels: ['ch1', 'ch2'] }],
        }),
      ])

      await board.post({ by: 'dana', channel: 'ch1', text: 'msg 3' })
      await looms.signal(RUN, [nudge()])

      await until(
        () =>
          status().then(
            (view) => view.members.beta?.activations === 2 && view.members.beta.status === 'idle',
          ),
        'beta ran in phase 3',
      )

      const events = await looms.getEvents(RUN)
      const { runtime } = await looms.ready()
      const first = foldRun(events, runtime.registry, { runId: RUN })
      const second = foldRun(events, runtime.registry, { runId: RUN })

      expect(stringifyJson(first)).toBe(stringifyJson(second))
      expect(events.filter((event) => event.type === 'swarm.reconfigured')).toHaveLength(2)

      // Also verify that step() never depends on definitions.get() after initialState:
      // replay the full event stream with a store that returns the initial definition ONLY once.
      let getCount = 0
      const baseStore = makeDefinitionStore('swarm', [initial])

      const countingStore: typeof baseStore = {
        ...baseStore,
        get: (name, version) => {
          getCount += 1

          return baseStore.get(name, version)
        },
      }

      const thread = createSwarmThread(countingStore)
      const rootThread = first.threads[first.rootThreadId ?? '']

      const ctx: ThreadContext = {
        runId: RUN,
        threadId: first.rootThreadId ?? 'thr_root',
        parentThreadId: null,
        ids: typeIds,
      }

      let state = thread.initialState({
        ...ctx,
        definitionName: initial.name,
        definitionVersion: initial.version,
        input: {},
      })

      expect(getCount).toBe(1)

      for (const event of events) {
        state = thread.step(state, event, ctx)
      }

      // definitions.get() was never called during step() across all pulls, reconfigures, and settlements!
      expect(getCount).toBe(1)
      expect(stringifyJson(state)).toBe(stringifyJson(rootThread?.state))
    } finally {
      await looms.stop()
    }
  })

  test('ignores invalid reconfigure payloads defensively in reducer and projection', () => {
    const alpha = defineAgent({ name: 'alpha', instructions: 'alpha' })

    const desk = defineSwarm({
      name: 'desk',
      pollIntervalMs: null,
      members: [{ name: 'alpha', agent: alpha, channels: ['inbox'] }],
    })

    const thread = createSwarmThread(makeDefinitionStore('swarm', [desk]))

    const ctx: ThreadContext = {
      runId: 'run_1',
      threadId: 'thr_1',
      parentThreadId: null,
      ids: typeIds,
    }

    const start = thread.initialState({
      ...ctx,
      definitionName: desk.name,
      definitionVersion: desk.version,
      input: {},
    })

    const badEvent = createEvent('run_1', {
      type: 'swarm.reconfigured',
      payload: {
        members: [{ name: 'INVALID', agent: { kind: 'agent', name: 'alpha' } }],
        revision: 'bad',
      },
      threadId: 'thr_1',
      ts: 100,
    })

    expect(thread.step(start, badEvent, ctx)).toBe(start)

    const statusStart = swarmStatus.initialState

    expect(swarmStatus.reduce(statusStart, badEvent)).toBe(statusStart)

    // Also ignored when swarm is halted/invalid.
    const invalidState = { ...start, invalid: 'board_denied' }

    const validEvent = createEvent('run_1', {
      type: 'swarm.reconfigured',
      payload: {
        members: [{ name: 'alpha', agent: { kind: 'agent', name: 'alpha' } }],
        revision: 'ok',
      },
      threadId: 'thr_1',
      ts: 200,
    })

    expect(thread.step(invalidState, validEvent, ctx)).toBe(invalidState)
  })

  test('detects pre-reconfigure swarm snapshots missing roster under replay and fail policies', async () => {
    const store = await Effect.runPromise(makeMemoryEventStore)
    const snapshots = await Effect.runPromise(makeMemorySnapshotStore)
    const board = createMemoryBoard()

    const alpha = defineAgent({
      name: 'alpha',
      instructions: 'alpha',
      runTurn: () => ({ message: { role: 'assistant', content: 'ok' }, done: true, output: 'ok' }),
    })

    const desk = defineSwarm({
      name: 'desk',
      pollIntervalMs: null,
      members: [{ name: 'alpha', agent: alpha, channels: ['inbox'] }],
    })

    const modules = () => [
      agent({ definitions: [alpha] }),
      swarm({ definitions: [desk], board: () => board }),
    ]

    const first = createLooms({
      modules: modules(),
      store,
      snapshotStore: snapshots,
      snapshotEvery: 1,
    })

    const { runId, threadId } = await first.start(desk, { board: 'desk-board' })
    await first.stop()

    // Simulate a persisted pre-0.37.0 swarm snapshot without roster/instructions/pollIntervalMs/revision.
    const saved = await Effect.runPromise(snapshots.loadLatest(runId))
    expect(saved._tag).toBe('Some')

    if (saved._tag !== 'Some') {
      return
    }

    const thread = saved.value.state.threads[threadId]
    expect(thread).toBeDefined()
    expect(Predicate.isObject(thread?.state)).toBe(true)

    if (!thread || !Predicate.isObject(thread.state)) {
      return
    }

    const {
      roster: _roster,
      instructions: _instructions,
      pollIntervalMs: _pollIntervalMs,
      revision: _revision,
      ...legacySwarmState
    } = thread.state

    const staleRunState = {
      ...saved.value.state,
      threads: {
        ...saved.value.state.threads,
        [threadId]: { ...thread, state: legacySwarmState },
      },
    }

    await Effect.runPromise(
      snapshots.save({
        ...saved.value,
        state: staleRunState,
        stateHash: hashRunState(staleRunState),
      }),
    )

    // Strict mode fails clearly with StaleSnapshotError instead of TypeError on Object.values(state.roster).
    const strict = createLooms({
      modules: modules(),
      store,
      snapshotStore: snapshots,
      onStaleSnapshot: 'fail',
    })

    let caught: unknown

    try {
      await strict.signal(runId, [nudge()])
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(StaleSnapshotError)

    if (caught instanceof StaleSnapshotError) {
      expect(caught.kind).toBe('swarm')
      expect(caught.reason).toContain('roster')
    }

    await strict.stop()

    // Default replay mode discards the stale snapshot, replays the log, and nudges cleanly.
    const recovered = createLooms({
      modules: modules(),
      store,
      snapshotStore: snapshots,
    })

    const nextState = await recovered.signal(runId, [nudge()])
    const restoredThread = nextState.threads[threadId]
    expect(Predicate.isObject(restoredThread?.state)).toBe(true)

    if (Predicate.isObject(restoredThread?.state)) {
      expect(Predicate.isObject(restoredThread.state.roster)).toBe(true)
    }

    await recovered.stop()
  })
})
