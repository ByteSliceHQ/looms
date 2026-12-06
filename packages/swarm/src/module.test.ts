import { describe, expect, test } from 'bun:test'

import { agent, defineAgent, type AgentTurnContext, type ToolCall } from '@looms/agent'
import { foldRun, stringifyJson } from '@looms/core'
import { createLooms } from '@looms/runtime'
import { moduleConformance } from '@looms/testing'

import type { MessageBoard } from './board'
import { defineSwarm, readActivation } from './definitions'
import { activationRunId } from './effects'
import { ensureSwarm } from './ensure'
import { createMemoryBoard } from './memory-board'
import { swarm } from './module'
import { swarmStatus } from './projections'
import { nudge, stop } from './signals'
import { concerns } from './threads'
import { memberTools } from './tools'

const triage = defineAgent({
  name: 'triage',
  instructions: 'triage',
  resolveTools: memberTools,
})

const fixer = defineAgent({
  name: 'fixer',
  instructions: 'fixer',
  resolveTools: memberTools,
})

const ops = defineSwarm({
  name: 'ops',
  pollIntervalMs: null,
  members: [
    { name: 'triage', agent: triage, channels: ['support/'], description: 'Sorts incoming work' },
    { name: 'fixer', agent: fixer, description: 'Fixes what triage hands over' },
  ],
})

/** Triage turns a report into a task for the fixer. The fixer claims it and completes it. */
function script(ctx: AgentTurnContext): ToolCall[] | undefined {
  const results = ctx.messages.filter((message) => message.role === 'tool')
  const prompt = ctx.messages.find((message) => message.role === 'user')?.content ?? ''

  if (ctx.instructions === 'triage') {
    return results.length > 0
      ? undefined
      : [
          {
            id: 'triage_1',
            name: 'board_create_task',
            arguments: { channel: 'support', text: 'fix the login page', for: 'fixer' },
          },
        ]
  }

  const task = /task \[(msg_\d+)\]/.exec(prompt)?.[1] ?? ''

  if (results.length === 0) {
    return [{ id: 'fixer_1', name: 'board_claim_task', arguments: { task } }]
  }

  if (results.length === 1) {
    const token = /"token":"([^"]+)"/.exec(results[0]?.content ?? '')?.[1] ?? ''

    return [
      {
        id: 'fixer_2',
        name: 'board_settle_task',
        arguments: { task, token, outcome: 'completed', note: 'patched' },
      },
    ]
  }

  return undefined
}

function hostFor(board: MessageBoard) {
  return createLooms({
    maxWakeIterations: 2_000,
    modules: [
      agent({ definitions: [triage, fixer], llmPolicy: { toolCallsFor: script } }),
      swarm({ definitions: [ops], board }),
    ],
  })
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000

  while (Date.now() < deadline) {
    if (await check()) {
      return
    }

    await Bun.sleep(10)
  }

  throw new Error(`timed out waiting until ${what}`)
}

describe('swarm module', () => {
  test('conforms and folds its examples', () => {
    expect(moduleConformance(swarm({ definitions: [ops] }))).toEqual([])
  })

  test('rejects member names that cannot be mentioned', () => {
    expect(() =>
      defineSwarm({ name: 'bad', members: [{ name: 'Triage Bot', agent: triage }] }),
    ).toThrow('lowercase')

    expect(() =>
      defineSwarm({
        name: 'bad',
        members: [
          { name: 'triage', agent: triage },
          { name: 'triage', agent: fixer },
        ],
      }),
    ).toThrow('twice')
  })

  test('wakes members for mentions, assigned tasks, and their channels only', () => {
    const [listener, worker] = ops.members
    const base = { cursor: '1', at: 0 }

    const message = {
      id: 'msg_1',
      channel: 'support/billing',
      text: 'hello',
      by: 'dana',
      re: null,
      mentions: [],
      labels: {},
      createdAt: 0,
    }

    const task = {
      id: 'msg_2',
      channel: 'eng',
      text: 'x',
      by: 'triage',
      for: 'fixer',
      needs: [],
      state: 'ready' as const,
      holder: null,
      epoch: 0,
      leaseUntil: null,
      note: null,
      createdAt: 0,
      updatedAt: 0,
    }

    const posted = { ...base, type: 'message.posted' as const, by: 'dana', message }

    expect(concerns(listener!, posted)).toBe(true)
    expect(concerns(worker!, posted)).toBe(false)

    expect(concerns(worker!, { ...posted, message: { ...message, mentions: ['fixer'] } })).toBe(
      true,
    )

    expect(concerns(listener!, { ...posted, by: 'triage' })).toBe(false)

    const created = { ...base, type: 'task.created' as const, by: 'triage', task }

    expect(concerns(worker!, created)).toBe(true)
    expect(concerns(listener!, created)).toBe(false)
    expect(concerns(worker!, { ...created, task: { ...task, state: 'waiting' } })).toBe(false)
    expect(concerns(worker!, { ...created, type: 'task.claimed' })).toBe(false)
  })

  test('members hand work to each other through the board', async () => {
    const board = createMemoryBoard()
    const looms = hostFor(board)

    try {
      expect(await ensureSwarm(looms, ops, 'swarm_acme', { board: 'acme' })).toBe('started')
      expect(await ensureSwarm(looms, ops, 'swarm_acme', { board: 'acme' })).toBe('running')

      await board.post({ by: 'dana', channel: 'support', text: 'nobody can log in' })
      await looms.signal('swarm_acme', [nudge()])

      await until(
        () => board.tasks({ state: 'completed' }).then((tasks) => tasks.length === 1),
        'the fixer completed the task',
      )

      const [task] = await board.tasks()

      expect(task).toMatchObject({ by: 'triage', for: 'fixer', note: 'patched', holder: null })

      await until(
        () =>
          looms
            .project('swarm_acme', swarmStatus)
            .then((view) => view.members.fixer?.status === 'idle'),
        'the fixer went idle',
      )

      const view = await looms.project('swarm_acme', swarmStatus)

      expect(view.board).toBe('acme')
      expect(view.members.triage).toMatchObject({ activations: 1, lastOutcome: 'completed' })

      expect(view.members.fixer).toMatchObject({
        activations: 1,
        lastOutcome: 'completed',
        runId: activationRunId({ swarmRunId: 'swarm_acme', member: 'fixer', activation: 1 }),
      })

      // The member's own run records what it did on the board.
      const fixerEvents = await looms.getEvents(
        activationRunId({ swarmRunId: 'swarm_acme', member: 'fixer', activation: 1 }),
      )

      const types = fixerEvents.map((event) => event.type)

      expect(types).toContain('swarm.task.claimed')
      expect(types).toContain('swarm.task.settled')

      const events = await looms.getEvents('swarm_acme')
      const { runtime } = await looms.ready()
      const first = foldRun(events, runtime.registry, { runId: 'swarm_acme' })
      const second = foldRun(events, runtime.registry, { runId: 'swarm_acme' })

      expect(stringifyJson(first)).toBe(stringifyJson(second))

      await looms.signal('swarm_acme', [stop()])

      await until(
        () =>
          looms.project('swarm_acme', swarmStatus).then((current) => current.status === 'stopped'),
        'the swarm stopped',
      )

      // A stopped swarm keeps its run open, so the same run id can start again.
      expect((await looms.getRun('swarm_acme')).status).toBe('running')
    } finally {
      await looms.stop()
    }
  })

  test('members see and pass on the files attached to messages', async () => {
    const shot = { id: 'files/login', mediaType: 'image/png', name: 'login.png' }
    const seen: Array<{ role: string; files: string[] }> = []

    const viewer = defineAgent({
      name: 'viewer',
      instructions: 'viewer',
      resolveTools: memberTools,
    })

    const desk = defineSwarm({
      name: 'desk',
      pollIntervalMs: null,
      members: [{ name: 'viewer', agent: viewer }],
    })

    const board = createMemoryBoard()

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [
        agent({
          definitions: [viewer],
          llmPolicy: {
            toolCallsFor: (ctx) => {
              const results = ctx.messages.filter((message) => message.role === 'tool')

              seen.length = 0

              for (const message of ctx.messages) {
                if (message.attachments) {
                  seen.push({
                    role: message.role,
                    files: message.attachments.map((file) => file.id),
                  })
                }
              }

              if (results.length === 0) {
                return [{ id: 'view_1', name: 'board_view', arguments: { message: 'msg_1' } }]
              }

              return results.length === 1
                ? [
                    {
                      id: 'reply_1',
                      name: 'board_reply',
                      arguments: { to: 'msg_1', text: 'annotated', attachments: [shot] },
                    },
                  ]
                : undefined
            },
          },
        }),
        swarm({ definitions: [desk], board }),
      ],
    })

    try {
      await ensureSwarm(looms, desk, 'swarm_desk')

      await board.post({
        by: 'dana',
        channel: 'support',
        text: '@viewer what is wrong here?',
        attachments: [shot],
      })

      await looms.signal('swarm_desk', [nudge()])

      await until(
        () => board.messages({ thread: 'msg_1' }).then((thread) => thread.length === 2),
        'the viewer replied',
      )

      const [, reply] = await board.messages({ thread: 'msg_1' })

      expect(reply).toMatchObject({ by: 'viewer', text: 'annotated', attachments: [shot] })

      // The file came with the wake-up message and again with the board_view result.
      expect(seen).toEqual([
        { role: 'user', files: ['files/login'] },
        { role: 'tool', files: ['files/login'] },
      ])

      const run = await looms.getEvents(
        activationRunId({ swarmRunId: 'swarm_desk', member: 'viewer', activation: 1 }),
      )

      const start = readActivation(run[0]?.payload.input)

      expect(start?.attachments).toEqual([shot])
      expect(start?.prompt).toContain('login.png (image/png, id "files/login")')
    } finally {
      await looms.stop()
    }
  })

  test('polls the board when nothing nudges it', async () => {
    const board = createMemoryBoard()
    const lone = defineAgent({ name: 'poller', instructions: 'poller' })

    const polling = defineSwarm({
      name: 'polling',
      pollIntervalMs: 20,
      members: [{ name: 'poller', agent: lone }],
    })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [agent({ definitions: [lone] }), swarm({ definitions: [polling], board })],
    })

    try {
      await looms.start(polling, null, { runId: 'swarm_polling' })
      await board.post({ by: 'dana', channel: 'general', text: 'not for anyone' })
      await board.post({ by: 'dana', channel: 'general', text: '@poller are you there?' })

      await until(
        () =>
          looms
            .project('swarm_polling', swarmStatus)
            .then((view) => view.members.poller?.lastOutcome === 'completed'),
        'the poll woke the member',
      )

      const run = await looms.getRun(
        activationRunId({ swarmRunId: 'swarm_polling', member: 'poller', activation: 1 }),
      )

      const input = readActivation(run.threads[run.rootThreadId ?? '']?.input)

      expect(input?.swarm).toMatchObject({ board: 'swarm_polling', member: 'poller' })
      expect(input?.events.map((event) => event.message?.text)).toEqual(['@poller are you there?'])
    } finally {
      await looms.stop()
    }
  })

  test('a member renews, cancels and reopens tasks from its tools', async () => {
    const board = createMemoryBoard()

    const keeper = defineAgent({
      name: 'keeper',
      instructions: 'keeper',
      resolveTools: memberTools,
    })

    const tending = defineSwarm({
      name: 'tending',
      pollIntervalMs: null,
      members: [{ name: 'keeper', agent: keeper }],
    })

    const held = await board.createTask({ by: 'dana', channel: 'eng', text: 'long job' })
    const stale = await board.createTask({ by: 'dana', channel: 'eng', text: 'no longer wanted' })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [
        agent({
          definitions: [keeper],
          llmPolicy: {
            toolCallsFor: (ctx) => {
              const results = ctx.messages.filter((message) => message.role === 'tool')
              const token = /"token":"([^"]+)"/.exec(results[0]?.content ?? '')?.[1] ?? ''

              const steps: ToolCall[] = [
                {
                  id: 'k1',
                  name: 'board_claim_task',
                  arguments: { task: held.id, leaseMs: 60_000 },
                },
                {
                  id: 'k2',
                  name: 'board_renew_task',
                  arguments: { task: held.id, token, leaseMs: 3_600_000 },
                },
                {
                  id: 'k3',
                  name: 'board_cancel_task',
                  arguments: { task: stale.id, note: 'dropped' },
                },
                {
                  id: 'k4',
                  name: 'board_reopen_task',
                  arguments: { task: stale.id, note: 'wanted' },
                },
              ]

              const next = steps[results.length]

              return next ? [next] : undefined
            },
          },
        }),
        swarm({ definitions: [tending], board }),
      ],
    })

    try {
      await ensureSwarm(looms, tending, 'swarm_tending')
      await board.post({ by: 'dana', channel: 'eng', text: '@keeper tend the queue' })
      await looms.signal('swarm_tending', [nudge()])

      await until(
        () =>
          looms
            .project('swarm_tending', swarmStatus)
            .then((view) => view.members.keeper?.lastOutcome === 'completed'),
        'the keeper finished',
      )

      const types = (
        await looms.getEvents(
          activationRunId({ swarmRunId: 'swarm_tending', member: 'keeper', activation: 1 }),
        )
      ).map((event) => event.type)

      expect(types).toContain('swarm.task.renewed')
      expect(types).toContain('swarm.task.canceled')
      expect(types).toContain('swarm.task.reopened')

      const [first, second] = await board.tasks()

      expect(first).toMatchObject({ state: 'claimed', holder: 'keeper' })
      expect((first?.leaseUntil ?? 0) - Date.now()).toBeGreaterThan(3_000_000)
      expect(second).toMatchObject({ state: 'ready', note: 'wanted' })
    } finally {
      await looms.stop()
    }
  })

  test('a resting member is woken once for what arrived while it rested', async () => {
    const board = createMemoryBoard()
    const calm = defineAgent({ name: 'calm', instructions: 'calm' })

    const resting = defineSwarm({
      name: 'resting',
      pollIntervalMs: null,
      members: [{ name: 'calm', agent: calm, channels: ['inbox'], restMs: 300 }],
    })

    expect(() =>
      defineSwarm({ name: 'bad', members: [{ name: 'calm', agent: calm, restMs: 0 }] }),
    ).toThrow('restMs')

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [agent({ definitions: [calm] }), swarm({ definitions: [resting], board })],
    })

    const status = () => looms.project('swarm_resting', swarmStatus)

    try {
      await ensureSwarm(looms, resting, 'swarm_resting')
      await board.post({ by: 'dana', channel: 'inbox', text: 'first' })
      await looms.signal('swarm_resting', [nudge()])

      await until(
        () => status().then((view) => view.members.calm?.lastOutcome === 'completed'),
        'the first activation finished',
      )

      await board.post({ by: 'dana', channel: 'inbox', text: 'second' })
      await looms.signal('swarm_resting', [nudge()])
      await board.post({ by: 'dana', channel: 'inbox', text: 'third' })
      await looms.signal('swarm_resting', [nudge()])
      await Bun.sleep(100)

      // Still resting: the new posts wait in the inbox.
      expect((await status()).members.calm?.activations).toBe(1)

      // No nudge follows: the swarm wakes the member itself when the rest ends.
      await until(
        () => status().then((view) => view.members.calm?.activations === 2),
        'the rest ended',
      )

      const run = await looms.getRun(
        activationRunId({ swarmRunId: 'swarm_resting', member: 'calm', activation: 2 }),
      )

      const input = readActivation(run.threads[run.rootThreadId ?? '']?.input)

      expect(input?.events.map((event) => event.message?.text)).toEqual(['second', 'third'])
    } finally {
      await looms.stop()
    }
  })

  test('a member whose run failed is woken again for the same activity, then no more', async () => {
    const board = createMemoryBoard()

    // Runs out of turns the first time it is woken, and finishes once told that it did.
    const slow = defineAgent({
      name: 'slow',
      instructions: 'slow',
      maxTurns: 2,
      resolveTools: memberTools,
    })

    // Never finishes.
    const stuck = defineAgent({
      name: 'stuck',
      instructions: 'stuck',
      maxTurns: 2,
      resolveTools: memberTools,
    })

    const retrying = defineSwarm({
      name: 'retrying',
      pollIntervalMs: null,
      members: [
        { name: 'slow', agent: slow, channels: ['inbox'] },
        { name: 'stuck', agent: stuck, channels: ['inbox'], retries: 1 },
      ],
    })

    expect(() =>
      defineSwarm({ name: 'bad', members: [{ name: 'slow', agent: slow, retries: -1 }] }),
    ).toThrow('retries')

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [
        agent({
          definitions: [slow, stuck],
          llmPolicy: {
            toolCallsFor: (ctx) => {
              const prompt = ctx.messages.find((message) => message.role === 'user')?.content ?? ''

              const turn = ctx.messages.filter((message) => message.role === 'tool').length

              return ctx.instructions === 'slow' && prompt.includes('ended before it finished')
                ? undefined
                : [{ id: `read_${turn}`, name: 'board_read', arguments: { channel: 'inbox' } }]
            },
          },
        }),
        swarm({ definitions: [retrying], board }),
      ],
    })

    const status = () => looms.project('swarm_retrying', swarmStatus)

    const activation = async (member: string, count: number) => {
      const run = await looms.getRun(
        activationRunId({ swarmRunId: 'swarm_retrying', member, activation: count }),
      )

      return readActivation(run.threads[run.rootThreadId ?? '']?.input)
    }

    try {
      await ensureSwarm(looms, retrying, 'swarm_retrying')
      await board.post({ by: 'dana', channel: 'inbox', text: 'count the stock' })
      await looms.signal('swarm_retrying', [nudge()])

      await until(
        () =>
          status().then(
            (view) =>
              view.members.slow?.activations === 2 &&
              view.members.slow.lastOutcome === 'completed' &&
              view.members.stuck?.activations === 2 &&
              view.members.stuck.lastOutcome === 'failed',
          ),
        'both members were woken a second time and settled',
      )

      const first = await activation('slow', 1)
      const second = await activation('slow', 2)

      expect(first?.prompt).not.toContain('ended before it finished')
      expect(second?.prompt).toContain('ended before it finished')
      expect(second?.prompt).toContain('stopped after 2 turns without finishing')
      expect(second?.events.map((event) => event.message?.text)).toEqual(['count the stock'])

      // Nothing new reaches the board, so the member out of retries is left alone.
      await looms.signal('swarm_retrying', [nudge()])
      await Bun.sleep(150)

      const view = await status()

      expect(view.members.slow?.activations).toBe(2)
      expect(view.members.stuck?.activations).toBe(2)
      expect(view.members.stuck?.lastError).toContain('without finishing: its limit is maxTurns')

      // Something new wakes it as before, with its retries to spend again.
      await board.post({ by: 'dana', channel: 'inbox', text: 'count it again' })
      await looms.signal('swarm_retrying', [nudge()])

      await until(
        () => status().then((latest) => latest.members.stuck?.activations === 4),
        'the member was woken for the new post and once more',
      )

      expect((await activation('stuck', 3))?.prompt).not.toContain('ended before it finished')
    } finally {
      await looms.stop()
    }
  })

  test('a refused board call reaches the agent as a tool error', async () => {
    const board = createMemoryBoard()
    const lone = defineAgent({ name: 'lone', instructions: 'lone', resolveTools: memberTools })

    const solo = defineSwarm({
      name: 'solo',
      pollIntervalMs: null,
      members: [{ name: 'lone', agent: lone, channels: ['inbox'] }],
    })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [
        agent({
          definitions: [lone],
          llmPolicy: {
            toolCallsFor: (ctx) =>
              ctx.messages.some((message) => message.role === 'tool')
                ? undefined
                : [{ id: 'lone_1', name: 'board_reply', arguments: { to: 'msg_404', text: 'hi' } }],
          },
        }),
        swarm({ definitions: [solo], board }),
      ],
    })

    try {
      await board.post({ by: 'dana', channel: 'inbox', text: 'anyone there?' })
      await looms.start(solo, null, { runId: 'swarm_solo' })

      const memberRun = activationRunId({ swarmRunId: 'swarm_solo', member: 'lone', activation: 1 })

      await until(
        () => looms.getRun(memberRun).then((state) => state.status === 'completed'),
        'the member finished',
      )

      const events = await looms.getEvents(memberRun)
      const rejected = events.find((event) => event.type === 'swarm.call.rejected')
      const result = events.find((event) => event.type === 'agent.tool.result')

      expect(rejected?.payload).toMatchObject({ code: 'message_not_found' })
      expect(result?.payload).toMatchObject({ name: 'board_reply', error: 'No message "msg_404"' })
    } finally {
      await looms.stop()
    }
  })
})
