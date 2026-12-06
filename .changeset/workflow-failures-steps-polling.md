---
'@swirls/looms': minor
---

Workflow failures say what failed as data, a failed map keeps what each item did, a later step can tell a skipped step from a null, and a node can poll inside one run.

- **Failures as data.** A failed workflow node records a `WorkflowFailure` beside its error text: the node, its attempt, the message, the child it ran when the child's failure failed it (`via` spawn, map or loop, the item or iteration `index`, the child's `threadId` and `runId`, `status`, and the child's own failure as `cause`), and for a map or fan-out its item outcomes. It is on `workflow.node.finished` and `workflow.node.skipped` (a policy skip) as `failure`, and on `runtime.thread.failed`, `runtime.child.settled` and `runtime.run.completed` as `cause`, so a parent's failure holds its children's through runs of their own and nested workflows, and a retried node keeps the failure of its last attempt. `readWorkflowFailure(cause)` reads one; `workflowRunFold` gives it per node and for the run, and the `nodes` projection keeps it. In `@swirls/looms/core`, `fail(error, cause?)` and `ThreadRecord.cause` carry any kind's structured cause, `waitOutcome` returns it, and `withCause` adds one to a payload.
- **Per-item results on a failed map.** A map or fan-out that fails records how every item ended: totals of completed, failed, cancelled and not started items, the outputs of completed items up to 64,000 bytes and the first 20 item failures (each with its thread, run, message and cause), with counts of what was left out. `ctx.map` and `ctx.fanout` take `{ onItemFailure: 'continue' }` to run every item and fail once all have reported, instead of stopping at the first failure.
- **Step statuses.** A node's context has `ctx.steps`, each node's status (`pending`, `running`, `waiting`, `completed`, `failed`, `skipped`), skip cause, attempts and failure, so a node that did not run is no longer read as one that returned null; and `ctx.attempt`. `WorkflowViewNode.status` and the `nodes` projection mark a running node parked on a child, map, sleep, poll or wait as `waiting`.
- **Polling in one run.** A node returns `ctx.poll({ intervalMs, timeoutMs })` to run again after a durable timer, in the same run, until it returns a value. Each re-run reads `ctx.polling` (checks before this one, first and latest check, deadline, `expired`). The check at the deadline sees `expired: true`; asking to poll again then fails the node. The node's state keeps the first and latest check and a count, and each check adds a `workflow.poll.requested` event and its timer, not a run.
- **Turn limit wording.** An agent that reaches `maxTurns` now fails with "The agent stopped after N turns without finishing: its limit is maxTurns: N" (a conversational agent's reply says "without answering this message" and "per message"), instead of "Max turns exceeded (N)". `turnLimitReached` builds the text.

**Breaking:**

- `waitOutcome` returns null for a payload whose `output` is null, where it returned the whole payload. A child run or worker event that returns null now gives the waiting node null.
- `WaitOutcome` has a required `cause` field.
- `WorkflowNodeContext` has required `attempt`, `steps`, `polling` and `poll`, and `NodeResult` has a `poll` case: code that builds a context or switches over every result type must add them.
- `WorkflowViewNode.status` can be `waiting`, and `WorkflowViewNode` has `failure` and `poll`; `WorkflowRunView` has `failure`.
- The `nodes` projection records `skipCause` on a skipped node.
- The turn-limit error text changed; code matching "Max turns exceeded" must match the new text.
