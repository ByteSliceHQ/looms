import { createFileRoute, Link } from '@tanstack/react-router'

import approvalExample from '../../../../examples/approval.ts?raw'
import customThread from '../../../../examples/custom-thread.ts?raw'
import evaluatorExample from '../../../../examples/evaluator.ts?raw'
import inbox from '../../../../examples/inbox.ts?raw'
import workflowExample from '../../../../examples/workflow.ts?raw'
import { CodeBlock } from '../components/code-block'
import { pageHead } from '../page-head'

export const Route = createFileRoute('/docs/examples')({
  head: () => pageHead('/docs/examples'),
  component: Examples,
})

function Examples() {
  return (
    <>
      <h1>Runnable examples</h1>
      <p>
        These complete files are imported directly from the examples package, where they are
        typechecked. Copy a file into your project and run it with Bun. Each example here uses
        memory and deterministic behavior, so it needs no provider key. For persistence across
        processes, start with the quickstart.
      </p>
      <CodeBlock lang="bash">{`npm install @swirls/looms zod
# Save one of the files below, then:
bun approval.ts`}</CodeBlock>
      <h2 id="inbox">
        Durable inbox
        <a className="heading-anchor" href="#inbox" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        An inbox queues messages in order in front of a pinned agent. Each message has a stable ID,
        so retrying delivery does not create another turn.
      </p>
      <CodeBlock lang="ts" code={inbox} />
      <h2 id="approval">
        Approve or reject
        <a className="heading-anchor" href="#approval" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        The workflow checks the gate result before marking the change shipped. Change the decision
        to reject and expect shipped: false. A gate alone does not enforce that branch.
      </p>
      <CodeBlock lang="ts" code={approvalExample} />
      <h2 id="evaluator">
        Score, then branch
        <a className="heading-anchor" href="#evaluator" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        Save as evaluator.ts. <code>defineEvaluator</code> asks boolean, choice, and score
        questions, then a workflow branches on <code>route</code> and <code>reason</code>. The stub
        needs no key. Hosted TypeSafe Jev, or a later model with the same question API, replaces the
        stub through <code>vercelEvaluator</code>.
      </p>
      <CodeBlock lang="ts" code={evaluatorExample} />
      <h2 id="workflow">
        Workflow with a child agent
        <a className="heading-anchor" href="#workflow" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        Save as workflow.ts. A node doubles the input, another spawns an agent, and a final node
        combines the results. Both root and child definitions are registered.
      </p>
      <CodeBlock lang="ts" code={workflowExample} />
      <h2 id="workflow-graphs">
        Workflow graphs
        <a className="heading-anchor" href="#workflow-graphs" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        Workflows accept explicit edges, labeled switch branches, a concurrency limit, and per-node
        failure policies: fail, retry, skip, or fallback. Scheduling stays deterministic, and nodes
        outside the selected branch are skipped.
      </p>
      <CodeBlock lang="ts">{`const workflow = defineWorkflow({
  name: 'route-order',
  concurrency: 8,
  nodes: [
    {
      id: 'route',
      type: 'switch',
      run: ({ input }) => ({ type: 'switch', branch: input.priority }),
    },
    { id: 'express', failure: { type: 'retry', maxAttempts: 3 }, run: shipExpress },
    { id: 'standard', failure: { type: 'skip' }, run: shipStandard },
  ],
  edges: [
    { sourceNodeId: 'route', targetNodeId: 'express', label: 'high' },
    { sourceNodeId: 'route', targetNodeId: 'standard', label: 'normal' },
  ],
})`}</CodeBlock>
      <p>
        A retried node runs again as a fresh attempt. Skipped nodes still unblock their dependents,
        and a node that falls back reports its fallback&apos;s result to them.
      </p>
      <p>
        For child iterations, return <code>ctx.map(child, items)</code> to run them one at a time,{' '}
        <code>ctx.fanout(child, items, concurrency)</code> to run them in parallel, or{' '}
        <code>ctx.loop(child, input, {'{ maxIterations }'})</code> to re-run the node with each
        iteration&apos;s output in <code>ctx.iteration</code>. Each iteration is a durable child
        thread with a deterministic ID, and outputs keep input order. Inputs, outputs, and iteration
        state have configurable UTF-8 byte limits.
      </p>
      <p>
        A map or fan-out fails at its first failed item and cancels the items still running. Pass{' '}
        <code>{"{ onItemFailure: 'continue' }"}</code> as the last argument to run every item and
        fail once all have reported.
      </p>
      <h3 id="workflow-failures">Failures as data</h3>
      <p>
        A failed node records a <code>WorkflowFailure</code> beside its error text: the node, its
        attempt, the message, the child it ran when that child&apos;s failure failed it (how it ran
        the child, the item or iteration index, the child&apos;s thread and run ids, and the
        child&apos;s own failure), and for a map or fan-out how every item ended. Item outputs and
        failures are kept up to a bound, with counts beyond it, so a caller can say &quot;7 of 9
        done; item 2 failed&quot;. It is on <code>workflow.node.finished</code> as{' '}
        <code>failure</code>, and on the run&apos;s <code>runtime.thread.failed</code>,{' '}
        <code>runtime.child.settled</code>, and <code>runtime.run.completed</code> as{' '}
        <code>cause</code>, so a parent&apos;s failure holds its children&apos;s however deep they
        nest, and a retry keeps the failure of its last attempt. Read a <code>cause</code> with{' '}
        <code>readWorkflowFailure</code>; <code>workflowRunFold</code> and the <code>nodes</code>{' '}
        projection carry it too.
      </p>
      <h3 id="workflow-steps">Step statuses</h3>
      <p>
        <code>ctx.results</code> holds each node&apos;s output, and a node that did not run reads as
        null. <code>ctx.steps</code> tells the two apart: each node&apos;s status (
        <code>pending</code>, <code>running</code>, <code>waiting</code>, <code>completed</code>,{' '}
        <code>failed</code>, or <code>skipped</code>), why it was skipped (<code>inactive</code> for
        a branch not taken, <code>policy</code> for a failure a policy held back), its attempts, and
        its failure. <code>ctx.attempt</code> is the attempt running. A wait for an event whose
        payload has <code>output: null</code> gives null, not the whole payload.
      </p>
      <h2 id="custom-thread">
        Your own execution kind
        <a className="heading-anchor" href="#custom-thread" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        Save as custom-thread.ts. This auction registers a new kind, accepts bids, waits for a close
        event, and returns a winner. It uses neither the agent nor the workflow module. Expected
        winner: Bob, with a bid of 320 against a reserve of 250.
      </p>
      <CodeBlock lang="ts" code={customThread} />
      <h2 id="next">
        Build a complete app
        <a className="heading-anchor" href="#next" aria-label="Link to this section">
          #
        </a>
      </h2>
      <p>
        <Link to="/docs/agents">Connect a model</Link>,{' '}
        <Link to="/docs/integration">mount an authorized gateway and React UI</Link>, or{' '}
        <Link to="/docs/quickstart">persist and recover a review</Link>. Use{' '}
        <Link to="/docs/testing">the restart test</Link> to verify both decisions.
      </p>
    </>
  )
}
