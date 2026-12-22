import { Context, Data, Effect, Layer, Predicate } from 'effect'

import { stringifyJson, type JsonValue } from '@looms/core'

import type {
  AgentModelSettings,
  AgentRunContext,
  AgentTurnContext,
  AgentTurnResult,
  ToolLike,
} from './definitions'
import type { Message, ReasoningPart, ToolCall } from './types'

export interface LlmToolSpec {
  readonly name: string
  readonly description: string
  readonly inputJsonSchema: JsonValue
}

/** The agent a model call is made for. */
export interface LlmAgentRef {
  readonly name: string
  readonly version: string
}

export interface LlmCompleteArgs {
  /** The model id the agent asked for. Absent when the agent leaves it to the adapter. */
  model?: string
  /** Who the agent asked to serve the call. Absent when it leaves it to the adapter. */
  provider?: string
  /** The agent's sampling settings. Absent when it sets none. */
  settings?: AgentModelSettings
  /** The agent this call is made for. */
  agent: LlmAgentRef
  /** The agent's turn, from 1. */
  turn: number
  /** The agent run's input. */
  input: JsonValue
  instructions: string
  messages: Message[]
  tools: ToolLike[]
  toolSpecs?: LlmToolSpec[]
  /** The run this call is made for, so an adapter can scope what it reads to the run's tenant. */
  run: AgentRunContext
  onTextDelta?: (delta: string) => void | Promise<void>
  /**
   * Called with the model's thinking as it streams, by adapters whose provider shows it.
   * `metadata` is what a `ReasoningPart` needs beside its text for this adapter to send it back.
   */
  onThinkingDelta?: (delta: string, metadata?: ReasoningPart['metadata']) => void | Promise<void>
  /** `off` asks for a reply without thinking first. An adapter that cannot ask for that ignores it. */
  thinking?: 'off'
  signal?: AbortSignal
}

export interface LlmService {
  readonly complete: (args: LlmCompleteArgs) => Effect.Effect<AgentTurnResult, LlmError>
}

export interface LlmAdapter {
  readonly complete: (args: LlmCompleteArgs) => Promise<AgentTurnResult>
}

/**
 * What an adapter throws to say whether a failed call is worth making again: `retryable: false`
 * for a request the provider will refuse every time, such as a bad request or a missing key, and
 * `retryAfterMs` when the provider said how long to wait. Anything else an adapter throws is
 * treated as transient and retried.
 */
export class LlmCallError extends Error {
  readonly retryable: boolean
  readonly retryAfterMs?: number
  readonly status?: number

  constructor(
    message: string,
    options: {
      readonly retryable?: boolean
      readonly retryAfterMs?: number
      readonly status?: number
      readonly cause?: unknown
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LlmCallError'
    this.retryable = options.retryable ?? true

    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs
    }

    if (options.status !== undefined) {
      this.status = options.status
    }
  }
}

export class LlmError extends Data.TaggedError('LlmError')<{
  readonly cause: unknown
  readonly message: string
  /** Whether making the call again may succeed. */
  readonly retryable: boolean
  readonly retryAfterMs?: number
}> {
  constructor(cause: unknown) {
    const called = cause instanceof LlmCallError ? cause : null
    const message = cause instanceof Error ? cause.message : String(cause)

    if (called?.retryAfterMs === undefined) {
      super({ cause, message, retryable: called?.retryable ?? true })
    } else {
      super({ cause, message, retryable: called.retryable, retryAfterMs: called.retryAfterMs })
    }

    this.name = 'LlmError'
  }
}

/**
 * How often a model call is made again after a transient failure, within one attempt of the turn.
 * The wait doubles from `backoffMs` up to `maxBackoffMs`, and is at least what the provider asked.
 */
export interface LlmRetryPolicy {
  readonly maxAttempts: number
  readonly backoffMs: number
  readonly maxBackoffMs: number
}

export const DEFAULT_LLM_RETRY: LlmRetryPolicy = {
  maxAttempts: 3,
  backoffMs: 1_000,
  maxBackoffMs: 20_000,
}

export class LlmRetryTag extends Context.Service<LlmRetryTag, LlmRetryPolicy>()('looms/LlmRetry') {}

/** The wait before call `attempt + 1`, after call `attempt` failed. */
export function llmRetryDelay(
  policy: LlmRetryPolicy,
  attempt: number,
  retryAfterMs: number | undefined,
): number {
  const backoff = Math.min(policy.backoffMs * 2 ** Math.max(0, attempt - 1), policy.maxBackoffMs)

  return retryAfterMs === undefined ? backoff : Math.max(backoff, retryAfterMs)
}

export function llmFromAdapter(adapter: LlmAdapter): LlmService {
  return {
    complete: (args) =>
      Effect.tryPromise({
        try: () => adapter.complete(args),
        catch: (cause) => new LlmError(cause),
      }),
  }
}

export class LlmTag extends Context.Service<LlmTag, LlmService>()('looms/Llm') {}

/**
 * What a scripted model sees on each call: the agent's turn, plus what a real `llm.complete`
 * receives about the call, so a script can tell which agent, run and model it is serving.
 */
export interface StubLlmContext extends AgentTurnContext {
  /** The run the call is made for, as `LlmCompleteArgs.run`. */
  readonly run: AgentRunContext
  /** The agent the call is made for, as `LlmCompleteArgs.agent`. */
  readonly agent: LlmAgentRef
  /** The model id the agent asked for, as `LlmCompleteArgs.model`. */
  readonly model?: string
  /** The agent's sampling settings, as `LlmCompleteArgs.settings`. */
  readonly settings?: AgentModelSettings
}

export interface StubLlmPolicy {
  toolCallsFor?: (ctx: StubLlmContext) => ToolCall[] | undefined
  doneAfterText?: boolean
}

export const makeStubLlm = (policy: StubLlmPolicy = {}): LlmService => ({
  complete: (args) =>
    Effect.sync(() => {
      const ctx: StubLlmContext = {
        threadId: args.run.threadId,
        turn: args.turn,
        messages: args.messages,
        input: args.input,
        tools: args.tools,
        instructions: args.instructions,
        signal: args.signal,
        run: args.run,
        agent: args.agent,
        model: args.model,
        settings: args.settings,
      }

      const toolCalls = policy.toolCallsFor?.(ctx)

      if (toolCalls && toolCalls.length > 0) {
        return {
          message: { role: 'assistant', content: '', toolCalls },
          toolCalls,
        }
      }

      const lastUser = args.messages.findLast((item) => item.role === 'user')
      const lastContent = args.messages.at(-1)?.content

      const content =
        lastUser?.content ??
        (Predicate.isString(lastContent) ? lastContent : stringifyJson(lastContent ?? null))

      return {
        message: { role: 'assistant', content },
        done: policy.doneAfterText !== false,
        output: { text: content },
        usage: { input: 0, output: content.length },
      }
    }),
})

export const StubLlmLive = (policy?: StubLlmPolicy) => Layer.succeed(LlmTag, makeStubLlm(policy))
