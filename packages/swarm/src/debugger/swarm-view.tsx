import { useEffect, useMemo, useState } from 'react'

import {
  cn,
  EmptyState,
  FollowList,
  JsonView,
  ScrollArea,
  StartForm,
  StatusBadge,
  useDebugger,
  type WorkspaceContext,
} from '@looms/debugger'
import { useLiveFold, useProjection, useRunStore } from '@looms/react'

import type { BoardEvent, BoardMessage, BoardTask } from '../board'
import { swarmStatus, type SwarmActivation, type SwarmStatus } from '../projections'
import {
  activationEvents,
  boardAt,
  boardCommunicationGraph,
  boardTaskGroups,
  boardThreads,
  swarmBoard,
  type SwarmBoard,
} from './board-fold'
import { useLiveBoard, type BoardReader } from './board-reader'

export const SWARM_PANES = ['members', 'threads', 'tasks', 'map', 'timeline'] as const
export type SwarmPane = (typeof SWARM_PANES)[number]

const paneLabels: Record<SwarmPane, string> = {
  members: 'Members',
  threads: 'Threads',
  tasks: 'Tasks',
  map: 'Map',
  timeline: 'Timeline',
}

const REPLAY_SPEEDS = [10, 60, 300] as const
type ReplaySpeed = (typeof REPLAY_SPEEDS)[number]

export const DEFAULT_POLL_MS = 2000

/** Where the board panes come from. */
export interface SwarmBoardSource {
  /**
   * A reader for the swarm's whole board, by board id. With one, the board panes show every
   * event on the board, including posts from before this run, and follow it live. Without one,
   * they show the board as this run pulled it. Keep the function stable across renders.
   */
  readonly board?: (boardId: string) => BoardReader
  /** How long to wait between reads once the board has nothing new. Default 2000. */
  readonly pollMs?: number
}

/** A workspace that starts a swarm, or watches the one selected, reading the board from `source`. */
export function createSwarmWorkspace(source: SwarmBoardSource) {
  return function SwarmWorkspace(context: WorkspaceContext) {
    return context.runId === undefined ? (
      <StartForm {...context} />
    ) : (
      <SwarmView runId={context.runId} board={source.board} pollMs={source.pollMs} />
    )
  }
}

/** Starts a swarm, or watches the one selected. */
export const SwarmWorkspace = createSwarmWorkspace({})

/**
 * A swarm run and its board. Members come from the run's events. The board comes from `board`
 * when given, and otherwise from the pages the run pulled.
 */
export function SwarmView({
  runId,
  board: readBoard,
  pollMs = DEFAULT_POLL_MS,
}: { runId: string } & SwarmBoardSource) {
  const { openRun } = useDebugger()
  const store = useRunStore(runId)
  const status = useProjection(store, swarmStatus)
  const pulled = useLiveFold(store, swarmBoard)
  const boardId = status.board ?? pulled.board

  const reader = useMemo(
    () => (readBoard === undefined || boardId === null ? null : readBoard(boardId)),
    [readBoard, boardId],
  )

  if (reader === null || boardId === null) {
    return <SwarmPanels status={status} board={pulled} onOpenRun={openRun} />
  }

  return (
    <LiveSwarmPanels
      key={boardId}
      reader={reader}
      boardId={boardId}
      pollMs={pollMs}
      status={status}
      pulled={pulled}
      onOpenRun={openRun}
    />
  )
}

function LiveSwarmPanels({
  reader,
  boardId,
  pollMs,
  status,
  pulled,
  onOpenRun,
}: {
  reader: BoardReader
  boardId: string
  pollMs: number
  status: SwarmStatus
  pulled: SwarmBoard
  onOpenRun?: (runId: string) => void
}) {
  const live = useLiveBoard(reader, boardId, pollMs)

  // While the reader fails, show what the run pulled rather than a stale or empty board.
  return live.error === null ? (
    <SwarmPanels status={status} board={live.board} source="live" onOpenRun={onOpenRun} />
  ) : (
    <SwarmPanels
      status={status}
      board={pulled}
      source="pulled"
      boardError={live.error}
      onOpenRun={onOpenRun}
    />
  )
}

/** `live`: the whole board, read from the board itself. `pulled`: as this run pulled it. */
export type SwarmBoardView = 'live' | 'pulled'

const sourceLabels: Record<SwarmBoardView, string> = {
  live: 'whole board · live',
  pulled: 'as this run pulled it',
}

export function SwarmPanels({
  status,
  board,
  onOpenRun,
  initialPane = 'members',
  source = 'pulled',
  boardError = null,
}: {
  status: SwarmStatus
  board: SwarmBoard
  onOpenRun?: (runId: string) => void
  initialPane?: SwarmPane
  /** Which board `board` is, named in the header. */
  source?: SwarmBoardView
  /** Why the live board could not be read, shown in the header. */
  boardError?: string | null
}) {
  const [pane, setPane] = useState<SwarmPane>(initialPane)
  const [replayIndex, setReplayIndex] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState<ReplaySpeed>(60)
  const [skipGaps, setSkipGaps] = useState(true)

  const totalEvents = board.events.length
  const inReplay = replayIndex !== null && totalEvents > 0
  const effectiveIndex = inReplay ? Math.min(replayIndex, totalEvents) : totalEvents

  useEffect(() => {
    if (!playing || !inReplay) {
      return undefined
    }

    if (effectiveIndex >= totalEvents) {
      setPlaying(false)
      return undefined
    }

    const current = board.events[Math.max(0, effectiveIndex - 1)]
    const next = board.events[effectiveIndex]
    const rawDelta = current && next ? Math.max(0, next.at - current.at) : 0
    const scaled = rawDelta / speed

    const delayMs = skipGaps
      ? Math.min(Math.max(scaled, 120), 450)
      : Math.min(Math.max(scaled, 120), 2_000)

    const timer = setTimeout(() => {
      const nextIdx = Math.min(effectiveIndex + 1, totalEvents)

      setReplayIndex(nextIdx)

      if (nextIdx >= totalEvents) {
        setPlaying(false)
      }
    }, delayMs)

    return () => clearTimeout(timer)
  }, [playing, inReplay, effectiveIndex, totalEvents, board.events, speed, skipGaps])

  const displayedBoard = useMemo(
    () => (inReplay ? boardAt(board, effectiveIndex) : board),
    [board, inReplay, effectiveIndex],
  )

  const graph = useMemo(
    () => boardCommunicationGraph(displayedBoard, status.roster),
    [displayedBoard, status.roster],
  )

  const counts: Record<SwarmPane, number> = {
    members: Object.keys(status.members).length,
    threads: displayedBoard.messageOrder.length,
    tasks: displayedBoard.taskOrder.length,
    map: graph.edges.length,
    timeline: displayedBoard.events.length,
  }

  const toggleReplay = () => {
    if (inReplay) {
      setPlaying(false)
      setReplayIndex(null)
    } else if (totalEvents > 0) {
      setReplayIndex(1)
      setPlaying(false)
    }
  }

  const latestEvent = displayedBoard.events.at(-1)

  return (
    <div className="flex h-full min-h-0 flex-col text-xs">
      <div className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <StatusBadge status={status.status} />
        <span className="text-muted-foreground min-w-0 truncate">
          {status.board ?? board.board ?? 'no board yet'}
        </span>
        <span className="text-muted-foreground shrink-0">{sourceLabels[source]}</span>
        <span className="text-muted-foreground ml-auto shrink-0 font-mono tabular-nums">
          gen {status.generation} · {status.eventsRead} read
          {status.resets > 0 ? ` · ${status.resets} resets` : ''}
        </span>
        {totalEvents > 0 ? (
          <button
            type="button"
            onClick={toggleReplay}
            className={cn(
              'border-border rounded border px-2 py-0.5 font-mono text-[10px] transition-colors',
              inReplay
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {inReplay ? 'Live' : 'Replay'}
          </button>
        ) : null}
        {boardError ? (
          <p className="text-status-failed w-full truncate" title={boardError}>
            board unreadable: {boardError}
          </p>
        ) : null}
        {status.error ? (
          <p className="text-status-failed w-full truncate" title={status.error}>
            {status.error}
          </p>
        ) : null}
      </div>
      {inReplay ? (
        <div
          aria-label="Replay controls"
          className="border-border bg-muted/30 flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5"
        >
          <button
            type="button"
            onClick={() => {
              if (effectiveIndex >= totalEvents) {
                setReplayIndex(1)
                setPlaying(true)
              } else {
                setPlaying((was) => !was)
              }
            }}
            className="border-border bg-card hover:bg-accent rounded border px-2 py-0.5 font-medium"
          >
            {playing ? 'Pause' : 'Play'}
          </button>
          <input
            type="range"
            aria-label="Replay position"
            min={0}
            max={totalEvents}
            value={effectiveIndex}
            onChange={(event) => {
              setPlaying(false)
              setReplayIndex(Number(event.target.value))
            }}
            className="min-w-24 flex-1"
          />
          <span className="text-muted-foreground shrink-0 font-mono text-[10px] tabular-nums">
            {effectiveIndex}/{totalEvents}
            {latestEvent ? ` · ${formatTime(latestEvent.at)}` : ''}
          </span>
          <div className="flex items-center gap-1">
            {REPLAY_SPEEDS.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setSpeed(option)}
                className={cn(
                  'rounded px-1.5 py-0.5 font-mono text-[10px]',
                  speed === option
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option}×
              </button>
            ))}
          </div>
          <label className="text-muted-foreground flex items-center gap-1 text-[10px]">
            <input
              type="checkbox"
              checked={skipGaps}
              onChange={(event) => setSkipGaps(event.target.checked)}
            />
            Skip gaps
          </label>
        </div>
      ) : null}
      <div
        role="tablist"
        className="border-border flex shrink-0 flex-wrap gap-1 border-b px-2 py-1.5"
      >
        {SWARM_PANES.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={pane === name}
            onClick={() => setPane(name)}
            className={cn(
              'flex h-6 items-center gap-1.5 rounded-md px-2 font-medium',
              pane === name
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {paneLabels[name]}
            <span className="font-mono text-[10px] tabular-nums opacity-70">{counts[name]}</span>
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-label={paneLabels[pane]} className="flex min-h-0 flex-1 flex-col">
        {pane === 'members' ? (
          <MembersPane status={status} board={displayedBoard} graph={graph} onOpenRun={onOpenRun} />
        ) : null}
        {pane === 'threads' ? <ThreadsPane board={displayedBoard} /> : null}
        {pane === 'tasks' ? <TasksPane board={displayedBoard} /> : null}
        {pane === 'map' ? (
          <MapPane board={displayedBoard} graph={graph} latestEvent={latestEvent} />
        ) : null}
        {pane === 'timeline' ? <TimelinePane board={displayedBoard} /> : null}
      </div>
    </div>
  )
}

function MembersPane({
  status,
  board,
  graph,
  onOpenRun,
}: {
  status: SwarmStatus
  board: SwarmBoard
  graph: ReturnType<typeof boardCommunicationGraph>
  onOpenRun?: (runId: string) => void
}) {
  const [expandedRun, setExpandedRun] = useState<string | null>(null)

  const members = Object.entries(status.members).toSorted(([left], [right]) =>
    left.localeCompare(right),
  )

  const rosterByName = useMemo(
    () => new Map(status.roster.map((entry) => [entry.name, entry])),
    [status.roster],
  )

  const activationsByMember = useMemo(() => {
    const grouped = new Map<string, SwarmActivation[]>()

    for (const act of status.recent) {
      const list = grouped.get(act.member) ?? []
      list.push(act)
      grouped.set(act.member, list)
    }

    return grouped
  }, [status.recent])

  const actorByName = useMemo(
    () => new Map(graph.actors.map((actor) => [actor.name, actor])),
    [graph.actors],
  )

  if (members.length === 0) {
    return (
      <EmptyState title="No members woken yet">
        Members appear once the board wakes them.
      </EmptyState>
    )
  }

  return (
    <ScrollArea className="min-h-0 flex-1">
      <ul className="divide-border divide-y">
        {members.map(([name, member]) => {
          const rosterEntry = rosterByName.get(name)
          const stats = actorByName.get(name)
          const recent = activationsByMember.get(name) ?? []
          const latest = recent.at(-1)
          const triggerEvents = latest ? activationEvents(board, latest.cursors) : []
          const showingProvenance = member.runId !== null && expandedRun === member.runId

          return (
            <li key={name} className="grid gap-1 px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
                <StatusBadge status={member.status} />
              </div>
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>
                  {member.activations} activation{member.activations === 1 ? '' : 's'}
                </span>
                {stats ? (
                  <span>
                    {stats.messages} msg{stats.messages === 1 ? '' : 's'}
                    {stats.wakesSent > 0 ? ` · ${stats.wakesSent} wakes` : ''}
                  </span>
                ) : null}
                {member.lastOutcome ? <span>last {member.lastOutcome}</span> : null}
                {member.runId ? (
                  onOpenRun ? (
                    <button
                      type="button"
                      className="text-foreground truncate font-mono underline-offset-2 hover:underline"
                      onClick={() => onOpenRun(member.runId ?? '')}
                    >
                      {member.runId}
                    </button>
                  ) : (
                    <span className="truncate font-mono">{member.runId}</span>
                  )
                ) : null}
                {member.runId && triggerEvents.length > 0 ? (
                  <button
                    type="button"
                    aria-expanded={showingProvenance}
                    onClick={() => setExpandedRun(showingProvenance ? null : member.runId)}
                    className="text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
                  >
                    {showingProvenance ? 'Hide trigger context' : `Saw ${triggerEvents.length}`}
                  </button>
                ) : null}
              </div>
              {rosterEntry?.canWake !== undefined ? (
                <p className="text-muted-foreground font-mono text-[10px]">
                  canWake:{' '}
                  {rosterEntry.canWake.length === 0
                    ? 'none'
                    : rosterEntry.canWake.map((target) => `@${target}`).join(', ')}
                </p>
              ) : null}
              {showingProvenance ? (
                <div className="border-border bg-muted/30 mt-1 grid gap-1 rounded border p-2">
                  <span className="text-muted-foreground font-mono text-[10px]">
                    Triggering events for {member.runId}
                  </span>
                  {triggerEvents.map((ev) => (
                    <div key={ev.cursor} className="flex items-baseline gap-2 text-[11px]">
                      <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
                        {formatTime(ev.at)}
                      </span>
                      <span className="shrink-0 font-medium">{ev.by}</span>
                      <span className="min-w-0 truncate">{eventSubject(ev)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
              {member.lastError ? (
                <p className="text-status-failed truncate" title={member.lastError}>
                  {member.lastError}
                </p>
              ) : null}
            </li>
          )
        })}
      </ul>
    </ScrollArea>
  )
}

function Labels({ labels }: { labels: BoardMessage['labels'] }) {
  const entries = Object.entries(labels)

  if (entries.length === 0) {
    return null
  }

  return (
    <span className="flex flex-wrap gap-1">
      {entries.map(([key, value]) => (
        <span
          key={key}
          className="bg-muted text-muted-foreground rounded px-1 font-mono text-[10px]"
        >
          {key}={value}
        </span>
      ))}
    </span>
  )
}

function Reactions({ reactions }: { reactions: BoardMessage['reactions'] }) {
  const entries = Object.entries(reactions ?? {}).filter(([, actors]) => actors.length > 0)

  if (entries.length === 0) {
    return null
  }

  return (
    <span className="flex flex-wrap gap-1">
      {entries.map(([token, actors]) => (
        <span
          key={token}
          title={actors.join(', ')}
          className="border-border bg-muted/50 text-muted-foreground rounded-full border px-1.5 font-mono text-[10px]"
        >
          {token} · {actors.length}
        </span>
      ))}
    </span>
  )
}

function MessageItem({ message, reply }: { message: BoardMessage; reply: boolean }) {
  const explicitWakes = message.wake ?? []

  return (
    <div className={cn('grid gap-1', reply && 'border-border ml-3 border-l pl-3')}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-medium">{message.by}</span>
        {message.byKind ? (
          <span className="text-muted-foreground font-mono text-[10px]">{message.byKind}</span>
        ) : null}
        <span className="text-muted-foreground font-mono text-[10px]">
          {formatTime(message.createdAt)}
        </span>
        {message.slug ? (
          <span className="bg-muted text-muted-foreground rounded px-1 font-mono text-[10px]">
            /{message.slug}
            {message.revision !== undefined ? ` rev ${message.revision}` : ''}
          </span>
        ) : null}
        {!reply && message.threadStatus && message.threadStatus !== 'open' ? (
          <StatusBadge status={message.threadStatus} />
        ) : null}
        {!reply && message.peerHops !== undefined && message.peerHops > 0 ? (
          <span className="text-muted-foreground font-mono text-[10px]">
            hops {message.peerHops}
          </span>
        ) : null}
        {reply && message.replyTo && message.replyTo !== message.re ? (
          <span className="text-muted-foreground font-mono text-[10px]">
            ↩ {message.replyToBy ? `@${message.replyToBy}` : message.replyTo}
          </span>
        ) : null}
        {explicitWakes.length > 0 ? (
          <span className="text-foreground truncate font-mono text-[10px]">
            woke {explicitWakes.map((name) => `@${name}`).join(' ')}
          </span>
        ) : null}
        {message.mentions.length > 0 ? (
          <span className="text-muted-foreground truncate">
            → {message.mentions.map((name) => `@${name}`).join(' ')}
          </span>
        ) : null}
      </div>
      {message.summary ? <p className="font-medium">{message.summary}</p> : null}
      <p className="break-words whitespace-pre-wrap">{message.text}</p>
      {message.attachments.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {message.attachments.map((file) => (
            <span
              key={file.id}
              title={file.preview}
              className="border-border bg-muted/40 text-muted-foreground rounded border px-1.5 py-0.5 font-mono text-[10px]"
            >
              {file.name ?? file.id}
              {file.preview ? ` — ${file.preview.slice(0, 48)}` : ''}
            </span>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        <Reactions reactions={message.reactions} />
        <Labels labels={message.labels} />
      </div>
    </div>
  )
}

/** Threads a channel shows at first. A long-lived board can hold thousands. */
export const THREADS_SHOWN = 200

function ThreadsPane({ board }: { board: SwarmBoard }) {
  const channels = useMemo(() => boardThreads(board), [board])
  const [shown, setShown] = useState(THREADS_SHOWN)

  if (channels.length === 0) {
    return (
      <EmptyState title="No messages yet">Messages appear as the swarm reads the board.</EmptyState>
    )
  }

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="grid gap-3 p-3">
        {channels.map(({ channel, threads }) => {
          const hidden = Math.max(0, threads.length - shown)

          return (
            <section key={channel} aria-label={`#${channel}`} className="grid gap-2">
              <h3 className="text-muted-foreground font-mono text-[11px]">#{channel}</h3>
              {hidden > 0 ? (
                <button
                  type="button"
                  onClick={() => setShown(shown + THREADS_SHOWN)}
                  className="text-muted-foreground hover:bg-accent rounded px-1 py-1 text-left"
                >
                  Show older threads ({hidden} hidden)
                </button>
              ) : null}
              {threads.slice(hidden).map(({ root, replies }) => (
                <article
                  key={root.id}
                  className="border-border bg-card grid gap-2 rounded-md border p-2"
                >
                  <MessageItem message={root} reply={false} />
                  {replies.map((message) => (
                    <MessageItem key={message.id} message={message} reply />
                  ))}
                </article>
              ))}
            </section>
          )
        })}
      </div>
    </ScrollArea>
  )
}

function TaskItem({ task }: { task: BoardTask }) {
  const facts = [
    task.holder ? `held by ${task.holder}` : undefined,
    task.leaseUntil === null ? undefined : `lease until ${formatTime(task.leaseUntil)}`,
    task.for ? `for ${task.for}` : undefined,
    task.needs.length > 0 ? `needs ${task.needs.join(', ')}` : undefined,
  ].filter((fact) => fact !== undefined)

  return (
    <li className="border-border bg-card grid gap-1 rounded-md border p-2">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 font-medium break-words">{task.text}</span>
        <span className="text-muted-foreground shrink-0 font-mono text-[10px]">{task.id}</span>
      </div>
      <div className="text-muted-foreground flex flex-wrap gap-x-3">
        <span>
          #{task.channel} by {task.by}
        </span>
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
      </div>
      {task.note ? <p className="break-words whitespace-pre-wrap">{task.note}</p> : null}
    </li>
  )
}

function TasksPane({ board }: { board: SwarmBoard }) {
  const groups = boardTaskGroups(board)

  if (groups.length === 0) {
    return <EmptyState title="No tasks yet">Tasks appear as the swarm reads the board.</EmptyState>
  }

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="grid gap-3 p-3">
        {groups.map(({ state, tasks }) => (
          <section key={state} aria-label={state} className="grid gap-2">
            <h3 className="flex items-center gap-2">
              <StatusBadge status={state} />
              <span className="text-muted-foreground font-mono tabular-nums">{tasks.length}</span>
            </h3>
            <ul className="grid gap-2">
              {tasks.map((task) => (
                <TaskItem key={task.id} task={task} />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </ScrollArea>
  )
}

function MapPane({
  board,
  graph,
  latestEvent,
}: {
  board: SwarmBoard
  graph: ReturnType<typeof boardCommunicationGraph>
  latestEvent: BoardEvent | undefined
}) {
  if (board.events.length === 0) {
    return (
      <EmptyState title="No communication yet">
        Activity across actors and channels appears here as events arrive.
      </EmptyState>
    )
  }

  const width = 440
  const height = 280
  const cx = width / 2
  const cy = height / 2
  const actorRadius = 104
  const channelRadius = graph.channels.length <= 1 ? 0 : 44

  const actorPositions = new Map<string, { x: number; y: number }>()
  const channelPositions = new Map<string, { x: number; y: number }>()

  graph.actors.forEach((actor, index) => {
    const angle = (2 * Math.PI * index) / Math.max(1, graph.actors.length) - Math.PI / 2

    actorPositions.set(actor.name, {
      x: cx + Math.cos(angle) * actorRadius,
      y: cy + Math.sin(angle) * actorRadius,
    })
  })

  graph.channels.forEach((channel, index) => {
    const angle = (2 * Math.PI * index) / Math.max(1, graph.channels.length) - Math.PI / 2

    channelPositions.set(channel.name, {
      x: cx + Math.cos(angle) * channelRadius,
      y: cy + Math.sin(angle) * channelRadius,
    })
  })

  const activeSender = latestEvent?.message?.by ?? latestEvent?.task?.by ?? latestEvent?.by
  const activeChannel = latestEvent?.message?.channel ?? latestEvent?.task?.channel

  const latestWakes =
    latestEvent?.type === 'message.posted' && latestEvent.message
      ? (latestEvent.message.wake ?? latestEvent.message.mentions)
      : []

  const latestTaskFor =
    latestEvent?.type === 'task.created' ? (latestEvent.task?.for ?? null) : null

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="grid gap-3 p-3">
        <div className="border-border bg-card flex flex-wrap gap-x-4 gap-y-1 rounded-md border px-3 py-2 font-mono text-[10px]">
          <span>{graph.stats.totalMessages} messages</span>
          <span>{graph.stats.totalWakes} wakes</span>
          <span>{graph.stats.totalTasks} tasks</span>
          <span>{graph.stats.reactions} reactions</span>
          {graph.stats.maxPeerHopsSeen > 0 ? (
            <span>max hops {graph.stats.maxPeerHopsSeen}</span>
          ) : null}
        </div>
        <div className="border-border bg-card rounded-md border p-2">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label="Swarm communication map"
            className="h-64 w-full"
          >
            {graph.edges.map((edge) => {
              const from = actorPositions.get(edge.from)

              const to =
                edge.kind === 'channel'
                  ? channelPositions.get(edge.to)
                  : actorPositions.get(edge.to)

              if (!from || !to) {
                return null
              }

              const isLatest =
                edge.from === activeSender &&
                (edge.kind === 'channel'
                  ? edge.to === activeChannel
                  : edge.kind === 'wake'
                    ? latestWakes.includes(edge.to)
                    : edge.to === latestTaskFor)

              const strokeWidth = Math.min(4, 1 + Math.log2(edge.count + 1))

              return (
                <line
                  key={`${edge.kind}:${edge.from}->${edge.to}`}
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                  stroke="currentColor"
                  strokeOpacity={isLatest ? 0.85 : edge.kind === 'wake' ? 0.55 : 0.25}
                  strokeWidth={strokeWidth}
                  strokeDasharray={edge.kind === 'wake' ? '4 2' : undefined}
                >
                  <title>{`${edge.from} -> ${edge.kind === 'channel' ? '#' : ''}${edge.to} (${edge.kind}, ${edge.count})`}</title>
                </line>
              )
            })}
            {graph.channels.map((channel) => {
              const pos = channelPositions.get(channel.name)

              if (!pos) {
                return null
              }

              const highlighted = channel.name === activeChannel

              return (
                <g key={`ch:${channel.name}`} transform={`translate(${pos.x}, ${pos.y})`}>
                  <title>{`#${channel.name} (${channel.messages} msgs, ${channel.threads} threads)`}</title>
                  <rect
                    x={-36}
                    y={-10}
                    width={72}
                    height={20}
                    rx={4}
                    fill="currentColor"
                    fillOpacity={highlighted ? 0.2 : 0.08}
                    stroke="currentColor"
                    strokeOpacity={highlighted ? 0.9 : 0.4}
                  />
                  <text
                    textAnchor="middle"
                    y={3}
                    fontSize={9}
                    fill="currentColor"
                    className="font-mono"
                  >
                    #{channel.name.slice(0, 10)}
                  </text>
                </g>
              )
            })}
            {graph.actors.map((actor) => {
              const pos = actorPositions.get(actor.name)

              if (!pos) {
                return null
              }

              const highlighted = actor.name === activeSender
              const radius = Math.min(18, 9 + Math.sqrt(actor.messages) * 2)

              return (
                <g key={`actor:${actor.name}`} transform={`translate(${pos.x}, ${pos.y})`}>
                  <title>{`${actor.name} (${actor.messages} sent, ${actor.wakesSent} wakes sent)`}</title>
                  <circle
                    r={radius}
                    fill="currentColor"
                    fillOpacity={highlighted ? 0.28 : actor.isMember ? 0.14 : 0.06}
                    stroke="currentColor"
                    strokeWidth={highlighted ? 2 : 1}
                    strokeOpacity={highlighted ? 1 : 0.55}
                  />
                  <text
                    textAnchor="middle"
                    y={radius + 12}
                    fontSize={10}
                    fill="currentColor"
                    className="font-mono"
                  >
                    {actor.name}
                  </text>
                </g>
              )
            })}
          </svg>
        </div>
        <div className="grid gap-1">
          {graph.actors.map((actor) => (
            <div
              key={actor.name}
              className="border-border bg-card flex items-center justify-between gap-2 rounded border px-2.5 py-1.5"
            >
              <span className="font-medium">
                {actor.name}
                {actor.isMember ? '' : ' (external)'}
              </span>
              <span className="text-muted-foreground font-mono text-[10px] tabular-nums">
                {actor.messages} sent · {actor.wakesSent}→ / {actor.wakesReceived}← wakes
                {actor.tasksCompleted > 0 ? ` · ${actor.tasksCompleted} done` : ''}
              </span>
            </div>
          ))}
        </div>
      </div>
    </ScrollArea>
  )
}

function eventSubject(event: BoardEvent): string {
  return event.task?.text ?? event.message?.text ?? ''
}

function TimelinePane({ board }: { board: SwarmBoard }) {
  const [open, setOpen] = useState<string | null>(null)

  return (
    <FollowList
      items={board.events}
      getKey={(event) => event.cursor}
      estimateSize={28}
      empty={<EmptyState title="No board events yet">The swarm has not read the board.</EmptyState>}
      renderItem={(event) => (
        <div className="px-2">
          <button
            type="button"
            aria-expanded={open === event.cursor}
            onClick={() => setOpen(open === event.cursor ? null : event.cursor)}
            className="hover:bg-accent flex w-full items-baseline gap-2 rounded px-1 py-1 text-left"
          >
            <span className="text-muted-foreground shrink-0 font-mono text-[10px]">
              {formatTime(event.at)}
            </span>
            <span className="shrink-0 font-mono">{event.type}</span>
            <span className="text-muted-foreground shrink-0">{event.by}</span>
            <span className="min-w-0 truncate">{eventSubject(event)}</span>
          </button>
          {open === event.cursor ? (
            <JsonView value={event} className="border-border mb-1 rounded border p-2" />
          ) : null}
        </div>
      )}
    />
  )
}

function formatTime(at: number): string {
  return new Date(at).toISOString().slice(11, 19)
}
