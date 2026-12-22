import {
  generateText,
  jsonSchema,
  streamText,
  tool,
  type JSONSchema7,
  type LanguageModel,
  type LanguageModelUsage,
  type ToolSet,
} from 'ai'
import { Data, Effect, Option, Predicate, Stream } from 'effect'

import type {
  AgentFinishReason,
  AgentTurnResult,
  LlmAdapter,
  LlmToolSpec,
  Message,
  ReasoningPart,
  TokenUsage,
  ToolCall,
} from '@looms/agent'
import { asJson, type JsonValue } from '@looms/core'

import {
  resolveAttachments,
  toLoomsReasoning,
  toLoomsToolCalls,
  toModelMessages,
  type AttachmentResolver,
} from './messages'

class VercelLlmError extends Data.TaggedError('VercelLlmError')<{
  readonly cause: unknown
  readonly message: string
}> {
  constructor(cause: unknown) {
    super({
      cause,
      message: cause instanceof Error ? cause.message : String(cause),
    })

    this.name = 'VercelLlmError'
  }
}

function isJsonSchema(value: unknown): value is JSONSchema7 {
  return Predicate.isReadonlyObject(value) && !Array.isArray(value)
}

function toAiTools(specs: ReadonlyArray<LlmToolSpec>): ToolSet {
  return Object.fromEntries(
    specs.map((spec) => {
      if (!isJsonSchema(spec.inputJsonSchema)) {
        throw new VercelLlmError(`Invalid JSON Schema for tool "${spec.name}"`)
      }

      return [
        spec.name,
        tool({
          description: spec.description,
          inputSchema: jsonSchema(spec.inputJsonSchema),
        }),
      ]
    }),
  )
}

export interface VercelLlmOptions {
  readonly model: LanguageModel
  /** Prefer streamText when the turn supplies `onTextDelta` or `onThinkingDelta`. Default true. */
  readonly stream?: boolean
  /**
   * Reads the files attached to messages. Without it, an attachment is sent by its `url` when
   * it has one and is only named to the model otherwise.
   */
  readonly resolveAttachment?: AttachmentResolver
}

function toolCallInput(call: { input?: unknown }): JsonValue {
  const input = 'input' in call ? call.input : {}
  return asJson(input ?? {})
}

/**
 * The tool calls of a reply. One the output limit cut off is left out, since it was never
 * finished: the AI SDK gives it as an invalid call whose input is still the text it could not
 * parse. An invalid call with whole input, such as one to an unknown tool, is kept.
 */
function finishedToolCalls(
  calls: ReadonlyArray<{
    readonly toolCallId: string
    readonly toolName: string
    readonly input?: unknown
    readonly invalid?: boolean
  }>,
  finishReason: AgentFinishReason,
): ToolCall[] {
  return toLoomsToolCalls(
    calls
      .filter(
        (call) =>
          finishReason !== 'length' || call.invalid !== true || !Predicate.isString(call.input),
      )
      .map((call) => ({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: toolCallInput(call),
      })),
  )
}

/**
 * What a call used, with only the parts the provider reported. Undefined when it reported no
 * tokens at all, so that no made-up count reaches the run's totals or `compactAt`.
 */
function reportedUsage(usage: LanguageModelUsage, model: string): TokenUsage | undefined {
  const { inputTokens, outputTokens } = usage

  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined
  }

  const { cacheReadTokens, cacheWriteTokens } = usage.inputTokenDetails
  const { reasoningTokens } = usage.outputTokenDetails

  return {
    input: inputTokens ?? 0,
    output: outputTokens ?? 0,
    ...(cacheReadTokens !== undefined && { cacheRead: cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWrite: cacheWriteTokens }),
    ...(reasoningTokens !== undefined && { reasoning: reasoningTokens }),
    model,
  }
}

/** The assistant message of a reply, with the thinking behind it when the model showed any. */
function replyMessage(
  text: string,
  toolCalls: ToolCall[],
  reasoning: readonly ReasoningPart[],
): Message {
  return {
    role: 'assistant',
    content: text,
    toolCalls,
    ...(reasoning.length > 0 && { reasoning }),
  }
}

export function vercelLlm(options: VercelLlmOptions): LlmAdapter {
  const streamEnabled = options.stream !== false

  return {
    complete: (args): Promise<AgentTurnResult> =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { resolveAttachment } = options

          const attachments = resolveAttachment
            ? yield* Effect.tryPromise({
                try: () => resolveAttachments(args.messages, resolveAttachment, args.run),
                catch: (cause) => new VercelLlmError(cause),
              })
            : undefined

          const messages = toModelMessages(args.messages, { attachments })

          const tools =
            args.toolSpecs && args.toolSpecs.length > 0 ? toAiTools(args.toolSpecs) : undefined

          const request = {
            model: options.model,
            instructions: args.instructions,
            messages,
            tools,
            abortSignal: args.signal,
            temperature: args.settings?.temperature,
            maxOutputTokens: args.settings?.maxTokens,
            ...(args.thinking === 'off' && { reasoning: 'none' as const }),
          }

          if (streamEnabled && (args.onTextDelta || args.onThinkingDelta)) {
            const result = streamText(request)

            yield* Stream.fromAsyncIterable(
              result.fullStream,
              (cause) => new VercelLlmError(cause),
            ).pipe(
              Stream.runForEach((part) => {
                const delta =
                  part.type === 'text-delta' || part.type === 'reasoning-delta' ? part.text : ''

                const heard = part.type === 'text-delta' ? args.onTextDelta : args.onThinkingDelta

                return delta && heard
                  ? Effect.tryPromise({
                      try: () => Promise.resolve(heard(delta)),
                      catch: (cause) => new VercelLlmError(cause),
                    })
                  : Effect.void
              }),
            )

            const streamed = yield* Effect.tryPromise({
              try: () =>
                Promise.all([
                  result.text,
                  result.toolCalls,
                  result.finishReason,
                  result.usage,
                  result.finalStep,
                ]),
              catch: (cause) => new VercelLlmError(cause),
            }).pipe(
              Effect.asSome,
              Effect.catchIf(
                (error) => error.message.includes('No output generated'),
                () => Effect.succeedNone,
              ),
            )

            if (Option.isSome(streamed)) {
              const [text, rawToolCalls, finishReason, usage, finalStep] = streamed.value
              const toolCalls = finishedToolCalls(rawToolCalls, finishReason)

              return {
                message: replyMessage(text, toolCalls, toLoomsReasoning(finalStep.reasoning)),
                toolCalls,
                finishReason,
                usage: reportedUsage(usage, finalStep.response.modelId),
              }
            }
          }

          const result = yield* Effect.tryPromise({
            try: () => generateText(request),
            catch: (cause) => new VercelLlmError(cause),
          })

          const toolCalls = finishedToolCalls(result.toolCalls, result.finishReason)

          return {
            message: replyMessage(
              result.text,
              toolCalls,
              toLoomsReasoning(result.finalStep.reasoning),
            ),
            toolCalls,
            finishReason: result.finishReason,
            usage: reportedUsage(result.usage, result.finalStep.response.modelId),
          }
        }),
      ),
  }
}
