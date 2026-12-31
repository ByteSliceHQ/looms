import type { AnyEventEnvelope } from '@looms/core'
import { useProjection, type LoomsClientStore } from '@looms/react'

import { botStatus, type BotStatus } from '../projections'

export type {
  BotActiveTurnView,
  BotLifecycleStatus,
  BotStatus,
  BotTurnSummary,
} from '../projections'
export type { BotWatchSummary } from '../definitions'
export type { DelegationRecord, DelegationStatus } from '../delegations'

/**
 * Live status of a bot run: lifecycle state, active turn (including its child `runId` for
 * direct streaming via `useAgentConversation`), queued trigger count, delegations, active
 * watches, recent turns, and memory consolidation counters.
 */
export function useBotStatus<TEvent extends AnyEventEnvelope>(
  store: LoomsClientStore<TEvent>,
): BotStatus {
  return useProjection(store, botStatus)
}
