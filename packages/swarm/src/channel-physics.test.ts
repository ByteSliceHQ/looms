import { describe, expect, test } from 'bun:test'

import { agent, defineAgent, type AgentTurnContext, type ToolCall } from '@looms/agent'
import { createLooms } from '@looms/runtime'

import {
  type BoardEvent,
  type BoardMessage,
  type ChannelConfig,
  resolveChannelConfig,
} from './board'
import { boardChannelPhysicsConformance } from './conformance'
import { defineSwarm, toMemberConfig } from './definitions'
import { ensureSwarm } from './ensure'
import { createMemoryBoard } from './memory-board'
import { swarm } from './module'
import { swarmStatus } from './projections'
import { activationPrompt } from './prompt'
import { boardHandler, remoteBoard } from './remote-board'
import { nudge } from './signals'
import { concerns } from './threads'
import { memberTools } from './tools'

const CHANNELS: readonly ChannelConfig[] = [
  { name: 'facts', mode: 'knowledge', description: 'Canonical property facts' },
  { name: 'needs-owner', mode: 'human_only', description: 'Questions for the host' },
  {
    name: 'inquiries',
    mode: 'threads',
    description: 'Guest inquiries',
    maxPeerHops: 2,
    maxWake: 1,
  },
  { name: 'activity', mode: 'log', description: 'Quiet operational ledger' },
]

function baseMessage(overrides: Partial<BoardMessage>): BoardMessage {
  return {
    id: 'msg_1',
    channel: 'inquiries',
    text: 'hello',
    by: 'guest',
    byKind: 'person',
    re: null,
    mentions: [],
    wake: [],
    labels: {},
    attachments: [],
    createdAt: 1_000,
    ...overrides,
  }
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000

  while (Date.now() < deadline) {
    if (await check()) {
      return
    }

    await Bun.sleep(10)
  }

  throw new Error(`timed out waiting until ${what}`)
}

describe('channel physics conformance', () => {
  test('memory board passes channel physics conformance', async () => {
    const failures = await boardChannelPhysicsConformance((clock, channels) =>
      createMemoryBoard({ ...clock, channels }),
    )

    expect(failures).toEqual([])
  })

  test('remote board over HTTP passes channel physics conformance', async () => {
    const failures = await boardChannelPhysicsConformance((clock, channels) => {
      const local = createMemoryBoard({ ...clock, channels })
      const handle = boardHandler(() => local)

      return remoteBoard({ url: 'https://board.test/rpc', fetch: handle })
    })

    expect(failures).toEqual([])
  })
})

describe('resolveChannelConfig', () => {
  test('exact match beats longest prefix match and defaults to threads', () => {
    const configs: readonly ChannelConfig[] = [
      { name: 'support/', mode: 'threads', maxPeerHops: 6 },
      { name: 'support/escalations', mode: 'human_only' },
    ]

    expect(resolveChannelConfig(configs, 'support/billing').mode).toBe('threads')
    expect(resolveChannelConfig(configs, 'support/billing').maxPeerHops).toBe(6)
    expect(resolveChannelConfig(configs, 'support/escalations').mode).toBe('human_only')
    expect(resolveChannelConfig(configs, 'unknown').mode).toBe('threads')
    expect(resolveChannelConfig(configs, 'unknown').maxPeerHops).toBe(4)
  })
})

describe('concerns() channel physics wake routing', () => {
  const concierge = {
    name: 'concierge',
    agent: { kind: 'agent', name: 'concierge' },
    channels: ['inquiries', 'facts'],
  }

  const rateKeeper = {
    name: 'rate-keeper',
    agent: { kind: 'agent', name: 'rate-keeper' },
    channels: ['pricing', 'facts'],
  }

  test('prose @mentions do not wake members when wake is empty', () => {
    const event: BoardEvent = {
      cursor: '1',
      type: 'message.posted',
      at: 1_000,
      by: 'concierge',
      message: baseMessage({
        by: 'concierge',
        byKind: 'member',
        re: 'msg_root',
        text: 'Policy only — I get the fee from @rate-keeper ladder.',
        mentions: ['rate-keeper'],
        wake: [],
      }),
      threadAuthor: 'guest',
      lastMemberBy: 'concierge',
      threadPeerHops: 1,
    }

    expect(concerns(rateKeeper, event, CHANNELS)).toBe(false)
    expect(concerns(concierge, event, CHANNELS)).toBe(false)
  })

  test('explicit wake wakes the named member on a thread reply, unless peerHops hit cap', () => {
    const allowed: BoardEvent = {
      cursor: '2',
      type: 'message.posted',
      at: 1_000,
      by: 'concierge',
      message: baseMessage({
        by: 'concierge',
        byKind: 'member',
        re: 'msg_root',
        text: 'Need quote for Dec 18-22',
        mentions: [],
        wake: ['rate-keeper'],
      }),
      threadPeerHops: 1,
    }

    expect(concerns(rateKeeper, allowed, CHANNELS)).toBe(true)

    const capped: BoardEvent = { ...allowed, threadPeerHops: 2 }

    expect(concerns(rateKeeper, capped, CHANNELS)).toBe(false)
  })

  test('log channels and reactions never wake anyone', () => {
    const logEvent: BoardEvent = {
      cursor: '3',
      type: 'message.posted',
      at: 1_000,
      by: 'owner',
      message: baseMessage({
        channel: 'activity',
        text: 'FYI @concierge @rate-keeper',
        mentions: ['concierge', 'rate-keeper'],
        wake: ['concierge', 'rate-keeper'],
      }),
    }

    expect(concerns(concierge, logEvent, CHANNELS)).toBe(false)
    expect(concerns(rateKeeper, logEvent, CHANNELS)).toBe(false)

    const reactionEvent: BoardEvent = {
      cursor: '4',
      type: 'message.reacted',
      at: 1_000,
      by: 'rate-keeper',
      message: baseMessage({ reactions: { ack: ['rate-keeper'] } }),
    }

    expect(concerns(concierge, reactionEvent, CHANNELS)).toBe(false)
  })

  test('knowledge channels stay silent on member edits and wake subscribers on human edits', () => {
    const memberEdit: BoardEvent = {
      cursor: '5',
      type: 'message.updated',
      at: 1_000,
      by: 'concierge',
      message: baseMessage({
        channel: 'facts',
        by: 'concierge',
        byKind: 'member',
        slug: 'pets',
        text: 'Dogs ok',
        wake: [],
      }),
    }

    expect(concerns(rateKeeper, memberEdit, CHANNELS)).toBe(false)

    const humanEdit: BoardEvent = {
      ...memberEdit,
      cursor: '6',
      by: 'owner',
      message: { ...memberEdit.message!, by: 'owner', byKind: 'person' },
    }

    expect(concerns(rateKeeper, humanEdit, CHANNELS)).toBe(true)
    expect(concerns(concierge, humanEdit, CHANNELS)).toBe(true)
  })

  test('human_only channels stay silent on member posts and wake original author on human reply', () => {
    const escalation: BoardEvent = {
      cursor: '7',
      type: 'message.posted',
      at: 1_000,
      by: 'rate-keeper',
      message: baseMessage({
        channel: 'needs-owner',
        by: 'rate-keeper',
        byKind: 'member',
        text: 'Need 2026 rate sheet',
        threadStatus: 'waiting_on_human',
      }),
    }

    expect(concerns(concierge, escalation, CHANNELS)).toBe(false)

    const ownerAnswer: BoardEvent = {
      cursor: '8',
      type: 'message.posted',
      at: 1_001,
      by: 'owner',
      message: baseMessage({
        id: 'msg_2',
        channel: 'needs-owner',
        by: 'owner',
        byKind: 'person',
        re: 'msg_1',
        text: 'Added rates to #facts.',
        wake: [],
      }),
      threadAuthor: 'rate-keeper',
      lastMemberBy: 'rate-keeper',
      threadPeerHops: 0,
    }

    expect(concerns(rateKeeper, ownerAnswer, CHANNELS)).toBe(true)
    expect(concerns(concierge, ownerAnswer, CHANNELS)).toBe(false)
  })
})

describe('end-to-end swarm channel physics', () => {
  test('injects knowledge index into prompts, keeps prose @mentions silent, and supports react/update/status tools', async () => {
    const prompts: Record<string, string> = {}

    const conciergeAgent = defineAgent({
      name: 'concierge',
      instructions: 'concierge',
      resolveTools: memberTools,
    })

    const rateKeeperAgent = defineAgent({
      name: 'rate-keeper',
      instructions: 'rate-keeper',
      resolveTools: memberTools,
    })

    const guestOps = defineSwarm({
      name: 'guest_ops',
      pollIntervalMs: null,
      channels: CHANNELS,
      members: [
        {
          name: 'concierge',
          agent: conciergeAgent,
          channels: ['inquiries'],
          description: 'Greets guests',
        },
        { name: 'rate-keeper', agent: rateKeeperAgent, description: 'Owns pricing' },
      ],
    })

    function script(ctx: AgentTurnContext): ToolCall[] | undefined {
      const results = ctx.messages.filter((m) => m.role === 'tool')
      const prompt = ctx.messages.find((m) => m.role === 'user')?.content ?? ''

      prompts[ctx.instructions] = prompt

      if (ctx.instructions === 'concierge') {
        if (results.length === 0) {
          // Reply citing @rate-keeper in prose WITHOUT wake -> should NOT wake rate-keeper!
          // Also react to the guest message, upsert a knowledge doc, and resolve the thread.
          const rootId = /message \[(msg_\d+)\]/.exec(prompt)?.[1] ?? 'msg_2'

          return [
            {
              id: 'c_1',
              name: 'board_reply',
              arguments: {
                to: rootId,
                text: 'Welcome! Using @rate-keeper seasonal ladder: $450/night.',
              },
            },
            {
              id: 'c_2',
              name: 'board_react',
              arguments: { message: rootId, reaction: 'done' },
            },
            {
              id: 'c_3',
              name: 'board_post',
              arguments: {
                channel: 'facts',
                slug: 'last-quote',
                summary: 'Latest inquiry quote',
                text: 'Quoted $450/night for Dec 18-22.',
              },
            },
            {
              id: 'c_4',
              name: 'board_set_thread_status',
              arguments: { thread: rootId, status: 'resolved', reason: 'Quote answered' },
            },
          ]
        }

        return undefined
      }

      return undefined
    }

    const board = createMemoryBoard({ channels: CHANNELS })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [
        agent({
          definitions: [conciergeAgent, rateKeeperAgent],
          llmPolicy: { toolCallsFor: script },
        }),
        swarm({ definitions: [guestOps], board }),
      ],
    })

    try {
      // Seed a human-verified knowledge doc before starting.
      await board.post({
        by: 'owner',
        byKind: 'person',
        channel: 'facts',
        slug: 'rates',
        summary: '2026 Winter Rates',
        text: 'Winter nightly rate is $450.',
      })

      await ensureSwarm(looms, guestOps, 'swarm_guest_ops', { board: 'guest_ops' })

      const inquiry = await board.post({
        by: 'guest',
        byKind: 'person',
        channel: 'inquiries',
        text: 'Hello! Interested in Dec 18-22.',
      })

      await looms.signal('swarm_guest_ops', [nudge()])

      await until(async () => {
        const [root] = await board.messages({ id: inquiry.id })
        return root?.threadStatus === 'resolved'
      }, 'concierge resolved the inquiry')

      await until(
        () =>
          looms
            .project('swarm_guest_ops', swarmStatus)
            .then((view) => view.members.concierge?.status === 'idle'),
        'concierge returned to idle',
      )

      // 1. Prompt included the knowledge doc index & channel directory.
      expect(prompts.concierge).toContain('Board channels:')
      expect(prompts.concierge).toContain('#facts (knowledge:')

      expect(prompts.concierge).toContain(
        '#facts/rates (rev 1, verified by human) — 2026 Winter Rates',
      )

      // 2. Prose `@rate-keeper` did NOT wake rate-keeper!
      const status = await looms.project('swarm_guest_ops', swarmStatus)

      expect(status.members['rate-keeper']).toBeUndefined()
      expect(prompts['rate-keeper']).toBeUndefined()

      // 3. Reaction, knowledge doc, and thread status persisted cleanly.
      const [root] = await board.messages({ id: inquiry.id })

      expect(root?.reactions?.done).toEqual(['concierge'])
      expect(root?.threadStatus).toBe('resolved')

      const facts = await board.messages({ channel: 'facts', rootsOnly: true })

      expect(facts.map((d) => d.slug)).toEqual(['rates', 'last-quote'])

      // 4. Activation provenance cursors are recorded on swarmStatus.recent.
      expect(status.recent[0]?.cursors?.length).toBeGreaterThan(0)
    } finally {
      await looms.stop()
    }
  })

  test('enforces canWake topology allowlists and exposes board_channels + search tools', async () => {
    const concierge = toMemberConfig({
      name: 'concierge',
      agent: { kind: 'agent', name: 'concierge' },
      channels: ['inquiries'],
      canWake: ['rate-keeper'],
    })

    const rateKeeper = toMemberConfig({
      name: 'rate-keeper',
      agent: { kind: 'agent', name: 'rate-keeper' },
      channels: ['pricing'],
    })

    const exec = toMemberConfig({
      name: 'exec',
      agent: { kind: 'agent', name: 'exec' },
      channels: ['escalations'],
    })

    const roster = {
      concierge,
      'rate-keeper': rateKeeper,
      exec,
    }

    const wakeEvent: BoardEvent = {
      cursor: '1',
      type: 'message.posted',
      at: 2_000,
      by: 'concierge',
      message: baseMessage({
        id: 'msg_2',
        channel: 'inquiries',
        by: 'concierge',
        byKind: 'member',
        re: 'msg_1',
        replyTo: 'msg_1',
        replyToBy: 'guest',
        wake: ['rate-keeper', 'exec'],
        attachments: [
          {
            id: 'att_1',
            mediaType: 'text/plain',
            name: 'quote.txt',
            preview: 'Total: $1,800 for 4 nights',
          },
        ],
      }),
    }

    expect(concerns(rateKeeper, wakeEvent, CHANNELS, roster)).toBe(true)
    expect(concerns(exec, wakeEvent, CHANNELS, roster)).toBe(false)

    // Task assignment cannot bypass canWake topology allowlists.
    const assignedTaskEvent: BoardEvent = {
      cursor: '2',
      type: 'task.created',
      at: 2_500,
      by: 'concierge',
      message: baseMessage({
        id: 'msg_3',
        channel: 'inquiries',
        by: 'concierge',
        byKind: 'member',
        text: 'Escalate to exec',
      }),
      task: {
        id: 'msg_3',
        channel: 'inquiries',
        text: 'Escalate to exec',
        by: 'concierge',
        for: 'exec',
        needs: [],
        state: 'ready',
        holder: null,
        epoch: 0,
        leaseUntil: null,
        note: null,
        createdAt: 2_500,
        updatedAt: 2_500,
      },
    }

    expect(concerns(exec, assignedTaskEvent, CHANNELS, roster)).toBe(false)

    // Human authors are never constrained by a member's canWake policy even on name collision.
    const personCollisionEvent: BoardEvent = {
      ...wakeEvent,
      cursor: '3',
      message: {
        ...wakeEvent.message!,
        byKind: 'person',
      },
    }

    expect(concerns(exec, personCollisionEvent, CHANNELS, roster)).toBe(true)

    // Prompt must not tag "(woke you)" when author's canWake disallows waking this member.
    const execPrompt = activationPrompt(
      {
        name: 'ops',
        members: [concierge, rateKeeper, exec],
        channels: CHANNELS,
      },
      exec,
      [wakeEvent],
    )

    expect(execPrompt).not.toContain('woke you')

    const promptText = activationPrompt(
      {
        name: 'ops',
        members: [concierge, rateKeeper, exec],
        channels: [...CHANNELS, { name: 'legacy', mode: 'threads', archived: true }],
      },
      concierge,
      [wakeEvent],
    )

    expect(promptText).toContain('Wake policy: you may only wake @rate-keeper.')
    expect(promptText).toContain('#legacy (threads, archived: read-only history)')
    expect(promptText).toContain('preview: "Total: $1,800 for 4 nights"')

    // End-to-end tool call for board_channels and board_read with search.
    const seenToolResults: string[] = []

    const inspector = defineAgent({
      name: 'inspector-agent',
      instructions: 'Inspect channels and search.',
      resolveTools: memberTools,
    })

    const inspectSwarm = defineSwarm({
      name: 'inspect-ops',
      pollIntervalMs: null,
      channels: CHANNELS,
      members: [{ name: 'inspector', agent: inspector, channels: ['inquiries'], canWake: [] }],
    })

    let calls = 0

    const script = (ctx: AgentTurnContext): readonly ToolCall[] | undefined => {
      for (const msg of ctx.messages) {
        if (msg.role === 'tool') {
          seenToolResults.push(msg.content)
        }
      }

      if (calls === 0) {
        calls += 1

        return [
          { id: 't_1', name: 'board_channels', arguments: {} },
          { id: 't_2', name: 'board_read', arguments: { search: 'dec 18' } },
        ]
      }

      return undefined
    }

    const board = createMemoryBoard({ channels: CHANNELS })

    const looms = createLooms({
      maxWakeIterations: 2_000,
      modules: [
        agent({ definitions: [inspector], llmPolicy: { toolCallsFor: script } }),
        swarm({ definitions: [inspectSwarm], board }),
      ],
    })

    try {
      await ensureSwarm(looms, inspectSwarm, 'swarm_inspect', { board: 'inspect' })

      await board.post({
        by: 'guest',
        byKind: 'person',
        channel: 'inquiries',
        text: 'Checking Dec 18 availability',
      })

      await looms.signal('swarm_inspect', [nudge()])

      await until(
        () =>
          looms
            .project('swarm_inspect', swarmStatus)
            .then(
              (view) =>
                view.members.inspector?.activations === 1 &&
                view.members.inspector.status === 'idle',
            ),
        'inspector finished activation',
      )

      expect(seenToolResults.some((raw) => raw.includes('"channel":"inquiries"'))).toBe(true)
      expect(seenToolResults.some((raw) => raw.includes('Checking Dec 18 availability'))).toBe(true)
    } finally {
      await looms.stop()
    }
  })
})
