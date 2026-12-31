# Production operations

## Guarantees and boundaries

Looms guarantees deterministic replay of retained events, optimistic append
conflict detection, idempotent ingress when a key is supplied, and at-most-one
in-process wake per run. It does **not** provide exactly-once external effects.
Use idempotency keys at the effect destination.

Cloudflare Durable Objects serialize requests for one object and commit SQLite
transactions atomically. Alarms are durable but may fire late and can be
coalesced. A deployment, eviction, or alarm retry may repeat a wake; event
preconditions make that safe. Cross-object queries and transactions are not
provided. Build global run lists with a projector.

An in-process effect has no deadline of its own, so while a wake waits on one
it keeps the object's alarm a short time ahead (`livenessLeaseMs`, default 30
seconds) and renews it every third of that. If the isolate is evicted,
redeployed, or crashes mid-effect, the alarm fires in a new isolate and the run
wakes and re-attempts the effect, as it does on any wake that finds an attempt
still open. A lost attempt counts against the effect's `maxAttempts`, or
against three attempts when the effect has no retry policy. Once none remain
the effect fails, so an effect that takes its isolate down every time ends
instead of repeating. A deployment that ends an attempt counts like any other
loss, because the host cannot tell them apart: give an effect that runs across
deployments a higher `maxAttempts`. An attempt that a signal ended, such as
stopping or steering an agent, is not a lost one. The count starts again when a
signal interrupts the effect, and when its thread asks for it again after
dropping it. This costs one or two alarm writes per wake that
runs an in-process effect. Other hosts opt in by implementing
`WakeScheduler.keepAlive`; the default in-process scheduler does not, because
its timers are lost with the process.

On a Durable Object, projector delivery is scheduled with `waitUntil` after the
append commits, so projector latency is not part of the run step. The cursor is
durable. A delivery that fails, or an isolate that stops before `waitUntil`
finishes, is retried on the next alarm or request.

Cold cell creation uses the same pattern. Projector `recover` and `deliver`
(and therefore `projector.init`, which may open Hyperdrive and apply schema)
are scheduled with `waitUntil` before the first request handler runs. Alarm
delivery is also deferred with `waitUntil`, so timer wakes are not blocked on
Postgres. Delivery still serializes per run and projector; empty and caught-up
logs skip `init` entirely. Hosts that already apply Looms DDL out of band
(for example with drizzle) should pass `migrate: 'verify'` or `migrate: 'skip'`
to `postgresEventLog` / `postgres` so init never takes table locks.

`postgresEventLog` is the generic sink: one row per non-ephemeral envelope,
keyed by `(run_id, seq)`, and a `looms_run_index` row with status, timestamps,
the parent run, the launching effect, and the run's attributes as JSON. Pass
`additionalFields` (see [Run attributes](#run-attributes-and-secret-context)) to
copy declared attributes into their own columns on both tables, so row-level
security can use them without a join:

```ts
const attributes = defineRunAttributes({ tenantId: { required: true, index: true } })
postgresEventLog({ url, additionalFields: attributes })
```

```sql
ALTER TABLE looms_run_index ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON looms_run_index
  USING (tenant_id = current_setting('looms.tenant_id', true));

ALTER TABLE looms_run_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON looms_run_events
  USING (tenant_id = current_setting('looms.tenant_id', true));
```

Looms writes with the role it connects as, so that role must own the tables or
have `BYPASSRLS`; readers connect with a role the policies apply to.

Pass Hyperdrive's connection string as `postgresEventLog({ url })`. Each
delivered batch is one transaction of about three statements, however many
events and runs it holds: one multi-row event insert per 1,000 events, one
run-index upsert, and one update for runs that only gained events. Writes are
idempotent. `rebuild(source)` replays a run from seq 1; run that while live
delivery is paused, then let the cursor catch up. Ephemeral events are left out
of the log.

Live subscribers on a Durable Object should open a WebSocket (`Upgrade: websocket` on `GET /runs/:id/events`). The object hibernates the socket, answers `ping` with `pong` without waking, and fans out events when the log is appended. SSE stays available, including on `looms.serve`, but its keepalive keeps a Durable Object awake. Writes stay on HTTP. A browser cannot send `Authorization` on the upgrade, so pass a read grant (see `grantAuth` below); `@looms/client` puts `grant` on the socket URL. An idle-socket billed-duration check on a real Cloudflare account has not been run.

A workflow can launch children with `childExecution: 'run'`. Each child is its own run, addressed by a deterministic id, and reports `runtime.child.settled` back to the parent. Cancelling the parent cancels those children. `childClose: 'wait'` records `runtime.child.close.requested` and cancels the parent only after the children reach a terminal status. `childClose: 'terminate'` cancels them as the parent closes. Children stay threads in the parent run unless `childExecution` is set.

All built-in stores reject an event over 1 MiB and a snapshot over 8 MiB,
measured as serialized UTF-8, before storage is mutated. The stable error names
are `EventPayloadTooLargeError` and `SnapshotPayloadTooLargeError`.

Pass `blobStore` to `createLooms`, or `blobs` to `LoomsDurableObject` /
`durableObjectEventStore`, to keep larger JSON. Strings over 64 KiB are replaced
with `{ "$looms": "blob", "sha256", "bytes", "mediaType": "application/json" }`
before those limits run. That object is reserved in stored JSON. If an event is
still over 1 MiB, its payload is stored as one blob. The body is SHA-256
content, so identical JSON is stored once. `read`, live subscribers, folds,
projections, and snapshot loads resolve references, including references nested
inside another blob. Objects and arrays stay inline so snapshot state still
decodes; a snapshot that is over 8 MiB after large strings are removed is still
rejected. Trim deletes a body when no retained event and no latest snapshot in
any run still needs it. Without a blob store, oversized events and snapshots
are still rejected.

`memoryBlobStore` is the in-memory implementation. `filesystemBlobStore(directory)`
is the Bun and Node implementation. `r2BlobStore(bucket)` writes an R2 bucket
under `looms/blobs/`. Every run's Durable Object can share one bucket. Each run
writes a marker per body it references, so trimming one run checks only that
body's markers, never other runs' logs. If a body is deleted while another run
is referencing it, that run's append fails and its retry uploads the body again.

## Run attributes and secret context

`attributes` on `start` are immutable string labels, such as a tenant or project
id. They are written on `runtime.run.started`, folded into run state, and copied
onto the run summary. Authorization receives them on `route.attributes` when a
run has any. They must be safe for every reader of the run. A launched run or a
fork inherits its parent's attributes.

Looms has no built-in attributes. Declare yours once with `defineRunAttributes`
and pass the same object to the host, the client, and the replica:

```ts
// looms.attributes.ts
import { defineRunAttributes } from '@swirls/looms'

export const attributes = defineRunAttributes({
  tenantId: { required: true, index: true },
  project: { index: true },
  region: { fieldName: 'home_region' },
})
```

```ts
const looms = createLooms({ modules, attributes })
await looms.start(billing, input, { attributes: { tenantId: 'acme' } })

const client = createLoomsClient({ baseUrl, attributes })
const replica = postgresReplica({ url, additionalFields: attributes })
const tables = loomsReplicaTables({ additionalFields: attributes })
```

Once attributes are declared, `start`, `launch`, `startRun`, `launchRun`, and the client
only accept declared keys, and a start without a `required` key is a type error.
The host checks the same rules at runtime and refuses a start with
`InvalidRunAttributesError`; `POST /runs` answers 400 with the `issues`.
Without a declaration, any string attributes are accepted.

In a replica or `postgresEventLog`, each declared attribute is also a text
column on `looms_run_index` and on `looms_run_events`, named in snake_case
(`tenantId` becomes `tenant_id`) unless `fieldName` is set. Every event row
carries its run's value, taken from the run's started event, or from the run's
`looms_run_index` row when the started event was copied in an earlier batch.
Attributes are immutable, so the two always agree. A run without the attribute
gets `NULL`. `index: true` adds `looms_run_index_<column>` and
`looms_run_event_<column>`. Column names must not collide with a Looms column on
either table (`type`, `payload`, `status`, and so on); set `fieldName` if one
does.

Each column and index is its own migration (`column_tenant_id`,
`index_tenant_id`, `event_column_tenant_id`, `event_index_tenant_id`). Adding a
column backfills it: the run index column from the `attributes` JSON of runs
already copied, and the event column from those runs' `looms_run_index` rows.
On a large event table that backfill is one `UPDATE` over every copied event,
so apply it out of band if it would hold locks too long. `postgresEventLog`
applies these migrations itself on `init` when `migrate` is `auto` (the default)
and records them in `looms_schema_migrations`, so the backfill runs once. With
`verify`, the sink and the replica refuse to start until the migrations exist;
with `skip`, the host owns the schema. The Drizzle tables expose the column under
the attribute key, for example `tables.loomsRunIndex.tenantId` and
`tables.loomsRunEvents.tenantId`. Pass the declaration to the CLI with
`--config` so generated migrations match:

```sh
looms replica generate --out drizzle --config ./looms.attributes.ts
```

`secrets` are bearer material. Pass them to a start and effect handlers read them
on `ctx.secrets`. A handler must not copy secrets into an emitted event.

### What a run holds

The memory and SQLite stores keep what a run holds in a side table,
`looms_run_secrets`, which is not part of the event log or a snapshot. A store
without `runSecrets` rejects a start that supplies secrets.

What a run holds is deleted when the run finishes. A retry of the same start may
omit `secrets` and keeps the stored context. Sending a different context while the
run is still going conflicts, and the error does not include the secret values.

Effect-launched runs and forks inherit the parent's attributes and not its
secrets. A launch or a fork that needs them passes `secrets` itself, or the secret
provider decides (see below).

### What an attempt receives

An in-process worker receives the attempt's secrets on the dispatch task. A
transport that persists that task must omit `secrets`. Its worker asks for them
with its `started` callback (`withSecrets: true`), and an accepted answer carries
them as `secrets`, so an attempt makes one call before its handler runs. A worker
can also read them by themselves with
`POST /runs/:runId/effects/:effectId/:attempt/secrets` (`client.workerSecrets`)
once `started` is accepted, and must when the answer has no `secrets`: the host
could not read them then. The route uses `worker` access, so it
returns 503 until the host configures worker auth. It answers
`{ status: 'accepted', secrets }` only while that attempt is started and
unsettled, and `{ status: 'stale' }` or `{ status: 'cancelled' }` otherwise.
`{ status: 'unavailable' }` means the secret provider failed; the worker fails
the attempt and the retry policy decides whether another one asks again.
Responses are sent with `cache-control: no-store`.

### Secret provider

Without a provider, a run holds the secrets its start supplied and every attempt
receives all of them. A `secretProvider` separates the two, so a run can hold a
credential that is worth the whole run while each attempt gets one that is only
worth that attempt.

```ts
import { createLooms, secretSealer, type SecretProvider } from '@swirls/looms'

const secretProvider: SecretProvider = {
  // What the run holds, decided once when it starts.
  provision: async ({ run, supplied }) => ({
    credential: await vault.mintForRun(run.runId, run.attributes.tenant),
  }),

  // What one attempt receives. `hold` replaces what the run holds.
  forAttempt: async ({ run, held, attempt }) => {
    const credential = expiresSoon(held.credential)
      ? await vault.mintForRun(run.runId, run.attributes.tenant)
      : held.credential

    return {
      secrets: { credential: narrow(credential, attempt.effectId, attempt.attempt) },
      hold: { credential },
    }
  },

  // What a run launched by this one, or forked from it, is supplied with.
  forChild: () => ({}),

  // Called when the run finishes, before what it holds is deleted.
  revoke: ({ held }) => vault.revoke(held.credential),
}

const looms = createLooms({
  modules,
  secretProvider,
  secretSealer: secretSealer({ key: env.LOOMS_SECRET_SEALING_KEY }),
})
```

Every method is optional and may return a value, a promise, or an Effect.

| Method       | Called                                            | Without it                                    |
| ------------ | ------------------------------------------------- | --------------------------------------------- |
| `provision`  | When a run starts and holds nothing yet           | The run holds what the start supplied         |
| `forAttempt` | Each time an attempt is about to get its secrets  | The attempt receives everything the run holds |
| `forChild`   | When an effect launches a run, or a run is forked | The new run is supplied with nothing          |
| `revoke`     | When the run finishes                             | What the run holds is deleted                 |

- A method can be called more than once for the same run or attempt. The host asks
  `forAttempt` when it dispatches a worker attempt and the worker asks again once it
  has started, so every method must be safe to repeat.
- `forAttempt` is not asked about the runtime's own effects, such as the one that
  completes a thread.
- A `forAttempt` failure fails the attempt with `secrets are unavailable for this
attempt`, under the effect's retry policy. The provider's own error message goes to
  the observer as `secrets.failed` and is never written to the log.
- A `revoke` failure is reported the same way and what the run holds is deleted
  regardless, so anything a run holds must also expire by itself.
- A launch that passes `secrets`, and a fork that is given them, do not ask
  `forChild`. A fork's source has finished, so `forChild` sees `held` empty for it.
- The observer is told `secrets.issued` with the names of the secrets an attempt
  was given, never their values.

### Sealing

`secretSealer({ key })` encrypts what a run holds before it is stored, with
AES-256-GCM under a key derived from `key` (at least 32 characters). The run id is
authenticated with each record, so a record copied to another run does not open.
To rotate, make the new key `key` and list the old one in `previousKeys` until the
runs sealed with it have finished. Secrets stored before sealing was turned on are
still read.

Sealing protects a copy of the storage that leaves without the key, such as a
backup or an export. It does not protect against code running in the host, which
has the key. A secret cannot be named `looms.sealed`.

## Trace context

`POST /runs` reads the W3C `traceparent` and `tracestate` headers. In process,
pass `trace: { traceparent, tracestate }` to `start` or `startRun`, and
`client.startRun({ trace })` sends it as those headers. A valid version-00
`traceparent` is recorded on `runtime.run.started` and folded into
`startIdentity.trace`. Anything else is dropped, and so is a `tracestate` over
512 characters. It is not part of the start identity, so a retry from another
trace returns the same run.

Every effect attempt has a span of its own in the run's trace: a child of the
run's span (the parent the run's `traceparent` names) and the parent of
whatever the handler does. Its id is derived from the trace, run, effect and
attempt, so a redelivered attempt keeps it and a retry gets a new one.

- A local handler gets `ctx.trace`, the run's context with the attempt's span as
  its parent, and `ctx.attempt`: `runId`, `effectId`, `attempt`, the effect
  `type`, its invoke `tag` (workflows tag each node run), and `span` with
  `traceId`, `spanId`, `parentSpanId`, `sampled`, the handler `context` and the
  `run` context. `span` and `ctx.trace` are null when the run has no trace
  context.
- A worker dispatch carries the run's context as `task.trace` and the attempt's
  span id as `task.spanId`, with `task.tag`. Cloudflare Queue messages carry the
  same fields, and the queue consumer gives its handlers the same `ctx.trace`
  and `ctx.attempt`. Another worker builds them with
  `effectAttempt({ ...task, trace: task.trace, spanId: task.spanId })`.
- A run an effect launches, including a workflow child run, starts under the
  launching attempt's span. A launch can set its own `trace`, for example to
  parent the child under a span the handler started. Forks keep the source's
  context.

Looms creates and exports no spans. A host that wants the attempt in its trace
records a span with `ctx.attempt.span.spanId` under its `parentSpanId`, tagged
with `effectAttemptAttributes(ctx.attempt)`; otherwise the handler's spans name
a parent that is never exported. The trace objects' keys are the W3C header
names, so with OpenTelemetry `propagation.extract(context.active(), ctx.trace ?? {})`
gives the parent context for a handler's span.

## Worker effect protocol

1. The runtime dispatches `{ runId, effectId, attempt, type, input, tag?, details?, trace?, spanId?, deadlines? }`.
   `details` is the progress carried by the previous attempt's last heartbeat.
   `deadlines` holds the schedule-to-start time and the start-to-close and
   heartbeat timeouts from the effect's retry policy.
2. The worker calls `started` before the schedule-to-start deadline.
   It may do so as soon as it has the task, even before `dispatch` has returned on
   the host. Once a worker has reported on an attempt, the outcome of its dispatch
   changes nothing, so a run's log can hold `worker.started` with no `dispatched`.
3. Long work calls `heartbeat`. Each accepted heartbeat extends the heartbeat
   deadline without exceeding start-to-close. A heartbeat may include `details`;
   the latest details are kept across retries and sent on the next dispatch.
4. The worker calls exactly one of `complete` or `fail`. `fail` may set
   `nonRetryable` to stop the retry policy, or `retryAfterMs` to wait at least
   that long before the next attempt (the policy backoff is never shortened).
   A local handler does the same by failing with `failEffect`.
5. On cancellation, stop side effects and call `cancelled`.

Each callback response is `{ status: 'accepted' | 'stale' | 'cancelled', cancelRequested }`.
The host no longer returns the run state. `cancelRequested` is how a worker learns
that an attempt already in progress should stop: a queued dispatch cannot be recalled.
`stale` means the report was for another attempt, or the attempt had already settled,
and the host recorded nothing.

Callbacks include the same `effectId` and `attempt`. Stale callbacks are ignored.
A rejected `dispatch` does not cost the effect an attempt: no work was done. The
attempt enters `dispatch_wait` via `runtime.effect.dispatch.deferred`, then the
host sends the same attempt again on later wakes with dedicated outbox backoff (not
the effect's retry policy), up to 30 seconds apart for about an hour. A transport
that is down for that long delays its runs and does not fail them. Workers must treat
`(runId, effectId, attempt)` as idempotent: a rejected push may still have arrived,
so `started` from `dispatch_wait` is accepted.

Reject with `EffectDispatchRefused` for a task the transport can never take, such as
one over its size limit. The effect fails at once.

`dispatchSemantics` says what is known once the host gives up. `'acknowledged'`
(Cloudflare Queues) takes the task as never sent once every send has failed, so the effect
fails. With `'unacknowledged'`, the default, the task may have arrived, so the attempt
parks as `ambiguous` for an operator. An acknowledged transport can still lose a
message it accepted, so creating a runtime fails unless every effect that worker
claims sets `retry.scheduleToStartTimeoutMs`.

`ambiguous` remains for misconfiguration (no worker), cancellation acknowledgement
timeouts, and exhausted dispatch relays. Use `retryEffect` or
`POST /runs/:runId/effects/:effectId/retry` after verifying the destination
(including from `dispatch_wait`). Never blindly retry a non-idempotent effect.

Creating a runtime also fails when:

- an effect is declared with `placement: 'worker'` and no `EffectWorker` is configured
- a worker's `handles` list (or predicate) claims an effect declared with `placement: 'local'`

### Cloudflare Queues transport

`cloudflareQueueWorker` sends each attempt to a Cloudflare Queue as JSON. Every
routed effect needs `retry.scheduleToStartTimeoutMs`. An input that would push the
message past 100 KB is stored in `blobs` and sent as `inputRef`; without a blob
store that dispatch fails. Secrets never go on the queue.

```ts
import { defineEffect } from '@swirls/looms/core'
import { cloudflareQueueWorker } from '@swirls/looms/cloudflare'

const sandboxExec = defineEffect({
  type: 'sandbox.exec',
  placement: 'worker',
  retry: { maxAttempts: 3, scheduleToStartTimeoutMs: 60_000 },
})

const worker = cloudflareQueueWorker({
  routes: [{ effects: [sandboxExec], queue: env.SANDBOX_QUEUE }],
  blobs: r2BlobStore(env.BLOBS),
})

createLooms({ modules, worker, maxInFlightWorkerEffects: 16 })
```

`sandboxExec` has no handler because this file is the host. The consumer is a
separate program. It imports the same definition and binds the handler with
`workerHandlers`, so the handler's dependencies stay in the consumer program.
The definition holds the type, the input schema, and the retry policy.

A consumer runs handlers of the form `(task, ctx) => events`. `ctx` is a
`WorkerEffectContext` (`placement: 'worker'`): secrets are loaded before the
handler runs (`ctx.secrets`), `ctx.heartbeat(details)` reports progress,
`ctx.emit` buffers events until completion (not a live stream), and `ctx.signal`
aborts when the run is cancelled. Prefer `workerHandlers([[definition, handler]])`
with **worker-placed** definitions so input is validated with the effect's schema.
Throw a `QueueTaskError` with `nonRetryable` or `retryAfterMs` to control the retry.

```ts
import { createLoomsClient } from '@swirls/looms/client'
import {
  cloudflareQueuePullSource,
  createQueuePullConsumer,
  queueConsumer,
  workerHandlers,
} from '@swirls/looms/cloudflare'

const callbacks = createLoomsClient({ baseUrl, workerCallbackToken })
const handlers = workerHandlers([[sandboxExec, runSandbox]])

// In a Worker: export default { queue: queueConsumer({ callbacks, handlers, blobs }) }

const consumer = createQueuePullConsumer({
  source: cloudflareQueuePullSource({ accountId, queueId, token }),
  callbacks,
  handlers,
  blobs,
  concurrency: 8,
})

process.once('SIGTERM', () => consumer.stop())
```

- The consumer acks a message once Looms accepts `started`. After that Looms owns
  retries through heartbeat and start-to-close timeouts, so a long effect does not
  depend on the queue's lease. A duplicate or stale delivery is acked without running.
- A message that cannot start yet is retried by the queue with backoff. One that
  never starts lands in the dead-letter queue, and the schedule-to-start timeout
  schedules a new attempt.
- A queue send that fails, such as a 429, is sent again later as the same attempt. So is one
  the queue has not answered within 15 seconds (`sendTimeoutMs`). That one may still have
  arrived, and the second copy is then a duplicate delivery.
- A finished attempt that cannot reach the host keeps reporting for ten minutes, so a
  deploy or a short outage does not run its work twice. A report the host refuses with a
  4xx is not sent again.
- `share: { key, max }` keeps one tenant from holding every slot of a queue many share. A
  message whose key already has `max` attempts running in this process goes back to the
  queue for a second or more. Its deliveries count, so give the queue enough retries.
- The pull consumer batches acks, backs off while the queue is empty or the API
  errors, and reports `backlog()` from Cloudflare's `message_backlog_count`.
  `stop()` stops pulling, waits for running attempts, and sends the last acks.
- `maxInFlightWorkerEffects` caps how many worker attempts one run has in flight,
  so a wide fan-out cannot fill a shared queue.
- `createMemoryQueue()` has Cloudflare's lease, retry, and dead-letter behavior for tests.

## Inspection and repair

- `inspectRun(runId)` and `GET /runs/:runId/status` expose stream bounds, state,
  outstanding effects (with `placement`), deadlines, attempts, and last errors.
- `GET /runs/:runId/effects` is the focused effect view; each entry includes
  `placement` (`local` or `worker`).
- `GET /definitions/effects` lists every registered effect: type, `placement`, retry
  policy, and input schema when the effect declares one.
- `runtime.effectPlacements` is the in-process placement map (`local` or `worker`).
- `recoverDeadlines` and `POST /operations/deadlines/rescan` enumerate all runs
  and restore durable timer/effect scheduling after startup or repair.
- A projector that fails is tried until it succeeds, waiting up to five minutes between
  tries. `projectorObserver` on `LoomsDurableObject` (`observer` on
  `createProjectorDelivery`) is told of every failure, with how far behind it is. Log it:
  nothing else says that a projector is stuck.
- Set `maxAttempts` on `createProjectorDelivery` to give up instead. Projector delivery
  exposes `inspect`, `requeue`, and `recover`. Requeue is the explicit reset for
  dead-lettered work.

Every HTTP route except `GET /health` passes through the `authorize(request,
route)` hook given to `createLooms`, `createLocalActorHost`, or
`LoomsDurableObject`. `route` carries the access level (`read`, `write`,
`worker`, or `operations`), the route name, and the `runId` when there is one;
return `authAllowed` or `authDenied(status, error)`. Without a hook, read and
write routes are open while worker callbacks and operational endpoints answer 503. `bearerAuth` covers the common case:

```ts
createLooms({
  modules,
  authorize: bearerAuth({ worker: env.WORKER_TOKEN, operations: env.OPS_TOKEN }),
})
```

Each configured level requires `Authorization: Bearer <token>`; levels without a
token keep the default behavior. The client's `workerCallbackToken` option sends
the worker token on `workerCallback` requests.

An allowed decision can also say who the request acts as. Return
`authAllowedAs(actorId)` and every event the request sends is recorded with
`origin: { type: 'external', actorId }`, replacing any origin the request wrote
itself. `route.signal` names the signal a `POST /runs/:runId/signals/...`
request sends, as `namespace/name`, so a policy can allow some signals and not
others:

```ts
createLooms({
  modules,
  authorize: (request, route) =>
    Effect.gen(function* () {
      const user = yield* signedInUser(request)

      if (!user || (route.access === 'write' && route.signal !== 'chat/say')) {
        return authDenied(403, 'Forbidden')
      }

      return authAllowedAs(user.id)
    }),
})
```

On Cloudflare the Worker usually knows who is signed in, not the Durable
Object. Pass `authorize` to `routeToDurableObject` to decide in the Worker: a
denied request never reaches an object, and the actor an allowed decision names
travels to the object in a header that clients cannot set. Give the object
`forwardedActorAuth()` so it records that actor. The Worker's `route` has no
`attributes`, because the Worker does not read the run; `describeRoute(method,
pathname)` returns the same description for any other front.

```ts
// Worker
routeToDurableObject(env.RUNS, request, {
  authorize: async (request, route) => {
    const user = await signedInUser(request)
    return user ? authAllowedAs(user.id) : authDenied(401, 'Unauthorized')
  },
})

// Durable Object
configure() {
  return { modules, authorize: forwardedActorAuth() }
}
```

Use `forwardedActorAuth` only on a host that clients cannot reach directly.

Browsers cannot set headers on `EventSource` or `WebSocket`. `grantAuth` verifies
a short-lived HMAC grant from the `grant` query parameter, or from a `v1.` value
in `Sec-WebSocket-Protocol` when the query parameter is absent. The grant names
one run, one principal, and `read` access. It does not authorize writes, worker
callbacks, operations, the debugger, or a different run. `exp` is an exclusive
Unix millisecond timestamp. A host that accepts the grant as a WebSocket
subprotocol must echo that protocol on the upgrade response (`grantSubprotocol`
returns it); the Durable Object socket already does. The query parameter needs no
echo.

```ts
import { Effect } from 'effect'
import { grantAuth, issueRunGrant } from '@swirls/looms/runtime'

const secret = env.GRANT_SECRET
const grant = await Effect.runPromise(
  issueRunGrant(secret, {
    runId,
    principal: userId,
    access: 'read',
    exp: Date.now() + 5 * 60_000,
  }),
)

createLooms({
  modules,
  authorize: grantAuth({ secret }),
})

const events = new EventSource(`/runs/${runId}/events?live=true&grant=${grant}`)
```

A `read` grant reads the whole log: every tool's input and output, what a model
thought, and the text of errors. For someone who may see only part of a run, issue
a `view` grant and say what the view shows with `views` on the Durable Object:

```ts
const grant = await Effect.runPromise(
  issueRunGrant(secret, { runId, principal: userId, access: 'view', view: 'progress', exp }),
)

class LoomsRun extends LoomsDurableObject<Env> {
  configure(env: Env) {
    return {
      modules,
      authorize: grantAuth({ secret: env.GRANT_SECRET }),
      views: (view) =>
        view === 'progress'
          ? (event) => ({
              items: event.type === 'import.progress' ? [event.payload] : [],
              ended: event.type === 'runtime.run.completed',
            })
          : undefined,
    }
  }
}
```

The grant opens a WebSocket on `GET /runs/:id/events` and nothing else: every HTTP
read is refused, and so is a view the host does not offer. The socket sends
`{ type: 'view', seq, items, ended }` (`decodeRunViewFrame` reads it) and closes with
code 1000 when the view ends. Connect again with `fromSeq=<seq + 1>` to go on after a
dropped connection. A reader is called with every retained event in order and may keep
state between them; it is made again, and given the log from the start, after the
object slept. An `authorize` of your own opens a view by answering `authView(name)`.

## Retention and compaction

Snapshots accelerate runtime recovery but do not rebuild arbitrary projections.
`trimAfterSnapshot.coverage` must prove either:

- an archive contains every event through the trim cursor, or
- an explicit, authoritative `requiredProjectors` list is non-empty and every
  listed identity has a `projectorCursors` checkpoint at or beyond that cursor.

```ts
trimAfterSnapshot: {
  keepSnapshots: 2,
  coverage: async (runId) => ({
    requiredProjectors: ['search@v2', 'audit@v1'],
    projectorCursors: await loadProjectorCursors(runId),
  }),
}
```

Without proof, trimming fails with `UnsafeEventStoreTrimError` and the
authoritative log remains intact. Keep archived events for the longest required
replay/audit window and test restores before enabling retention.

A Postgres or SQLite replica can drop event copies for one tenant or project
with `replica.purge({ finishedBefore, where: { tenantId: 'acme' } })`. `where`
takes declared attributes only, and every key you pass must match the run's
column. Index the attributes you purge on.

After the replica has acknowledged a terminal run and every required projector
has caught up, delete the actor's Durable Object storage with
`deleteTerminalRunStorage` from `@looms/cloudflare`, or
`stub.deleteTerminalRunStorage({ requireProjectors: ['postgres-replica@1'] })` on
`LoomsDurableObject`. The run must be terminal; when `requireProjectors` is set,
the event store must have projectors attached and each identity's delivery
cursor must be at or beyond the log tail. A refusal throws `RunNotTerminalError`
or `ProjectorCoverageError` and deletes nothing.

## Reading projections in a host

Read a projection of a run in process instead of over HTTP: `looms.project(runId, definition)`
with `createLooms`, `host.project(runId, definition)` on a local actor host, and
`this.project(definition)` inside a `LoomsDurableObject`. From the Worker that holds the
namespace, `readProjection(env.RUNS.getByName(runId), definition)` asks the object by the
projection's registered name (a definition carries its reducer, which cannot cross RPC) and
types the answer by the definition. An unregistered name refuses with `UnknownProjectionError`.

## Versioned deploy and rollback

Definitions and projectors are versioned identities. Deploy additively:

1. Ship code that reads the old and new event schemas.
2. Register the new definition/projector version.
3. Route only new runs to it; let old runs retain their recorded version.
4. Wait for projector lag to reach zero, then remove old writers.

Rollback application routing without rewriting event history. Keep the binaries
and schemas needed by active old-version runs. If a new projector is bad, stop
delivery, deploy a corrected new version, and rebuild from archive; do not move a
checkpoint backward after source events were trimmed.

## Effect contracts and worker versioning

An effect `type` is a durable contract between the run that invokes it and the
worker that claims it. Changing what an input or outcome means under the same
type breaks in-flight attempts and recorded logs. Version the type instead:

- Prefer an explicit suffix such as `payments.charge@v2` (or a new leaf name)
  when the input schema, side effects, or completion events change.
- Keep the old type and its handler until every outstanding attempt of that type
  has settled. New runs can route to the new type immediately.
- Declare each version with `placement: 'worker'` and list those definitions on
  the queue route (`effects: [paymentsChargeV2]`). An `EffectWorker`'s `handles`
  list or predicate still decides which types a fleet claims at dispatch: run a
  v1 fleet that claims only `payments.charge` beside a v2 fleet that claims
  `payments.charge@v2`. Do not have two fleets claim the same type with
  incompatible behavior.
- Recorded run logs stay valid across binary upgrades because fold is a pure
  function of the log and the registered modules. The replay corpus under
  `packages/testing/corpus` is folded in CI with `assertCorpusEntry`; re-record
  a fixture only after confirming a fold or reducer change is intentional
  (`bun packages/testing/scripts/record-corpus.ts`).

This replaces Temporal `patched()` and worker build-id versioning for Looms
effects: the type string is the contract, and the log is the source of truth.

## Resolving definitions

Pass `definitionResolver` to `createLooms`, `createRuntime`, an actor host, or
`LoomsDurableObjectConfig` when a definition is not in the module's static list.
`resolve(kind, name, version)` returns the full definition object, or `undefined`
when that version does not exist. Registered module definitions are checked
first. Results, including misses, stay in an LRU cache.

Start, spawn, and launch resolve before they write `runtime.thread.started`.
A miss fails the start with `UnknownDefinitionError` and writes no events. The
accepted version is pinned on `runtime.run.started` and `runtime.thread.started`.
Before a wake replays a log, those pinned identities are resolved again so fold
can read them synchronously. An unknown workflow version fails that thread.
Evaluator definitions include `version`, which defaults to `v1`.

## Production configuration

Configure durable storage, actor routing, worker and operations tokens, bounded
retry policies, effect timeouts, snapshot cadence, an archive before compaction,
and startup deadline recovery. Attach a `RuntimeObserver` and
`ProjectorObserver`; `@looms/otel` is optional and keeps OpenTelemetry out of
core. Alert on append conflicts/errors, append and snapshot latency, timer
lateness, ambiguous effects, timeout/retry volume, cancellation ambiguity,
projector lag, and dead letters.
