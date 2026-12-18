import { createFileRoute, Link } from '@tanstack/react-router'

import modelAgent from '../../../../examples/model-agent.ts?raw'
import { CodeBlock } from '../components/code-block'
import { pageHead } from '../page-head'

export const Route = createFileRoute('/docs/agents')({
  head: () => pageHead('/docs/agents'),
  component: Page,
})

function Page() {
  return (
    <>
      <h1>Agents and model providers</h1>

      <p>
        An agent is a built-in thread kind. It can call function tools or spawn workflow, agent,
        evaluator, and custom-thread children. Looms runs agent turns; model providers return
        messages and tool requests.
      </p>
      <h2 id="connect-a-model">
        Connect a model
        <a className="heading-anchor" href="#connect-a-model" aria-label="Link to this section">
          #
        </a>
      </h2>
      <CodeBlock lang="bash">{`npm install @swirls/looms @openrouter/ai-sdk-provider zod
export OPENROUTER_API_KEY=your-key
export LOOMS_MODEL=your-provider-model-id`}</CodeBlock>
      <p>
        Save the following as <code>agent.ts</code> and run <code>bun agent.ts</code>. Choose a
        model ID supported by your provider. This example uses memory, so exiting discards its
        history; use the quickstart storage configuration to persist it. Keep provider secrets on
        the server.
      </p>
      <CodeBlock lang="ts" code={modelAgent} />
      <h2 id="streaming-and-conversation-history">
        Streaming and conversation history
        <a
          className="heading-anchor"
          href="#streaming-and-conversation-history"
          aria-label="Link to this section"
        >
          #
        </a>
      </h2>
      <p>
        <code>vercelLlm</code> enables streaming by default when the turn supplies a text-delta
        callback. Subscribe through <code>@swirls/looms/client</code> or React projections while
        work executes. An awaited start result arrives after its wake cycle; use a streaming start
        or subscribe to a known run ID if you need events before it returns.
      </p>
      <p>
        Set <code>conversational: true</code> for an agent that should accept later user messages.
        Use <code>userMessage({'{ id, content }'})</code> with signal. A message sent again under
        the same <code>id</code> is appended once. Every exchange ends with a durable{' '}
        <code>agent.reply</code> event: its <code>status</code> is <code>answered</code>,{' '}
        <code>stopped</code>, or <code>failed</code>, and its <code>answered</code> list names the
        message ids it covers, so a caller can wait for the reply to its own message. A long
        conversation is summarized by the agent's model once a call's input reaches{' '}
        <code>compactAt</code>, and when the model reports an overflow.
      </p>
      <p>
        A conversation stays open until it is cancelled, unless the agent sets{' '}
        <code>idleTimeoutMs</code>: then each reply carries <code>closesAt</code>, and the run
        completes with <code>{"{ closed: 'idle' }"}</code> if no message arrives by then. A signal
        to the completed run fails with <code>RunTerminalError</code>. To carry on, start a new run
        whose input has the earlier conversation in <code>history</code>, for example the old run's{' '}
        <code>conversation</code> projection: the agent starts on those messages, then the new one.
      </p>
      <CodeBlock lang="ts">{`import { userMessage } from '@swirls/looms/agent'

await looms.signal(runId, [userMessage({ id: 'msg-1042', content: 'Where is my order?' })])
// ... later: the agent.reply whose answered list holds 'msg-1042'`}</CodeBlock>
      <p>
        To render a conversation, use <code>useAgentConversation(store, {'{ threadId? }'})</code>{' '}
        from <code>@swirls/looms/agent/react</code> with a store from <code>useRunStore</code>. It
        folds ephemeral events too: text as it streams, tool progress, and retries. It returns the
        person's messages, the agent's turns with their tool calls, the end of each exchange, and
        token totals. <code>agentConversationFold</code> is the same fold for any store, and{' '}
        <code>foldAgentConversation(events)</code> folds a list of events on a server.
      </p>
      <p>
        Signal <code>stopAgentTurn()</code> to end the turn in progress without ending the run. The
        agent aborts its in-flight model call or tool, cancels child threads its tool calls started
        along with anything they started, answers open tool calls with a stopped result, and waits
        for the next message. The same signal sent to an inbox cancels its active turn and keeps the
        inbox open. Use <code>looms.cancel</code> to end the run instead.
      </p>
      <p>
        <code>steer({'{ content }'})</code> interrupts by default: it ends the turn the same way,
        then starts a new turn with the steering message. The <code>turnActivity</code> projection
        reports whether the root agent or inbox has a turn in progress, so a UI knows when to show a
        Stop button.
      </p>
      <p>
        With <code>interrupt: false</code> the message waits for the agent's next model call: at
        once if the agent is idle, after its open tool calls if it is working. Give it a{' '}
        <code>messageId</code> to take it back while it waits: <code>withdrawSteer</code> removes it
        and records <code>agent.steer.withdrawn</code>, or records{' '}
        <code>agent.steer.withdraw_refused</code> once a model call was asked to read it.{' '}
        <code>agent.steer.sent</code> says when that happens, so a UI can show a message as waiting
        until then and offer to edit it (withdraw, then steer again). An adapter that passes
        messages into a model call already running, such as an agent CLI, names the ones it
        delivered in <code>deliveredMessageIds</code>, and the agent takes no further turn for them.
      </p>
      <CodeBlock lang="ts">{`import { steer, withdrawSteer } from '@swirls/looms/agent'

await looms.signal(runId, [
  steer({ content: 'use the other branch', interrupt: false, messageId }, { threadId }),
])
await looms.signal(runId, [withdrawSteer({ messageId }, { threadId })])`}</CodeBlock>
      <CodeBlock lang="ts">{`import { stopAgentTurn } from '@swirls/looms/agent'

await looms.signal(runId, [stopAgentTurn()])`}</CodeBlock>
      <p>
        Without a thread id the signal goes to the run's root thread and stops the turn there,
        including any child threads working for it. Pass{' '}
        <code>stopAgentTurn({'{ threadId }'})</code> to stop one child agent and leave the rest of
        the run alone.
      </p>
      <h2 id="instructions-and-model-settings">
        Instructions and model settings
        <a
          className="heading-anchor"
          href="#instructions-and-model-settings"
          aria-label="Link to this section"
        >
          #
        </a>
      </h2>
      <p>
        <code>instructions</code> is a string, or a function of the run's input, attributes, and
        turn that builds the system prompt before every turn. It must give the same text for the
        same run and turn, because a turn delivered again is built again. <code>settings</code>{' '}
        passes <code>temperature</code> and <code>maxTokens</code> to the model adapter.
      </p>
      <CodeBlock lang="ts">{`const support = defineAgent<'support', { text: string; tier: string }>({
  name: 'support',
  instructions: ({ input, attributes }) =>
    \`Answer a \${input.tier} customer of \${attributes.tenant}.\`,
  settings: { temperature: 0.2, maxTokens: 1024 },
})`}</CodeBlock>
      <h2 id="inboxes">
        Inboxes
        <a className="heading-anchor" href="#inboxes" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        Use <code>defineInbox</code> when messages need a durable queue in front of an agent. An
        inbox admits one turn at a time, deduplicates message IDs, keeps queued messages across
        restarts, and parks after its idle timeout. Each message runs in a fresh agent thread with
        no memory of earlier turns; use a conversational agent when the thread should remember them.
        Submit messages with <code>submitAgentMessage</code>.
      </p>
      <p>
        Delivery can be <code>followUp</code>, <code>steer</code>, or <code>nextTurn</code>. A
        follow-up starts its own turn in FIFO order. A steer targets the active turn and falls back
        to a follow-up if it arrives too late. A next-turn message becomes context without starting
        a turn.
      </p>
      <CodeBlock lang="ts">{`const inbox = defineInbox({
  name: 'support-inbox',
  agent: supportAgent,
  idleTimeoutMs: 30 * 60_000,
})

const { runId } = await looms.start(inbox, {})
await looms.signal(runId, [
  submitAgentMessage(
    { messageId: 'message-1042', text: 'Where is my order?', delivery: 'followUp' },
  ),
])`}</CodeBlock>
      <p>
        Register the inbox and its pinned agent definition in the agent module. Use stable message
        IDs when retrying ingress. Cancelling the active turn leaves queued messages in the mailbox.
      </p>
      <h2 id="tools-and-child-threads">
        Tools and child threads
        <a
          className="heading-anchor"
          href="#tools-and-child-threads"
          aria-label="Link to this section"
        >
          #
        </a>
      </h2>
      <p>
        A function tool returns JSON. Its context carries <code>toolCallId</code> and{' '}
        <code>effectId</code>, both stable when a lost call runs again, so a handler can key an
        idempotent write on them, and <code>progress({'{ message, data }'})</code>, which reports
        progress live as an ephemeral <code>agent.tool.progress</code> event.
      </p>
      <p>
        Use <code>asAgentTool</code>, <code>asWorkflowTool</code>, <code>asEvaluatorTool</code>, or{' '}
        <code>asThreadTool</code> to delegate to a child. Register that child's definition in its
        owning module. Child execution appears in the same run log. Pass{' '}
        <code>execution: 'run'</code>, or use <code>asRunTool</code>, to launch the child as a run
        of its own instead: its id is derived from the agent's run and the tool call, so a call
        delivered again finds the run it started, and the child records the agent's run as{' '}
        <code>launchedBy</code>. The subagent depth limit holds across runs.
      </p>
      <p>
        An effects tool's <code>effects(input, ctx)</code> and <code>waitOn(ctx)</code> see the
        call's <code>toolCallId</code>, so a tool can wait for the one event that answers this call.
      </p>
      <p>
        Validate tool inputs and check permissions in your application. A model's request to perform
        an operation is not authorization. Keep approval checks in deterministic workflow code.
      </p>
      <h2 id="limits-failures-and-cancellation">
        Limits, failures, and cancellation
        <a
          className="heading-anchor"
          href="#limits-failures-and-cancellation"
          aria-label="Link to this section"
        >
          #
        </a>
      </h2>
      <p>
        Set <code>maxTurns</code> and, when needed, <code>stopWhen</code> using{' '}
        <code>stepCountIs</code> or a custom predicate. Turn limits are not token or spending
        limits. Enforce provider quotas and application budgets separately; current adapter usage
        should not be treated as a billing ledger.
      </p>
      <p>
        <code>maxTurns</code> defaults to 20 and counts model turns. An agent that runs one task
        counts every turn of its thread. A conversational agent counts from its latest user message
        or steer, so the limit bounds the turns spent on one reply and a long conversation does not
        run out. Reaching the limit fails a one-task agent's thread with an error that says it
        stopped after that many turns without finishing and names the limit (
        <code>The agent stopped after 20 turns without finishing: its limit is maxTurns: 20</code>);
        a conversational agent instead ends the exchange with a <code>failed</code> reply that says
        the same for the message and waits for the next one. The <code>turn</code> that{' '}
        <code>stopWhen</code> receives counts the same way, so <code>stepCountIs(8)</code> on a
        conversational agent allows eight steps per message.
      </p>
      <p>
        A model call that fails for a transient reason is made again within the turn, by{' '}
        <code>agent({'{ llmRetry }'})</code> (three calls by default, backing off from one second),
        and each retry is announced with an ephemeral <code>agent.turn.retrying</code> event. An
        adapter throws <code>LlmCallError</code> with <code>retryable: false</code> for a request
        the provider will always refuse, or with <code>retryAfterMs</code> when the provider said
        how long to wait. A call that still fails ends the exchange the way the turn limit does.
      </p>
      <p>
        A reply that reaches the model's output limit before it calls a tool is not taken for the
        answer. The agent keeps its text, records <code>agent.turn.cut_off</code>, and takes another
        turn in which the model is told it was cut off and to do less in one reply. Three in a row
        end the exchange the way the turn limit does. <code>vercelLlm</code> reports why a reply
        ended; a custom adapter returns <code>finishReason: 'length'</code> for one that was cut
        off.
      </p>
      <p>
        Use <code>looms.cancel(runId, threadId?)</code> to request cancellation. External operations
        already accepted by another system cannot be undone by cancellation. Tool handlers receive
        an abort signal where available; forward it to cancellable I/O. Inspect failure events and
        test your recovery policy.
      </p>
      <h2 id="structured-output-and-custom-models">
        Structured output and custom models
        <a
          className="heading-anchor"
          href="#structured-output-and-custom-models"
          aria-label="Link to this section"
        >
          #
        </a>
      </h2>
      <p>
        Input schemas validate inputs; they do not automatically guarantee model output shape.
        Validate structured output in a tool or custom turn and return a JSON-compatible result.
        Implement <code>LlmAdapter</code> for another model API or use <code>runTurn</code> for a
        fully controlled turn. Without either, the built-in agent uses a deterministic stub; it does
        not contact an LLM.
      </p>
      <p>
        Continue with <Link to="/docs/approvals">human approvals</Link> and{' '}
        <Link to="/docs/reliability">interrupted model calls</Link>.
      </p>
    </>
  )
}
