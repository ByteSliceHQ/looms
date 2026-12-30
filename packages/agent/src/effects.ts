import { Clock, Data, Duration, Effect, Predicate, Schema } from 'effect'

import {
  type LoomsIds,
  DEFAULT_DEFINITION_VERSION,
  validateInputEffect,
  type DefinitionResolveError,
  type EventInputOf,
  type JsonValue,
} from '@looms/core'

import {
  buildStructuredOutputInstructions,
  COMPACTION_SUMMARY_INSTRUCTIONS,
  compactionRequest,
  defaultAgentCompactor,
  defineTool,
  isContextOverflowError,
  normalizeTools,
  readCompactionSummary,
  STRUCTURED_OUTPUT_TOOL_NAME,
  TEAM_MEMBER_MAX_DEPTH,
  type AgentDefinition,
  type AgentRunContext,
  type AgentToolResolutionContext,
  type AgentTurnResult,
  type EffectsToolContext,
  type ToolLike,
} from './definitions'
import { AgentDefinitionsTag } from './definitions-store'
import { type LlmError, llmRetryDelay, LlmRetryTag, LlmTag, type LlmRetryPolicy } from './llm'
import { agentModule, type AgentEvent } from './scope'
import { toolSpecs } from './tool-schema'
import {
  CutOffRepliesSchema,
  MessageSchema,
  ToolCallSchema,
  type CutOffReplies,
  type Message,
  type ToolCall,
} from './types'

const CallLlmInput = Schema.Struct({
  turn: Schema.Finite,
  /** Turns since the latest user message, this one included. */
  messageTurn: Schema.optional(Schema.Finite),
  definitionName: Schema.optional(Schema.String),
  definitionVersion: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
  ),
  messages: Schema.optional(Schema.Array(MessageSchema)),
  input: Schema.optional(Schema.Json),
  structuredOutput: Schema.optional(Schema.NullOr(Schema.Json)),
  alreadyCompacted: Schema.optional(Schema.Boolean),
  /** Input tokens the agent's previous model call reported, for `compactAt`. */
  lastInputTokens: Schema.optional(Schema.Finite),
  consumedSteerMessageIds: Schema.optional(Schema.Array(Schema.String)),
  /** Ids of the messages that arrived since the last reply, oldest first. */
  awaitingReply: Schema.optional(Schema.Array(Schema.String)),
  /** The cut-off replies this turn goes on from. */
  cutOff: Schema.optional(CutOffRepliesSchema),
})

const ExecuteToolInput = Schema.Struct({
  turn: Schema.Finite,
  definitionName: Schema.optional(Schema.String),
  definitionVersion: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_DEFINITION_VERSION)),
  ),
  toolCall: ToolCallSchema,
  input: Schema.optional(Schema.Json),
  depth: Schema.optional(Schema.Finite),
})

class AgentExecutionError extends Data.TaggedError('AgentExecutionError')<{
  readonly operation: string
  readonly cause: unknown
  readonly message: string
}> {
  constructor(operation: string, cause: unknown) {
    super({
      operation,
      cause,
      message: cause instanceof Error ? cause.message : String(cause),
    })

    this.name = 'AgentExecutionError'
  }
}

/**
 * What an agent says when it reaches `maxTurns`: that it stopped after that many turns without
 * finishing, and the limit that stopped it.
 */
export function turnLimitReached(maxTurns: number, conversational: boolean): string {
  const turns = maxTurns === 1 ? '1 turn' : `${maxTurns} turns`

  return conversational
    ? `The agent stopped after ${turns} without answering this message: its limit is maxTurns: ${maxTurns} per message`
    : `The agent stopped after ${turns} without finishing: its limit is maxTurns: ${maxTurns}`
}

/** How many replies in a row may be cut off at the output limit before the exchange fails. */
const MAX_CUT_OFF_REPLIES = 3

/** What an agent says when every reply in a row it is allowed was cut off at the output limit. */
export function outputLimitReached(replies: number): string {
  return `The model reached its output limit ${replies} times in a row without finishing a reply or a tool call`
}

/**
 * What the model is told on the turn after a reply was cut off. What it was thinking is gone, and
 * so is a tool call it had not finished. Told only to go on, it makes the same large call again,
 * so it is told to take smaller steps.
 */
function cutOffNote(cutOff: CutOffReplies): Message {
  const content = [
    '[Your reply reached the output limit and was cut off.',
    cutOff.text === ''
      ? 'Nothing of it was kept.'
      : 'The text above was kept: go on from exactly where it stops, without repeating it.',
    'A tool call you had not finished was not run, and the same call would be cut off again.',
    'Think briefly and do less in this reply. To write a large file, write only its first part now',
    'and add the rest in later calls, a part at a time.]',
  ].join(' ')

  return { role: 'user', content }
}

function findTool(tools: ToolLike[], name: string): ToolLike | undefined {
  return tools.find((tool) => tool.name === name)
}

/**
 * The run attribute that carries how deep in a chain of agents a run started by a tool is, so the
 * subagent depth limit holds across runs as `agent.lineage` holds it across threads. A host that
 * declares its run attributes must declare this one for run tools to launch.
 */

export const AGENT_DEPTH_ATTRIBUTE = 'agentDepth'

/** The depth a run's attributes carry, or 0. */
export function depthFromAttributes(attributes: { readonly [key: string]: string }): number {
  const depth = Number(attributes[AGENT_DEPTH_ATTRIBUTE] ?? '0')

  return Number.isInteger(depth) && depth > 0 ? depth : 0
}

/** The id of the run a tool call launches, the same however often the call is delivered. */
export function childRunIdFor(ids: LoomsIds, runId: string, toolCallId: string): string {
  return ids.derive('run', [runId, 'tool', toolCallId])
}

/** The instructions for one turn: the definition's string, or what its function builds. */
function instructionsFor(
  definition: AgentDefinition,
  ctx: AgentRunContext & { readonly turn: number; readonly input: JsonValue },
): Effect.Effect<string, AgentExecutionError> {
  const instructions = definition.instructions

  if (Predicate.isString(instructions)) {
    return Effect.succeed(instructions)
  }

  return Effect.tryPromise({
    try: () => Promise.resolve(instructions(ctx)),
    catch: (cause) => new AgentExecutionError('build instructions', cause),
  })
}

/**
 * Makes the model call again after a transient failure, as the policy allows. A call the adapter
 * marked not retryable, a context overflow (compaction answers that) and an aborted call fail at once.
 */
function retryingCall<A>(
  call: () => Effect.Effect<A, LlmError | AgentExecutionError>,
  policy: LlmRetryPolicy,
  signal: AbortSignal,
  onRetry: (attempt: number, error: LlmError, delayMs: number) => Promise<void>,
): Effect.Effect<A, LlmError | AgentExecutionError> {
  const attempt = (n: number): Effect.Effect<A, LlmError | AgentExecutionError> =>
    call().pipe(
      Effect.catchTag('LlmError', (error) => {
        const retry =
          error.retryable &&
          !signal.aborted &&
          !isContextOverflowError(error) &&
          n < Math.max(1, policy.maxAttempts)

        if (!retry) {
          return Effect.fail(error)
        }

        const delayMs = llmRetryDelay(policy, n, error.retryAfterMs)

        return Effect.promise(() => onRetry(n, error, delayMs)).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(delayMs))),
          Effect.andThen(attempt(n + 1)),
        )
      }),
    )

  return attempt(1)
}

/** Static tools, then `resolveTools`, then `submit_output` when the agent declares an output. */
function agentTools(
  definition: AgentDefinition,
  ctx: AgentToolResolutionContext,
): Effect.Effect<ToolLike[], AgentExecutionError> {
  return Effect.gen(function* () {
    const tools = normalizeTools(definition.tools)

    if (definition.resolveTools) {
      const resolved = yield* Effect.tryPromise({
        try: () => Promise.resolve(definition.resolveTools!(ctx)),
        catch: (cause) => new AgentExecutionError('resolve tools', cause),
      })

      tools.push(...normalizeTools(resolved))
    }

    if (definition.output) {
      tools.push(
        defineTool({
          name: STRUCTURED_OUTPUT_TOOL_NAME,
          description:
            'Submit the final structured output for this task. Call it once all work is done, with values that match the output schema.',
          input: definition.output,
          handler: (output) => ({ accepted: true, output }),
        }),
      )
    }

    return tools
  })
}

function toolError(
  input: { readonly turn: number; readonly toolCall: ToolCall },
  threadId: string,
  error: string,
): EventInputOf<AgentEvent> {
  return {
    type: 'agent.tool.result',
    payload: {
      turn: input.turn,
      toolCallId: input.toolCall.id,
      name: input.toolCall.name,
      result: null,
      error,
    },
    threadId,
  }
}

export const callLlmEffect = agentModule.effect({
  type: 'agent.callLLM',
  placement: 'local',
  input: CallLlmInput,
  execute: (input, ctx) =>
    runCallLlm({
      turn: input.turn,
      messageTurn: input.messageTurn ?? input.turn,
      definitionName: input.definitionName,
      definitionVersion: input.definitionVersion,
      messages: [...(input.messages ?? [])],
      input: input.input ?? null,
      structuredOutput: input.structuredOutput ?? null,
      alreadyCompacted: input.alreadyCompacted ?? false,
      lastInputTokens: input.lastInputTokens,
      consumedSteerMessageIds: [...(input.consumedSteerMessageIds ?? [])],
      awaitingReply: [...(input.awaitingReply ?? [])],
      cutOff: input.cutOff,
      run: {
        runId: ctx.runId,
        threadId: ctx.threadId,
        attributes: ctx.attributes,
        secrets: ctx.secrets,
      },
      threadId: ctx.threadId,
      ids: ctx.ids,
      signal: ctx.signal,
      emit: (event) => ctx.emit(event),
    }),
})

function runCallLlm(args: {
  turn: number
  messageTurn: number
  definitionName?: string
  definitionVersion: string
  messages: Message[]
  input: JsonValue
  structuredOutput: JsonValue | null
  alreadyCompacted: boolean
  lastInputTokens: number | undefined
  consumedSteerMessageIds: string[]
  awaitingReply: string[]
  cutOff: CutOffReplies | undefined
  run: AgentRunContext
  threadId: string
  ids: LoomsIds
  signal: AbortSignal
  emit: (event: EventInputOf<AgentEvent>) => Promise<void>
}): Effect.Effect<
  ReadonlyArray<EventInputOf<AgentEvent>>,
  AgentExecutionError | LlmError | DefinitionResolveError,
  LlmTag | LlmRetryTag | AgentDefinitionsTag
> {
  return Effect.gen(function* () {
    const {
      turn,
      threadId,
      emit,
      definitionName,
      definitionVersion,
      messages,
      input,
      structuredOutput,
      consumedSteerMessageIds,
      signal,
    } = args

    const agents = yield* AgentDefinitionsTag
    const llm = yield* LlmTag
    const retry = yield* LlmRetryTag

    const definition = definitionName
      ? yield* agents.resolve(definitionName, definitionVersion)
      : undefined

    if (!definition) {
      return [
        {
          type: 'runtime.thread.failed',
          payload: { threadId, error: `Unknown agent definition for ${threadId}` },
          threadId,
        },
      ]
    }

    // A conversation has no natural end, so its limits (`maxTurns`, and the turn `stopWhen`
    // sees) count the turns spent answering one message. Any other agent runs one task and
    // counts every turn against it.
    const countedTurn = definition.conversational ? args.messageTurn : turn
    const replyTo = args.awaitingReply.at(-1)

    /** When a conversation that hears nothing more after a reply given at `now` closes. */
    const closingAfter = (now: number): number | undefined =>
      definition.conversational &&
      definition.idleTimeoutMs !== undefined &&
      definition.idleTimeoutMs > 0
        ? now + definition.idleTimeoutMs
        : undefined

    const startedAt = yield* Clock.currentTimeMillis

    /** The reply that ends this exchange without an answer. */
    const unanswered = (error: string, at: number): EventInputOf<AgentEvent> => ({
      type: 'agent.reply',
      payload: {
        turn,
        status: 'failed',
        text: '',
        answered: args.awaitingReply,
        replyTo,
        error,
        closesAt: closingAfter(at),
      },
      threadId,
    })

    /**
     * A conversation outlives a reply it could not give: it says so and waits for the next
     * message. Any other agent fails, since its one task cannot be done.
     */
    const cannotAnswer = (error: string, at = startedAt): EventInputOf<AgentEvent>[] =>
      definition.conversational
        ? [unanswered(error, at), { type: 'agent.turn.settled', payload: { turn }, threadId }]
        : [
            unanswered(error, at),
            { type: 'runtime.thread.failed', payload: { threadId, error }, threadId },
          ]

    const maxTurns = definition.maxTurns ?? 20

    if (countedTurn > maxTurns) {
      // The turn is spent even though no model was asked, so the next message starts a new one.
      return [
        { type: 'agent.turn.started', payload: { turn, messageCount: messages.length }, threadId },
        ...cannotAnswer(turnLimitReached(maxTurns, definition.conversational === true)),
      ]
    }

    const tools = yield* agentTools(definition, { ...args.run, turn, input, ids: args.ids })
    const base = yield* instructionsFor(definition, { ...args.run, turn, input })

    const instructions = definition.output
      ? `${base}\n\n${buildStructuredOutputInstructions(STRUCTURED_OUTPUT_TOOL_NAME)}`
      : base

    const turnCtx = {
      threadId,
      turn,
      messages,
      input,
      tools,
      instructions,
      signal,
    }

    const events: EventInputOf<AgentEvent>[] = [
      {
        type: 'agent.turn.started',
        payload: { turn, messageCount: messages.length },
        threadId,
      },
    ]

    const executeTurn = (
      kept: readonly Message[],
    ): Effect.Effect<AgentTurnResult, AgentExecutionError | LlmError> => {
      // The note is for this call alone. Left in the conversation, it would stand as the latest
      // user message, which compaction keeps in place of what the person asked.
      const turnMessages = args.cutOff === undefined ? kept : [...kept, cutOffNote(args.cutOff)]

      if (definition.runTurn) {
        return Effect.tryPromise({
          try: () =>
            Promise.resolve(
              definition.runTurn!({
                ...turnCtx,
                messages: [...turnMessages],
                instructions,
              }),
            ),
          catch: (cause) => new AgentExecutionError('run agent turn', cause),
        })
      }

      return retryingCall(
        () =>
          llm.complete({
            model: definition.model,
            provider: definition.provider,
            settings: definition.settings,
            agent: { name: definition.name, version: definition.version },
            turn,
            input,
            instructions,
            messages: [{ role: 'system', content: instructions }, ...turnMessages],
            tools,
            toolSpecs: toolSpecs(tools),
            run: args.run,
            signal,
            onTextDelta: (delta) =>
              emit({
                type: 'agent.turn.text_delta',
                payload: { turn, delta },
                threadId,
                ephemeral: true,
              }),
            onThinkingDelta: (delta) =>
              delta === ''
                ? undefined
                : emit({
                    type: 'agent.turn.thinking_delta',
                    payload: { turn, delta },
                    threadId,
                    ephemeral: true,
                  }),
          }),
        retry,
        signal,
        (attempt, error, delayMs) =>
          emit({
            type: 'agent.turn.retrying',
            payload: { turn, attempt, error: error.message, delayMs },
            threadId,
            ephemeral: true,
          }),
      )
    }

    let currentMessages = turnCtx.messages

    const services = yield* Effect.context()

    const askSummary = (dropped: readonly Message[], again: boolean) =>
      retryingCall(
        () =>
          llm.complete({
            model: definition.model,
            provider: definition.provider,
            agent: { name: definition.name, version: definition.version },
            turn,
            input,
            instructions: COMPACTION_SUMMARY_INSTRUCTIONS,
            messages: [
              { role: 'system', content: COMPACTION_SUMMARY_INSTRUCTIONS },
              { role: 'user', content: compactionRequest(dropped, again) },
            ],
            tools: [],
            toolSpecs: [],
            run: args.run,
            signal,
          }),
        retry,
        signal,
        () => Promise.resolve(),
      ).pipe(Effect.map((result) => readCompactionSummary(result.message.content)))

    /**
     * The agent's own model, asked with no tools to summarize what compaction leaves out. A model
     * may carry the conversation on instead, and that must not stand in for what was said.
     */
    const summarize = (dropped: readonly Message[]): Promise<string> =>
      Effect.runPromiseWith(services)(
        Effect.gen(function* () {
          const summary = (yield* askSummary(dropped, false)) ?? (yield* askSummary(dropped, true))

          if (summary === undefined) {
            return yield* new AgentExecutionError(
              'context compaction',
              'the model answered without a summary',
            )
          }

          return summary
        }),
      )

    /**
     * Replaces the conversation with what the compactor keeps, recorded so later turns build on
     * it. False when the compactor keeps as much as there was, and nothing is recorded.
     */
    const compact = (reason: 'overflow' | 'threshold') =>
      Effect.gen(function* () {
        const compactor = definition.compact ?? defaultAgentCompactor
        const originalCount = currentMessages.length

        const compacted = yield* Effect.tryPromise({
          try: () =>
            Promise.resolve(
              compactor({ threadId, turn, messages: currentMessages, reason, summarize }),
            ),
          catch: (cause) => new AgentExecutionError('context compaction', cause),
        })

        if (compacted.messages.length >= originalCount) {
          return false
        }

        events.push({
          type: 'agent.context.compacted',
          payload: {
            turn,
            originalCount,
            compactedCount: compacted.messages.length,
            summary: compacted.summary,
            reason,
            messages: [...compacted.messages],
          },
          threadId,
        })

        currentMessages = [...compacted.messages]

        return true
      })

    // Compacting before the model refuses an overflow keeps room for the summarizing call.
    const reachedCompactAt =
      definition.compactAt !== undefined &&
      args.lastInputTokens !== undefined &&
      args.lastInputTokens >= definition.compactAt.inputTokens

    const compactedFirst =
      !args.alreadyCompacted && reachedCompactAt ? yield* compact('threshold') : false

    const attempted = yield* executeTurn(currentMessages).pipe(
      Effect.matchEffect({
        onFailure: (err) =>
          isContextOverflowError(err) && !args.alreadyCompacted && !compactedFirst
            ? compact('overflow').pipe(
                Effect.flatMap((shrunk) =>
                  shrunk ? executeTurn(currentMessages) : Effect.fail(err),
                ),
              )
            : Effect.fail(err),
        onSuccess: (res) => Effect.succeed(res),
      }),
      Effect.map((res) => ({ ok: true as const, res })),
      // A model that cannot be reached ends the exchange. An aborted call is the turn being
      // abandoned: it fails as before, and nothing it returns is kept.
      Effect.catchTag('LlmError', (error) =>
        signal.aborted ? Effect.fail(error) : Effect.succeed({ ok: false as const, error }),
      ),
    )

    if (!attempted.ok) {
      return [...events, ...cannotAnswer(`Model call failed: ${attempted.error.message}`)]
    }

    const result = attempted.res

    const toolCalls = result.toolCalls ?? result.message.toolCalls ?? []

    // Steers the model read while the call ran need no turn of their own.
    const settled =
      result.deliveredMessageIds === undefined || result.deliveredMessageIds.length === 0
        ? { turn }
        : { turn, deliveredMessageIds: result.deliveredMessageIds }

    const shouldStop = definition.stopWhen?.({
      turn: countedTurn,
      maxTurns: definition.maxTurns ?? 20,
      messages: currentMessages,
      toolCalls,
      result,
    })

    events.push({
      type: 'agent.message',
      payload: {
        turn,
        message: result.message,
        usage: result.usage,
      },
      threadId,
    })

    if (result.usage) {
      events.push({
        type: 'agent.turn.usage',
        payload: { turn, ...result.usage },
        threadId,
      })
    }

    // Half a reply is not an answer. `stopWhen` still ends the exchange where it says to.
    if (result.finishReason === 'length' && toolCalls.length === 0 && shouldStop !== true) {
      const count = (args.cutOff?.count ?? 0) + 1
      const continues = count < MAX_CUT_OFF_REPLIES

      events.push({ type: 'agent.turn.cut_off', payload: { turn, count, continues }, threadId })

      if (continues) {
        return [...events, { type: 'agent.turn.settled', payload: settled, threadId }]
      }

      const failedAt = yield* Clock.currentTimeMillis

      return [...events, ...cannotAnswer(outputLimitReached(count), failedAt)]
    }

    if (!shouldStop) {
      for (const toolCall of toolCalls) {
        events.push({
          type: 'agent.tool_call.requested',
          payload: { turn, toolCall },
          threadId,
        })
      }
    }

    const endsExchange = shouldStop === true || toolCalls.length === 0
    const completeThread = !definition.conversational && endsExchange

    // An answer that went on from cut-off replies starts with the text they gave.
    const text = `${args.cutOff?.text ?? ''}${result.message.content}`

    if (endsExchange) {
      const answer = structuredOutput ?? result.output
      const repliedAt = yield* Clock.currentTimeMillis

      events.push({
        type: 'agent.reply',
        payload: {
          turn,
          status: 'answered',
          text,
          answered: args.awaitingReply,
          replyTo,
          output: answer,
          closesAt: closingAfter(repliedAt),
        },
        threadId,
      })
    }

    if (completeThread) {
      // Text output is the reply's text, whatever else the adapter returned beside it.

      const output =
        structuredOutput ?? (definition.outputText ? text : (result.output ?? { text }))

      events.push({
        type: 'runtime.thread.completed',
        payload: {
          threadId,
          output:
            consumedSteerMessageIds.length === 0 ? output : { output, consumedSteerMessageIds },
        },
        threadId,
      })
    }

    events.push({
      type: 'agent.turn.settled',
      payload: settled,
      threadId,
    })

    return events
  })
}

export const executeToolEffect = agentModule.effect({
  type: 'agent.executeTool',
  placement: 'local',
  input: ExecuteToolInput,
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const threadId = ctx.threadId
      const agents = yield* AgentDefinitionsTag

      const run: AgentRunContext = {
        runId: ctx.runId,
        threadId,
        attributes: ctx.attributes,
        secrets: ctx.secrets,
      }

      const definition = input.definitionName
        ? yield* agents.resolve(input.definitionName, input.definitionVersion)
        : undefined

      if (!definition) {
        return [
          {
            type: 'agent.tool.result',
            payload: {
              turn: input.turn,
              toolCallId: input.toolCall.id,
              name: input.toolCall.name,
              result: null,
              error: 'Unknown agent definition',
            },
            threadId,
          },
        ]
      }

      const resolved = yield* agentTools(definition, {
        ...run,
        turn: input.turn,
        input: input.input ?? null,
        ids: ctx.ids,
      }).pipe(
        Effect.match({
          onFailure: (error) => ({ ok: false as const, error: error.message }),
          onSuccess: (tools) => ({ ok: true as const, tools }),
        }),
      )

      if (!resolved.ok) {
        return [toolError(input, threadId, `Could not resolve tools: ${resolved.error}`)]
      }

      const tool = findTool(resolved.tools, input.toolCall.name)

      if (!tool) {
        return [toolError(input, threadId, `Unknown tool: ${input.toolCall.name}`)]
      }

      switch (tool.kind) {
        case 'function': {
          const validated = yield* validateInputEffect(tool.input, input.toolCall.arguments).pipe(
            Effect.match({
              onFailure: (error) => ({ ok: false as const, error: error.message }),
              onSuccess: (value) => ({ ok: true as const, value }),
            }),
          )

          if (!validated.ok) {
            const isSubmit = tool.name === STRUCTURED_OUTPUT_TOOL_NAME

            return [
              {
                type: 'agent.tool.result',
                payload: {
                  turn: input.turn,
                  toolCallId: input.toolCall.id,
                  name: input.toolCall.name,
                  result: null,
                  error: isSubmit
                    ? `Output validation failed: ${validated.error}. Fix the fields and call ${STRUCTURED_OUTPUT_TOOL_NAME} again.`
                    : validated.error,
                },
                threadId,
              },
            ]
          }

          const toolCallId = input.toolCall.id

          const result = yield* Effect.tryPromise({
            try: () =>
              Promise.resolve(
                tool.handler(validated.value, {
                  ...run,
                  turn: input.turn,
                  signal: ctx.signal,
                  toolCallId,
                  effectId: ctx.effectId,
                  ids: ctx.ids,
                  progress: (update) =>
                    ctx.emit({
                      type: 'agent.tool.progress',
                      payload: {
                        turn: input.turn,
                        toolCallId,
                        name: input.toolCall.name,
                        message: update.message,
                        data: update.data,
                      },
                      threadId,
                      ephemeral: true,
                    }),
                }),
              ),
            catch: (cause) => new AgentExecutionError(`run tool ${tool.name}`, cause),
          }).pipe(
            Effect.match({
              onFailure: (error) => ({ ok: false as const, error: error.message }),
              onSuccess: (value) => ({ ok: true as const, value }),
            }),
          )

          return [
            {
              type: 'agent.tool.result',
              payload: {
                turn: input.turn,
                toolCallId: input.toolCall.id,
                name: input.toolCall.name,
                result: result.ok ? result.value : null,
                error: result.ok ? null : result.error,
              },
              threadId,
            },
          ]
        }

        case 'thread': {
          const depth = Math.max(input.depth ?? 0, depthFromAttributes(ctx.attributes))

          if (depth >= TEAM_MEMBER_MAX_DEPTH) {
            return [
              toolError(
                input,
                threadId,
                `Subagent depth limit reached (max depth: ${TEAM_MEMBER_MAX_DEPTH})`,
              ),
            ]
          }

          const validated = tool.input
            ? yield* validateInputEffect(tool.input, input.toolCall.arguments).pipe(
                Effect.match({
                  onFailure: (error) => ({ ok: false as const, error: error.message }),
                  onSuccess: (value) => ({ ok: true as const, value }),
                }),
              )
            : { ok: true as const, value: input.toolCall.arguments }

          if (!validated.ok) {
            return [
              {
                type: 'agent.tool.result',
                payload: {
                  turn: input.turn,
                  toolCallId: input.toolCall.id,
                  name: input.toolCall.name,
                  result: null,
                  error: validated.error,
                },
                threadId,
              },
            ]
          }

          const childInput = tool.mapInput ? tool.mapInput(validated.value) : validated.value
          const childThreadId = ctx.ids.create('thread')

          const asRun = tool.execution === 'run'

          return [
            {
              type: 'agent.spawn.requested',
              payload: {
                childThreadId,
                kind: tool.childKind,
                definitionName: tool.childName,
                definitionVersion: tool.childVersion,
                input: childInput,
                toolCallId: input.toolCall.id,
                depth: depth + 1,
                execution: tool.execution,
                childRunId: asRun
                  ? childRunIdFor(ctx.ids, ctx.runId, input.toolCall.id)
                  : undefined,
              },
              threadId,
            },
          ]
        }

        case 'effects': {
          const validated = tool.input
            ? yield* validateInputEffect(tool.input, input.toolCall.arguments).pipe(
                Effect.match({
                  onFailure: (error) => ({ ok: false as const, error: error.message }),
                  onSuccess: (value) => ({ ok: true as const, value }),
                }),
              )
            : { ok: true as const, value: input.toolCall.arguments }

          if (!validated.ok) {
            return [
              {
                type: 'agent.tool.result',
                payload: {
                  turn: input.turn,
                  toolCallId: input.toolCall.id,
                  name: input.toolCall.name,
                  result: null,
                  error: validated.error,
                },
                threadId,
              },
            ]
          }

          const effectsCtx: EffectsToolContext = {
            ...run,
            turn: input.turn,
            toolCallId: input.toolCall.id,
            ids: ctx.ids,
          }

          const effects = tool.effects(validated.value, effectsCtx)
          const waitOn = Predicate.isFunction(tool.waitOn) ? tool.waitOn(effectsCtx) : tool.waitOn

          return [
            {
              type: 'agent.effects.requested',
              payload: {
                toolCallId: input.toolCall.id,
                effects,
                waitOn: waitOn ? { type: waitOn.type, match: waitOn.match } : undefined,
              },
              threadId,
            },
          ]
        }

        default: {
          const exhaustiveCheck: never = tool
          return exhaustiveCheck
        }
      }
    }),
})

export function readToolCall(value: JsonValue): ToolCall | null {
  if (!Predicate.isObject(value)) {
    return null
  }

  if (!Predicate.isString(value.id) || !Predicate.isString(value.name)) {
    return null
  }

  return { id: value.id, name: value.name, arguments: value.arguments ?? null }
}
