import { Predicate } from 'effect'

import { agentModule } from './scope'
import { closeOpenToolCalls, dropEmptyReply, insertToolResult } from './transcript'
import {
  attachmentsField,
  ConversationSchema,
  addTokenTotals,
  AgentRepliesSchema,
  inputToLines,
  TokenTotalsSchema,
  TurnActivitySchema,
  type Message,
  type ToolCall,
} from './types'

export const conversation = agentModule.projection({
  name: 'conversation',
  shape: ConversationSchema,
  initialState: { lines: [] },
  reduce(state, event) {
    if (event.type === 'runtime.run.started') {
      const rootThreadId = event.payload.rootThreadId

      return Predicate.isString(rootThreadId) ? { ...state, rootThreadId } : state
    }

    // An event with no thread is delivered to the root. Any other thread is not the conversation.
    if (
      state.rootThreadId !== undefined &&
      event.threadId !== null &&
      event.threadId !== state.rootThreadId
    ) {
      return state
    }

    switch (event.type) {
      case 'runtime.thread.started': {
        if (event.payload.kind !== 'agent' || event.payload.threadId !== state.rootThreadId) {
          return state
        }

        return { ...state, lines: [...inputToLines(event.payload.input ?? null), ...state.lines] }
      }

      case 'agent.message.received':
      case 'agent.message':

      case 'agent.steered': {
        const raw = event.payload.message

        if (!raw) {
          return state
        }

        const role =
          raw.role === 'system' || raw.role === 'assistant' || raw.role === 'tool'
            ? raw.role
            : 'user'

        let toolCalls: ToolCall[] | undefined
        const calls = raw.toolCalls

        if (Array.isArray(calls)) {
          const collected: ToolCall[] = []

          for (const item of calls) {
            if (
              !Predicate.isObject(item) ||
              !Predicate.isString(item.id) ||
              !Predicate.isString(item.name)
            ) {
              continue
            }

            collected.push({ id: item.id, name: item.name, arguments: item.arguments ?? null })
          }

          if (collected.length > 0) {
            toolCalls = collected
          }
        }

        const line: Message = {
          role,
          content: Predicate.isString(raw.content) ? raw.content : '',
          toolCallId: raw.toolCallId ?? undefined,
          name: raw.name ?? undefined,
          toolCalls,
          reasoning: raw.reasoning,
          ...attachmentsField(raw.attachments),
        }

        const interrupted = event.type === 'agent.steered' && event.payload.interrupt === true

        return {
          ...state,
          lines: [...(interrupted ? closeOpenToolCalls(state.lines) : state.lines), line],
        }
      }

      case 'agent.tool.result': {
        const { error, result, toolCallId, name } = event.payload

        const content =
          Predicate.isString(error) && error.length > 0 ? error : JSON.stringify(result ?? null)

        const toolLine: Message = {
          role: 'tool',
          content,
          toolCallId: toolCallId ?? undefined,
          name: name ?? undefined,
          toolCalls: undefined,
        }

        return { ...state, lines: insertToolResult(state.lines, toolLine) }
      }

      case 'agent.turn.cut_off':
        return { ...state, lines: dropEmptyReply(state.lines) }
      case 'agent.turn.stopped':
        return { ...state, lines: closeOpenToolCalls(state.lines) }

      default:
        return state
    }
  },
})

/** Whether the run's root agent or inbox has a turn in progress that `stopAgentTurn` can end. */
export const turnActivity = agentModule.projection({
  name: 'turnActivity',
  shape: TurnActivitySchema,
  initialState: { rootThreadId: null, active: false },
  reduce(state, event) {
    if (event.type === 'runtime.run.started') {
      return { ...state, rootThreadId: event.payload.rootThreadId ?? null }
    }

    if (event.threadId === null || event.threadId !== state.rootThreadId) {
      return state
    }

    switch (event.type) {
      case 'runtime.thread.started':
        return { ...state, active: event.payload.kind === 'agent' }
      case 'agent.message.received':
      case 'agent.tool_call.requested':
      case 'agent.inbox.turn.started':
        return { ...state, active: true }
      case 'agent.turn.cut_off':
        return { ...state, active: event.payload.continues }
      case 'agent.steered':
        return event.payload.interrupt === true ? { ...state, active: true } : state
      case 'agent.message':
      case 'agent.turn.stopped':
      case 'runtime.thread.completed':
      case 'runtime.thread.failed':
      case 'runtime.thread.cancelled':
        return { ...state, active: false }
      case 'runtime.wait.satisfied':
        return Predicate.isObject(event.payload.tag) && event.payload.tag.kind === 'inbox-turn'
          ? { ...state, active: false }
          : state
      default:
        return state
    }
  },
})

export const tokenUsage = agentModule.projection({
  name: 'tokenUsage',
  shape: TokenTotalsSchema,
  initialState: { input: 0, output: 0 },
  reduce(state, event) {
    if (event.type !== 'agent.message') {
      return state
    }

    const usage = event.payload.usage

    if (!usage) {
      return state
    }

    return addTokenTotals(state, usage)
  },
})

/** The root agent's replies: the latest, and each by the message it answered. */
export const agentReplies = agentModule.projection({
  name: 'agentReplies',
  shape: AgentRepliesSchema,
  initialState: { last: null, byMessage: {} },
  reduce(state, event) {
    if (event.type === 'runtime.run.started') {
      const rootThreadId = event.payload.rootThreadId
      return Predicate.isString(rootThreadId) ? { ...state, rootThreadId } : state
    }

    if (event.type !== 'agent.reply') {
      return state
    }

    if (
      state.rootThreadId !== undefined &&
      event.threadId !== null &&
      event.threadId !== state.rootThreadId
    ) {
      return state
    }

    const reply = event.payload

    const summary = {
      turn: reply.turn,
      seq: event.seq,
      status: reply.status,
      text: reply.text,
      output: reply.output,
      error: reply.error,
    }

    const byMessage = { ...state.byMessage }

    for (const messageId of reply.answered) {
      byMessage[messageId] = summary
    }

    return { ...state, last: summary, byMessage }
  },
})
