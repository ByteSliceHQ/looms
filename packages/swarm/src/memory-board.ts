import type { Attachment } from '@looms/agent'

import {
  BOARD_ACTOR,
  BoardError,
  DEFAULT_LEASE_MS,
  MAX_ATTACHMENTS,
  MAX_LEASE_MS,
  MAX_REACTION_LENGTH,
  MAX_SLUG_LENGTH,
  RESERVED_LABEL_PREFIX,
  TASK_LABEL,
  canWriteToChannel,
  channelMatches,
  isFinishedTask,
  normalizeWake,
  parseMentions,
  resolveChannelConfig,
  type AuthorKind,
  type BoardChannelSummary,
  type BoardErrorCode,
  type BoardEvent,
  type BoardEventType,
  type BoardLabels,
  type BoardMessage,
  type BoardTask,
  type ChannelConfig,
  type ClaimInput,
  type MessageBoard,
  type MessageQuery,
  type TaskClaim,
  type TaskQuery,
  type TaskState,
  type ThreadStatus,
} from './board'

export interface MemoryBoardOptions {
  /** Epoch milliseconds. Tests pass a clock they control to expire leases. */
  readonly now?: () => number
  /**
   * Names this board's log inside its cursors, so a cursor from another board, or from before the
   * board was made again, is refused with `cursor_unknown`. Defaults to a random id.
   */
  readonly logId?: string
  /** Optional channel physics configuration enforced on writes. */
  readonly channels?: readonly ChannelConfig[]
}

const DEFAULT_MESSAGE_LIMIT = 50
const DEFAULT_TASK_LIMIT = 100
const DEFAULT_EVENT_LIMIT = 100
const CURSOR_WIDTH = 12
const CHANNEL = /^[\w.-]+(?:\/[\w.-]+)*$/
const SLUG = /^[a-z0-9][a-z0-9/_-]*$/i

function refuse(code: BoardErrorCode, message: string): never {
  throw new BoardError({ code, message })
}

function checkLabels(labels: BoardLabels | undefined): BoardLabels {
  for (const key of Object.keys(labels ?? {})) {
    if (key.startsWith(RESERVED_LABEL_PREFIX)) {
      refuse('reserved_label', `Label "${key}" is reserved for the board`)
    }
  }

  return labels ?? {}
}

function checkAttachments(attachments: readonly Attachment[] | undefined): Attachment[] {
  const files = attachments ?? []

  if (files.length > MAX_ATTACHMENTS) {
    refuse('invalid_input', `A message carries at most ${MAX_ATTACHMENTS} attachments`)
  }

  if (files.some((file) => file.id === '' || file.mediaType === '')) {
    refuse('invalid_input', 'An attachment needs an id and a media type')
  }

  return [...files]
}

function checkSlug(slug: string | undefined): string | null {
  if (slug === undefined) {
    return null
  }

  const normalized = slug.trim().toLowerCase()

  if (normalized === '' || normalized.length > MAX_SLUG_LENGTH || !SLUG.test(normalized)) {
    refuse(
      'invalid_input',
      `Slug "${slug}" must be 1..${MAX_SLUG_LENGTH} characters of letters, digits, "/", "_", or "-"`,
    )
  }

  return normalized
}

function matchesMessage(message: BoardMessage, query: MessageQuery): boolean {
  const needle = query.search?.trim().toLowerCase()

  return (
    (query.id === undefined || message.id === query.id) &&
    (query.channel === undefined || channelMatches(query.channel, message.channel)) &&
    (query.thread === undefined || message.id === query.thread || message.re === query.thread) &&
    (query.by === undefined || message.by === query.by) &&
    (query.mentions === undefined || message.mentions.includes(query.mentions)) &&
    (query.slug === undefined || message.slug === query.slug) &&
    (query.threadStatus === undefined || message.threadStatus === query.threadStatus) &&
    (query.rootsOnly !== true || message.re === null) &&
    (query.since === undefined || message.createdAt >= query.since) &&
    (query.before === undefined || message.createdAt < query.before) &&
    (needle === undefined ||
      needle === '' ||
      message.text.toLowerCase().includes(needle) ||
      (message.summary?.toLowerCase().includes(needle) ?? false) ||
      (message.slug?.toLowerCase().includes(needle) ?? false)) &&
    Object.entries(query.labels ?? {}).every(([key, value]) => message.labels[key] === value)
  )
}

function summarizeHeadline(message: BoardMessage): string {
  const raw = message.summary?.trim() || message.text.split('\n', 1)[0]?.trim() || ''

  return raw.length > 140 ? `${raw.slice(0, 140)}…` : raw
}

function matchesTask(task: BoardTask, query: TaskQuery): boolean {
  return (
    (query.channel === undefined || channelMatches(query.channel, task.channel)) &&
    (query.state === undefined || task.state === query.state) &&
    (query.for === undefined || task.for === query.for) &&
    (query.holder === undefined || task.holder === query.holder)
  )
}

interface Written {
  readonly message: BoardMessage
  readonly created: boolean
}

function slugKey(channel: string, slug: string): string {
  return `${channel}\u0000${slug}`
}

/**
 * A board held in process memory. It is the reference implementation of {@link MessageBoard}:
 * use it in tests and single-process hosts, and read it when writing a durable board.
 */
export function createMemoryBoard(options: MemoryBoardOptions = {}): MessageBoard {
  const now = options.now ?? (() => Date.now())
  const channelConfigs: readonly ChannelConfig[] = [...(options.channels ?? [])]
  const messages = new Map<string, BoardMessage>()
  const tasks = new Map<string, BoardTask>()
  const tokens = new Map<string, string>()
  const keys = new Map<string, string>()
  const slugs = new Map<string, string>()
  const log: BoardEvent[] = []
  const logId = options.logId ?? globalThis.crypto.randomUUID().slice(0, 8)
  let nextId = 0

  function cursorAt(position: number): string {
    return `${logId}.${String(position).padStart(CURSOR_WIDTH, '0')}`
  }

  /** How many events precede the cursor, or null when this log did not issue it. */
  function positionOf(cursor: string): number | null {
    const [owner, digits] = cursor.split('.')
    const position = Number(digits)

    return owner === logId && Number.isInteger(position) && position >= 0 && position <= log.length
      ? position
      : null
  }

  function record(
    type: BoardEventType,
    by: string,
    parts: Pick<
      BoardEvent,
      'message' | 'task' | 'threadAuthor' | 'lastMemberBy' | 'threadPeerHops'
    >,
  ) {
    const cursor = cursorAt(log.length + 1)

    log.push({ cursor, type, at: now(), by, ...parts })
  }

  function findLastMemberInThread(rootId: string): string | null {
    let last: string | null = null

    for (const msg of messages.values()) {
      if ((msg.id === rootId || msg.re === rootId) && msg.byKind === 'member') {
        last = msg.by
      }
    }

    return last
  }

  function saveTask(task: BoardTask): BoardTask {
    tasks.set(task.id, task)

    const root = messages.get(task.id)

    if (root) {
      messages.set(task.id, { ...root, labels: { ...root.labels, [TASK_LABEL]: task.state } })
    }

    return task
  }

  /** Return tasks whose lease has passed to ready. Every public call starts here. */
  function expireLeases(): void {
    const at = now()

    for (const task of tasks.values()) {
      if (task.state === 'claimed' && task.leaseUntil !== null && task.leaseUntil <= at) {
        tokens.delete(task.id)

        const ready = saveTask({
          ...task,
          state: 'ready',
          holder: null,
          leaseUntil: null,
          updatedAt: at,
        })

        record('task.ready', BOARD_ACTOR, { task: ready })
      }
    }
  }

  function call<A>(body: () => A): Promise<A> {
    return new Promise((resolve) => {
      expireLeases()
      resolve(body())
    })
  }

  function requireMessage(id: string): BoardMessage {
    return messages.get(id) ?? refuse('message_not_found', `No message "${id}"`)
  }

  function requireTask(id: string): BoardTask {
    return tasks.get(id) ?? refuse('task_not_found', `No task "${id}"`)
  }

  function write(input: {
    readonly by: string
    readonly byKind: AuthorKind
    readonly channel: string
    readonly text: string
    readonly summary: string | null
    readonly slug: string | null
    readonly re: string | null
    readonly replyTo: string | null
    readonly replyToBy: string | null
    readonly wake: readonly string[]
    readonly threadStatus: ThreadStatus | null
    readonly peerHops: number
    readonly labels: BoardLabels | undefined
    readonly attachments: readonly Attachment[] | undefined
    readonly key: string | undefined
  }): Written {
    if (input.by === '' || input.text === '') {
      refuse('invalid_input', 'A message needs an author and text')
    }

    if (!CHANNEL.test(input.channel)) {
      refuse('invalid_input', `"${input.channel}" is not a channel path`)
    }

    const labels = checkLabels(input.labels)
    const attachments = checkAttachments(input.attachments)

    const existing = input.key === undefined ? undefined : messages.get(keys.get(input.key) ?? '')

    if (existing) {
      if (existing.channel !== input.channel || existing.re !== input.re) {
        refuse('duplicate_key', `Key "${input.key ?? ''}" was already used elsewhere`)
      }

      return { message: existing, created: false }
    }

    nextId += 1
    const at = now()

    const message: BoardMessage = {
      id: `msg_${nextId}`,
      channel: input.channel,
      text: input.text,
      by: input.by,
      byKind: input.byKind,
      re: input.re,
      replyTo: input.replyTo,
      replyToBy: input.replyToBy,
      mentions: parseMentions(input.text),
      wake: [...input.wake],
      slug: input.slug,
      summary: input.summary,
      labels,
      reactions: {},
      threadStatus: input.threadStatus,
      threadStatusReason: null,
      peerHops: input.peerHops,
      revision: 1,
      attachments,
      createdAt: at,
      updatedAt: at,
      updatedBy: input.by,
      updatedByKind: input.byKind,
    }

    messages.set(message.id, message)

    if (input.key !== undefined) {
      keys.set(input.key, message.id)
    }

    if (input.re === null && input.slug !== null) {
      slugs.set(slugKey(input.channel, input.slug), message.id)
    }

    return { message, created: true }
  }

  function needsMet(needs: readonly string[]): boolean {
    return needs.every((id) => tasks.get(id)?.state === 'completed')
  }

  function readyDependents(completedId: string, by: string): void {
    for (const task of tasks.values()) {
      if (task.state === 'waiting' && task.needs.includes(completedId) && needsMet(task.needs)) {
        record('task.ready', by, { task: saveTask({ ...task, state: 'ready', updatedAt: now() }) })
      }
    }
  }

  function lease(task: BoardTask, by: string, leaseMs: number | undefined): TaskClaim {
    const until = now() + Math.min(Math.max(leaseMs ?? DEFAULT_LEASE_MS, 1), MAX_LEASE_MS)
    const epoch = task.epoch + 1
    const token = `${task.id}.${epoch}.${globalThis.crypto.randomUUID()}`

    const claimed = saveTask({
      ...task,
      state: 'claimed',
      holder: by,
      epoch,
      leaseUntil: until,
      updatedAt: now(),
    })

    tokens.set(task.id, token)
    record('task.claimed', by, { task: claimed })

    return { task: claimed, token, until }
  }

  function held(taskId: string, token: string): BoardTask {
    const task = requireTask(taskId)

    if (task.state !== 'claimed' || tokens.get(taskId) !== token) {
      refuse('claim_lost', `The claim on task "${taskId}" is no longer held`)
    }

    return task
  }

  function claimable(input: ClaimInput): BoardTask | null {
    const open = [...tasks.values()].filter(
      (task) =>
        task.state === 'ready' &&
        (input.channel === undefined || channelMatches(input.channel, task.channel)),
    )

    return (
      open.find((task) => task.for === input.by) ?? open.find((task) => task.for === null) ?? null
    )
  }

  return {
    post: (input) =>
      call(() => {
        if (input.by === '' || input.text === '') {
          refuse('invalid_input', 'A message needs an author and text')
        }

        if (!CHANNEL.test(input.channel)) {
          refuse('invalid_input', `"${input.channel}" is not a channel path`)
        }

        const byKind: AuthorKind = input.byKind ?? 'person'
        const config = resolveChannelConfig(channelConfigs, input.channel)

        // Check idempotency key first so retries never bump revision or hit transient state checks.
        const existingByKey =
          input.key === undefined ? undefined : messages.get(keys.get(input.key) ?? '')

        if (existingByKey) {
          if (existingByKey.channel !== input.channel || existingByKey.re !== null) {
            refuse('duplicate_key', `Key "${input.key ?? ''}" was already used elsewhere`)
          }

          return existingByKey
        }

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${input.channel}" is archived and does not accept new writes`,
          )
        }

        if (!canWriteToChannel(config, input.by, byKind)) {
          refuse(
            'channel_read_only',
            `Channel "${input.channel}" does not allow writes from "${input.by}"`,
          )
        }

        const mentions = parseMentions(input.text)

        const wake =
          input.wake !== undefined ? normalizeWake(input.wake) : byKind === 'member' ? [] : mentions

        if (byKind === 'member' && wake.length > config.maxWake) {
          refuse(
            'wake_limit_exceeded',
            config.maxWake === 0
              ? `Channel "${input.channel}" (${config.mode}) does not allow members to wake teammates`
              : `Channel "${input.channel}" allows waking at most ${config.maxWake} teammates per message`,
          )
        }

        const slug = checkSlug(input.slug)

        if (config.mode === 'knowledge' && slug === null) {
          refuse(
            'slug_required',
            `Channel "${input.channel}" (knowledge) requires a slug for living documents`,
          )
        }

        const summary = input.summary === undefined ? null : input.summary.trim() || null

        // Living document / deduplicated escalation upsert when (channel, slug) already exists.
        if (slug !== null && (config.mode === 'knowledge' || config.mode === 'human_only')) {
          const existingId = slugs.get(slugKey(input.channel, slug))
          const existingDoc = existingId === undefined ? undefined : messages.get(existingId)

          if (existingDoc) {
            const labels = input.labels ? checkLabels(input.labels) : existingDoc.labels

            const attachments =
              input.attachments !== undefined
                ? checkAttachments(input.attachments)
                : existingDoc.attachments

            const at = now()

            const nextStatus: ThreadStatus | null =
              config.mode === 'human_only'
                ? byKind === 'member'
                  ? 'waiting_on_human'
                  : 'open'
                : null

            const updated: BoardMessage = {
              ...existingDoc,
              text: input.text,
              mentions,
              wake,
              summary: input.summary !== undefined ? summary : (existingDoc.summary ?? null),
              labels,
              attachments,
              threadStatus: nextStatus,
              threadStatusReason: nextStatus === 'open' ? null : existingDoc.threadStatusReason,
              peerHops: byKind === 'member' ? 1 : 0,
              revision: (existingDoc.revision ?? 1) + 1,
              updatedAt: at,
              updatedBy: input.by,
              updatedByKind: byKind,
            }

            messages.set(updated.id, updated)

            if (input.key !== undefined) {
              keys.set(input.key, updated.id)
            }

            record('message.updated', input.by, {
              message: updated,
              threadAuthor: updated.by,
              threadPeerHops: updated.peerHops,
            })

            return updated
          }
        }

        const threadStatus: ThreadStatus | null =
          config.mode === 'threads'
            ? 'open'
            : config.mode === 'human_only'
              ? byKind === 'member'
                ? 'waiting_on_human'
                : 'open'
              : null

        const peerHops =
          config.mode === 'threads' || config.mode === 'human_only'
            ? byKind === 'member'
              ? 1
              : 0
            : 0

        const { message, created } = write({
          by: input.by,
          byKind,
          channel: input.channel,
          text: input.text,
          summary,
          slug,
          re: null,
          replyTo: null,
          replyToBy: null,
          wake,
          threadStatus,
          peerHops,
          labels: input.labels,
          attachments: input.attachments,
          key: input.key,
        })

        if (created) {
          record('message.posted', input.by, {
            message,
            threadAuthor: message.by,
            threadPeerHops: message.peerHops,
          })
        }

        return message
      }),

    reply: (input) =>
      call(() => {
        const target = requireMessage(input.to)
        const rootId = target.re ?? target.id
        const root = requireMessage(rootId)
        const byKind: AuthorKind = input.byKind ?? 'person'
        const config = resolveChannelConfig(channelConfigs, root.channel)

        // Check idempotency key first before mutable thread checks.
        const existingByKey =
          input.key === undefined ? undefined : messages.get(keys.get(input.key) ?? '')

        if (existingByKey) {
          if (existingByKey.channel !== root.channel || existingByKey.re !== rootId) {
            refuse('duplicate_key', `Key "${input.key ?? ''}" was already used elsewhere`)
          }

          return existingByKey
        }

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${root.channel}" is archived and its thread status cannot be changed`,
          )
        }

        if (config.mode === 'knowledge' || config.mode === 'log') {
          refuse(
            'replies_not_allowed',
            `Channel "${root.channel}" (${config.mode}) does not allow replies`,
          )
        }

        if (!canWriteToChannel(config, input.by, byKind)) {
          refuse(
            'channel_read_only',
            `Channel "${root.channel}" does not allow writes from "${input.by}"`,
          )
        }

        const mentions = parseMentions(input.text)

        const wake =
          input.wake !== undefined ? normalizeWake(input.wake) : byKind === 'member' ? [] : mentions

        if (byKind === 'member') {
          if (root.threadStatus === 'waiting_on_human') {
            refuse(
              'thread_locked',
              'This thread is waiting on a human reply. Wait for a human response or use board_react instead.',
            )
          }

          if (root.threadStatus === 'resolved') {
            refuse(
              'thread_locked',
              'This thread is resolved. Wait for it to be reopened or start a new thread if new work is needed.',
            )
          }

          const currentHops = root.peerHops ?? 0

          if (currentHops >= config.maxPeerHops) {
            refuse(
              'hop_limit_reached',
              `Thread reached the ${config.maxPeerHops}-message peer reply limit without human input. Escalate any unresolved decision to a human_only channel or wait for a human reply.`,
            )
          }

          if (wake.length > config.maxWake) {
            refuse(
              'wake_limit_exceeded',
              config.maxWake === 0
                ? `Channel "${root.channel}" (${config.mode}) does not allow members to wake teammates`
                : `Channel "${root.channel}" allows waking at most ${config.maxWake} teammates per reply`,
            )
          }
        }

        const lastMemberBy = findLastMemberInThread(rootId)

        const { message, created } = write({
          by: input.by,
          byKind,
          channel: root.channel,
          text: input.text,
          summary: null,
          slug: null,
          re: rootId,
          replyTo: target.id,
          replyToBy: target.by,
          wake,
          threadStatus: null,
          peerHops: 0,
          labels: input.labels,
          attachments: input.attachments,
          key: input.key,
        })

        if (created) {
          const nextPeerHops = byKind === 'member' ? (root.peerHops ?? 0) + 1 : 0

          const nextStatus: ThreadStatus | null =
            byKind !== 'member' &&
            (root.threadStatus === 'waiting_on_human' || root.threadStatus === 'resolved')
              ? 'open'
              : (root.threadStatus ?? 'open')

          const updatedRoot: BoardMessage = {
            ...root,
            peerHops: nextPeerHops,
            threadStatus: nextStatus,
            threadStatusReason:
              nextStatus === 'open' && root.threadStatus !== 'open'
                ? null
                : (root.threadStatusReason ?? null),
          }

          messages.set(rootId, updatedRoot)

          record('message.posted', input.by, {
            message,
            threadAuthor: root.by,
            lastMemberBy,
            threadPeerHops: nextPeerHops,
          })
        }

        return message
      }),

    update: (input) =>
      call(() => {
        if (input.by === '') {
          refuse('invalid_input', 'An update needs an author')
        }

        const current = requireMessage(input.message)
        const byKind: AuthorKind = input.byKind ?? 'person'
        const config = resolveChannelConfig(channelConfigs, current.channel)

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${current.channel}" is archived and cannot be updated`,
          )
        }

        if (config.mode === 'log') {
          refuse('updates_not_allowed', `Channel "${current.channel}" (log) is append-only`)
        }

        if (!canWriteToChannel(config, input.by, byKind)) {
          refuse(
            'channel_read_only',
            `Channel "${current.channel}" does not allow writes from "${input.by}"`,
          )
        }

        if (config.mode !== 'knowledge' && byKind === 'member' && current.by !== input.by) {
          refuse('updates_not_allowed', `Only "${current.by}" or a person may edit this message`)
        }

        const currentRevision = current.revision ?? 1

        if (input.ifRevision !== undefined && currentRevision !== input.ifRevision) {
          refuse(
            'revision_conflict',
            `Message "${current.id}" is at revision ${currentRevision}, expected ${input.ifRevision}`,
          )
        }

        if (input.text !== undefined && input.text === '') {
          refuse('invalid_input', 'Message text cannot be empty')
        }

        const nextText = input.text ?? current.text

        const nextLabels =
          input.labels !== undefined
            ? {
                ...Object.fromEntries(
                  Object.entries(current.labels).filter(([k]) =>
                    k.startsWith(RESERVED_LABEL_PREFIX),
                  ),
                ),
                ...checkLabels(input.labels),
              }
            : current.labels

        const nextAttachments =
          input.attachments !== undefined
            ? checkAttachments(input.attachments)
            : current.attachments

        const nextSummary =
          input.summary === undefined
            ? (current.summary ?? null)
            : input.summary === null
              ? null
              : input.summary.trim() || null

        const at = now()

        const updated: BoardMessage = {
          ...current,
          text: nextText,
          mentions: parseMentions(nextText),
          summary: nextSummary,
          labels: nextLabels,
          attachments: nextAttachments,
          revision: currentRevision + 1,
          updatedAt: at,
          updatedBy: input.by,
          updatedByKind: byKind,
        }

        messages.set(updated.id, updated)

        record('message.updated', input.by, {
          message: updated,
          threadAuthor: current.re === null ? current.by : requireMessage(current.re).by,
          threadPeerHops:
            current.re === null
              ? (updated.peerHops ?? 0)
              : (requireMessage(current.re).peerHops ?? 0),
        })

        return updated
      }),

    react: (input) =>
      call(() => {
        if (input.by === '') {
          refuse('invalid_input', 'A reaction needs an author')
        }

        const reaction = input.reaction.trim()

        if (reaction === '' || reaction.length > MAX_REACTION_LENGTH) {
          refuse(
            'invalid_input',
            `Reaction must be 1..${MAX_REACTION_LENGTH} non-whitespace characters`,
          )
        }

        const current = requireMessage(input.message)
        const config = resolveChannelConfig(channelConfigs, current.channel)

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${current.channel}" is archived and does not accept reactions`,
          )
        }

        const existing = current.reactions ?? {}
        const actors = new Set(existing[reaction] ?? [])

        if (input.remove === true) {
          actors.delete(input.by)
        } else {
          actors.add(input.by)
        }

        const nextReactions: Record<string, string[]> = {}

        for (const [token, list] of Object.entries(existing)) {
          if (token !== reaction && list.length > 0) {
            nextReactions[token] = [...list]
          }
        }

        if (actors.size > 0) {
          nextReactions[reaction] = [...actors]
        }

        const updated: BoardMessage = {
          ...current,
          reactions: nextReactions,
        }

        messages.set(updated.id, updated)
        record('message.reacted', input.by, { message: updated })

        return updated
      }),

    setThreadStatus: (input) =>
      call(() => {
        if (input.by === '') {
          refuse('invalid_input', 'Changing thread status needs an author')
        }

        const target = requireMessage(input.thread)
        const root = target.re === null ? target : requireMessage(target.re)
        const byKind: AuthorKind = input.byKind ?? 'person'
        const config = resolveChannelConfig(channelConfigs, root.channel)

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${root.channel}" is archived and its thread status cannot be changed`,
          )
        }

        if (config.mode === 'knowledge' || config.mode === 'log') {
          refuse(
            'invalid_input',
            `Channel "${root.channel}" (${config.mode}) does not use thread status`,
          )
        }

        if (
          byKind === 'member' &&
          root.threadStatus === 'waiting_on_human' &&
          input.status === 'open'
        ) {
          refuse('thread_locked', 'Only a human can reopen a thread that is waiting on human input')
        }

        const at = now()

        const updated: BoardMessage = {
          ...root,
          threadStatus: input.status,
          threadStatusReason: input.reason?.trim() || null,
          peerHops: byKind !== 'member' && input.status === 'open' ? 0 : (root.peerHops ?? 0),
          updatedAt: at,
          updatedBy: input.by,
          updatedByKind: byKind,
        }

        messages.set(updated.id, updated)

        record('thread.status_changed', input.by, {
          message: updated,
          threadAuthor: root.by,
          threadPeerHops: updated.peerHops,
        })

        return updated
      }),

    channels: () => call(() => [...channelConfigs]),

    channelSummaries: () =>
      call(() => {
        const stats = new Map<
          string,
          {
            threads: number
            messages: number
            waitingThreads: number
            lastAt: number | null
            lastBy: string | null
            lastSummary: string | null
          }
        >()

        for (const config of channelConfigs) {
          if (!config.name.endsWith('/')) {
            stats.set(config.name, {
              threads: 0,
              messages: 0,
              waitingThreads: 0,
              lastAt: null,
              lastBy: null,
              lastSummary: null,
            })
          }
        }

        for (const message of messages.values()) {
          const entry = stats.get(message.channel) ?? {
            threads: 0,
            messages: 0,
            waitingThreads: 0,
            lastAt: null,
            lastBy: null,
            lastSummary: null,
          }

          entry.messages += 1

          if (message.re === null) {
            entry.threads += 1

            if (message.threadStatus === 'waiting_on_human') {
              entry.waitingThreads += 1
            }
          }

          const messageAt = message.updatedAt ?? message.createdAt

          if (entry.lastAt === null || messageAt >= entry.lastAt) {
            entry.lastAt = messageAt
            entry.lastBy = message.updatedBy ?? message.by
            entry.lastSummary = summarizeHeadline(message)
          }

          stats.set(message.channel, entry)
        }

        const summaries: BoardChannelSummary[] = [...stats.entries()].map(([channel, entry]) => {
          const config = resolveChannelConfig(channelConfigs, channel)

          let summary: BoardChannelSummary = {
            channel,
            mode: config.mode,
            threads: entry.threads,
            messages: entry.messages,
            waitingThreads: entry.waitingThreads,
            lastAt: entry.lastAt,
            lastBy: entry.lastBy,
            lastSummary: entry.lastSummary,
          }

          if (config.description !== undefined) {
            summary = { ...summary, description: config.description }
          }

          if (config.archived) {
            summary = { ...summary, archived: true }
          }

          return summary
        })

        return summaries.toSorted((left, right) => {
          if (left.lastAt !== null && right.lastAt !== null && left.lastAt !== right.lastAt) {
            return right.lastAt - left.lastAt
          }

          if (left.lastAt !== null && right.lastAt === null) {
            return -1
          }

          if (left.lastAt === null && right.lastAt !== null) {
            return 1
          }

          return left.channel.localeCompare(right.channel)
        })
      }),

    label: (input) =>
      call(() => {
        const message = requireMessage(input.message)
        const config = resolveChannelConfig(channelConfigs, message.channel)

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${message.channel}" is archived and its labels cannot be changed`,
          )
        }

        const set = checkLabels(input.set)

        for (const key of input.unset ?? []) {
          checkLabels({ [key]: '' })
        }

        for (const [key, expected] of Object.entries(input.if ?? {})) {
          if ((message.labels[key] ?? null) !== expected) {
            refuse('label_conflict', `Label "${key}" is not ${expected ?? 'unset'}`)
          }
        }

        const dropped = new Set(input.unset)

        const kept = Object.fromEntries(
          Object.entries(message.labels).filter(([key]) => !dropped.has(key)),
        )

        const labeled = { ...message, labels: { ...kept, ...set } }

        messages.set(labeled.id, labeled)
        record('message.labeled', input.by, { message: labeled })

        return labeled
      }),

    messages: (query = {}) =>
      call(() => {
        const limit = Math.max(0, Math.trunc(query.limit ?? DEFAULT_MESSAGE_LIMIT))

        if (limit === 0) {
          return []
        }

        const all = [...messages.values()]
        const start = query.after === undefined ? 0 : all.indexOf(requireMessage(query.after)) + 1
        const matched = all.slice(start).filter((message) => matchesMessage(message, query))

        return query.after === undefined ? matched.slice(-limit) : matched.slice(0, limit)
      }),

    createTask: (input) =>
      call(() => {
        const existingByKey =
          input.key === undefined ? undefined : messages.get(keys.get(input.key) ?? '')

        if (existingByKey) {
          if (existingByKey.channel !== input.channel || existingByKey.re !== null) {
            refuse('duplicate_key', `Key "${input.key ?? ''}" was already used elsewhere`)
          }

          return (
            tasks.get(existingByKey.id) ??
            refuse('duplicate_key', `Key "${input.key ?? ''}" belongs to a plain message`)
          )
        }

        const config = resolveChannelConfig(channelConfigs, input.channel)

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${input.channel}" is archived and does not allow tasks`,
          )
        }

        if (config.mode !== 'threads') {
          refuse(
            'tasks_not_allowed',
            `Channel "${input.channel}" (${config.mode}) does not allow tasks`,
          )
        }

        const needs = [...new Set(input.needs)]

        for (const id of needs) {
          if (!tasks.has(id)) {
            refuse('invalid_needs', `Task "${id}" does not exist`)
          }
        }

        const { message, created } = write({
          by: input.by,
          byKind: 'member',
          channel: input.channel,
          text: input.text,
          summary: null,
          slug: null,
          re: null,
          replyTo: null,
          replyToBy: null,
          wake: parseMentions(input.text),
          threadStatus: 'open',
          peerHops: 0,
          labels: input.labels,
          attachments: input.attachments,
          key: input.key,
        })

        if (!created) {
          return (
            tasks.get(message.id) ??
            refuse('duplicate_key', `Key "${input.key ?? ''}" belongs to a plain message`)
          )
        }

        const state: TaskState = needsMet(needs) ? 'ready' : 'waiting'

        const task = saveTask({
          id: message.id,
          channel: message.channel,
          text: message.text,
          by: message.by,
          for: input.for ?? null,
          needs,
          state,
          holder: null,
          epoch: 0,
          leaseUntil: null,
          note: null,
          createdAt: message.createdAt,
          updatedAt: message.createdAt,
        })

        record('task.created', input.by, { message: requireMessage(task.id), task })

        return task
      }),

    tasks: (query = {}) =>
      call(() => {
        const limit = Math.max(0, Math.trunc(query.limit ?? DEFAULT_TASK_LIMIT))

        return limit === 0
          ? []
          : [...tasks.values()].filter((task) => matchesTask(task, query)).slice(0, limit)
      }),

    claim: (input) =>
      call(() => {
        if (input.task === undefined) {
          const next = claimable(input)

          return next ? lease(next, input.by, input.leaseMs) : null
        }

        const task = requireTask(input.task)

        if (task.state === 'claimed') {
          refuse('task_claimed', `Task "${task.id}" is held by ${task.holder ?? 'someone'}`)
        }

        if (isFinishedTask(task.state)) {
          refuse('task_finished', `Task "${task.id}" is ${task.state}`)
        }

        if (task.state !== 'ready') {
          refuse('task_not_ready', `Task "${task.id}" is ${task.state}`)
        }

        if (task.for !== null && task.for !== input.by) {
          refuse('task_assigned', `Task "${task.id}" is assigned to ${task.for}`)
        }

        return lease(task, input.by, input.leaseMs)
      }),

    renew: (input) =>
      call(() => {
        const task = held(input.task, input.token)
        const until = now() + Math.min(Math.max(input.leaseMs ?? DEFAULT_LEASE_MS, 1), MAX_LEASE_MS)

        return {
          task: saveTask({ ...task, leaseUntil: until, updatedAt: now() }),
          token: input.token,
          until,
        }
      }),

    settle: (input) =>
      call(() => {
        const task = held(input.task, input.token)
        const by = task.holder ?? BOARD_ACTOR

        tokens.delete(task.id)

        const settled = saveTask({
          ...task,
          state: input.outcome === 'released' ? 'ready' : input.outcome,
          holder: null,
          leaseUntil: null,
          note: input.note ?? null,
          updatedAt: now(),
        })

        record(input.outcome === 'released' ? 'task.ready' : `task.${input.outcome}`, by, {
          task: settled,
        })

        if (settled.state === 'completed') {
          readyDependents(settled.id, by)
        }

        return settled
      }),

    reopen: (input) =>
      call(() => {
        const task = requireTask(input.task)
        const config = resolveChannelConfig(channelConfigs, task.channel)

        if (config.archived) {
          refuse(
            'channel_archived',
            `Channel "${task.channel}" is archived and tasks cannot be reopened`,
          )
        }

        if (task.state !== 'blocked' && !isFinishedTask(task.state)) {
          refuse('task_not_ready', `Task "${task.id}" is ${task.state} and cannot be reopened`)
        }

        const reopened = saveTask({
          ...task,
          state: needsMet(task.needs) ? 'ready' : 'waiting',
          note: input.note ?? null,
          updatedAt: now(),
        })

        record('task.reopened', input.by, { task: reopened })

        return reopened
      }),

    cancel: (input) =>
      call(() => {
        const task = requireTask(input.task)

        if (isFinishedTask(task.state)) {
          refuse('task_finished', `Task "${task.id}" is ${task.state}`)
        }

        tokens.delete(task.id)

        const canceled = saveTask({
          ...task,
          state: 'canceled',
          holder: null,
          leaseUntil: null,
          note: input.note ?? null,
          updatedAt: now(),
        })

        record('task.canceled', input.by, { task: canceled })

        return canceled
      }),

    events: (query = {}) =>
      call(() => {
        const limit = Math.max(0, Math.trunc(query.limit ?? DEFAULT_EVENT_LIMIT))
        const start = query.after === undefined ? 0 : positionOf(query.after)

        if (start === null) {
          refuse('cursor_unknown', `"${query.after ?? ''}" is not a cursor of this board's log`)
        }

        const events = log.slice(start, start + limit)

        return {
          events,
          cursor: events.at(-1)?.cursor ?? query.after ?? null,
          more: start + events.length < log.length,
        }
      }),
  }
}
