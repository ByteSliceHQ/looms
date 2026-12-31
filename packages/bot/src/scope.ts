import { createModuleScope, type EventOf } from '@looms/core'

import { botCatalog } from './events'

export const botModule = createModuleScope({
  namespace: 'bot',
  protocolVersion: '1.0.0',
  description:
    'Long-lived conversational bots with pluggable transcripts, memory, delegations, and proactive watches.',
  events: botCatalog,
})

export type BotEvent = EventOf<typeof botModule>
