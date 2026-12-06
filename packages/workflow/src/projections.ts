import { Predicate, Schema } from 'effect'

import { isJsonObject } from '@looms/core'

import { NodeStateSchema, type NodePoll, type NodeState } from './definitions'
import { workflowModule } from './scope'

/** A running node parked on a child, a sleep, a poll, or a wait; a node not running is left alone. */
function parkedNode(
  state: NodesProjectionState,
  nodeId: string,
  poll: NodePoll | undefined,
): NodesProjectionState {
  const node = state.nodes[nodeId]

  if (node === undefined || node.status !== 'running') {
    return state
  }

  const next: NodeState =
    poll === undefined ? { ...node, waiting: true } : { ...node, waiting: true, poll }

  return { nodes: { ...state.nodes, [nodeId]: next } }
}

export const NodesProjectionSchema = Schema.Struct({
  nodes: Schema.Record(Schema.String, NodeStateSchema),
})
export type NodesProjectionState = Schema.Schema.Type<typeof NodesProjectionSchema>

export const nodes = workflowModule.projection({
  name: 'nodes',
  shape: NodesProjectionSchema,
  initialState: { nodes: {} },
  reduce(state, event) {
    switch (event.type) {
      case 'workflow.node.started': {
        const { nodeId } = event.payload
        return {
          nodes: {
            ...state.nodes,
            [nodeId]: {
              status: 'running',
              result: null,
              error: null,
            } satisfies NodeState,
          },
        }
      }

      case 'workflow.node.finished': {
        const { nodeId, result, error, branch, failure } = event.payload
        const failed = Predicate.isString(error) && error.length > 0

        const nodeState: NodeState = {
          status: failed ? 'failed' : 'completed',
          result: result ?? null,
          error: failed ? error : null,
          branch,
          failure: failed ? failure : undefined,
        }

        return {
          nodes: {
            ...state.nodes,
            [nodeId]: nodeState,
          },
        }
      }

      case 'workflow.node.skipped': {
        const { nodeId, cause, failure } = event.payload

        const nodeState: NodeState = {
          status: 'skipped',
          result: null,
          error: null,
          skipCause: cause,
          failure,
        }

        return { nodes: { ...state.nodes, [nodeId]: nodeState } }
      }

      case 'workflow.spawn.requested':
      case 'workflow.map.requested':
      case 'workflow.sleep.requested':
        return parkedNode(state, event.payload.nodeId, undefined)

      case 'workflow.effects.requested':
        return event.payload.effects.some((effect) => effect.type === 'runtime.wait')
          ? parkedNode(state, event.payload.nodeId, undefined)
          : state

      case 'workflow.poll.requested': {
        const { nodeId, checks, firstAt, lastAt, deadlineAt } = event.payload
        return parkedNode(state, nodeId, { checks, firstAt, lastAt, deadlineAt })
      }

      case 'runtime.wait.satisfied': {
        const tag = event.payload.tag
        const nodeId = isJsonObject(tag) && Predicate.isString(tag.nodeId) ? tag.nodeId : undefined
        const node = nodeId === undefined ? undefined : state.nodes[nodeId]

        if (nodeId === undefined || node === undefined || node.status !== 'running') {
          return state
        }

        return { nodes: { ...state.nodes, [nodeId]: { ...node, waiting: false } } }
      }

      default:
        return state
    }
  },
})
