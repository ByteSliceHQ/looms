# Bots

A bot is a long-lived conversational coordinator that persists across months or years, remembers over time through a pluggable memory backend, wakes proactively on schedules or external events, and orchestrates asynchronous background delegations on behalf of a user.

`@swirls/looms/bot` keeps the coordinator's own run state strictly bounded (`forgetsCompletedEffects: true` with capped queues, delegation tables, and watch tables):

- **Bounded child runs per turn.** Every exchange runs as a separate `@swirls/looms/agent` child run (`botTurnRunId`), so live streaming (`useAgentConversation`), token usage, reasoning, and intra-turn compaction work out of the box without growing the bot's own event log.
- **Pluggable `BotTranscript`.** Append-only, cursor-paginated conversation history kept outside the Looms run log, with an in-memory reference implementation (`createMemoryTranscript`), an HTTP bridge for Durable Objects (`remoteTranscript` / `transcriptHandler`), and a conformance suite (`transcriptConformance`).
- **Pluggable `BotMemory`.** Separate from the transcript so you can swap memory strategies independently (`assemble`, optional async post-turn `consolidate`, and optional explicit `remember` / `recall` / `forget` tools). Ships with `windowMemory`, `rollingSummaryMemory`, and `memoryConformance`.
- **Delegations.** Tracked asynchronous background work via `DelegationAdapter` — either native Looms child runs (`loomsDelegation` for agents, workflows, or swarms that settle automatically on `runtime.child.settled`) or custom external runners (such as coding sessions that signal `delegationUpdated`).
- **Proactive wakeups and silent turns.** External events (`notify`) and built-in bounded watches (`scheduleWatch` / `bot_watch_create` using `cron`, `every`, or `once`) wake the bot; proactive turns may stay silent (`bot_stay_silent`) when there is nothing worth interrupting the user about.

## Define and start a bot

```ts
import { agent, defineAgent } from '@swirls/looms/agent'
import {
  bot,
  botTools,
  defineBot,
  ensureBot,
  loomsDelegation,
  rollingSummaryMemory,
  send,
} from '@swirls/looms/bot'
import { createLooms } from '@swirls/looms/runtime'

const researcher = defineAgent({
  name: 'researcher',
  instructions: 'Investigate the topic and return a concise summary.',
})

const operatorAgent = defineAgent({
  name: 'operator-turn',
  instructions: 'You are the user’s long-lived operator.',
  resolveTools: botTools,
})

export const operator = defineBot({
  name: 'operator',
  agent: operatorAgent,
  onConcurrentMessage: 'coalesce',
})

const looms = createLooms({
  modules: [
    agent({ definitions: [operatorAgent, researcher], llm }),
    bot({
      definitions: [operator],
      memories: () => rollingSummaryMemory({ maxRecentMessages: 12 }),
      delegations: [
        loomsDelegation({
          kind: 'research',
          description: 'Run an asynchronous background research task.',
          target: researcher,
        }),
      ],
    }),
  ],
})

await ensureBot(
  looms,
  operator,
  'bot_user_42',
  {},
  { attributes: { orgId: 'org_1', userId: 'user_42' } },
)
await looms.signal('bot_user_42', [
  send({
    text: 'Look into why checkout latency spiked this morning.',
    context: { page: '/metrics/checkout', timezone: 'America/Denver' },
  }),
])
```

`ensureBot` starts the bot under a fixed run id, does nothing if it is already running, leaves a paused bot paused, and restarts a stopped or halted bot into a new generation. `BotHost` only requires `startRun`, `getRun`, and `signal`, so `createLooms`, `createLoomsClient`, and Cloudflare's `durableObjectScheduleHost` all work directly without an adapter.

## Live upgrades (`reconfigure`)

Signal `reconfigure({ agent, instructions, onConcurrentMessage, transcriptWindow, silentProactiveTurns, minWatchIntervalMs, revision })` to upgrade a long-lived bot in place without dropping queued triggers, interrupting an active turn, or losing delegations and watches.

## Concurrency policy

`onConcurrentMessage` controls what happens when a user message arrives while a turn is already running:

| Policy      | Behaviour                                                                           |
| ----------- | ----------------------------------------------------------------------------------- |
| `coalesce`  | Default. Queues concurrent messages and folds them together into the next turn.     |
| `queue`     | Queues each message and processes them strictly one turn at a time.                 |
| `steer`     | Appends the message to the transcript and signals `steer()` into the live turn run. |
| `interrupt` | Cancels the active turn run and immediately starts a new turn with the new message. |

## Pluggable transcript (`BotTranscript`)

Implement `BotTranscript` over Postgres, SQLite, or any append-only store:

- `append({ role, content, attachments, metadata, turnRunId, key })` — idempotent on `key`.
- `list({ before, after, limit })` — returns chronological entries; without `before`/`after`, returns the latest `limit` entries. Unknown cursors throw `BotTranscriptError({ code: 'cursor_unknown' })`.
- `get(id)` — returns the entry or `null`.

Verify your implementation with `transcriptConformance`:

```ts
import { transcriptConformance } from '@swirls/looms/bot'

expect(await transcriptConformance((clock) => createMyTranscript(clock))).toEqual([])
```

For hosts where runs live in separate processes (such as Cloudflare Durable Objects), serve your store with `transcriptHandler` and connect from the host with `remoteTranscript`.

## Pluggable memory (`BotMemory`)

A `BotMemory` separates prompt assembly, explicit recall, and background consolidation:

- **`assemble(ctx)`** runs before each turn starts. It receives `recentEntries` from the transcript plus `queryText`, `turn`, `triggerKind`, and tenant `attributes`, and returns `{ sections, history }`.
- **`consolidate(ctx)`** _(optional)_ runs asynchronously after a turn settles (bounded retries, never blocks the reply or the next turn).
- **`remember` / `recall` / `forget`** _(optional)_ power the `bot_memory_remember`, `bot_memory_recall`, and `bot_memory_forget` agent tools.

Verify custom implementations with `memoryConformance`:

```ts
import { memoryConformance } from '@swirls/looms/bot'

expect(await memoryConformance(() => createMyMemory())).toEqual([])
```

For external hosts where runs live in separate processes (such as Cloudflare Durable Objects calling an API service), serve your memory backend with `memoryHandler` and connect with `remoteMemory` (both `remoteTranscript` and `remoteMemory` default to a 30s per-request timeout, configurable via `timeoutMs`).

## Rich assistant replies

When a turn agent completes with `{ text, attachments?, metadata? }`, the bot preserves `attachments` and `metadata` on the persisted assistant transcript entry so applications can store structured cards or file references alongside reply text.

## Ephemeral situational context

Pass live context on `send({ text, context })` or configure `bot({ resolveContext })`. Ephemeral context is formatted into the turn's system prompt and is never written to the transcript or long-term memory.

## Delegations

Register adapters via `bot({ delegations: [...] })`:

- **`loomsDelegation({ kind, description, target })`** launches any Looms `agent`, `workflow`, or `swarm` as a child run of the bot. When the child settles, Looms delivers `runtime.child.settled` back to the bot, updating the delegation record and waking the bot to report back.
- **External `DelegationAdapter`** lets you wrap external systems (such as remote coding sessions). Implement `start`, optional `message`, and optional `cancel`, and signal `delegationUpdated({ delegationId, status, summary, wake })` whenever the external job changes state.
- **Host signals**: external UIs and services can also drive delegations directly via `startDelegation`, `messageDelegation`, and `cancelDelegation`, using the same durable coordinator path as the bot's own tools.

## Proactive watches and silent turns

Schedule reminders or recurring monitors from your host via `scheduleWatch({ label, spec, prompt })` or let the bot schedule them itself via `bot_watch_create`. Specs reuse `@swirls/looms/schedule` helpers (`cron`, `every`, `once`, re-exported from `@swirls/looms/bot`).

When a proactive wakeup (`watch`, `notification`, or `delegation`) runs with `silentAllowed: true`, the turn agent can call `bot_stay_silent` (or return `{ silent: true }` / empty text) to settle with status `'silent'` without writing anything to the transcript.

## Multi-tenancy

Start each bot with immutable `attributes` (such as `{ orgId, userId }`). Every child turn run and Looms delegation inherits those attributes. Enforce tenant boundaries in `transcripts(id, caller)`, `memories(id, caller)`, `resolveContext(ctx)`, and delegation adapters; throwing `BotTranscriptError({ code: 'transcript_denied' })` or `BotMemoryError({ code: 'memory_denied' })` halts the bot cleanly.

## React & debugger

- **`@swirls/looms/bot/react`**: `useBotStatus(store)` follows `botStatus` live, exposing `activeTurn.runId` so your UI can subscribe directly to the live turn with `useAgentConversation`.
- **`@swirls/looms/bot/debugger`**: register `botDebugger` with the Looms debugger to inspect status, pause/resume/stop/restart controls, active turns, delegations, watches, and recent turn history.
