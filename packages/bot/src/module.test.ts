import { describe, expect, test } from 'bun:test'

import { Predicate } from 'effect'

import { agent, defineAgent } from '@looms/agent'
import { createLooms } from '@looms/runtime'

import { defineBot, readBotTurn } from './definitions'
import { loomsDelegation, type DelegationAdapter } from './delegations'
import { ensureBot } from './ensure'
import { memoryHandler, remoteMemory, rollingSummaryMemory, windowMemory } from './memory'
import { bot } from './module'
import { botStatus } from './projections'
import {
  cancelDelegation,
  delegationUpdated,
  messageDelegation,
  notify,
  pause,
  reconfigure,
  resume,
  scheduleWatch,
  send,
  startDelegation,
  stop,
} from './signals'
import { botTools } from './tools'
import {
  BotTranscriptError,
  createMemoryTranscript,
  remoteTranscript,
  transcriptHandler,
} from './transcript'

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (await check()) {
      return
    }

    await Bun.sleep(20)
  }

  throw new Error(`Timed out after ${timeoutMs}ms`)
}

describe('@looms/bot end-to-end', () => {
  test('ensureBot lifecycle, multi-turn memory, ephemeral context, and explicit memory tools', async () => {
    const transcript = createMemoryTranscript()
    const memory = rollingSummaryMemory({ maxRecentMessages: 2 })
    const seenSystems: string[] = []

    const turnAgent = defineAgent({
      name: 'operator-turn',
      instructions: 'Be helpful.',
      resolveTools: botTools,
      runTurn: ({ input, messages }) => {
        const activation = readBotTurn(input)
        const system = messages.find((m) => m.role === 'system')?.content ?? ''
        seenSystems.push(system)

        if (activation?.prompt.includes('Remember I prefer bullet points')) {
          const toolDone = messages.some((m) => m.role === 'tool')

          if (!toolDone) {
            return {
              message: { role: 'assistant', content: '' },
              toolCalls: [
                {
                  id: 'tc_remember_1',
                  name: 'bot_memory_remember',
                  arguments: {
                    content: 'User prefers concise bullet points',
                    tags: ['style'],
                  },
                },
              ],
            }
          }

          return {
            message: { role: 'assistant', content: 'Saved your preference for bullet points.' },
            done: true,
          }
        }

        if (activation?.prompt.includes('What do you remember about my style?')) {
          const toolResult = messages.find((m) => m.role === 'tool')

          if (!toolResult) {
            return {
              message: { role: 'assistant', content: '' },
              toolCalls: [
                {
                  id: 'tc_recall_1',
                  name: 'bot_memory_recall',
                  arguments: { tags: ['style'] },
                },
              ],
            }
          }

          return {
            message: {
              role: 'assistant',
              content: `Recalled: ${toolResult.content.includes('bullet points') ? 'bullet points' : 'nothing'}`,
            },
            done: true,
          }
        }

        return {
          message: { role: 'assistant', content: `Reply to: ${activation?.prompt ?? ''}` },
          done: true,
        }
      },
    })

    const operator = defineBot({
      name: 'operator',
      agent: turnAgent,
      instructions: 'Always be direct.',
    })

    const looms = createLooms({
      modules: [
        agent({ definitions: [turnAgent] }),
        bot({
          definitions: [operator],
          transcript,
          memory,
          resolveContext: (ctx) =>
            Predicate.isString(ctx.messageContext?.page)
              ? `Active page: ${ctx.messageContext.page}`
              : null,
        }),
      ],
    })

    try {
      const botRunId = 'bot_user_1'

      expect(
        await ensureBot(looms, operator, botRunId, {}, { attributes: { orgId: 'org_1' } }),
      ).toBe('started')

      expect(await ensureBot(looms, operator, botRunId)).toBe('running')

      // Turn 1: saves a durable fact + carries ephemeral page context.
      await looms.signal(botRunId, [
        send({
          messageId: 'm1',
          text: 'Remember I prefer bullet points.',
          context: { page: '/settings/profile' },
        }),
      ])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.turns === 1 && view.activeTurn === null && view.consolidations === 1
      })

      // Turn 2: recalls durable fact, sees different ephemeral context (previous page is gone).
      await looms.signal(botRunId, [
        send({
          messageId: 'm2',
          text: 'What do you remember about my style?',
          context: { page: '/billing' },
        }),
      ])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.turns === 2 && view.activeTurn === null && view.consolidations === 2
      })

      const page = await transcript.list()

      expect(page.entries.map((e) => `${e.role}:${e.content}`)).toEqual([
        'user:Remember I prefer bullet points.',
        'assistant:Saved your preference for bullet points.',
        'user:What do you remember about my style?',
        'assistant:Recalled: bullet points',
      ])

      // Verify ephemeral context switched cleanly between turns.
      expect(seenSystems[0]).toContain('Active page: /settings/profile')
      expect(seenSystems.at(-1)).toContain('Active page: /billing')
      expect(seenSystems.at(-1)).not.toContain('/settings/profile')
      expect(seenSystems.at(-1)).toContain('User prefers concise bullet points')

      // Pause / resume / stop / ensureBot restart.
      await looms.signal(botRunId, [pause()])
      expect(await ensureBot(looms, operator, botRunId)).toBe('paused')
      await looms.signal(botRunId, [resume()])
      expect(await ensureBot(looms, operator, botRunId)).toBe('running')

      await looms.signal(botRunId, [stop()])
      expect(await ensureBot(looms, operator, botRunId, {}, { restart: false })).toBe('stopped')
      expect(await ensureBot(looms, operator, botRunId)).toBe('restarted')

      const restarted = await looms.project(botRunId, botStatus)
      expect(restarted.generation).toBe(2)
      expect(restarted.status).toBe('running')
    } finally {
      await looms.stop()
    }
  })

  test('Looms child delegation and external delegation wake bot on completion/updates', async () => {
    const transcript = createMemoryTranscript()
    const externalEvents: string[] = []

    const workerAgent = defineAgent({
      name: 'audit-worker',
      instructions: 'Audit billing.',
      runTurn: () => ({
        message: { role: 'assistant', content: 'Found 3 overdue invoices.' },
        done: true,
        output: { text: 'Found 3 overdue invoices.' },
      }),
    })

    const codingSessionAdapter: DelegationAdapter = {
      kind: 'coding_session',
      description: 'External coding sandbox session.',
      start: async (ctx) => {
        externalEvents.push(`start:${ctx.title}`)
        return { ref: `sess_${ctx.delegationId}`, summary: 'Sandbox booted' }
      },
      message: async (ctx) => {
        externalEvents.push(`msg:${ctx.ref}:${ctx.message}`)
        return { summary: 'Steered sandbox' }
      },
      cancel: async (ctx) => {
        externalEvents.push(`cancel:${ctx.ref}`)
      },
    }

    const turnAgent = defineAgent({
      name: 'orchestrator-turn',
      instructions: 'Orchestrate delegations.',
      resolveTools: botTools,
      runTurn: ({ input, messages }) => {
        const activation = readBotTurn(input)
        const prompt = activation?.prompt ?? ''

        if (prompt.includes('Run billing audit')) {
          if (!messages.some((m) => m.role === 'tool')) {
            return {
              message: { role: 'assistant', content: '' },
              toolCalls: [
                {
                  id: 'tc_del_audit',
                  name: 'bot_delegate_start',
                  arguments: {
                    kind: 'audit',
                    title: 'Billing audit',
                    prompt: 'Check overdue invoices',
                  },
                },
              ],
            }
          }

          return {
            message: { role: 'assistant', content: 'Started the billing audit.' },
            done: true,
          }
        }

        if (prompt.includes('Start coding session')) {
          if (!messages.some((m) => m.role === 'tool')) {
            return {
              message: { role: 'assistant', content: '' },
              toolCalls: [
                {
                  id: 'tc_del_code',
                  name: 'bot_delegate_start',
                  arguments: {
                    kind: 'coding_session',
                    title: 'Invoice page fix',
                    prompt: 'Fix invoice sorting',
                  },
                },
              ],
            }
          }

          return {
            message: { role: 'assistant', content: 'Spun up a coding session.' },
            done: true,
          }
        }

        if (prompt.includes('Delegation update')) {
          return {
            message: { role: 'assistant', content: `Update noted: ${prompt}` },
            done: true,
          }
        }

        return {
          message: { role: 'assistant', content: 'Done.' },
          done: true,
        }
      },
    })

    const operator = defineBot({
      name: 'operator',
      agent: turnAgent,
    })

    const looms = createLooms({
      modules: [
        agent({ definitions: [turnAgent, workerAgent] }),
        bot({
          definitions: [operator],
          transcript,
          delegations: [
            loomsDelegation({
              kind: 'audit',
              description: 'Run a background billing audit agent.',
              target: workerAgent,
            }),
            codingSessionAdapter,
          ],
        }),
      ],
    })

    try {
      const botRunId = 'bot_delegations'
      await ensureBot(looms, operator, botRunId)

      // 1. Trigger Looms child delegation; wait for both initial reply AND child settlement wakeup.
      await looms.signal(botRunId, [send({ messageId: 'm1', text: 'Run billing audit' })])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return (
          view.turns >= 2 &&
          view.activeTurn === null &&
          view.delegations.some((d) => d.kind === 'audit' && d.status === 'completed')
        )
      })

      // 2. Trigger external delegation, then push external delegationUpdated wake.
      await looms.signal(botRunId, [send({ messageId: 'm2', text: 'Start coding session' })])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return (
          view.turns >= 3 &&
          view.activeTurn === null &&
          view.delegations.some((d) => d.kind === 'coding_session' && d.status === 'running')
        )
      })

      const mid = await looms.project(botRunId, botStatus)
      const codingDel = mid.delegations.find((d) => d.kind === 'coding_session')
      expect(codingDel).toBeDefined()

      await looms.signal(botRunId, [
        delegationUpdated({
          delegationId: codingDel!.id,
          status: 'waiting',
          summary: 'Preview ready for review',
          wake: true,
        }),
      ])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.turns >= 4 && view.activeTurn === null
      })

      expect(externalEvents).toEqual(['start:Invoice page fix'])

      const page = await transcript.list()
      const texts = page.entries.map((e) => e.content)
      expect(texts.some((t) => t.includes('Found 3 overdue invoices.'))).toBe(true)
      expect(texts.some((t) => t.includes('Preview ready for review'))).toBe(true)
    } finally {
      await looms.stop()
    }
  })

  test('proactive notifications and watches support silent turns without polluting transcript', async () => {
    const transcript = createMemoryTranscript()

    const turnAgent = defineAgent({
      name: 'watcher-turn',
      instructions: 'Stay silent when nothing is actionable.',
      resolveTools: botTools,
      runTurn: ({ input, messages }) => {
        const activation = readBotTurn(input)

        if (activation?.prompt.includes('nothing changed')) {
          if (!messages.some((m) => m.role === 'tool')) {
            return {
              message: { role: 'assistant', content: '' },
              toolCalls: [
                {
                  id: 'tc_silent_1',
                  name: 'bot_stay_silent',
                  arguments: { reason: 'No anomalies detected' },
                },
              ],
            }
          }

          return {
            message: { role: 'assistant', content: 'Staying silent.' },
            done: true,
          }
        }

        return {
          message: { role: 'assistant', content: 'Alert: action required!' },
          done: true,
        }
      },
    })

    const operator = defineBot({
      name: 'watcher-bot',
      agent: turnAgent,
      minWatchIntervalMs: 50,
    })

    const looms = createLooms({
      modules: [agent({ definitions: [turnAgent] }), bot({ definitions: [operator], transcript })],
    })

    try {
      const botRunId = 'bot_silent_test'
      await ensureBot(looms, operator, botRunId)

      // Silent notification via bot_stay_silent tool.
      await looms.signal(botRunId, [
        notify({
          notificationId: 'n1',
          source: 'monitor',
          text: 'Health check: nothing changed.',
          silentAllowed: true,
        }),
      ])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.turns === 1 && view.activeTurn === null
      })

      const afterSilent = await looms.project(botRunId, botStatus)
      expect(afterSilent.recentTurns[0]?.status).toBe('silent')
      expect((await transcript.list()).entries.length).toBe(0)

      // Scheduled one-shot watch firing shortly in the future wakes the bot and posts an alert.
      await looms.signal(botRunId, [
        scheduleWatch({
          watchId: 'w_check',
          label: 'Deploy check',
          spec: { type: 'once', at: Date.now() + 80 },
          prompt: 'Check deploy health — error rate spiked!',
          silentAllowed: true,
        }),
      ])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.turns === 2 && view.activeTurn === null
      })

      const afterWatch = await looms.project(botRunId, botStatus)
      expect(afterWatch.recentTurns[0]?.status).toBe('completed')
      expect(afterWatch.watches.length).toBe(0)

      const page = await transcript.list()
      expect(page.entries.map((e) => e.content)).toEqual(['Alert: action required!'])
    } finally {
      await looms.stop()
    }
  })

  test('tenant denial halts bot cleanly without leaking data', async () => {
    const turnAgent = defineAgent({
      name: 'tenant-turn',
      instructions: 'Echo.',
      runTurn: () => ({
        message: { role: 'assistant', content: 'ok' },
        done: true,
      }),
    })

    const operator = defineBot({
      name: 'tenant-bot',
      agent: turnAgent,
    })

    const looms = createLooms({
      modules: [
        agent({ definitions: [turnAgent] }),
        bot({
          definitions: [operator],
          transcripts: (transcriptId, caller) => {
            if (transcriptId !== caller.attributes.userId) {
              throw new BotTranscriptError({
                code: 'transcript_denied',
                message: 'Transcript belongs to another user',
              })
            }

            return createMemoryTranscript()
          },
          memories: () => windowMemory(),
        }),
      ],
    })

    try {
      const botRunId = 'bot_tenant_check'

      await ensureBot(
        looms,
        operator,
        botRunId,
        { transcript: 'other_user' },
        { attributes: { userId: 'alice' } },
      )

      await looms.signal(botRunId, [send({ messageId: 'm1', text: 'hello' })])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.status === 'halted'
      })

      const view = await looms.project(botRunId, botStatus)
      expect(view.status).toBe('halted')
      expect(view.error).toContain('transcript_denied')
    } finally {
      await looms.stop()
    }
  })

  test('external host mode: remoteTranscript + remoteMemory, parallel tool calls, reconfigure, structured output, and host delegation controls', async () => {
    const backingTranscript = createMemoryTranscript()
    const backingMemory = rollingSummaryMemory({ maxRecentMessages: 4 })
    const transcriptHttp = transcriptHandler(() => backingTranscript)
    const memoryHttp = memoryHandler(() => backingMemory)
    const externalLog: string[] = []

    const remoteT = remoteTranscript({
      url: 'https://control.example.test/transcript',
      fetch: transcriptHttp,
    })

    const remoteM = remoteMemory({
      url: 'https://control.example.test/memory',
      fetch: memoryHttp,
    })

    const v1Agent = defineAgent({
      name: 'operator-v1',
      instructions: 'v1',
      resolveTools: botTools,
      runTurn: ({ input, messages }) => {
        const activation = readBotTurn(input)

        if (activation?.prompt.includes('Save two facts')) {
          const toolResults = messages.filter((m) => m.role === 'tool')

          if (toolResults.length === 0) {
            return {
              message: { role: 'assistant', content: '' },
              toolCalls: [
                {
                  id: 'tc_rem_a',
                  name: 'bot_memory_remember',
                  arguments: { content: 'Fact A: timezone is MST', tags: ['prefs'] },
                },
                {
                  id: 'tc_rem_b',
                  name: 'bot_memory_remember',
                  arguments: { content: 'Fact B: deploys on Tuesday', tags: ['ops'] },
                },
              ],
            }
          }

          return {
            message: { role: 'assistant', content: 'Saved both facts.' },
            done: true,
            output: {
              text: 'Saved both facts.',
              attachments: [{ id: 'card_1', mediaType: 'application/json', name: 'summary.json' }],
              metadata: { proposalIds: ['prop_1'] },
            },
          }
        }

        return {
          message: { role: 'assistant', content: 'v1 reply' },
          done: true,
        }
      },
    })

    const v2Agent = defineAgent({
      name: 'operator-v2',
      instructions: 'v2',
      resolveTools: botTools,
      runTurn: ({ messages }) => {
        const system = messages.find((m) => m.role === 'system')?.content ?? ''

        return {
          message: {
            role: 'assistant',
            content: system.includes('Upgraded instructions')
              ? 'v2 with upgraded instructions'
              : 'v2',
          },
          done: true,
        }
      },
    })

    const operator = defineBot({
      name: 'remote-operator',
      agent: v1Agent,
    })

    const externalWorker: DelegationAdapter = {
      kind: 'sandbox',
      description: 'Remote coding sandbox',
      start: async (ctx) => {
        externalLog.push(`start:${ctx.delegationId}`)
        return { ref: `sb_${ctx.delegationId}`, summary: 'Booted' }
      },
      message: async (ctx) => {
        externalLog.push(`message:${ctx.ref}:${ctx.message}`)
        return { summary: 'Steered' }
      },
      cancel: async (ctx) => {
        externalLog.push(`cancel:${ctx.ref}:${ctx.reason ?? ''}`)
      },
    }

    const looms = createLooms({
      modules: [
        agent({ definitions: [v1Agent, v2Agent] }),
        bot({
          definitions: [operator],
          transcript: remoteT,
          memory: remoteM,
          delegations: [externalWorker],
        }),
      ],
    })

    try {
      const botRunId = 'bot_external_host'
      await ensureBot(looms, operator, botRunId, {}, { attributes: { orgId: 'org_ext' } })

      await looms.signal(botRunId, [send({ messageId: 'm_par', text: 'Save two facts' })])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.turns === 1 && view.activeTurn === null && view.consolidations === 1
      })

      const recalled = await backingMemory.recall?.()

      expect(recalled?.map((item) => item.content)).toEqual([
        'Fact A: timezone is MST',
        'Fact B: deploys on Tuesday',
      ])

      const page = await backingTranscript.list()
      const reply = page.entries.find((e) => e.role === 'assistant')
      expect(reply?.content).toBe('Saved both facts.')

      expect(reply?.attachments).toEqual([
        { id: 'card_1', mediaType: 'application/json', name: 'summary.json' },
      ])

      expect(reply?.metadata?.proposalIds).toEqual(['prop_1'])

      await looms.signal(botRunId, [
        startDelegation({
          delegationId: 'del_host_1',
          kind: 'sandbox',
          title: 'Fix CSS',
          prompt: 'Fix header alignment',
        }),
      ])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.delegations.some((d) => d.id === 'del_host_1' && d.status === 'running')
      })

      await looms.signal(botRunId, [
        messageDelegation({ delegationId: 'del_host_1', message: 'Use flex gap-2' }),
      ])

      await waitFor(async () => externalLog.includes('message:sb_del_host_1:Use flex gap-2'))

      await looms.signal(botRunId, [
        cancelDelegation({ delegationId: 'del_host_1', reason: 'user stopped' }),
      ])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.delegations.some((d) => d.id === 'del_host_1' && d.status === 'cancelled')
      })

      expect(externalLog).toEqual([
        'start:del_host_1',
        'message:sb_del_host_1:Use flex gap-2',
        'cancel:sb_del_host_1:user stopped',
      ])

      await looms.signal(botRunId, [
        reconfigure({
          agent: { kind: v2Agent.kind, name: v2Agent.name, version: v2Agent.version },
          instructions: 'Upgraded instructions',
          revision: 'rev-2',
        }),
      ])

      await looms.signal(botRunId, [send({ messageId: 'm_v2', text: 'Are you upgraded?' })])

      await waitFor(async () => {
        const view = await looms.project(botRunId, botStatus)
        return view.turns === 2 && view.activeTurn === null
      })

      const finalView = await looms.project(botRunId, botStatus)
      expect(finalView.generation).toBe(1)
      expect(finalView.revision).toBe('rev-2')

      const finalPage = await backingTranscript.list()
      expect(finalPage.entries.at(-1)?.content).toBe('v2 with upgraded instructions')
    } finally {
      await looms.stop()
    }
  })
})
