import { Predicate } from 'effect'

import {
  cancel,
  cancelRun,
  complete,
  createWaitId,
  DEFAULT_DEFINITION_VERSION,
  emit,
  invoke,
  isJsonObject,
  isWithdrawnError,
  launch,
  parseEffectId,
  spawn,
  wait,
  waitOutcome,
  type EventEnvelope,
  type EventInput,
  type JsonObject,
  type JsonValue,
  type RuntimeEffect,
  type WaitOutcome,
} from '@looms/core'

import { STRUCTURED_OUTPUT_TOOL_NAME } from './definitions'
import { AGENT_DEPTH_ATTRIBUTE, callLlmEffect, executeToolEffect } from './effects'
import { agentModule } from './scope'
import { closeOpenToolCalls, dropEmptyReply, insertToolResult } from './transcript'
import { AgentStateSchema, attachmentsField, inputToLines } from './types'
import type { AgentState, Message, ToolCall } from './types'

const IDLE_TAG = 'agent-idle'

/** Nothing in flight and no message waiting for a reply: a conversation that could close. */
function isIdle(state: AgentState): boolean {
  return (
    !state.needsLlmCall &&
    state.executingToolCalls.length === 0 &&
    state.pendingSpawns.length === 0 &&
    state.pendingEffects.length === 0 &&
    state.pendingEmits.length === 0 &&
    (state.awaitingReply ?? []).length === 0
  )
}

function attachToolCall(lines: readonly Message[], toolCall: ToolCall): Message[] {
  const index = lines.findLastIndex((line) => line.role === 'assistant')
  const line = lines[index]

  if (!line || line.toolCalls?.some((item) => item.id === toolCall.id)) {
    return [...lines]
  }

  return lines.with(index, { ...line, toolCalls: [...(line.toolCalls ?? []), toolCall] })
}

/** Schedule another LLM turn only when no tool calls are still open. */
function wakeIfIdle(state: Pick<AgentState, 'pendingToolCalls'>): boolean {
  return state.pendingToolCalls.length === 0
}

/** The tag of the launch a tool call's run starts under: this, then the call's id. */
const LAUNCH_TAG = 'launch_'

/** The `pendingEmits` id of the reply a stopped turn owes; `agent.reply` clears it. */
function stoppedReplyId(turn: number): string {
  return `reply_stopped_${turn}`
}

/** `ids` plus `id`, when there is one and it is not already there. */
function awaiting(ids: readonly string[] | undefined, id: string | undefined): string[] {
  const held = ids ?? []

  return id === undefined || held.includes(id) ? [...held] : [...held, id]
}

/**
 * The tool result a satisfied wait carries. A child run settles with `runtime.child.settled`,
 * whose status says whether its output is a result; any other wait reads as `waitOutcome` reads it.
 */
function waitResult(satisfied: JsonValue | undefined, tag: JsonValue): WaitOutcome {
  if (
    Predicate.isObject(satisfied) &&
    satisfied.type === 'runtime.child.settled' &&
    Predicate.isObject(satisfied.payload)
  ) {
    const payload = satisfied.payload

    if (payload.status === 'completed') {
      return { result: payload.output ?? null, error: null, cause: null }
    }

    const status = Predicate.isString(payload.status) ? payload.status : 'ended'

    return {
      result: null,
      error: Predicate.isString(payload.error) ? payload.error : `The run ${status}.`,
      cause: payload.cause ?? null,
    }
  }

  return waitOutcome(satisfied, tag)
}

/** The `pendingEmits` ids of the events about steers start with this. */
const STEER_EMIT_PREFIX = 'steer_'

function steerSentEmitId(messageIds: readonly string[]): string {
  return `${STEER_EMIT_PREFIX}sent_${messageIds.join('_')}`
}

function withSteerEmit(state: AgentState, id: string, event: EventInput): AgentState {
  return {
    ...state,
    pendingEmits: [...state.pendingEmits.filter((item) => item.id !== id), { id, event }],
  }
}

function dropEmit(state: AgentState, id: string): AgentState {
  return { ...state, pendingEmits: state.pendingEmits.filter((item) => item.id !== id) }
}

/** Mark these steers sent: they can no longer be withdrawn, and `agent.steer.sent` says so. */
function sendSteers(
  state: AgentState,
  messageIds: readonly string[],
  threadId: string,
): AgentState {
  if (messageIds.length === 0) {
    return state
  }

  const queuedSteers = (state.queuedSteers ?? []).filter((id) => !messageIds.includes(id))

  return withSteerEmit({ ...state, queuedSteers }, steerSentEmitId(messageIds), {
    type: 'agent.steer.sent',
    payload: { turn: state.turn + 1, messageIds: [...messageIds] },
    threadId,
  })
}

/**
 * A model call asked for now reads every steer in `lines`, so they are sent. A steer that arrives
 * while a call is already asked for or running waits for the next one.
 */
function withSentSteers(before: AgentState, after: AgentState, threadId: string): AgentState {
  if (before.needsLlmCall || !after.needsLlmCall) {
    return after
  }

  return sendSteers(after, after.queuedSteers ?? [], threadId)
}

/** Drop the turn in progress: answer its open tool calls and cancel the children they started. */
function abandonTurn(state: AgentState): AgentState {
  return {
    ...state,
    lines: closeOpenToolCalls(state.lines),
    pendingSteer: null,
    pendingToolCalls: [],
    executingToolCalls: [],
    pendingSpawns: [],
    pendingEffects: [],
    // What it says about steers is still owed once the turn is dropped.
    pendingEmits: state.pendingEmits.filter((item) => item.id.startsWith(STEER_EMIT_PREFIX)),
    pendingEffectTools: {},
    needsLlmCall: false,
    deferWake: false,
    midCallMessages: [],
    cutOff: undefined,
    abandonedChildThreadIds: [
      ...(state.abandonedChildThreadIds ?? []),
      ...state.pendingSpawns.flatMap((item) =>
        item.childRunId === undefined ? [item.childThreadId] : [],
      ),
    ],
    abandonedChildRunIds: [
      ...(state.abandonedChildRunIds ?? []),
      ...state.pendingSpawns.flatMap((item) =>
        item.childRunId === undefined ? [] : [item.childRunId],
      ),
    ],
  }
}

export const agentThread = agentModule.thread({
  kind: 'agent',
  shape: AgentStateSchema,
  initialState: (ctx): AgentState => ({
    definitionName: ctx.definitionName,
    definitionVersion: ctx.definitionVersion,
    lines: [],
    pendingToolCalls: [],
    executingToolCalls: [],
    pendingSpawns: [],
    pendingEffects: [],
    pendingEmits: [],
    needsLlmCall: false,
    turn: 0,
    maxTurns: 20,
    depth: 0,
    structuredOutput: null,
    alreadyCompactedTurns: [],
    pendingSteer: null,
    input: ctx.input,
    output: null,
    pendingEffectTools: {},
    consumedSteerMessageIds: [],
    deferWake: false,
    midCallMessages: [],
  }),
  step(state, event, ctx) {
    const next = ((): AgentState => {
      switch (event.type) {
        case 'runtime.thread.started': {
          const payload = event.payload
          const defName = payload.definitionName || state.definitionName

          const defVersion =
            payload.definitionVersion ?? state.definitionVersion ?? DEFAULT_DEFINITION_VERSION

          // SAFETY: event payload input is JSON
          const input = payload.input !== undefined ? payload.input : state.input
          const started = inputToLines(input)
          const lines = started.length > 0 ? started : state.lines

          // A conversation started on a message the caller named awaits the reply to it.
          const messageId =
            Predicate.isObject(input) && Predicate.isString(input.messageId)
              ? input.messageId
              : undefined

          return {
            ...state,
            definitionName: defName,
            definitionVersion: defVersion,
            input,
            lines,
            needsLlmCall: true,
            awaitingReply: awaiting(state.awaitingReply, messageId),
          }
        }

        case 'agent.lineage':
          return { ...state, depth: event.payload.depth }

        case 'agent.turn.started': {
          // Mid-call steers are already in `lines` when this fires (first event of the batch).
          // Defer the wake until `agent.turn.settled` so we do not schedule the next LLM before
          // `agent.message` / tool-call events from this same turn are applied. Snapshot the
          // extras so compaction can re-attach them instead of losing the steer.
          const messageCount = event.payload.messageCount ?? state.lines.length
          const midCallMessages = state.lines.slice(messageCount)
          const arrivedMidCall = midCallMessages.length > 0

          return {
            ...state,
            turn: event.payload.turn,
            needsLlmCall: false,
            deferWake: arrivedMidCall,
            midCallMessages: arrivedMidCall ? midCallMessages : [],
            // This call never saw a user message that arrived while it ran, so that message's
            // turn count starts after it.
            turnsBeforeMessage: midCallMessages.some((line) => line.role === 'user')
              ? event.payload.turn
              : state.turnsBeforeMessage,
            pendingSteer: null,
            abandonedChildThreadIds: [],
            abandonedChildRunIds: [],
          }
        }

        case 'agent.turn.settled': {
          const delivered = new Set(event.payload.deliveredMessageIds ?? [])

          // A cut-off reply goes on; a message that came in during the call gets a turn, unless
          // the adapter says the model read it before the call ended.
          const owed =
            state.cutOff !== undefined ||
            (state.midCallMessages ?? []).some(
              (line) => line.messageId === undefined || !delivered.has(line.messageId),
            )

          const settled = {
            ...state,
            deferWake: false,
            midCallMessages: [],
            needsLlmCall: state.deferWake === true && owed && wakeIfIdle(state),
          }

          // The model read these during the call that just ended.
          return sendSteers(
            settled,
            (state.queuedSteers ?? []).filter((id) => delivered.has(id)),
            ctx.threadId,
          )
        }

        case 'agent.steer.withdraw.requested': {
          const messageId = event.payload.messageId

          if (!(state.queuedSteers ?? []).includes(messageId)) {
            const reason = state.lines.some((line) => line.messageId === messageId)
              ? 'sent'
              : 'unknown'

            return withSteerEmit(state, `steer_refused_${messageId}`, {
              type: 'agent.steer.withdraw_refused',
              payload: { messageId, reason },
              threadId: ctx.threadId,
            })
          }

          const withdrawn = {
            ...state,
            lines: state.lines.filter((line) => line.messageId !== messageId),
            midCallMessages: (state.midCallMessages ?? []).filter(
              (line) => line.messageId !== messageId,
            ),
            queuedSteers: (state.queuedSteers ?? []).filter((id) => id !== messageId),
            awaitingReply: (state.awaitingReply ?? []).filter((id) => id !== messageId),
            pendingSteer: state.pendingSteer?.messageId === messageId ? null : state.pendingSteer,
          }

          return withSteerEmit(withdrawn, `steer_withdrawn_${messageId}`, {
            type: 'agent.steer.withdrawn',
            payload: { messageId },
            threadId: ctx.threadId,
          })
        }

        case 'agent.steer.sent':
          return dropEmit(state, steerSentEmitId(event.payload.messageIds))

        case 'agent.steer.withdrawn':
          return dropEmit(state, `steer_withdrawn_${event.payload.messageId}`)

        case 'agent.steer.withdraw_refused':
          return dropEmit(state, `steer_refused_${event.payload.messageId}`)

        case 'agent.message.received': {
          const message = event.payload.message
          return {
            ...state,
            closesAt: undefined,
            lines: [...state.lines, message],
            needsLlmCall: wakeIfIdle(state),
            turnsBeforeMessage: state.turn,
            awaitingReply: awaiting(state.awaitingReply, event.payload.messageId),
          }
        }

        case 'agent.reply': {
          const answered = event.payload.answered

          return {
            ...state,
            closesAt: event.payload.closesAt,
            cutOff: undefined,
            awaitingReply: (state.awaitingReply ?? []).filter((id) => !answered.includes(id)),
            // A stopped turn's reply is emitted from `pendingEmits`; once it lands it is sent.
            pendingEmits: state.pendingEmits.filter(
              (item) => item.id !== stoppedReplyId(event.payload.turn),
            ),
          }
        }

        case 'agent.message': {
          return {
            ...state,
            lines: [...state.lines, event.payload.message],
            lastInputTokens: event.payload.usage?.input ?? state.lastInputTokens,
          }
        }

        case 'agent.turn.cut_off': {
          // The reply's `agent.message` comes just before this event.
          const reply = state.lines.at(-1)?.content ?? ''
          const lines = dropEmptyReply(state.lines)

          if (!event.payload.continues) {
            return { ...state, lines }
          }

          return {
            ...state,
            lines,
            cutOff: {
              count: event.payload.count,
              text: `${state.cutOff?.text ?? ''}${reply.trim() === '' ? '' : reply}`,
            },
            // The next turn starts once this one's events are all applied.
            deferWake: true,
          }
        }

        case 'agent.tool_call.requested': {
          const { toolCall } = event.payload
          return {
            ...state,
            cutOff: undefined,
            lines: attachToolCall(state.lines, toolCall),
            pendingToolCalls: [...state.pendingToolCalls, toolCall],
            executingToolCalls: [...state.executingToolCalls, toolCall],
            needsLlmCall: false,
          }
        }

        case 'agent.tool.result': {
          const { toolCallId, name, result, error } = event.payload
          const pendingToolCalls = state.pendingToolCalls.filter((item) => item.id !== toolCallId)

          const executingToolCalls = state.executingToolCalls.filter(
            (item) => item.id !== toolCallId,
          )

          const pendingSpawns = state.pendingSpawns.filter((item) => item.toolCallId !== toolCallId)

          const pendingEffects = state.pendingEffects.filter(
            (item) => item.toolCallId !== toolCallId,
          )

          const pendingEmits = state.pendingEmits.filter((item) => item.id !== `res_${toolCallId}`)

          // A result for a call already answered: an interruption or a stop closed it, and the
          // model was told so. It comes too late to be read, and wakes nothing.
          const answered = state.lines.some(
            (line) => line.role === 'tool' && line.toolCallId === toolCallId,
          )

          if (answered) {
            return {
              ...state,
              pendingToolCalls,
              executingToolCalls,
              pendingSpawns,
              pendingEffects,
              pendingEmits,
            }
          }

          const content =
            Predicate.isString(error) && error.length > 0 ? error : JSON.stringify(result ?? null)

          let structuredOutput = state.structuredOutput

          if (name === STRUCTURED_OUTPUT_TOOL_NAME && !error && result !== null) {
            structuredOutput =
              isJsonObject(result) && 'output' in result ? (result.output ?? null) : result
          }

          // A result shaped `{ attachments }` shows those files to the model with the result.
          const files = !error && isJsonObject(result) ? result.attachments : undefined

          const lines = insertToolResult(state.lines, {
            role: 'tool',
            content,
            toolCallId,
            name: name ?? undefined,
            ...attachmentsField(files),
          })

          return {
            ...state,
            lines,
            structuredOutput,
            pendingToolCalls,
            executingToolCalls,
            pendingSpawns,
            pendingEffects,
            pendingEmits,
            needsLlmCall: wakeIfIdle({ pendingToolCalls }),
          }
        }

        case 'agent.steered': {
          const message = event.payload.message
          const interrupt = event.payload.interrupt ?? false
          const messageId = event.payload.messageId

          const consumedSteerMessageIds =
            messageId && !state.consumedSteerMessageIds.includes(messageId)
              ? [...state.consumedSteerMessageIds, messageId]
              : state.consumedSteerMessageIds

          const awaitingReply = awaiting(state.awaitingReply, messageId)
          // A steer's line names its message, so the steer can be withdrawn until it is sent.
          const line = messageId === undefined ? message : { ...message, messageId }

          const queuedSteers =
            messageId === undefined
              ? state.queuedSteers
              : [...(state.queuedSteers ?? []), messageId]

          if (interrupt) {
            const abandoned = abandonTurn(state)

            // An interrupting steer is the next call's message at once: it is never queued.
            return {
              ...abandoned,
              lines: [...abandoned.lines, line],
              pendingSteer: message,
              needsLlmCall: true,
              consumedSteerMessageIds,
              turnsBeforeMessage: state.turn,
              awaitingReply,
            }
          }

          // Queue for the next turn. If the agent is idle (no open tool calls), that turn
          // starts now. Otherwise the message waits: tool results are inserted ahead of it
          // (`insertToolResult`), and the turn starts once the last one lands.
          return {
            ...state,
            lines: [...state.lines, line],
            queuedSteers,
            pendingSteer: message,
            needsLlmCall: wakeIfIdle(state),
            consumedSteerMessageIds,
            turnsBeforeMessage: state.turn,
            awaitingReply,
          }
        }

        case 'agent.context.compacted': {
          const compactedMessages = event.payload.messages
          const midCallMessages = state.midCallMessages ?? []

          const alreadyCompactedTurns = state.alreadyCompactedTurns
            ? [...state.alreadyCompactedTurns, event.payload.turn]
            : [event.payload.turn]

          const baseLines = compactedMessages ? [...compactedMessages] : state.lines

          return {
            ...state,
            // Compaction replaces `lines`; put mid-call steers back so the deferred wake still
            // has something new to answer.
            lines: midCallMessages.length > 0 ? [...baseLines, ...midCallMessages] : baseLines,
            alreadyCompactedTurns,
            // The size before compaction says nothing about the conversation now.
            lastInputTokens: undefined,
          }
        }

        case 'agent.turn.stopped': {
          const abandoned = abandonTurn(state)
          const answered = state.awaitingReply ?? []

          if (answered.length === 0) {
            return abandoned
          }

          const replyTo = answered.at(-1)

          const payload: JsonObject =
            replyTo === undefined
              ? { turn: state.turn, status: 'stopped', text: '', answered }
              : { turn: state.turn, status: 'stopped', text: '', answered, replyTo }

          // The messages the stopped turn was answering get their reply now, saying it stopped.
          return {
            ...abandoned,
            pendingEmits: [
              {
                id: stoppedReplyId(state.turn),
                event: { type: 'agent.reply', payload, threadId: ctx.threadId },
              },
            ],
          }
        }

        case 'agent.spawn.requested': {
          const {
            childThreadId,
            kind,
            definitionName,
            definitionVersion,
            toolCallId,
            input,
            depth,
            childRunId,
          } = event.payload

          const toolName = state.executingToolCalls.find((item) => item.id === toolCallId)?.name

          return {
            ...state,
            executingToolCalls: state.executingToolCalls.filter((item) => item.id !== toolCallId),
            pendingSpawns: [
              ...state.pendingSpawns.filter((item) => item.toolCallId !== toolCallId),
              {
                childThreadId,
                kind,
                definitionName,
                definitionVersion,
                toolCallId,
                // SAFETY: schema-decoded input is JSON
                input: input ?? null,
                depth: depth ?? state.depth + 1,
                childRunId: event.payload.execution === 'run' ? childRunId : undefined,
                toolName,
              },
            ],
          }
        }

        case 'agent.effects.requested': {
          const { toolCallId, effects: rawEffects, waitOn } = event.payload

          const effects: RuntimeEffect[] = Array.isArray(rawEffects) ? [...rawEffects] : []

          const taggedEffects = effects.map((effect, idx) => {
            if (!('tag' in effect && Predicate.isString(effect.tag))) {
              return { ...effect, tag: `${toolCallId}_${effect.type}_${idx}` }
            }

            return effect
          })

          const pending = state.executingToolCalls.find((item) => item.id === toolCallId)

          const effectToolEntries: [string, { toolCallId: string; name: string }][] = [
            [String(event.seq), { toolCallId, name: pending?.name ?? 'tool' }],
            [toolCallId, { toolCallId, name: pending?.name ?? 'tool' }],
          ]

          for (const eff of taggedEffects) {
            if ('tag' in eff && Predicate.isString(eff.tag)) {
              effectToolEntries.push([eff.tag, { toolCallId, name: pending?.name ?? 'tool' }])
            }
          }

          return {
            ...state,
            executingToolCalls: state.executingToolCalls.filter((item) => item.id !== toolCallId),
            pendingEffects: [
              ...state.pendingEffects.filter((item) => item.toolCallId !== toolCallId),
              {
                toolCallId,
                effects: taggedEffects,
                waitOn: waitOn
                  ? {
                      type: waitOn.type,
                      match: waitOn.match ?? undefined,
                    }
                  : undefined,
              },
            ],
            pendingEffectTools: {
              ...state.pendingEffectTools,
              ...Object.fromEntries(effectToolEntries),
            },
          }
        }

        case 'runtime.effect.failed': {
          const payload = event.payload
          const error = payload.error || 'effect failed'

          if (isWithdrawnError(error)) {
            return state
          }

          const parsed = event.effectId ? parseEffectId(event.effectId) : null
          const tag = parsed?.tag
          const causingKey = parsed?.causingSeq !== undefined ? String(parsed.causingSeq) : ''

          // A run a tool launched could not start: that call's result is the reason.
          const launched =
            tag !== undefined && tag.startsWith(LAUNCH_TAG)
              ? state.pendingSpawns.find((item) => item.toolCallId === tag.slice(LAUNCH_TAG.length))
              : undefined

          if (launched !== undefined) {
            return {
              ...state,
              pendingSpawns: state.pendingSpawns.filter(
                (item) => item.toolCallId !== launched.toolCallId,
              ),
              pendingEmits: [
                ...state.pendingEmits.filter((item) => item.id !== `res_${launched.toolCallId}`),
                {
                  id: `res_${launched.toolCallId}`,
                  event: {
                    type: 'agent.tool.result',
                    payload: {
                      turn: state.turn,
                      toolCallId: launched.toolCallId,
                      name: launched.toolName ?? launched.definitionName,
                      result: null,
                      error,
                    },
                    threadId: ctx.threadId,
                  },
                },
              ],
            }
          }

          const pending =
            (tag ? state.pendingEffectTools?.[tag] : undefined) ??
            (causingKey ? state.pendingEffectTools?.[causingKey] : undefined) ??
            (() => {
              const match = state.pendingEffects.find(
                (item) =>
                  item.effects.some((e) => 'tag' in e && e.tag === tag) ||
                  (tag !== undefined && tag.startsWith(item.toolCallId)),
              )

              return match ? { toolCallId: match.toolCallId, name: 'tool' } : undefined
            })()

          if (!pending) {
            return state
          }

          const rest: { [key: string]: { toolCallId: string; name: string } } = {}

          for (const [key, val] of Object.entries(state.pendingEffectTools ?? {})) {
            if (val.toolCallId !== pending.toolCallId) {
              rest[key] = val
            }
          }

          return {
            ...state,
            pendingEffectTools: rest,
            pendingEffects: state.pendingEffects.filter(
              (item) => item.toolCallId !== pending.toolCallId,
            ),
            pendingEmits: [
              ...state.pendingEmits.filter((item) => item.id !== `res_${pending.toolCallId}`),
              {
                id: `res_${pending.toolCallId}`,
                event: {
                  type: 'agent.tool.result',
                  payload: {
                    turn: state.turn,
                    toolCallId: pending.toolCallId,
                    name: pending.name,
                    result: null,
                    error,
                  },
                  threadId: ctx.threadId,
                },
              },
            ],
          }
        }

        case 'runtime.wait.satisfied': {
          if (!Predicate.isObject(event.payload)) {
            return state
          }

          const tag = event.payload.tag

          if (!Predicate.isObject(tag)) {
            return state
          }

          // A timer set by an earlier reply is stale once a message has come in since.
          if (tag.kind === IDLE_TAG) {
            return tag.deadlineAt === state.closesAt && isIdle(state)
              ? { ...state, closing: true }
              : state
          }

          const toolCallId = Predicate.isString(tag.toolCallId) ? tag.toolCallId : undefined

          if (!toolCallId) {
            return state
          }

          const threadId = ctx.threadId
          const name = Predicate.isString(tag.name) ? tag.name : 'child'
          const { result, error } = waitResult(event.payload.event, tag)

          return {
            ...state,
            pendingSpawns: state.pendingSpawns.filter((item) => item.toolCallId !== toolCallId),
            pendingEffects: state.pendingEffects.filter((item) => item.toolCallId !== toolCallId),
            pendingEmits: [
              ...state.pendingEmits.filter((item) => item.id !== `res_${toolCallId}`),
              {
                id: `res_${toolCallId}`,
                event: {
                  type: 'agent.tool.result',
                  payload: {
                    turn: state.turn,
                    toolCallId,
                    name,
                    result,
                    error,
                  },
                  threadId,
                },
              },
            ],
          }
        }

        default:
          return state
      }
    })()

    return withSentSteers(state, next, ctx.threadId)
  },
  effects(state, ctx) {
    const effects: RuntimeEffect[] = []

    if (state.closing === true) {
      return [complete({ closed: 'idle' })]
    }

    if (state.needsLlmCall) {
      effects.push(
        invoke(
          callLlmEffect,
          {
            turn: state.turn + 1,
            messageTurn: state.turn + 1 - (state.turnsBeforeMessage ?? 0),
            definitionName: state.definitionName,
            definitionVersion: state.definitionVersion ?? DEFAULT_DEFINITION_VERSION,
            messages: state.lines,
            input: state.input,
            structuredOutput: state.structuredOutput,
            alreadyCompacted: (state.alreadyCompactedTurns ?? []).includes(state.turn + 1),
            lastInputTokens: state.lastInputTokens,
            consumedSteerMessageIds: state.consumedSteerMessageIds,
            awaitingReply: state.awaitingReply ?? [],
            cutOff: state.cutOff,
          },
          `llm_turn_${state.turn + 1}`,
        ),
      )
    }

    for (const toolCall of state.executingToolCalls) {
      effects.push(
        invoke(
          executeToolEffect,
          {
            turn: state.turn,
            definitionName: state.definitionName,
            definitionVersion: state.definitionVersion ?? DEFAULT_DEFINITION_VERSION,
            toolCall,
            input: state.input,
            depth: state.depth,
          },
          `tool_${toolCall.id}`,
        ),
      )
    }

    for (const spawnReq of state.pendingSpawns) {
      const waitId = createWaitId(ctx.threadId, `spawn_${spawnReq.childThreadId}`)

      const tag = {
        toolCallId: spawnReq.toolCallId,
        name: spawnReq.toolName ?? spawnReq.definitionName,
      }

      // A run of its own: launched under its derived id, with the chain's depth in its
      // attributes, and answered by `runtime.child.settled` when it ends.
      if (spawnReq.childRunId !== undefined) {
        effects.push(
          launch({
            runId: spawnReq.childRunId,
            kind: spawnReq.kind,
            definitionName: spawnReq.definitionName,
            definitionVersion: spawnReq.definitionVersion,
            input: spawnReq.input,
            attributes: {
              [AGENT_DEPTH_ATTRIBUTE]: String(spawnReq.depth ?? state.depth + 1),
            },
            tag: `${LAUNCH_TAG}${spawnReq.toolCallId}`,
          }),
          wait({
            waitId,
            on: { type: 'runtime.child.settled', match: { runId: spawnReq.childRunId } },
            tag,
          }),
        )

        continue
      }

      effects.push(
        spawn({
          childThreadId: spawnReq.childThreadId,
          kind: spawnReq.kind,
          definitionName: spawnReq.definitionName,
          definitionVersion: spawnReq.definitionVersion,
          input: spawnReq.input,
        }),
      )

      if (spawnReq.kind === 'agent') {
        effects.push(
          emit(
            {
              type: 'agent.lineage',
              payload: { depth: spawnReq.depth ?? state.depth + 1 },
              threadId: spawnReq.childThreadId,
            },
            `lineage_${spawnReq.childThreadId}`,
          ),
        )
      }

      effects.push(
        wait({
          waitId,
          on: {
            type: ['runtime.thread.completed', 'runtime.thread.failed'],
            match: { threadId: spawnReq.childThreadId },
          },
          tag,
        }),
      )
    }

    for (const effectReq of state.pendingEffects) {
      for (const eff of effectReq.effects) {
        effects.push(eff)
      }

      if (effectReq.waitOn) {
        effects.push(
          wait({
            waitId: createWaitId(ctx.threadId, `effects_${effectReq.toolCallId}`),
            on: { type: effectReq.waitOn.type, match: effectReq.waitOn.match },
            tag: {
              toolCallId: effectReq.toolCallId,
              name: state.pendingEffectTools[effectReq.toolCallId]?.name ?? 'tool',
            },
          }),
        )
      }
    }

    for (const emitReq of state.pendingEmits) {
      effects.push(emit(emitReq.event))
    }

    for (const childThreadId of state.abandonedChildThreadIds ?? []) {
      effects.push(cancel(childThreadId))
    }

    for (const childRunId of state.abandonedChildRunIds ?? []) {
      effects.push(cancelRun(childRunId, `cancel_${childRunId}`))
    }

    if (state.closesAt !== undefined && isIdle(state)) {
      effects.push(
        wait({
          waitId: createWaitId(ctx.threadId, `idle_${state.closesAt}`),
          on: { timerAt: state.closesAt },
          tag: { kind: IDLE_TAG, deadlineAt: state.closesAt },
        }),
      )
    }

    return effects
  },
})

export function satisfiedToToolResult(event: EventEnvelope): RuntimeEffect | null {
  if (!Predicate.isObject(event.payload)) {
    return null
  }

  const tag = event.payload.tag

  if (!Predicate.isObject(tag)) {
    return null
  }

  const toolCallId = Predicate.isString(tag.toolCallId) ? tag.toolCallId : undefined

  if (!toolCallId) {
    return null
  }

  const threadId = event.threadId ?? null
  const name = Predicate.isString(tag.name) ? tag.name : 'child'
  const { result, error } = waitResult(event.payload.event, tag)

  return emit({
    type: 'agent.tool.result',
    payload: {
      turn: 0,
      toolCallId,
      name,
      result,
      error,
    },
    threadId,
  })
}
