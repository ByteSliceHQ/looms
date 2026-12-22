import type { AgentTurnResult } from './definitions'
import type { LlmAdapter, LlmCompleteArgs } from './llm'
import type { Message, ReasoningPart, TokenUsage } from './types'

export interface BoundedThinkingOptions {
  /** How many characters a model may think before one reply. {@link DEFAULT_THINKING_LIMIT} if left out. */
  readonly maxChars?: number
}

/** About 4,000 tokens: more than nearly every turn that is getting somewhere spends. */
export const DEFAULT_THINKING_LIMIT = 16_000

/** How often one reply is stopped. A model that still thinks on after that is let finish. */
const MAX_STOPS = 2

/** Close to what providers count for English prose and code. */
const CHARS_PER_TOKEN = 4

/**
 * What a stopped model is told, after its own thinking. Told only to answer, it looks for
 * something to say and makes findings up, so it is held to what it had already settled.
 */
const STOPPED_NOTE = [
  '[You were stopped because you had been thinking for a long time without replying.',
  'Do not go over any of it again and do not look for anything new.',
  'Act now on what your thinking had already settled: make the tool call it was leading to, or reply with what it settled and nothing more.',
  'Mention separately, in a line, anything you left undecided.]',
].join(' ')

/**
 * The thinking goes back as text. In a message's `reasoning` it would be lost: providers drop
 * the thinking behind an earlier reply once a new message follows it.
 */
function answerNow(args: LlmCompleteArgs, thinking: string): LlmCompleteArgs {
  const messages: Message[] = [
    ...args.messages,
    { role: 'assistant', content: `<thinking>\n${thinking}\n</thinking>` },
    { role: 'user', content: STOPPED_NOTE },
  ]

  return { ...args, messages, thinking: 'off' }
}

/** The provider does not report what a stopped call used, so its thinking is counted by length. */
function withStoppedTokens(usage: TokenUsage, thinking: string): TokenUsage {
  const tokens = Math.ceil(thinking.length / CHARS_PER_TOKEN)

  return {
    ...usage,
    output: usage.output + tokens,
    reasoning: (usage.reasoning ?? 0) + tokens,
  }
}

/** The answer as the log keeps it, with the thinking it came from. */
function withStoppedThinking(result: AgentTurnResult, thought: ReasoningPart): AgentTurnResult {
  const reasoning = [thought, ...(result.message.reasoning ?? [])]
  const answered = { ...result, message: { ...result.message, reasoning } }

  return result.usage === undefined
    ? answered
    : { ...answered, usage: withStoppedTokens(result.usage, thought.text) }
}

type Attempt =
  | { readonly type: 'answered'; readonly result: AgentTurnResult }
  | { readonly type: 'stopped'; readonly thought: ReasoningPart }

/** One call, given up on once it has thought `maxChars` without starting to reply. */
async function attempt(llm: LlmAdapter, args: LlmCompleteArgs, maxChars: number): Promise<Attempt> {
  const stop = new AbortController()
  let thought: ReasoningPart = { text: '' }
  let replying = false

  try {
    const result = await llm.complete({
      ...args,
      signal: args.signal === undefined ? stop.signal : AbortSignal.any([args.signal, stop.signal]),
      onTextDelta: async (delta) => {
        replying = true
        await args.onTextDelta?.(delta)
      },
      onThinkingDelta: async (delta, metadata = thought.metadata) => {
        if (stop.signal.aborted) {
          return
        }

        const text = thought.text + delta

        thought = metadata === undefined ? { text } : { text, metadata }
        await args.onThinkingDelta?.(delta, metadata)

        // Text a person has already been shown cannot be taken back.
        if (!replying && text.length > maxChars) {
          stop.abort()
        }
      },
    })

    return { type: 'answered', result }
  } catch (cause) {
    if (stop.signal.aborted && args.signal?.aborted !== true) {
      return { type: 'stopped', thought }
    }

    throw cause
  }
}

/**
 * Keeps a model from thinking in circles. Some reasoning models, asked to judge work that has
 * nothing wrong with it, go over the same ground for minutes and never reply. Once a call has
 * thought `maxChars` without replying it is stopped, and the model is given its thinking back and
 * asked for an answer from it, without thinking further where the adapter can turn that off.
 *
 * It needs an adapter that streams thinking to `onThinkingDelta`, as `vercelLlm` does. With one
 * that does not, nothing is stopped.
 */
export function boundedThinking(llm: LlmAdapter, options: BoundedThinkingOptions = {}): LlmAdapter {
  const maxChars = options.maxChars ?? DEFAULT_THINKING_LIMIT

  return {
    complete: async (args) => {
      let asked = args
      let stopped: ReasoningPart | undefined

      for (let stops = 0; stops < MAX_STOPS; stops += 1) {
        const tried = await attempt(llm, asked, maxChars)

        if (tried.type === 'answered') {
          return stopped === undefined ? tried.result : withStoppedThinking(tried.result, stopped)
        }

        stopped = { ...tried.thought, text: `${stopped?.text ?? ''}${tried.thought.text}` }
        asked = answerNow(args, stopped.text)
      }

      const result = await llm.complete(asked)

      return stopped === undefined ? result : withStoppedThinking(result, stopped)
    },
  }
}
