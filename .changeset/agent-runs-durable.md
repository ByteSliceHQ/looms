---
'@swirls/looms': minor
---

Agents that a host can run as durable, streamed conversations, with tools that start runs of their own.

- **Replies.** `userMessage` takes an `id`. A message sent again under the same id is appended once. Every exchange now ends with a durable `agent.reply` event (`status` `answered`, `stopped` or `failed`, `text`, `answered`: the message ids it covers, `replyTo`: the latest of them, and the structured `output` when there is one), so a caller can wait for the answer to its own message. The new `agentReplies` projection keeps the root agent's latest reply and each reply by the message it answered. A run started on `{ text, messageId }` awaits the reply to that message too.
- **Instructions and settings.** `instructions` can be a function of the run's input, attributes and turn, built before every turn. New `settings` (`temperature`, `maxTokens`) and `provider` reach the adapter as `LlmCompleteArgs.settings` and `LlmCompleteArgs.provider`.
- **Text output.** `outputText: true` completes an agent with its reply's text as the output instead of `{ text }`.
- **Model retries.** A model call that fails for a transient reason is made again within the turn, as `agent({ llmRetry })` allows (`DEFAULT_LLM_RETRY`: three calls, backing off from one second). Each retry emits an ephemeral `agent.turn.retrying`. Adapters throw the new `LlmCallError` with `retryable: false` for a request the provider always refuses, or `retryAfterMs`.
- **Conversations outlive a failed reply.** A conversational agent whose model cannot be reached, or that reaches `maxTurns` on one message, ends the exchange with a `failed` reply and waits for the next message instead of failing its thread. A one-task agent still fails, now with `Model call failed: …` for a model error.
- **Tool context.** A function tool's context has `toolCallId`, `effectId` and `ids`, and `progress({ message, data })` emits an ephemeral `agent.tool.progress`. An effects tool's `effects(input, ctx)` and `waitOn(ctx)` see the call.
- **Run tools.** `asRunTool`, and `execution: 'run'` on `asThreadTool`, `asAgentTool` and `asWorkflowTool`, launch the child as a run of its own under an id derived from the agent's run and the tool call (`childRunIdFor`), answered by `runtime.child.settled`. The depth limit carries across runs in the `agentDepth` run attribute (a host that declares its attributes declares this one). A turn that is stopped cancels those runs.
- **Usage.** `TokenUsage`, `agent.message.usage` and `agent.turn.usage` carry optional `cacheRead`, `cacheWrite`, `reasoning` and `model`. The `tokenUsage` projection sums the token parts (`TokenTotalsSchema`).
- **Rendering.** `agentConversationFold` (and `foldAgentConversation` for a list of events) folds one agent thread into what a page shows: messages, streamed text, tool calls with progress, result and child run, replies, usage. `useAgentConversation` is at the new `@swirls/looms/agent/react`.
- **Workflows.** `ctx.spawn(child, input, { execution: 'run' })` runs one child as a run of its own, whatever the workflow's `childExecution`.
- **Durable Object host.** `durableObjectScheduleHost` also answers a run's `status` and a registered `projection`, for a Worker that reads runs it does not hold.
- **A refused launch fails its effect.** A `launch` the child run refuses (an unknown definition, an undeclared attribute) is now a `runtime.effect.failed` for the thread that asked instead of an error that ended its wake. An agent answers the tool call that launched it with the reason.
- **Compaction.** `compactAt: { inputTokens }` compacts before a turn once the previous call's input reached it, instead of waiting for the model to refuse an overflow. `defaultAgentCompactor` now keeps the request being answered as well as the task and the six most recent messages, and replaces the rest with a summary the agent's own model writes (a note when it cannot), through the new `summarize` on `AgentCompactionContext`. A compaction that would keep as much as there was is not recorded.
- **Conversations that close.** `idleTimeoutMs` on a conversational agent completes the run (output `{ closed: 'idle' }`) when that long passes after a reply with no new message; each reply carries `closesAt`. An input's `history` (messages) is where the agent starts, before the input's own message, so a host can carry a closed conversation into a new run; the `conversation` projection includes it.
- **Launch attributes.** `launch({ attributes })` lays attributes over those the child run inherits.

**Breaking:**

- The `conversation` projection follows the run's root agent only and starts with its first message, from the thread's input.
- `ToolContext` has the new required `toolCallId`, `effectId`, `ids` and `progress`, so code that builds one by hand must supply them.
- `EffectsTool.effects` receives a second argument.
- The `tokenUsage` projection's shape is `TokenTotalsSchema`.
- `defaultAgentCompactor` returns a promise, and `AgentCompactionContext` has the required `summarize`.
