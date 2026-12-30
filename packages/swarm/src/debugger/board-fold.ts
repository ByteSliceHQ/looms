import { Option, Schema } from 'effect'

import { defineLiveFold } from '@looms/react'

import {
  BoardEventSchema,
  BoardMessageSchema,
  BoardTaskSchema,
  type BoardEvent,
  type BoardMessage,
  type BoardTask,
} from '../board'
import { BoardPulledPayloadSchema, SwarmRestartedPayloadSchema } from '../events'
import type { SwarmRosterEntry } from '../projections'

const SwarmBoardSchema = Schema.Struct({
  /** The board the swarm follows, or null before its first pull. */
  board: Schema.NullOr(Schema.String),
  /** The pull the swarm waits for next. A page for any other pull is one the swarm ignored. */
  pulls: Schema.Finite,
  /** Board events in log order. */
  events: Schema.Array(BoardEventSchema),
  /** Cursors already folded, so a page read again adds nothing twice. */
  cursors: Schema.Record(Schema.String, Schema.Boolean),
  /** Latest snapshot of every message, keyed by id. */
  messages: Schema.Record(Schema.String, BoardMessageSchema),
  /** Message ids in the order the board first showed them. */
  messageOrder: Schema.Array(Schema.String),
  /** Latest snapshot of every task, keyed by id. */
  tasks: Schema.Record(Schema.String, BoardTaskSchema),
  /** Task ids in the order the board first showed them. */
  taskOrder: Schema.Array(Schema.String),
})

export type SwarmBoard = Schema.Schema.Type<typeof SwarmBoardSchema>

export const emptyBoard: SwarmBoard = {
  board: null,
  pulls: 0,
  events: [],
  cursors: {},
  messages: {},
  messageOrder: [],
  tasks: {},
  taskOrder: [],
}

const decodePulled = Schema.decodeUnknownOption(BoardPulledPayloadSchema)
const decodeRestarted = Schema.decodeUnknownOption(SwarmRestartedPayloadSchema)

/**
 * Fold board events into the board they came from: the latest snapshot per message or task id,
 * each event once by cursor. Shared by the run's live fold and by a live board reader.
 *
 * Linear in the page: each collection is copied at most once per call and the copies are
 * mutated in place, so replaying a long board page by page stays cheap. Returns `state` itself
 * when the page adds nothing and names the board `state` already follows.
 */
export function applyEvents(
  state: SwarmBoard,
  boardId: string,
  events: readonly BoardEvent[],
): SwarmBoard {
  const known = state.cursors
  const seen = new Set<string>()
  const fresh: BoardEvent[] = []

  for (const event of events) {
    if (known[event.cursor] === true || seen.has(event.cursor)) {
      continue
    }

    seen.add(event.cursor)
    fresh.push(event)
  }

  if (fresh.length === 0) {
    return state.board === boardId ? state : { ...state, board: boardId }
  }

  const cursors = { ...known }
  let messages: Record<string, BoardMessage> | undefined
  let messageOrder: string[] | undefined
  let tasks: Record<string, BoardTask> | undefined
  let taskOrder: string[] | undefined

  for (const event of fresh) {
    cursors[event.cursor] = true

    if (event.message) {
      messages ??= { ...state.messages }

      if (!(event.message.id in messages)) {
        messageOrder ??= [...state.messageOrder]
        messageOrder.push(event.message.id)
      }

      messages[event.message.id] = event.message
    }

    if (event.task) {
      tasks ??= { ...state.tasks }

      if (!(event.task.id in tasks)) {
        taskOrder ??= [...state.taskOrder]
        taskOrder.push(event.task.id)
      }

      tasks[event.task.id] = event.task
    }
  }

  return {
    ...state,
    board: boardId,
    cursors,
    events: [...state.events, ...fresh],
    messages: messages ?? state.messages,
    messageOrder: messageOrder ?? state.messageOrder,
    tasks: tasks ?? state.tasks,
    taskOrder: taskOrder ?? state.taskOrder,
  }
}

/**
 * The board as the swarm has read it, folded from the pages its `swarm.board.pulled` events
 * carry. Each board event holds a snapshot of its message or task, so the latest snapshot per id
 * is the current one. Pages the swarm ignored are skipped the way the swarm skips them. A page
 * read from the start of a reset log, or from another board, starts the board over.
 */
export const swarmBoard = defineLiveFold({
  name: 'swarmBoard',
  shape: SwarmBoardSchema,
  initialState: emptyBoard,
  reduce(state, event) {
    if (event.type === 'swarm.restarted') {
      // The swarm ignores a pull still in flight when it restarts.
      const restarted = Option.getOrUndefined(decodeRestarted(event.payload))
      const board = restarted?.board ?? state.board

      return board === state.board
        ? { ...state, pulls: state.pulls + 1 }
        : { ...emptyBoard, board, pulls: state.pulls + 1 }
    }

    if (event.type !== 'swarm.board.pulled') {
      return state
    }

    const page = Option.getOrUndefined(decodePulled(event.payload))

    if (!page || page.pull !== state.pulls) {
      return state
    }

    const base =
      page.reset === true || (state.board !== null && page.board !== state.board)
        ? { ...emptyBoard, pulls: state.pulls }
        : state

    return applyEvents({ ...base, pulls: state.pulls + 1 }, page.board, page.events)
  },
})

export interface BoardThread {
  readonly root: BoardMessage
  readonly replies: readonly BoardMessage[]
}

export interface BoardChannel {
  readonly channel: string
  readonly threads: readonly BoardThread[]
}

function pushTo(groups: Map<string, BoardMessage[]>, key: string, message: BoardMessage): void {
  const group = groups.get(key)

  if (group) {
    group.push(message)
  } else {
    groups.set(key, [message])
  }
}

/** Messages grouped by channel, each thread its root and then its replies, oldest first. */
export function boardThreads(board: SwarmBoard): readonly BoardChannel[] {
  const roots = new Map<string, BoardMessage[]>()
  const replies = new Map<string, BoardMessage[]>()
  const orphans: BoardMessage[] = []

  for (const id of board.messageOrder) {
    const message = board.messages[id]

    if (!message) {
      continue
    }

    if (message.re === null) {
      pushTo(roots, message.channel, message)
    } else if (message.re in board.messages) {
      pushTo(replies, message.re, message)
    } else {
      // The board showed a reply whose root came before the swarm's cursor.
      orphans.push(message)
    }
  }

  for (const message of orphans) {
    pushTo(roots, message.channel, message)
  }

  return [...roots.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([channel, messages]) => ({
      channel,
      threads: messages.map((root) => ({ root, replies: replies.get(root.id) ?? [] })),
    }))
}

export const TASK_STATE_ORDER = [
  'waiting',
  'ready',
  'claimed',
  'blocked',
  'completed',
  'failed',
  'canceled',
] as const satisfies readonly BoardTask['state'][]

export interface BoardTaskGroup {
  readonly state: BoardTask['state']
  readonly tasks: readonly BoardTask[]
}

/** Tasks grouped by state, open work first, each group oldest first. Empty groups are left out. */
export function boardTaskGroups(board: SwarmBoard): readonly BoardTaskGroup[] {
  const tasks = board.taskOrder.flatMap((id) => {
    const task = board.tasks[id]
    return task ? [task] : []
  })

  return TASK_STATE_ORDER.map((state) => ({
    state,
    tasks: tasks.filter((task) => task.state === state),
  })).filter((group) => group.tasks.length > 0)
}

/**
 * Reconstruct the board as it stood after the first `eventCount` events in its log. Used for
 * time-travel replay across threads, tasks, timeline, and the communication map.
 */
export function boardAt(board: SwarmBoard, eventCount: number): SwarmBoard {
  const clamped = Math.max(0, Math.min(Math.trunc(eventCount), board.events.length))

  if (clamped === board.events.length) {
    return board
  }

  return applyEvents(emptyBoard, board.board ?? '', board.events.slice(0, clamped))
}

/** Resolve the exact board events recorded on an activation's `cursors`, in log order. */
export function activationEvents(
  board: SwarmBoard,
  cursors: readonly string[] | undefined,
): readonly BoardEvent[] {
  if (!cursors || cursors.length === 0) {
    return []
  }

  const wanted = new Set(cursors)

  return board.events.filter((event) => wanted.has(event.cursor))
}

export interface CommunicationActor {
  readonly name: string
  readonly isMember: boolean
  readonly messages: number
  readonly wakesSent: number
  readonly wakesReceived: number
  readonly tasksClaimed: number
  readonly tasksCompleted: number
}

export interface CommunicationChannel {
  readonly name: string
  readonly messages: number
  readonly threads: number
  readonly waitingThreads: number
}

export interface CommunicationEdge {
  readonly from: string
  readonly to: string
  readonly kind: 'channel' | 'wake' | 'task'
  readonly count: number
  readonly lastAt: number
}

export interface CommunicationGraph {
  readonly actors: readonly CommunicationActor[]
  readonly channels: readonly CommunicationChannel[]
  readonly edges: readonly CommunicationEdge[]
  readonly stats: {
    readonly totalMessages: number
    readonly totalWakes: number
    readonly totalTasks: number
    readonly reactions: number
    readonly maxPeerHopsSeen: number
  }
}

/**
 * Derive a swarm communication graph and telemetry summary from a board's event log.
 * Captures actor-to-channel posts, explicit member wakes, and task handoffs.
 */
export function boardCommunicationGraph(
  board: SwarmBoard,
  roster: readonly SwarmRosterEntry[] = [],
): CommunicationGraph {
  const memberSet = new Set(roster.map((entry) => entry.name))
  const rosterByName = new Map(roster.map((entry) => [entry.name, entry]))

  const canWakeTarget = (
    senderName: string,
    senderKind: BoardMessage['byKind'],
    target: string,
  ): boolean => {
    if (senderKind !== undefined && senderKind !== 'member') {
      return true
    }

    const senderEntry = rosterByName.get(senderName)

    if (!senderEntry || senderEntry.canWake === undefined) {
      return true
    }

    return senderEntry.canWake.includes(target)
  }

  const actorMap = new Map<
    string,
    {
      isMember: boolean
      messages: number
      wakesSent: number
      wakesReceived: number
      tasksClaimed: number
      tasksCompleted: number
    }
  >()

  const channelMap = new Map<
    string,
    { messages: number; threads: number; waitingThreads: number }
  >()

  const edgeMap = new Map<
    string,
    { from: string; to: string; kind: 'channel' | 'wake' | 'task'; count: number; lastAt: number }
  >()

  const ensureActor = (name: string, isMemberHint?: boolean) => {
    const existing = actorMap.get(name)

    if (existing) {
      if (isMemberHint === true) {
        existing.isMember = true
      }

      return existing
    }

    const created = {
      isMember: isMemberHint ?? memberSet.has(name),
      messages: 0,
      wakesSent: 0,
      wakesReceived: 0,
      tasksClaimed: 0,
      tasksCompleted: 0,
    }

    actorMap.set(name, created)

    return created
  }

  const bumpEdge = (from: string, to: string, kind: 'channel' | 'wake' | 'task', at: number) => {
    const key = `${kind}:${from}->${to}`
    const existing = edgeMap.get(key)

    if (existing) {
      existing.count += 1
      existing.lastAt = Math.max(existing.lastAt, at)
    } else {
      edgeMap.set(key, { from, to, kind, count: 1, lastAt: at })
    }
  }

  for (const entry of roster) {
    ensureActor(entry.name, true)
  }

  let totalMessages = 0
  let totalWakes = 0
  let totalTasks = 0
  let reactions = 0
  let maxPeerHopsSeen = 0

  for (const event of board.events) {
    if (event.type === 'message.posted' && event.message) {
      const msg = event.message
      const sender = ensureActor(msg.by, msg.byKind === 'member' ? true : undefined)

      sender.messages += 1
      totalMessages += 1

      const ch = channelMap.get(msg.channel) ?? { messages: 0, threads: 0, waitingThreads: 0 }

      ch.messages += 1

      if (msg.re === null) {
        ch.threads += 1
      }

      channelMap.set(msg.channel, ch)
      bumpEdge(msg.by, msg.channel, 'channel', event.at)

      const hops = event.threadPeerHops ?? msg.peerHops ?? 0

      if (hops > maxPeerHopsSeen) {
        maxPeerHopsSeen = hops
      }

      const wakes = msg.wake ?? msg.mentions

      for (const target of wakes) {
        if (target === msg.by || !canWakeTarget(msg.by, msg.byKind, target)) {
          continue
        }

        sender.wakesSent += 1
        ensureActor(target, true).wakesReceived += 1
        totalWakes += 1
        bumpEdge(msg.by, target, 'wake', event.at)
      }
    } else if (event.type === 'message.updated' && event.message) {
      const msg = event.message
      const editor = msg.updatedBy ?? msg.by
      const editorKind = msg.updatedByKind ?? msg.byKind

      ensureActor(editor, editorKind === 'member' ? true : undefined)

      if (!channelMap.has(msg.channel)) {
        channelMap.set(msg.channel, { messages: 0, threads: 0, waitingThreads: 0 })
      }
    } else if (event.type === 'message.reacted') {
      reactions += 1
    } else if (event.type === 'task.created' && event.task) {
      totalTasks += 1
      const sender = ensureActor(event.task.by)

      if (!channelMap.has(event.task.channel)) {
        channelMap.set(event.task.channel, { messages: 0, threads: 0, waitingThreads: 0 })
      }

      bumpEdge(event.task.by, event.task.channel, 'channel', event.at)

      if (
        event.task.for &&
        event.task.for !== event.task.by &&
        canWakeTarget(event.task.by, event.message?.byKind, event.task.for)
      ) {
        sender.wakesSent += 1
        ensureActor(event.task.for, true).wakesReceived += 1
        bumpEdge(event.task.by, event.task.for, 'task', event.at)
      }
    } else if (event.type === 'task.claimed' && event.task) {
      ensureActor(event.by, true).tasksClaimed += 1
    } else if (event.type === 'task.completed' && event.task) {
      ensureActor(event.by, true).tasksCompleted += 1
    }
  }

  for (const id of board.messageOrder) {
    const msg = board.messages[id]

    if (msg && msg.re === null && msg.threadStatus === 'waiting_on_human') {
      const ch = channelMap.get(msg.channel)

      if (ch) {
        ch.waitingThreads += 1
      }
    }
  }

  const actors: CommunicationActor[] = [...actorMap.entries()]
    .map(([name, info]) => ({ name, ...info }))
    .toSorted(
      (left, right) => right.messages - left.messages || left.name.localeCompare(right.name),
    )

  const channels: CommunicationChannel[] = [...channelMap.entries()]
    .map(([name, info]) => ({ name, ...info }))
    .toSorted(
      (left, right) => right.messages - left.messages || left.name.localeCompare(right.name),
    )

  const edges: CommunicationEdge[] = [...edgeMap.values()].toSorted(
    (left, right) => right.count - left.count,
  )

  return {
    actors,
    channels,
    edges,
    stats: {
      totalMessages,
      totalWakes,
      totalTasks,
      reactions,
      maxPeerHopsSeen,
    },
  }
}
