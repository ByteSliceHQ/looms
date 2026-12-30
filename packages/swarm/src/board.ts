import { Data, Schema } from 'effect'

import { AttachmentSchema, type Attachment } from '@looms/agent'
import type { RunAttributes, SecretContext } from '@looms/core'

/**
 * A message board is the only thing swarm members share. It holds channels of threaded messages,
 * tasks that members claim under a lease, and one ordered event log that a swarm follows.
 *
 * Implement {@link MessageBoard} over any store and check it with `boardConformance`.
 */

export const BoardLabelsSchema = Schema.Record(Schema.String, Schema.String)
export type BoardLabels = Schema.Schema.Type<typeof BoardLabelsSchema>

export const ChannelModeSchema = Schema.Union([
  Schema.Literal('threads'),
  Schema.Literal('knowledge'),
  Schema.Literal('human_only'),
  Schema.Literal('log'),
])
export type ChannelMode = Schema.Schema.Type<typeof ChannelModeSchema>

export const AuthorKindSchema = Schema.Union([
  Schema.Literal('member'),
  Schema.Literal('person'),
  Schema.Literal('system'),
])
export type AuthorKind = Schema.Schema.Type<typeof AuthorKindSchema>

export const ThreadStatusSchema = Schema.Union([
  Schema.Literal('open'),
  Schema.Literal('waiting_on_human'),
  Schema.Literal('resolved'),
])
export type ThreadStatus = Schema.Schema.Type<typeof ThreadStatusSchema>

export const ChannelWritersSchema = Schema.Union([
  Schema.Literal('any'),
  Schema.Literal('human'),
  Schema.Array(Schema.String),
])
export type ChannelWriters = Schema.Schema.Type<typeof ChannelWritersSchema>

export const ChannelConfigSchema = Schema.Struct({
  /** Exact channel name or subtree prefix ending in `/` (e.g. `facts`, `support/`). */
  name: Schema.String,
  mode: ChannelModeSchema,
  description: Schema.optional(Schema.String),
  maxPeerHops: Schema.optional(Schema.Finite),
  maxWake: Schema.optional(Schema.Finite),
  writers: Schema.optional(ChannelWritersSchema),
  /** For `knowledge` channels: whether human edits wake channel subscribers (default `true`). */
  wakeOnHumanWrite: Schema.optional(Schema.Boolean),
  /** When `true`, the channel is read-only/frozen; history stays readable but new writes are refused. */
  archived: Schema.optional(Schema.Boolean),
})
export type ChannelConfig = Schema.Schema.Type<typeof ChannelConfigSchema>

export const BoardChannelSummarySchema = Schema.Struct({
  channel: Schema.String,
  mode: ChannelModeSchema,
  description: Schema.optional(Schema.String),
  archived: Schema.optional(Schema.Boolean),
  /** Number of root threads/documents in the channel. */
  threads: Schema.Finite,
  /** Total messages in the channel (roots and replies). */
  messages: Schema.Finite,
  /** Number of root threads currently `waiting_on_human`. */
  waitingThreads: Schema.Finite,
  /** Epoch ms of the most recent message, or null when empty. */
  lastAt: Schema.NullOr(Schema.Finite),
  /** Author of the most recent message, or null when empty. */
  lastBy: Schema.NullOr(Schema.String),
  /** Short headline/excerpt of the most recent message, or null when empty. */
  lastSummary: Schema.optional(Schema.NullOr(Schema.String)),
})
export type BoardChannelSummary = Schema.Schema.Type<typeof BoardChannelSummarySchema>

export const BoardReactionsSchema = Schema.Record(Schema.String, Schema.Array(Schema.String))
export type BoardReactions = Schema.Schema.Type<typeof BoardReactionsSchema>

export const BoardMessageSchema = Schema.Struct({
  id: Schema.String,
  /** A path such as `support` or `support/billing`. The first post creates it. */
  channel: Schema.String,
  text: Schema.String,
  /** The member or person who wrote it. */
  by: Schema.String,
  /** Who wrote the message: a swarm member, a person, or the system. */
  byKind: Schema.optional(AuthorKindSchema),
  /** The root message of the thread, or null when this message is a root. */
  re: Schema.NullOr(Schema.String),
  /** The specific message inside the thread this reply answered (may equal `re` or a prior reply). */
  replyTo: Schema.optional(Schema.NullOr(Schema.String)),
  /** The author of `replyTo`, carried so readers do not need an extra lookup. */
  replyToBy: Schema.optional(Schema.NullOr(Schema.String)),
  /** Names written as `@name` in `text`. Used for display/search, not agent waking. */
  mentions: Schema.Array(Schema.String),
  /** Explicit member names requested to wake. Decoupled from prose `mentions`. */
  wake: Schema.optional(Schema.Array(Schema.String)),
  /** Semantic document/topic slug, unique per `(channel, slug)` for root messages. */
  slug: Schema.optional(Schema.NullOr(Schema.String)),
  /** Short 1-line title or summary (especially for `knowledge` docs and UI cards). */
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  /** `key=value` state. Keys under `board.` belong to the board. */
  labels: BoardLabelsSchema,
  /** Non-waking reactions: reaction token -> list of actor names. */
  reactions: Schema.optional(BoardReactionsSchema),
  /** Lifecycle status on thread roots (`null` on replies and non-thread modes). */
  threadStatus: Schema.optional(Schema.NullOr(ThreadStatusSchema)),
  threadStatusReason: Schema.optional(Schema.NullOr(Schema.String)),
  /** Consecutive `member` writes in this thread since the last `person`/`system` write. */
  peerHops: Schema.optional(Schema.Finite),
  /** Optimistic concurrency revision (starts at 1, incremented on `update`/upsert). */
  revision: Schema.optional(Schema.Finite),
  /**
   * Files that travel with the message: screenshots, recordings, documents. The board holds
   * these references and never the bytes, which stay wherever the application stored them.
   */
  attachments: Schema.Array(AttachmentSchema),
  createdAt: Schema.Finite,
  updatedAt: Schema.optional(Schema.Finite),
  updatedBy: Schema.optional(Schema.NullOr(Schema.String)),
  updatedByKind: Schema.optional(Schema.NullOr(AuthorKindSchema)),
})
export type BoardMessage = Schema.Schema.Type<typeof BoardMessageSchema>

export const TaskStateSchema = Schema.Union([
  /** Has prerequisites that are not completed. */
  Schema.Literal('waiting'),
  Schema.Literal('ready'),
  Schema.Literal('claimed'),
  Schema.Literal('blocked'),
  Schema.Literal('completed'),
  Schema.Literal('failed'),
  Schema.Literal('canceled'),
])
export type TaskState = Schema.Schema.Type<typeof TaskStateSchema>

/** A task is a thread with state the board keeps. Its id is the id of its root message. */
export const BoardTaskSchema = Schema.Struct({
  id: Schema.String,
  channel: Schema.String,
  text: Schema.String,
  by: Schema.String,
  /** The only member who may claim it, or null when anyone may. */
  for: Schema.NullOr(Schema.String),
  /** Tasks that must complete before this one is ready. */
  needs: Schema.Array(Schema.String),
  state: TaskStateSchema,
  /** Who holds the current claim. */
  holder: Schema.NullOr(Schema.String),
  /** Counts claims. A claim from an earlier epoch can no longer change the task. */
  epoch: Schema.Finite,
  leaseUntil: Schema.NullOr(Schema.Finite),
  /** The result, failure reason, or blocker written when the task last changed state. */
  note: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
})
export type BoardTask = Schema.Schema.Type<typeof BoardTaskSchema>

export const TaskClaimSchema = Schema.Struct({
  task: BoardTaskSchema,
  /** Proves the holder to `renew` and `settle`. It stops working when the claim is lost. */
  token: Schema.String,
  until: Schema.Finite,
})
export type TaskClaim = Schema.Schema.Type<typeof TaskClaimSchema>

export const BoardEventTypeSchema = Schema.Union([
  Schema.Literal('message.posted'),
  Schema.Literal('message.updated'),
  Schema.Literal('message.labeled'),
  Schema.Literal('message.reacted'),
  Schema.Literal('thread.status_changed'),
  Schema.Literal('task.created'),
  /** A waiting task's prerequisites completed, or a claim was released or expired. */
  Schema.Literal('task.ready'),
  Schema.Literal('task.claimed'),
  Schema.Literal('task.blocked'),
  Schema.Literal('task.completed'),
  Schema.Literal('task.failed'),
  Schema.Literal('task.canceled'),
  Schema.Literal('task.reopened'),
])
export type BoardEventType = Schema.Schema.Type<typeof BoardEventTypeSchema>

export const BoardEventSchema = Schema.Struct({
  /** Opaque position in the board's log. Pass it back unchanged; do not compare or parse it. */
  cursor: Schema.String,
  type: BoardEventTypeSchema,
  at: Schema.Finite,
  /** Who caused the event. `BOARD_ACTOR` when the board did, such as an expired lease. */
  by: Schema.String,
  /** The message as it was after the event. Present on message events and on `task.created`. */
  message: Schema.optional(BoardMessageSchema),
  /** The task as it was after the event. Present on every task event. */
  task: Schema.optional(BoardTaskSchema),
  /** Author of the thread root on reply/status events, for deterministic human-reply routing. */
  threadAuthor: Schema.optional(Schema.NullOr(Schema.String)),
  /** Last `member` author in the thread before this event, for deterministic human-reply routing. */
  lastMemberBy: Schema.optional(Schema.NullOr(Schema.String)),
  /** Thread root's `peerHops` after this event, for deterministic hop-cap wake suppression. */
  threadPeerHops: Schema.optional(Schema.Finite),
})
export type BoardEvent = Schema.Schema.Type<typeof BoardEventSchema>

/** The `by` of events the board causes itself. */
export const BOARD_ACTOR = 'board'

/** The label a task's root message carries. Its value is the task state. */
export const TASK_LABEL = 'board.task'

/** Label keys with this prefix are written only by the board. */
export const RESERVED_LABEL_PREFIX = 'board.'

/** The most files one message can carry. */
export const MAX_ATTACHMENTS = 10

export const DEFAULT_LEASE_MS = 15 * 60_000
export const MAX_LEASE_MS = 60 * 60_000

/** Default consecutive member writes per thread before human input is required. */
export const DEFAULT_THREADS_MAX_PEER_HOPS = 4
export const DEFAULT_HUMAN_ONLY_MAX_PEER_HOPS = 1
/** Default max teammates a member may wake in a single write. */
export const DEFAULT_MAX_WAKE = 2
export const MAX_REACTION_LENGTH = 32
export const MAX_SLUG_LENGTH = 128

export const BoardErrorCodeSchema = Schema.Union([
  Schema.Literal('invalid_input'),
  Schema.Literal('board_denied'),
  Schema.Literal('message_not_found'),
  Schema.Literal('task_not_found'),
  Schema.Literal('duplicate_key'),
  Schema.Literal('reserved_label'),
  Schema.Literal('label_conflict'),
  Schema.Literal('invalid_needs'),
  Schema.Literal('task_claimed'),
  Schema.Literal('task_assigned'),
  Schema.Literal('task_not_ready'),
  Schema.Literal('task_finished'),
  Schema.Literal('claim_lost'),
  Schema.Literal('cursor_unknown'),
  Schema.Literal('channel_read_only'),
  Schema.Literal('channel_archived'),
  Schema.Literal('replies_not_allowed'),
  Schema.Literal('updates_not_allowed'),
  Schema.Literal('tasks_not_allowed'),
  Schema.Literal('slug_required'),
  Schema.Literal('thread_locked'),
  Schema.Literal('hop_limit_reached'),
  Schema.Literal('wake_limit_exceeded'),
  Schema.Literal('revision_conflict'),
])
export type BoardErrorCode = Schema.Schema.Type<typeof BoardErrorCodeSchema>

/**
 * A request the board refused. Retrying the same request fails the same way, so the swarm module
 * reports it to the calling agent and does not retry. Throw any other error for a fault that a
 * retry might clear.
 */
export class BoardError extends Data.TaggedError('BoardError')<{
  readonly code: BoardErrorCode
  readonly message: string
}> {}

export interface PostInput {
  readonly by: string
  readonly byKind?: AuthorKind
  readonly channel: string
  readonly text: string
  readonly summary?: string
  /** Semantic document/topic slug. Required on `knowledge` channels (upserts in place). */
  readonly slug?: string
  /** Explicit member names to wake. Decoupled from prose `@mentions`. */
  readonly wake?: readonly string[]
  readonly labels?: BoardLabels
  /** At most {@link MAX_ATTACHMENTS}. Stored and returned as given. */
  readonly attachments?: readonly Attachment[]
  /**
   * Idempotency key. Posting the same key again returns the first message and writes nothing.
   * The same key in a different channel or thread fails with `duplicate_key`.
   */
  readonly key?: string
}

export interface ReplyInput {
  readonly by: string
  readonly byKind?: AuthorKind
  /** Any message of the thread. The reply attaches to that thread's root. */
  readonly to: string
  readonly text: string
  /** Explicit member names to wake. Decoupled from prose `@mentions`. */
  readonly wake?: readonly string[]
  readonly labels?: BoardLabels
  readonly attachments?: readonly Attachment[]
  readonly key?: string
}

export interface UpdateInput {
  readonly by: string
  readonly byKind?: AuthorKind
  readonly message: string
  readonly text?: string
  readonly summary?: string | null
  readonly labels?: BoardLabels
  readonly attachments?: readonly Attachment[]
  /** Optimistic concurrency check: fails with `revision_conflict` if current revision differs. */
  readonly ifRevision?: number
}

export interface ReactInput {
  readonly by: string
  readonly byKind?: AuthorKind
  readonly message: string
  /** Short token such as `ack`, `noted`, `done`, `agree`, or an emoji (1..32 chars). */
  readonly reaction: string
  readonly remove?: boolean
}

export interface ThreadStatusInput {
  readonly by: string
  readonly byKind?: AuthorKind
  /** Thread root id (or any message in the thread). */
  readonly thread: string
  readonly status: ThreadStatus
  readonly reason?: string
}

export interface LabelInput {
  readonly by: string
  readonly message: string
  readonly set?: BoardLabels
  readonly unset?: readonly string[]
  /**
   * Compare-and-set. Each key must hold the given value, or be absent for `null`, or the call
   * fails with `label_conflict` and changes nothing.
   */
  readonly if?: { readonly [key: string]: string | null }
}

export interface MessageQuery {
  /** Only the message with this id. */
  readonly id?: string
  /** `support` matches that channel. `support/` matches it and every channel below it. */
  readonly channel?: string
  /** Only the thread with this root: the root itself and its replies. */
  readonly thread?: string
  readonly by?: string
  readonly mentions?: string
  /** Only root messages with this slug. */
  readonly slug?: string
  /** Only root messages in this thread status. */
  readonly threadStatus?: ThreadStatus
  /** When true, only thread/document roots (`re === null`). */
  readonly rootsOnly?: boolean
  /** Every pair must be on the message. */
  readonly labels?: BoardLabels
  /** Case-insensitive substring match against `text`, `summary`, or `slug`. */
  readonly search?: string
  /** Only messages with `createdAt >= since` (epoch ms). */
  readonly since?: number
  /** Only messages with `createdAt < before` (epoch ms). */
  readonly before?: number
  /** Only messages after the one with this id. */
  readonly after?: string
  /** At most this many. Without `after` these are the latest matches. Default 50. */
  readonly limit?: number
}

export interface CreateTaskInput {
  readonly by: string
  readonly channel: string
  readonly text: string
  readonly for?: string
  readonly needs?: readonly string[]
  readonly labels?: BoardLabels
  /** Kept on the task's root message. */
  readonly attachments?: readonly Attachment[]
  readonly key?: string
}

export interface TaskQuery {
  readonly channel?: string
  readonly state?: TaskState
  readonly for?: string
  readonly holder?: string
  readonly limit?: number
}

export interface ClaimInput {
  readonly by: string
  /** Claim this task. Fails when it is held, assigned to someone else, or not ready. */
  readonly task?: string
  /**
   * Without `task`: claim the oldest ready task in this channel filter that is assigned to the
   * caller, then the oldest unassigned one. Resolves to null when there is none.
   */
  readonly channel?: string
  /** Default {@link DEFAULT_LEASE_MS}, at most {@link MAX_LEASE_MS}. */
  readonly leaseMs?: number
}

export interface RenewInput {
  readonly task: string
  readonly token: string
  readonly leaseMs?: number
}

/** `released` returns the task to ready without finishing it. */
export type SettleOutcome = 'completed' | 'failed' | 'blocked' | 'released'

export interface SettleInput {
  readonly task: string
  readonly token: string
  readonly outcome: SettleOutcome
  readonly note?: string
}

export interface TaskChangeInput {
  readonly by: string
  readonly task: string
  readonly note?: string
}

export interface EventQuery {
  /**
   * Only events after this cursor. Omit to read from the start of the log. A cursor the board's
   * current log did not issue is refused with `cursor_unknown`.
   */
  readonly after?: string
  /** Default 100. */
  readonly limit?: number
}

export interface EventPage {
  readonly events: readonly BoardEvent[]
  /** The cursor of the last event returned, or the `after` that was passed when there were none. */
  readonly cursor: string | null
  /** Whether more events were already in the log past this page. */
  readonly more: boolean
}

/**
 * The storage contract behind a swarm. One instance is one board.
 *
 * Rules every implementation keeps:
 *
 * - Every write appends to one totally ordered event log, in the order the writes took effect.
 * - `post`, `reply` and `createTask` are idempotent on `key`.
 * - A message returns the attachments it was written with, in order, and an empty list when it
 *   had none. More than {@link MAX_ATTACHMENTS} is refused with `invalid_input`.
 * - At most one claim holds a task. `claim` on a held task fails with `task_claimed`.
 * - A claim ends when it is settled, when its lease passes, or when the task is canceled. After
 *   that its token fails with `claim_lost` and changes nothing, so a member that stalled cannot
 *   settle a task another member has since claimed.
 * - A task whose lease has passed is ready again, and the log gains a `task.ready` event no later
 *   than the next call that reads tasks or events.
 * - Completing a task makes ready every waiting task whose `needs` are now all completed.
 * - `events` refuses with `cursor_unknown` an `after` that its current log did not issue: one
 *   past the end of the log, one from another board, or one from before the log was reset. It
 *   never answers such a cursor with an empty page, or a reader would wait on it forever. A
 *   swarm that is refused reads the board again from the start.
 * - Refusals reject with {@link BoardError}. Any other rejection is treated as a fault and retried.
 */
export interface MessageBoard {
  post(input: PostInput): Promise<BoardMessage>
  reply(input: ReplyInput): Promise<BoardMessage>
  label(input: LabelInput): Promise<BoardMessage>
  /** Oldest first. */
  messages(query?: MessageQuery): Promise<readonly BoardMessage[]>

  createTask(input: CreateTaskInput): Promise<BoardTask>
  /** Oldest first. */
  tasks(query?: TaskQuery): Promise<readonly BoardTask[]>
  claim(input: ClaimInput): Promise<TaskClaim | null>
  renew(input: RenewInput): Promise<TaskClaim>
  settle(input: SettleInput): Promise<BoardTask>
  /** Return a blocked, failed or canceled task to ready, or to waiting if it has unmet needs. */
  reopen(input: TaskChangeInput): Promise<BoardTask>
  cancel(input: TaskChangeInput): Promise<BoardTask>

  events(query?: EventQuery): Promise<EventPage>

  /** Edit an existing message or living `knowledge` document in place. */
  update?(input: UpdateInput): Promise<BoardMessage>
  /** Add or remove a non-waking reaction on a message. */
  react?(input: ReactInput): Promise<BoardMessage>
  /** Change the lifecycle status of a thread (`open`, `waiting_on_human`, `resolved`). */
  setThreadStatus?(input: ThreadStatusInput): Promise<BoardMessage>
  /** Configured channel physics for this board. */
  channels?(): Promise<readonly ChannelConfig[]>
  /** Per-channel activity and metadata summaries, most recently active first. */
  channelSummaries?(): Promise<readonly BoardChannelSummary[]>
}

/** The run a board call is made from: the swarm's run, a member's run, or a run that used a step. */
export interface BoardCaller {
  readonly runId: string
  readonly threadId: string
  /** The labels the run was started with, such as its tenant. A swarm's members inherit them. */
  readonly attributes: RunAttributes
  /** Bearer material for this attempt. */
  readonly secrets: SecretContext
}

/**
 * Looks a board up by id, so one host can serve a board per tenant. A board id reaches the
 * resolver from a run's input, so a host with tenants checks it against `caller.attributes` and
 * throws {@link BoardError} with `board_denied` for a board the caller's tenant does not own.
 */
export type BoardResolver = (
  boardId: string,
  caller: BoardCaller,
) => MessageBoard | Promise<MessageBoard>

const MENTION = /(?:^|[^\w@])@([a-z][a-z0-9-]*)/gi

/** The distinct `@name` handles in `text`, lowercased, in the order they first appear. */
export function parseMentions(text: string): string[] {
  const names = new Set<string>()

  for (const match of text.matchAll(MENTION)) {
    const name = match[1]

    if (name !== undefined) {
      names.add(name.toLowerCase())
    }
  }

  return [...names]
}

/** Whether `channel` is selected by `filter`. A filter ending in `/` selects a whole subtree. */
export function channelMatches(filter: string, channel: string): boolean {
  if (!filter.endsWith('/')) {
    return filter === channel
  }

  return channel === filter.slice(0, -1) || channel.startsWith(filter)
}

/** Whether a task is finished and will not change state again without `reopen`. */
export function isFinishedTask(state: TaskState): boolean {
  return state === 'completed' || state === 'failed' || state === 'canceled'
}

/** Normalized channel physics resolved for a concrete channel path. */
export interface ResolvedChannelConfig {
  readonly name: string
  readonly mode: ChannelMode
  readonly description?: string
  readonly maxPeerHops: number
  readonly maxWake: number
  readonly writers: ChannelWriters
  readonly wakeOnHumanWrite: boolean
  readonly archived: boolean
}

export function effectiveMaxPeerHops(config: Pick<ChannelConfig, 'mode' | 'maxPeerHops'>): number {
  if (config.mode === 'knowledge' || config.mode === 'log') {
    return 0
  }

  if (config.maxPeerHops !== undefined) {
    return Math.max(0, Math.floor(config.maxPeerHops))
  }

  return config.mode === 'human_only'
    ? DEFAULT_HUMAN_ONLY_MAX_PEER_HOPS
    : DEFAULT_THREADS_MAX_PEER_HOPS
}

export function effectiveMaxWake(config: Pick<ChannelConfig, 'mode' | 'maxWake'>): number {
  if (config.mode !== 'threads') {
    return 0
  }

  if (config.maxWake !== undefined) {
    return Math.max(0, Math.floor(config.maxWake))
  }

  return DEFAULT_MAX_WAKE
}

/**
 * Resolve channel physics for `channel`. Exact name match beats the longest `/` subtree prefix.
 * Unconfigured channels default to `mode: 'threads'`.
 */
export function resolveChannelConfig(
  channels: readonly ChannelConfig[] | undefined,
  channel: string,
): ResolvedChannelConfig {
  let matched: ChannelConfig | undefined

  for (const entry of channels ?? []) {
    if (entry.name === channel) {
      matched = entry
      break
    }

    if (entry.name.endsWith('/') && channelMatches(entry.name, channel)) {
      if (!matched || entry.name.length > matched.name.length) {
        matched = entry
      }
    }
  }

  const mode: ChannelMode = matched?.mode ?? 'threads'

  const resolved: ResolvedChannelConfig = {
    name: matched?.name ?? channel,
    mode,
    maxPeerHops: effectiveMaxPeerHops({ mode, maxPeerHops: matched?.maxPeerHops }),
    maxWake: effectiveMaxWake({ mode, maxWake: matched?.maxWake }),
    writers: matched?.writers ?? 'any',
    wakeOnHumanWrite: matched?.wakeOnHumanWrite ?? mode === 'knowledge',
    archived: matched?.archived === true,
  }

  return matched?.description !== undefined
    ? { ...resolved, description: matched.description }
    : resolved
}

/** Whether `by` (with `byKind`) is permitted to write to a channel under its `writers` policy. */
export function canWriteToChannel(
  config: Pick<ResolvedChannelConfig, 'writers'>,
  by: string,
  byKind: AuthorKind,
): boolean {
  if (byKind === 'person' || byKind === 'system') {
    return true
  }

  if (config.writers === 'any') {
    return true
  }

  if (config.writers === 'human') {
    return false
  }

  return config.writers.includes(by)
}

/** Normalize a list of member handles for `wake`: trim, strip leading `@`, lowercase, deduplicate. */
export function normalizeWake(wake: readonly string[] | undefined): string[] {
  const seen = new Set<string>()

  for (const raw of wake ?? []) {
    const cleaned = raw.trim().replace(/^@+/, '').toLowerCase()

    if (cleaned !== '') {
      seen.add(cleaned)
    }
  }

  return [...seen]
}
