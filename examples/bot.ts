import { agent, defineAgent } from '@swirls/looms/agent'
import {
  bot,
  botStatus,
  botTools,
  createMemoryTranscript,
  defineBot,
  ensureBot,
  loomsDelegation,
  notify,
  readBotTurn,
  rollingSummaryMemory,
  send,
} from '@swirls/looms/bot'
import { createLooms } from '@swirls/looms/runtime'

const transcript = createMemoryTranscript()
const memory = rollingSummaryMemory({ maxRecentMessages: 4 })

const researcher = defineAgent({
  name: 'research-worker',
  instructions: 'Investigate and return a concise finding.',
  runTurn: ({ input }) => ({
    message: {
      role: 'assistant',
      content: `Finding for ${JSON.stringify(input)}: latency traced to cold cache on /checkout.`,
    },
    done: true,
    output: { text: 'Latency traced to cold cache on /checkout.' },
  }),
})

const operatorTurn = defineAgent({
  name: 'operator-turn',
  instructions: 'You are a concise personal operator.',
  resolveTools: botTools,
  runTurn: ({ input, messages }) => {
    const activation = readBotTurn(input)

    if (activation?.bot.silentAllowed && activation.prompt.includes('All systems nominal')) {
      return {
        message: { role: 'assistant', content: '' },
        done: true,
        output: { silent: true },
      }
    }

    if (activation?.prompt.includes('Investigate checkout')) {
      const alreadyDelegated = messages.some((msg) => msg.role === 'tool')

      if (!alreadyDelegated) {
        return {
          message: { role: 'assistant', content: '' },
          toolCalls: [
            {
              id: 'call_research_1',
              name: 'bot_delegate_start',
              arguments: {
                kind: 'research',
                title: 'Checkout latency check',
                prompt: 'Investigate checkout latency spike',
              },
            },
          ],
        }
      }

      return {
        message: {
          role: 'assistant',
          content:
            'Started a background research task for checkout latency. I will update you when it finishes.',
        },
        done: true,
      }
    }

    return {
      message: {
        role: 'assistant',
        content: `Acknowledged: ${activation?.prompt ?? 'update received'}`,
      },
      done: true,
    }
  },
})

const operator = defineBot({
  name: 'operator',
  agent: operatorTurn,
  onConcurrentMessage: 'coalesce',
})

const looms = createLooms({
  modules: [
    agent({ definitions: [operatorTurn, researcher] }),
    bot({
      definitions: [operator],
      transcript,
      memory,
      delegations: [
        loomsDelegation({
          kind: 'research',
          description: 'Run an async background investigation.',
          target: researcher,
        }),
      ],
    }),
  ],
})

async function waitForIdle(runId: string, expectedTurns: number): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    const view = await looms.project(runId, botStatus)

    if (view.activeTurn === null && view.turns >= expectedTurns) {
      return
    }

    await Bun.sleep(25)
  }

  throw new Error(`Bot did not settle ${expectedTurns} turns in time`)
}

try {
  const botRunId = 'bot_example_operator'
  const ensured = await ensureBot(looms, operator, botRunId, {}, { attributes: { userId: 'demo' } })
  console.log('ensureBot:', ensured)

  // 1. Direct message that delegates async work to a Looms child agent.
  await looms.signal(botRunId, [
    send({
      messageId: 'msg_1',
      text: 'Investigate checkout latency please.',
      context: { page: '/metrics/checkout' },
    }),
  ])

  // Wait for turn 1 (delegation launch) AND turn 2 (automatic wake when child finishes).
  await waitForIdle(botRunId, 2)

  // 2. Proactive notification that stays silent (never pollutes the transcript).
  await looms.signal(botRunId, [
    notify({
      notificationId: 'notif_1',
      source: 'monitor',
      text: 'All systems nominal.',
      silentAllowed: true,
    }),
  ])

  await waitForIdle(botRunId, 3)

  const status = await looms.project(botRunId, botStatus)
  const page = await transcript.list()

  console.log('Bot status:', {
    status: status.status,
    turns: status.turns,
    delegations: status.delegations.map((d) => `${d.kind}:${d.status}`),
    recentTurns: status.recentTurns.map((t) => `#${t.turn}:${t.status}`),
    consolidations: status.consolidations,
  })

  console.log(
    'Transcript entries:',
    page.entries.map((e) => `${e.role}: ${e.content}`),
  )
} finally {
  await looms.stop()
}
