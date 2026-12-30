import { Option, Predicate, Schema } from 'effect'

import { dropSupersededAttempts, type AnyEventEnvelope, type JsonValue } from '@looms/core'
// Type only: the agent package's main entry runs on servers, which do not load React.
import type { LiveFoldDefinition } from '@looms/react'

import {
  AgentMessageEventPayloadSchema,
  AgentMessageReceivedPayloadSchema,
  AgentReplyPayloadSchema,
  AgentSpawnRequestedPayloadSchema,
  AgentSteeredPayloadSchema,
  AgentToolCallRequestedPayloadSchema,
  AgentToolProgressPayloadSchema,
  AgentToolResultPayloadSchema,
  AgentTurnCutOffPayloadSchema,
  AgentTurnRetryingPayloadSchema,
  AgentTurnStartedPayloadSchema,
  AgentTurnTextDeltaPayloadSchema,
  AgentTurnThinkingDeltaPayloadSchema,
  AgentTurnUsagePayloadSchema,
} from './events'
import {
  addTokenTotals,
  inputToLine,
  type Attachment,
  type Message,
  type TokenTotals,
  type TokenUsage,
} from './types'

/** One tool call as a page shows it, from request to result. */
export interface AgentViewToolCall {
  readonly id: string
  readonly name: string
  readonly arguments: JsonValue
  /** `running` until its result lands; `stopped` when its turn was abandoned first. */
  readonly status: 'running' | 'done' | 'failed' | 'stopped'
  /** What the tool reported while it ran, oldest first. Ephemeral: gone after a reload. */
  readonly progress: readonly { readonly message?: string; readonly data?: JsonValue }[]
  readonly result: JsonValue | null
  readonly error: string | null
  /** The thread the call started, for a tool that runs a child thread. */
  readonly childThreadId?: string
  /** The run the call launched, for a tool that runs a child run. */
  readonly childRunId?: string
}

export interface AgentViewUser {
  readonly kind: 'user'
  readonly seq: number
  readonly text: string
  readonly attachments?: readonly Attachment[]
  /** The caller's id for the message, when it gave one. */
  readonly messageId?: string
}

export interface AgentViewAssistant {
  readonly kind: 'assistant'
  readonly seq: number
  readonly turn: number
  readonly text: string
  /**
   * What the model thought before it said that, where its provider shows it. While the turn
   * streams it is what has arrived; after it is what the durable message kept.
   */
  readonly thinking?: string
  /** True while text is still arriving as deltas, before the durable message lands. */
  readonly streaming: boolean
  readonly toolCalls: readonly AgentViewToolCall[]
  readonly usage?: TokenUsage
}

/** The end of one exchange. See `agent.reply`. */
export interface AgentViewReply {
  readonly kind: 'reply'
  readonly seq: number
  readonly turn: number
  readonly status: 'answered' | 'stopped' | 'failed'
  readonly answered: readonly string[]
  readonly replyTo?: string
  readonly output?: JsonValue
  readonly error?: string
}

export type AgentViewItem = AgentViewUser | AgentViewAssistant | AgentViewReply

/**
 * An agent's conversation as a page renders it: what the person said, what the agent streamed
 * and said, each tool call with its progress and result, the end of each exchange, and usage.
 */
export interface AgentConversationView {
  /** The agent thread followed: the one asked for, or the run's root once the run has started. */
  readonly threadId: string | null
  /**
   * `idle` waits for a message. `working` is a turn or a tool in progress. `retrying` is a model
   * call made again after a transient failure. The rest are how the agent's thread ended.
   */
  readonly status: 'idle' | 'working' | 'retrying' | 'completed' | 'failed' | 'cancelled'
  readonly items: readonly AgentViewItem[]
  readonly usage: TokenTotals
  /** The thread's output once it completed. */
  readonly output: JsonValue | null
  /** Why the thread failed, or why the latest model call is being made again. */
  readonly error: string | null
}

const EMPTY: AgentConversationView = {
  threadId: null,
  status: 'idle',
  items: [],
  usage: { input: 0, output: 0 },
  output: null,
  error: null,
}

/** Reads an event's payload with `schema`, or gives undefined when it does not decode. */
function decode<T>(
  schema: Schema.ConstraintDecoder<T>,
): (event: AnyEventEnvelope) => T | undefined {
  const read = Schema.decodeUnknownOption(schema)
  return (event) => Option.getOrUndefined(read(event.payload))
}

const readReceived = decode(AgentMessageReceivedPayloadSchema)
const readSteered = decode(AgentSteeredPayloadSchema)
const readTurnStarted = decode(AgentTurnStartedPayloadSchema)
const readDelta = decode(AgentTurnTextDeltaPayloadSchema)
const readThinking = decode(AgentTurnThinkingDeltaPayloadSchema)
const readRetrying = decode(AgentTurnRetryingPayloadSchema)
const readCutOff = decode(AgentTurnCutOffPayloadSchema)
const readMessage = decode(AgentMessageEventPayloadSchema)
const readRequested = decode(AgentToolCallRequestedPayloadSchema)
const readProgress = decode(AgentToolProgressPayloadSchema)
const readResult = decode(AgentToolResultPayloadSchema)
const readSpawn = decode(AgentSpawnRequestedPayloadSchema)
const readReply = decode(AgentReplyPayloadSchema)
const readUsage = decode(AgentTurnUsagePayloadSchema)

const ThreadStarted = Schema.Struct({
  threadId: Schema.String,
  kind: Schema.String,
  input: Schema.optional(Schema.Json),
})

const readThreadStarted = decode(ThreadStarted)
const readRunStarted = decode(Schema.Struct({ rootThreadId: Schema.optional(Schema.String) }))

const ThreadEnded = Schema.Struct({
  threadId: Schema.String,
  output: Schema.optional(Schema.Json),
  error: Schema.optional(Schema.String),
})

const readThreadEnded = decode(ThreadEnded)

/** The assistant item for `turn`, made when the turn has none yet. */
function withTurn(
  items: readonly AgentViewItem[],
  turn: number,
  seq: number,
  change: (item: AgentViewAssistant) => AgentViewAssistant,
): AgentViewItem[] {
  const index = items.findLastIndex((item) => item.kind === 'assistant' && item.turn === turn)
  const found = items[index]

  if (found === undefined || found.kind !== 'assistant') {
    return [
      ...items,
      change({ kind: 'assistant', seq, turn, text: '', streaming: true, toolCalls: [] }),
    ]
  }

  return items.with(index, change(found))
}

/** `items` with the tool call `id` changed, wherever it is. */
function withToolCall(
  items: readonly AgentViewItem[],
  id: string,
  change: (call: AgentViewToolCall) => AgentViewToolCall,
): AgentViewItem[] {
  return items.map((item) =>
    item.kind === 'assistant' && item.toolCalls.some((call) => call.id === id)
      ? {
          ...item,
          toolCalls: item.toolCalls.map((call) => (call.id === id ? change(call) : call)),
        }
      : item,
  )
}

function newToolCall(id: string, name: string, args: JsonValue): AgentViewToolCall {
  return {
    id,
    name,
    arguments: args,
    status: 'running',
    progress: [],
    result: null,
    error: null,
  }
}

function addToolCall(item: AgentViewAssistant, call: AgentViewToolCall): AgentViewAssistant {
  return item.toolCalls.some((held) => held.id === call.id)
    ? item
    : { ...item, toolCalls: [...item.toolCalls, call] }
}

function userItem(
  seq: number,
  line: { readonly content: string; readonly attachments?: readonly Attachment[] },
  messageId?: string,
): AgentViewUser {
  const attachments = line.attachments ?? []

  return {
    kind: 'user',
    seq,
    text: line.content,
    attachments: attachments.length === 0 ? undefined : attachments,
    messageId,
  }
}

/** What a finished message says the model thought, or undefined when it kept none. */
function thoughtIn(message: Message): string | undefined {
  const text = (message.reasoning ?? []).map((part) => part.text).join('')

  return text === '' ? undefined : text
}

/** Every streaming turn ends, and every running tool call is marked stopped. */
function stopAll(items: readonly AgentViewItem[]): AgentViewItem[] {
  return items.map((item) =>
    item.kind === 'assistant'
      ? {
          ...item,
          streaming: false,
          toolCalls: item.toolCalls.map((call) =>
            call.status === 'running' ? { ...call, status: 'stopped' } : call,
          ),
        }
      : item,
  )
}

function reduceView(state: AgentConversationView, event: AnyEventEnvelope): AgentConversationView {
  if (event.type === 'runtime.run.started') {
    const rootThreadId = readRunStarted(event)?.rootThreadId
    return state.threadId === null && rootThreadId !== undefined
      ? { ...state, threadId: rootThreadId }
      : state
  }

  // An external event with no thread is delivered to the run's root.
  if (state.threadId !== null && event.threadId !== null && event.threadId !== state.threadId) {
    return state
  }

  switch (event.type) {
    case 'runtime.thread.started': {
      const started = readThreadStarted(event)

      if (
        started === undefined ||
        started.kind !== 'agent' ||
        started.threadId !== state.threadId
      ) {
        return state
      }

      const line = inputToLine(started.input ?? null)

      return {
        ...state,
        status: 'working',
        items: line === null ? state.items : [userItem(event.seq, line), ...state.items],
      }
    }

    case 'agent.message.received': {
      const received = readReceived(event)
      return received === undefined
        ? state
        : {
            ...state,
            status: 'working',
            items: [...state.items, userItem(event.seq, received.message, received.messageId)],
          }
    }

    case 'agent.steered': {
      const steered = readSteered(event)

      if (steered === undefined) {
        return state
      }

      const items = steered.interrupt === true ? stopAll(state.items) : [...state.items]

      return {
        ...state,
        status: 'working',
        items: [...items, userItem(event.seq, steered.message, steered.messageId)],
      }
    }

    case 'agent.turn.started': {
      const started = readTurnStarted(event)
      return started === undefined
        ? state
        : {
            ...state,
            status: 'working',
            error: null,
            items: withTurn(state.items, started.turn, event.seq, (item) => item),
          }
    }

    case 'agent.turn.text_delta': {
      const delta = readDelta(event)
      return delta === undefined
        ? state
        : {
            ...state,
            status: 'working',
            error: null,
            items: withTurn(state.items, delta.turn, event.seq, (item) =>
              item.streaming ? { ...item, text: item.text + delta.delta } : item,
            ),
          }
    }

    case 'agent.turn.thinking_delta': {
      const thought = readThinking(event)
      return thought === undefined
        ? state
        : {
            ...state,
            status: 'working',
            error: null,
            items: withTurn(state.items, thought.turn, event.seq, (item) =>
              item.streaming ? { ...item, thinking: (item.thinking ?? '') + thought.delta } : item,
            ),
          }
    }

    case 'agent.turn.retrying': {
      const retrying = readRetrying(event)
      return retrying === undefined
        ? state
        : {
            ...state,
            status: 'retrying',
            error: retrying.error,
            items: withTurn(state.items, retrying.turn, event.seq, (item) =>
              item.streaming ? { ...item, text: '', thinking: undefined } : item,
            ),
          }
    }

    case 'agent.message': {
      const message = readMessage(event)

      if (message === undefined) {
        return state
      }

      const calls = (message.message.toolCalls ?? []).map((call) =>
        newToolCall(call.id, call.name, call.arguments),
      )

      return {
        ...state,
        items: withTurn(state.items, message.turn, event.seq, (item) => {
          const finished: AgentViewAssistant = {
            ...item,
            text: message.message.content,
            thinking: thoughtIn(message.message) ?? item.thinking,
            streaming: false,
            usage: message.usage ?? item.usage,
          }

          return calls.reduce(addToolCall, finished)
        }),
        usage:
          message.usage === undefined ? state.usage : addTokenTotals(state.usage, message.usage),
      }
    }

    case 'agent.turn.cut_off': {
      const cutOff = readCutOff(event)

      // A reply cut off before it said anything has nothing to show.
      return cutOff === undefined
        ? state
        : {
            ...state,
            items: state.items.filter(
              (item) =>
                item.kind !== 'assistant' ||
                item.turn !== cutOff.turn ||
                item.text.trim() !== '' ||
                item.toolCalls.length > 0,
            ),
          }
    }

    case 'agent.tool_call.requested': {
      const requested = readRequested(event)
      return requested === undefined
        ? state
        : {
            ...state,
            items: withTurn(state.items, requested.turn, event.seq, (item) =>
              addToolCall(
                item,
                newToolCall(
                  requested.toolCall.id,
                  requested.toolCall.name,
                  requested.toolCall.arguments,
                ),
              ),
            ),
          }
    }

    case 'agent.tool.progress': {
      const progress = readProgress(event)
      return progress === undefined
        ? state
        : {
            ...state,
            items: withToolCall(state.items, progress.toolCallId, (call) => ({
              ...call,
              progress: [...call.progress, { message: progress.message, data: progress.data }],
            })),
          }
    }

    case 'agent.spawn.requested': {
      const spawn = readSpawn(event)
      return spawn === undefined
        ? state
        : {
            ...state,
            items: withToolCall(state.items, spawn.toolCallId, (call) =>
              spawn.childRunId === undefined
                ? { ...call, childThreadId: spawn.childThreadId }
                : { ...call, childRunId: spawn.childRunId },
            ),
          }
    }

    case 'agent.tool.result': {
      const result = readResult(event)
      return result === undefined
        ? state
        : {
            ...state,
            items: withToolCall(state.items, result.toolCallId, (call) => ({
              ...call,
              status: result.error === null ? 'done' : 'failed',
              result: result.result,
              error: result.error,
            })),
          }
    }

    case 'agent.turn.usage':
      // Usage is folded from `agent.message`, which carries the same numbers.
      return readUsage(event) === undefined ? state : state

    case 'agent.reply': {
      const reply = readReply(event)

      if (reply === undefined) {
        return state
      }

      const item: AgentViewReply = {
        kind: 'reply',
        seq: event.seq,
        turn: reply.turn,
        status: reply.status,
        answered: reply.answered,
        replyTo: reply.replyTo,
        output: reply.output,
        error: reply.error,
      }

      return {
        ...state,
        status: 'idle',
        error: reply.error ?? null,
        items: [...(reply.status === 'stopped' ? stopAll(state.items) : state.items), item],
      }
    }

    case 'agent.turn.stopped':
      return { ...state, status: 'idle', items: stopAll(state.items) }

    case 'runtime.thread.completed':
    case 'runtime.thread.failed':

    case 'runtime.thread.cancelled': {
      const ended = readThreadEnded(event)

      if (ended === undefined || ended.threadId !== state.threadId) {
        return state
      }

      const status =
        event.type === 'runtime.thread.completed'
          ? 'completed'
          : event.type === 'runtime.thread.failed'
            ? 'failed'
            : 'cancelled'

      return {
        ...state,
        status,
        items: stopAll(state.items),
        output: ended.output ?? null,
        error: ended.error ?? null,
      }
    }

    default:
      return state
  }
}

const folds = new Map<string, LiveFoldDefinition<AgentConversationView, AnyEventEnvelope>>()

/**
 * A live fold of one agent thread's conversation, ephemeral events included: streamed text, tool
 * progress, retries. Without `threadId` it follows the run's root thread. The same options give
 * the same definition, so a store folds it once however many components read it.
 */
export function agentConversationFold(
  options: { readonly threadId?: string } = {},
): LiveFoldDefinition<AgentConversationView, AnyEventEnvelope> {
  const key = options.threadId ?? ''
  const held = folds.get(key)

  if (held !== undefined) {
    return held
  }

  const initialState: AgentConversationView = Predicate.isString(options.threadId)
    ? { ...EMPTY, threadId: options.threadId }
    : EMPTY

  // What `defineLiveFold` builds, made here so this module needs nothing of React at run time.
  const fold: LiveFoldDefinition<AgentConversationView, AnyEventEnvelope> = {
    kind: 'liveFold',
    name: options.threadId === undefined ? 'agentConversation' : `agentConversation:${key}`,
    initialState,
    reduce: reduceView,
  }

  folds.set(key, fold)

  return fold
}

/**
 * Folds a list of events into one agent thread's conversation, as `agentConversationFold` does
 * live, dropping ephemeral events from attempts the runtime retried. For servers and tests.
 */
export function foldAgentConversation(
  events: readonly AnyEventEnvelope[],
  options: { readonly threadId?: string } = {},
): AgentConversationView {
  const fold = agentConversationFold(options)

  return dropSupersededAttempts(events).reduce(
    (state, event) => fold.reduce(state, event),
    fold.initialState,
  )
}
