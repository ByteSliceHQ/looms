import type { StandardSchemaV1 } from '@standard-schema/spec'
import { Predicate, type Schema } from 'effect'

import {
  DEFAULT_DEFINITION_VERSION,
  type JsonValue,
  type RuntimeEffect,
  type SchemaInput,
  type LoomsIds,
  type RunAttributes,
  type SecretContext,
} from '@looms/core'

import type { StopWhen } from './stop-when'
import type { Message, TokenUsage, ToolCall } from './types'

export const TEAM_MEMBER_MAX_DEPTH = 3 as const

export const STRUCTURED_OUTPUT_TOOL_NAME = 'submit_output' as const

export interface AgentCompactionContext {
  readonly threadId: string
  readonly turn: number
  readonly messages: readonly Message[]
  readonly reason: 'overflow' | 'manual' | 'threshold'
  /**
   * Asks the agent's own model to summarize `messages` for the assistant that carries the
   * conversation on, with no tools. Rejects when the model cannot be reached, or answers twice
   * with something other than a summary.
   */
  readonly summarize: (messages: readonly Message[]) => Promise<string>
}

export interface AgentCompactedResult {
  readonly messages: readonly Message[]
  readonly summary?: string
}

export type AgentCompactor = (
  ctx: AgentCompactionContext,
) => Promise<AgentCompactedResult> | AgentCompactedResult

/** Compact before a model call once the previous call's input reached this many tokens. */
export interface AgentCompactAt {
  readonly inputTokens: number
}

const COMPACTION_RECENT_MESSAGES = 6

/** The longest an assistant message or tool result may be in the transcript a summary is made from. */
const COMPACTION_LINE_LIMIT = 2_000

/**
 * The same for what people and other agents said, and for an earlier summary. These hold what the
 * agent was asked for, and an earlier summary is all that is left of it.
 */
const COMPACTION_WORDS_LIMIT = 16_000

/** What the summarizing call is told. */
export const COMPACTION_SUMMARY_INSTRUCTIONS = [
  'You summarize a conversation between a user and an assistant so the assistant can carry it on without the full transcript.',
  'You are not that assistant: you have no tools, and you never continue its work.',
  'Keep what the user asked for and still wants, decisions made, facts the conversation established (names, ids, numbers, dates), what tools returned that still matters, and what was about to happen next.',
  'Leave out pleasantries and anything settled that no longer matters. Write short plain sentences or bullets, in the third person.',
  'Put the whole summary between <summary> and </summary>.',
].join(' ')

/**
 * What the summarizing call is asked. The request comes after the transcript: a model whose
 * prompt ends on an assistant's tool call tends to write the next one.
 */
export function compactionRequest(messages: readonly Message[], again = false): string {
  const request = [
    'The transcript above has ended. Summarize it between <summary> and </summary>.',
    ...(again
      ? ['The last answer had no summary in it. Do not call a tool or continue the conversation.']
      : []),
  ].join(' ')

  return `<transcript>\n${compactionTranscript(messages)}\n</transcript>\n\n${request}`
}

/** The summary in a summarizing call's answer. Undefined when it holds none, as a tool call does. */
export function readCompactionSummary(answer: string): string | undefined {
  // An answer cut off at the output limit has no closing tag and is still worth keeping.
  const summary = /<summary>([\s\S]*?)(?:<\/summary>|$)/.exec(answer)?.[1]?.trim()

  return summary === '' ? undefined : summary
}

/**
 * How a conversation splits for compaction. `head` is kept as it is: the first message (the task)
 * and, when it is older than the recent window, the latest request, which is what the agent is
 * answering. A user message marked as a `report` is not a request. `dropped` is summarized. `tail`
 * is the recent window, kept as it is; it never starts on a tool result, so every kept result
 * follows the assistant message that asked for it. Undefined when too little would be dropped to
 * be worth a summary.
 */
export interface CompactionPlan {
  readonly head: readonly Message[]
  readonly dropped: readonly Message[]
  readonly tail: readonly Message[]
}

export function planCompaction(
  messages: readonly Message[],
  keepRecent: number = COMPACTION_RECENT_MESSAGES,
): CompactionPlan | undefined {
  let start = messages.length - keepRecent

  while (start > 1 && messages[start]?.role === 'tool') {
    start -= 1
  }

  const first = messages[0]

  if (start <= 1 || first === undefined) {
    return undefined
  }

  const latestRequest = messages.findLastIndex(
    (message) => message.role === 'user' && message.report !== true,
  )

  const keepsLatestRequest = latestRequest > 0 && latestRequest < start
  const asked = messages[latestRequest]

  const dropped = messages
    .slice(1, start)
    .filter((_message, index) => !keepsLatestRequest || index + 1 !== latestRequest)

  if (dropped.length < 2) {
    return undefined
  }

  return {
    head: keepsLatestRequest && asked !== undefined ? [first, asked] : [first],
    dropped,
    tail: messages.slice(start),
  }
}

function clipped(text: string, limit: number = COMPACTION_LINE_LIMIT): string {
  return text.length <= limit ? text : `${text.slice(0, limit)} […]`
}

/** What a person or another agent said, or an earlier summary. Undefined for the agent's own work. */
function saidLine(message: Message): string | undefined {
  const text = clipped(message.content, COMPACTION_WORDS_LIMIT)

  switch (message.role) {
    case 'user':
      return message.report === true ? `Report: ${text}` : `User: ${text}`

    case 'system':
      // A system line is a summary an earlier compaction wrote.
      return `Earlier summary: ${text}`

    default:
      return undefined
  }
}

/** Stands in for a summary the model could not write: what was asked and learned, as it was said. */
function unsummarized(dropped: readonly Message[]): string {
  return [
    `${dropped.length} earlier messages were left out to fit the context window.`,
    ...dropped.flatMap((message) => saidLine(message) ?? []),
  ].join('\n\n')
}

/** The messages as a plain transcript for the summarizing call, each clipped to a bounded length. */
export function compactionTranscript(messages: readonly Message[]): string {
  return messages
    .map((message) => {
      switch (message.role) {
        case 'assistant': {
          const calls = (message.toolCalls ?? []).map(
            (call) => `${call.name}(${clipped(JSON.stringify(call.arguments))})`,
          )

          return calls.length === 0
            ? `Assistant: ${clipped(message.content)}`
            : `Assistant: ${clipped(message.content)} [called ${calls.join(', ')}]`
        }

        case 'tool':
          return `Result of ${message.name ?? 'a tool'}: ${clipped(message.content)}`

        default:
          return saidLine(message)
      }
    })
    .join('\n\n')
}

/**
 * Keeps the task, the request being answered and the most recent messages as they are, and
 * replaces the rest with a summary the agent's model writes. When the model cannot write one,
 * what people asked and any earlier summary are kept as they were, so the turn still goes ahead.
 */
export async function defaultAgentCompactor(
  ctx: AgentCompactionContext,
): Promise<AgentCompactedResult> {
  const plan = planCompaction(ctx.messages)

  if (plan === undefined) {
    return { messages: [...ctx.messages] }
  }

  const summary = await ctx.summarize(plan.dropped).catch(() => unsummarized(plan.dropped))

  const summaryMessage: Message = {
    role: 'system',
    content: `Summary of the conversation so far:\n${summary}`,
  }

  return { messages: [...plan.head, summaryMessage, ...plan.tail], summary }
}

const CONTEXT_OVERFLOW_MARKERS = [
  'context window',
  'context length',
  'context_length_exceeded',
  'maximum context',
  'prompt is too long',
  'prompt too long',
  'too many tokens',
]

/** Whether a model error reports that the prompt exceeded the model's context window. */
export function isContextOverflowError(error: Error): boolean {
  const message = error.message.toLowerCase()
  return CONTEXT_OVERFLOW_MARKERS.some((marker) => message.includes(marker))
}

export function buildStructuredOutputInstructions(toolName = STRUCTURED_OUTPUT_TOOL_NAME): string {
  return [
    `This task requires structured output matching the output schema.`,
    `When you have completed all work and have the final result, call the "${toolName}" tool with your output.`,
    `If "${toolName}" returns an error indicating validation failure, inspect the errors, correct the values, and call "${toolName}" again.`,
  ].join(' ')
}

/**
 * The run an agent is working in. A host that serves many tenants reads the tenant from
 * `attributes`, which a run is started with and which the runs it launches inherit.
 */
export interface AgentRunContext {
  readonly runId: string
  readonly threadId: string
  /** Labels safe for every reader of the run. */
  readonly attributes: RunAttributes
  /** Bearer material for this attempt. Never copy it into a tool result or an event. */
  readonly secrets: SecretContext
}

/** What a running tool may report before its result, shown live as `agent.tool.progress`. */
export interface ToolProgress {
  readonly message?: string
  readonly data?: JsonValue
}

export interface ToolContext extends AgentRunContext {
  readonly turn: number
  readonly signal?: AbortSignal
  /** The model's id for this call. Stable across attempts, so it can key an idempotent write. */
  readonly toolCallId: string
  /** The effect running this call. A lost attempt runs again under the same id. */
  readonly effectId: string
  /** The id format the host was configured with. */
  readonly ids: LoomsIds
  /** Reports progress live. It is ephemeral: it reaches subscribers and is not folded. */
  progress(update: ToolProgress): Promise<void>
}

/** What an effects tool sees when it builds its effects and its wait. */
export interface EffectsToolContext extends AgentRunContext {
  readonly turn: number
  readonly toolCallId: string
  readonly ids: LoomsIds
}

/** The event an effects tool waits on; the event that satisfies it is the tool's result. */
export interface EffectsToolWait {
  readonly type: string | readonly string[]
  readonly match?: JsonValue
}

export interface FunctionTool<
  TName extends string = string,
  TInput = JsonValue,
  TOutput extends JsonValue = JsonValue,
> {
  readonly kind: 'function'
  readonly name: TName
  readonly description: string
  readonly input?: StandardSchemaV1<any, TInput> | Schema.ConstraintDecoder<TInput>
  handler(input: TInput, ctx: ToolContext): Promise<TOutput> | TOutput
}

/**
 * Where a child a tool starts runs. `thread` (the default) is a thread of the agent's run, in the
 * same log. `run` is a run of its own, launched under an id derived from this run and the tool
 * call, so a call delivered again finds the run it already started. The child's output is the
 * tool's result either way.
 */
export type ChildExecution = 'thread' | 'run'

export interface ThreadTool {
  readonly kind: 'thread'
  readonly name: string
  readonly description: string
  readonly input?: SchemaInput
  readonly childKind: string
  readonly childName: string
  readonly childVersion: string
  readonly child: { kind: string; name: string; version?: string }
  readonly execution?: ChildExecution
  mapInput?(input: JsonValue): JsonValue
}

export interface EffectsTool {
  readonly kind: 'effects'
  readonly name: string
  readonly description: string
  readonly input?: SchemaInput
  effects(input: JsonValue, ctx: EffectsToolContext): RuntimeEffect[]
  /**
   * The event that answers the call. Without one, the tool has a result only when one of its
   * effects fails, so give one unless the effects themselves end the agent's wait.
   */
  waitOn?: EffectsToolWait | ((ctx: EffectsToolContext) => EffectsToolWait)
}

export type ToolLike = FunctionTool | ThreadTool | EffectsTool

export type AgentToolEntry =
  | ToolLike
  | {
      kind: string
      name: string
      version?: string
      instructions?: AgentInstructions
      description?: string
      input?: SchemaInput
    }

/** What dynamic instructions see. They are evaluated before every model turn. */
export interface AgentInstructionsContext<TInput = JsonValue> extends AgentRunContext {
  readonly turn: number
  readonly input: TInput
}

/**
 * The system prompt: a fixed string, or one built from the run's input and context before every
 * turn. Built instructions must give the same text for the same input, run and turn, because a
 * turn delivered again is built again.
 */
export type AgentInstructions<TInput = JsonValue> = string | AgentInstructionsBuilder<TInput>

/**
 * Declared as a method so an agent typed for its own input is still an `AgentDefinition`, as
 * `resolveTools` and `runTurn` are.
 */
type AgentInstructionsBuilder<TInput> = {
  build(ctx: AgentInstructionsContext<TInput>): Promise<string> | string
}['build']

/** Sampling settings passed to the model adapter. An adapter ignores what its provider lacks. */
export interface AgentModelSettings {
  readonly temperature?: number
  readonly maxTokens?: number
}

export interface AgentTurnContext<TInput = JsonValue> {
  readonly threadId: string
  readonly turn: number
  readonly messages: Message[]
  readonly input: TInput
  readonly tools: ToolLike[]
  readonly instructions: string
  readonly signal?: AbortSignal
}

/** What `resolveTools` sees. It runs before each model turn and again when a tool executes. */
export interface AgentToolResolutionContext<TInput = JsonValue> extends AgentRunContext {
  readonly turn: number
  readonly input: TInput
  /** The id format the host was configured with. */
  readonly ids: LoomsIds
}

/**
 * Why the model ended a reply. `length` is its output limit: the reply is cut off wherever it had
 * got to, and a tool call it had not finished is not in it.
 */
export type AgentFinishReason =
  | 'stop'
  | 'length'
  | 'content-filter'
  | 'tool-calls'
  | 'error'
  | 'other'

export interface AgentTurnResult<TOutput extends JsonValue = JsonValue> {
  message: Message
  /**
   * Why the reply ended. A reply that ended on `length` with no tool calls is not taken for the
   * agent's answer: the agent goes on in another turn. Absent, the reply is taken as finished.
   */
  finishReason?: AgentFinishReason
  toolCalls?: ToolCall[]
  done?: boolean
  output?: TOutput
  usage?: TokenUsage
  /**
   * Steers that arrived while this call ran and that the model read before it ended, by message
   * id: an adapter that passes messages into a running model (an agent CLI, say) names them, and
   * the agent takes no further turn for them.
   */
  deliveredMessageIds?: string[]
}

export interface AgentDefinition<
  TName extends string = string,
  TInput = JsonValue,
  TOutput extends JsonValue = JsonValue,
> {
  readonly kind: 'agent'
  readonly name: TName
  readonly version: string
  readonly description?: string
  readonly model?: string
  /**
   * Who serves the model, for an adapter that routes between providers, such as `anthropic` or
   * `openrouter`. Absent when the agent leaves it to the adapter.
   */
  readonly provider?: string
  readonly instructions: AgentInstructions<TInput>
  readonly settings?: AgentModelSettings
  readonly input?: StandardSchemaV1<any, TInput> | Schema.ConstraintDecoder<TInput>
  readonly output?: StandardSchemaV1<any, TOutput> | Schema.ConstraintDecoder<TOutput> | SchemaInput
  readonly tools?: ToolLike[]
  /**
   * Tools added for one turn, such as per-tenant integrations. Must return the same tools for the
   * same input and turn, because tool execution resolves them again to find the handler.
   */
  resolveTools?(
    ctx: AgentToolResolutionContext<TInput>,
  ): Promise<readonly AgentToolEntry[]> | readonly AgentToolEntry[]
  /**
   * Shrinks the conversation, after the model reports a context overflow or once `compactAt` is
   * reached. Default `defaultAgentCompactor`.
   */
  readonly compact?: AgentCompactor
  /**
   * Compact before a turn once the previous model call's input reached `inputTokens`, instead of
   * waiting for the model to refuse an overflowing call. Set it well under the model's context
   * window, so the summarizing call has room too.
   */
  readonly compactAt?: AgentCompactAt
  /**
   * Most model turns the agent may take before its thread fails. Default 20. A conversational
   * agent counts from its latest user message, so the limit bounds one reply.
   */
  readonly maxTurns?: number
  /** Keep the run open after a reply so the next user message starts another turn. */
  readonly conversational?: boolean
  /**
   * For a conversational agent: complete the run when this many milliseconds pass after a reply
   * with no new message. A host that keeps a conversation going past that starts a new run, and
   * can carry the earlier conversation in its input's `history`. Unset, a conversation stays open
   * until it is cancelled.
   */
  readonly idleTimeoutMs?: number
  /**
   * Complete with the reply's text as the thread's output, instead of `{ text }`, when the agent
   * has no structured output. For a host that uses an agent's answer as a plain string.
   */
  readonly outputText?: boolean
  readonly stopWhen?: StopWhen
  runTurn?(
    ctx: AgentTurnContext<TInput>,
  ): Promise<AgentTurnResult<TOutput>> | AgentTurnResult<TOutput>
}

export type AnyAgentDefinition = AgentDefinition

export interface InboxDefinition<TName extends string = string> {
  readonly kind: 'inbox'
  readonly name: TName
  readonly version: string
  readonly description?: string
  /** The agent definition is pinned when the inbox definition is created. */
  readonly agent: Pick<AgentDefinition, 'kind' | 'name' | 'version'>
  /** Max idle milliseconds before parking. Zero waits indefinitely. */
  readonly idleTimeoutMs: number
}

export function defineInbox<TName extends string>(def: {
  readonly name: TName
  readonly description?: string
  readonly agent: Pick<AgentDefinition, 'kind' | 'name' | 'version'>
  readonly version?: string
  readonly idleTimeoutMs?: number
}): InboxDefinition<TName> {
  const definition = {
    kind: 'inbox' as const,
    name: def.name,
    version: def.version ?? DEFAULT_DEFINITION_VERSION,
    agent: {
      kind: 'agent' as const,
      name: def.agent.name,
      version: def.agent.version,
    },
    idleTimeoutMs: Math.max(0, def.idleTimeoutMs ?? 0),
  }

  if (def.description === undefined) {
    return definition
  }

  return { ...definition, description: def.description }
}

export function normalizeTools(tools: ReadonlyArray<AgentToolEntry> = []): ToolLike[] {
  return tools.map((entry) => {
    if (entry.kind === 'function' && 'handler' in entry) {
      return entry
    }

    if (entry.kind === 'thread' && 'child' in entry) {
      return entry
    }

    if (entry.kind === 'effects' && 'effects' in entry) {
      return entry
    }

    return asThreadTool({
      child: { kind: entry.kind, name: entry.name },
      description:
        'description' in entry && entry.description
          ? entry.description
          : 'instructions' in entry && Predicate.isString(entry.instructions)
            ? entry.instructions
            : entry.name,
      input: 'input' in entry ? entry.input : undefined,
    })
  })
}

export function defineTool<
  TName extends string,
  TInput = JsonValue,
  TOutput extends JsonValue = JsonValue,
>(def: Omit<FunctionTool<TName, TInput, TOutput>, 'kind'>): FunctionTool<TName, TInput, TOutput> {
  return { kind: 'function', ...def }
}

export function defineAgent<
  TName extends string,
  TInput = JsonValue,
  TOutput extends JsonValue = JsonValue,
>(
  def: Omit<AgentDefinition<TName, TInput, TOutput>, 'kind' | 'version' | 'tools'> & {
    readonly version?: string
    readonly tools?: AgentToolEntry[]
  },
): AgentDefinition<TName, TInput, TOutput> {
  return {
    kind: 'agent',
    ...def,
    version: def.version ?? DEFAULT_DEFINITION_VERSION,
    tools: def.tools ? normalizeTools(def.tools) : undefined,
  }
}

export function asThreadTool(def: {
  name?: string
  description?: string
  input?: SchemaInput
  child: { kind: string; name: string; version?: string }
  execution?: ChildExecution
  mapInput?: (input: JsonValue) => JsonValue
}): ThreadTool {
  const tool: ThreadTool = {
    kind: 'thread',
    name: def.name ?? def.child.name,
    description: def.description ?? def.child.name,
    input: def.input,
    childKind: def.child.kind,
    childName: def.child.name,
    childVersion: def.child.version ?? DEFAULT_DEFINITION_VERSION,
    child: def.child,
    mapInput: def.mapInput,
  }

  return def.execution === undefined ? tool : { ...tool, execution: def.execution }
}

/**
 * A tool that launches any definition as a run of its own and answers with its output. The run's
 * id is derived from the agent's run and the tool call, and the child run records the agent's
 * run as `launchedBy`.
 */
export function asRunTool(def: {
  name?: string
  description?: string
  input?: SchemaInput
  child: { kind: string; name: string; version?: string }
  mapInput?: (input: JsonValue) => JsonValue
}): ThreadTool {
  return asThreadTool({ ...def, execution: 'run' })
}

export function asAgentTool(def: {
  name?: string
  description?: string
  input?: SchemaInput
  agent: {
    kind: 'agent'
    name: string
    version?: string
    description?: string
    instructions?: AgentInstructions<any>
    input?: SchemaInput
  }
  execution?: ChildExecution
  mapInput?: (input: JsonValue) => JsonValue
}): ThreadTool {
  const instructions = def.agent.instructions

  return asThreadTool({
    name: def.name,
    description:
      def.description ??
      def.agent.description ??
      (Predicate.isString(instructions) ? instructions : undefined),
    input: def.input ?? def.agent.input,
    child: { kind: 'agent', name: def.agent.name, version: def.agent.version },
    execution: def.execution,
    mapInput: def.mapInput,
  })
}

type EvaluatorToolTarget = {
  kind: 'evaluator'
  name: string
  description?: string
  input?: SchemaInput
}

export function asEvaluatorTool(def: {
  name?: string
  description?: string
  input?: SchemaInput
  evaluator: EvaluatorToolTarget
  mapInput?: (input: JsonValue) => JsonValue
}): ThreadTool {
  return asThreadTool({
    name: def.name,
    description: def.description ?? def.evaluator.description,
    input: def.input ?? def.evaluator.input,
    child: { kind: 'evaluator', name: def.evaluator.name },
    mapInput: def.mapInput,
  })
}

export function asWorkflowTool(def: {
  name?: string
  description?: string
  input?: SchemaInput
  workflow: {
    kind: 'workflow'
    name: string
    version?: string
    description?: string
    input?: SchemaInput
  }
  execution?: ChildExecution
  mapInput?: (input: JsonValue) => JsonValue
}): ThreadTool {
  return asThreadTool({
    name: def.name,
    description: def.description ?? def.workflow.description,
    input: def.input ?? def.workflow.input,
    child: { kind: 'workflow', name: def.workflow.name, version: def.workflow.version },
    execution: def.execution,
    mapInput: def.mapInput,
  })
}

export function asEffectsTool(def: {
  name: string
  description: string
  input?: SchemaInput
  effects: (input: JsonValue, ctx: EffectsToolContext) => RuntimeEffect[]
  waitOn?: EffectsToolWait | ((ctx: EffectsToolContext) => EffectsToolWait)
}): EffectsTool {
  return {
    kind: 'effects',
    name: def.name,
    description: def.description,
    input: def.input,
    effects: def.effects,
    waitOn: def.waitOn,
  }
}
