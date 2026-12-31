import type { DebuggerPlugin } from '@looms/debugger'

import { botStatus } from '../projections'
import { BotView } from './bot-view'
import { summarizeBotEvent } from './summarize'

export function createBotDebugger(): DebuggerPlugin {
  return {
    name: 'bot',
    families: [{ family: 'bot', color: 'oklch(0.75 0.14 295)', summarize: summarizeBotEvent }],
    projections: [{ name: botStatus.name, component: BotView }],
  }
}

export const botDebugger: DebuggerPlugin = createBotDebugger()

export { BotView, summarizeBotEvent }
