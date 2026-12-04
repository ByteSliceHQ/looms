import type { AnyEventEnvelope } from '@looms/core'
import { useLiveFold, type LoomsClientStore } from '@looms/react'

import { workflowRunFold, type WorkflowRunView } from '../run-view'

export type { WorkflowRunView, WorkflowViewNode } from '../run-view'

/**
 * A workflow run, live: its input, each node as it starts and ends with its result, error, branch
 * and timing, and how the run ended. Pass the run's store from `useRunStore`. Without `threadId`
 * it follows the run's root thread.
 */
export function useWorkflowRun<TEvent extends AnyEventEnvelope>(
  store: LoomsClientStore<TEvent>,
  options: { readonly threadId?: string } = {},
): WorkflowRunView {
  return useLiveFold(store, workflowRunFold(options))
}
