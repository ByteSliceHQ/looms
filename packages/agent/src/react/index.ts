import type { AnyEventEnvelope } from '@looms/core'
import { useLiveFold, type LoomsClientStore } from '@looms/react'

import { agentConversationFold, type AgentConversationView } from '../conversation-view'

export type {
  AgentConversationView,
  AgentViewAssistant,
  AgentViewItem,
  AgentViewReply,
  AgentViewToolCall,
  AgentViewUser,
} from '../conversation-view'

/**
 * One agent thread's conversation, live: what the person said, text as it streams, each tool call
 * with its progress and result, the end of each exchange, and usage. Pass the run's store from
 * `useRunStore`. Without `threadId` it follows the run's root agent.
 */
export function useAgentConversation<TEvent extends AnyEventEnvelope>(
  store: LoomsClientStore<TEvent>,
  options: { readonly threadId?: string } = {},
): AgentConversationView {
  return useLiveFold(store, agentConversationFold(options))
}
