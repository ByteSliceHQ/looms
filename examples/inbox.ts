import { setTimeout as sleep } from 'node:timers/promises'

import { z } from 'zod'

import { agent, defineAgent, defineInbox, submitAgentMessage } from '@swirls/looms/agent'
import type { EventEnvelope } from '@swirls/looms/core'
import { createLooms } from '@swirls/looms/runtime'

const responder = defineAgent({
  name: 'inbox-responder',
  input: z.object({ text: z.string() }),
  instructions: 'Reply to the current message.',
  runTurn: ({ input }) => ({
    message: { role: 'assistant', content: `Reply: ${input.text}` },
    done: true,
    output: { reply: input.text },
  }),
})

const supportInbox = defineInbox({
  name: 'support-inbox',
  agent: responder,
  idleTimeoutMs: 60_000,
})

const looms = createLooms({
  modules: [agent({ definitions: [responder, supportInbox] })],
})

const { runId, threadId } = await looms.start(supportInbox, {})

await looms.signal(runId, [
  submitAgentMessage({ messageId: 'message-1', text: 'Where is my order?' }, { threadId }),
  submitAgentMessage(
    {
      messageId: 'message-2',
      text: 'The order number is 1042.',
      delivery: 'followUp',
    },
    { threadId },
  ),
])

let closedTurns: EventEnvelope[] = []

for (let attempt = 0; attempt < 100 && closedTurns.length < 2; attempt++) {
  const events = await looms.getEvents(runId)

  closedTurns = events.filter((event) => event.type === 'agent.inbox.turn.closed')

  if (closedTurns.length < 2) {
    await sleep(10)
  }
}

if (closedTurns.length < 2) {
  throw new Error('Inbox did not close both turns')
}

console.log({ runId, closedTurns: closedTurns.length })
await looms.stop()
