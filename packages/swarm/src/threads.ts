import { Option, Schema } from 'effect'

import {
  emit,
  invoke,
  parseEffectId,
  type DefinitionStore,
  type RuntimeEffect,
  type ThreadDefinition,
} from '@looms/core'

import {
  BoardEventSchema,
  ChannelConfigSchema,
  channelMatches,
  resolveChannelConfig,
  type BoardEvent,
  type ChannelConfig,
} from './board'
import {
  DEFAULT_ACTIVATION_RETRIES,
  SwarmMemberConfigSchema,
  SwarmStartSchema,
  swarmChannelsError,
  swarmMembersError,
  swarmPollIntervalError,
  toMemberConfig,
  type SwarmDefinition,
  type SwarmMember,
  type SwarmMemberConfig,
} from './definitions'
import { activateEffect, pullEffect } from './effects'
import { swarmModule } from './scope'

/** Board events a member can have queued. Older ones are dropped and counted. */
export const INBOX_LIMIT = 50

export const SwarmMemberStateSchema = Schema.Struct({
  activations: Schema.Finite,
  inbox: Schema.Array(BoardEventSchema),
  batch: Schema.NullOr(Schema.Array(BoardEventSchema)),
  runId: Schema.NullOr(Schema.String),
  delivered: Schema.Array(BoardEventSchema),
  failures: Schema.Finite,
  restUntil: Schema.NullOr(Schema.Finite),
  dropped: Schema.Finite,
  lastError: Schema.NullOr(Schema.String),
})

export interface SwarmMemberState {
  /** How many times this member has been woken. */
  readonly activations: number
  /** Board events waiting for the member's next activation. */
  readonly inbox: readonly BoardEvent[]
  /** The events of an activation that has been decided but has no run yet. */
  readonly batch: readonly BoardEvent[] | null
  /** The member's run in progress. */
  readonly runId: string | null
  /** The events the run in progress was woken for, delivered again if it fails. */
  readonly delivered: readonly BoardEvent[]
  /** Runs that have failed in a row over the same events. */
  readonly failures: number
  /** The member is not woken again before this time. Set when a run of a resting member ends. */
  readonly restUntil: number | null
  /** Events that overflowed the inbox. */
  readonly dropped: number
  readonly lastError: string | null
}

export const SwarmStateSchema = Schema.Struct({
  generation: Schema.Finite,
  definitionName: Schema.String,
  definitionVersion: Schema.String,
  board: Schema.String,
  cursor: Schema.NullOr(Schema.String),
  pulls: Schema.Finite,
  pullFailures: Schema.Finite,
  pullNow: Schema.Boolean,
  nextPullAt: Schema.NullOr(Schema.Finite),
  dirty: Schema.Boolean,
  roster: Schema.Record(Schema.String, SwarmMemberConfigSchema),
  /** Optional channel physics configuration. Absent on snapshots created before channel physics. */
  channels: Schema.optional(Schema.Array(ChannelConfigSchema)),
  instructions: Schema.NullOr(Schema.String),
  pollIntervalMs: Schema.NullOr(Schema.Finite),
  revision: Schema.NullOr(Schema.String),
  members: Schema.Record(Schema.String, SwarmMemberStateSchema),
  paused: Schema.Boolean,
  stopped: Schema.Boolean,
  invalid: Schema.NullOr(Schema.String),
  halted: Schema.Boolean,
})

export interface SwarmState {
  /** Counts the swarm's starts in this run, from 1. `restart()` begins the next one. */
  readonly generation: number
  readonly definitionName: string
  readonly definitionVersion: string
  readonly board: string
  /** How far into the board's event log the swarm has read. */
  readonly cursor: string | null
  /** Completed pulls. Names the next pull, so each pull effect has its own tag. */
  readonly pulls: number
  /** Pulls that have failed in a row since the last one that worked. */
  readonly pullFailures: number
  /** Read the board as soon as possible. */
  readonly pullNow: boolean
  /** Otherwise read it at this time, or not until nudged when null. */
  readonly nextPullAt: number | null
  /** Something may have been written while a pull was in flight, so pull once more after it. */
  readonly dirty: boolean
  /** Active member roster snapshotted into state so replay is independent of definition edits. */
  readonly roster: { readonly [name: string]: SwarmMemberConfig }
  /** Active channel physics configuration. */
  readonly channels?: readonly ChannelConfig[]
  /** Active shared instructions included in every member's activation prompt. */
  readonly instructions: string | null
  /** Active poll interval, or null when the swarm only pulls on a nudge. */
  readonly pollIntervalMs: number | null
  /** Latest host revision tag from `reconfigure`, or null if never set. */
  readonly revision: string | null
  readonly members: { readonly [name: string]: SwarmMemberState }
  /** Wakes nobody and reads nothing until resumed, keeping its cursor and inboxes. */
  readonly paused: boolean
  /** Wakes nobody and reads nothing until restarted. */
  readonly stopped: boolean
  /** Why the swarm cannot go on, such as a board that refused it. It waits for a restart. */
  readonly invalid: string | null
  /** `swarm.halted` has recorded `invalid`. */
  readonly halted: boolean
}

const decodeStart = Schema.decodeUnknownOption(SwarmStartSchema)

const EMPTY_MEMBER: SwarmMemberState = {
  activations: 0,
  inbox: [],
  batch: null,
  runId: null,
  delivered: [],
  failures: 0,
  restUntil: null,
  dropped: 0,
  lastError: null,
}

function listens(member: SwarmMember, channel: string): boolean {
  return (member.channels ?? []).some((filter) => channelMatches(filter, channel))
}

function mayWake(
  event: BoardEvent,
  target: string,
  roster?: Readonly<Record<string, SwarmMemberConfig>>,
): boolean {
  if (!roster) {
    return true
  }

  if (event.message?.byKind !== undefined && event.message.byKind !== 'member') {
    return true
  }

  const author = roster[event.by]

  if (!author || author.canWake === undefined) {
    return true
  }

  return author.canWake.includes(target)
}

/**
 * Whether a board event should wake `member`. A member is never woken by its own writes.
 * Respects channel physics (`threads`, `knowledge`, `human_only`, `log`), decoupled `wake`,
 * member `canWake` topology allowlists, silent events (`message.reacted`, `message.labeled`),
 * and per-thread peer-hop caps.
 */
export function concerns(
  member: SwarmMember,
  event: BoardEvent,
  channels?: readonly ChannelConfig[],
  roster?: Readonly<Record<string, SwarmMemberConfig>>,
): boolean {
  if (event.by === member.name) {
    return false
  }

  if (
    event.type === 'message.reacted' ||
    event.type === 'message.labeled' ||
    event.type === 'thread.status_changed'
  ) {
    return false
  }

  const { message, task } = event
  const wakeAllowed = mayWake(event, member.name, roster)

  if (task) {
    if (event.type === 'task.created' && message && wakeAllowed) {
      const effectiveWake = message.wake ?? message.mentions

      if (effectiveWake.includes(member.name)) {
        return true
      }
    }

    const offered =
      task.state === 'ready' &&
      (event.type === 'task.created' ||
        event.type === 'task.ready' ||
        event.type === 'task.reopened')

    return (
      offered &&
      ((task.for === member.name && wakeAllowed) ||
        (task.for === null && listens(member, task.channel)))
    )
  }

  if (!message || (event.type !== 'message.posted' && event.type !== 'message.updated')) {
    return false
  }

  const config = resolveChannelConfig(channels, message.channel)
  const effectiveWake = wakeAllowed ? (message.wake ?? message.mentions) : []
  const byKind = message.byKind ?? 'person'

  if (config.mode === 'log') {
    return false
  }

  if (config.mode === 'knowledge') {
    if (byKind !== 'person') {
      return false
    }

    return (
      effectiveWake.includes(member.name) ||
      (config.wakeOnHumanWrite && listens(member, message.channel))
    )
  }

  if (config.mode === 'human_only') {
    if (byKind !== 'person') {
      return false
    }

    if (effectiveWake.includes(member.name)) {
      return true
    }

    if (message.re !== null) {
      if (event.threadAuthor && event.threadAuthor !== message.by) {
        return event.threadAuthor === member.name || event.lastMemberBy === member.name
      }

      if (event.lastMemberBy) {
        return event.lastMemberBy === member.name
      }
    }

    return listens(member, message.channel)
  }

  // `threads` mode
  if (event.type === 'message.updated') {
    return false
  }

  if (message.re === null) {
    return effectiveWake.includes(member.name) || listens(member, message.channel)
  }

  // Reply in a `threads` channel
  if (byKind === 'member') {
    if (
      config.maxPeerHops > 0 &&
      event.threadPeerHops !== undefined &&
      event.threadPeerHops >= config.maxPeerHops
    ) {
      return false
    }

    return effectiveWake.includes(member.name)
  }

  // Person or system reply in a `threads` channel
  if (effectiveWake.length > 0) {
    return effectiveWake.includes(member.name)
  }

  if (event.lastMemberBy) {
    return event.lastMemberBy === member.name
  }

  if (event.threadAuthor && event.threadAuthor !== message.by) {
    return event.threadAuthor === member.name || listens(member, message.channel)
  }

  return listens(member, message.channel)
}

function buildRoster(members: readonly SwarmMember[]): SwarmState['roster'] {
  const roster: { [name: string]: SwarmMemberConfig } = {}

  for (const member of members) {
    roster[member.name] = toMemberConfig(member)
  }

  return roster
}

function hasRosterExpansion(previous: SwarmState['roster'], next: SwarmState['roster']): boolean {
  for (const member of Object.values(next)) {
    const prior = previous[member.name]

    if (!prior) {
      return true
    }

    const priorChannels = prior.channels ?? []

    if ((member.channels ?? []).some((channel) => !priorChannels.includes(channel))) {
      return true
    }
  }

  return false
}

function deliver(state: SwarmState, events: readonly BoardEvent[]): SwarmState['members'] {
  const woken = Object.values(state.roster).flatMap((member) => {
    const concerning = events.filter((event) =>
      concerns(member, event, state.channels, state.roster),
    )

    if (concerning.length === 0) {
      return []
    }

    const current = state.members[member.name] ?? EMPTY_MEMBER
    const inbox = [...current.inbox, ...concerning]
    const overflow = Math.max(0, inbox.length - INBOX_LIMIT)

    const next: SwarmMemberState = {
      ...current,
      inbox: inbox.slice(overflow),
      dropped: current.dropped + overflow,
    }

    return [[member.name, next] as const]
  })

  return { ...state.members, ...Object.fromEntries(woken) }
}

/**
 * A member whose run has ended. A run that failed did not deal with what it was woken for, so
 * those events go back to the front of its inbox and wake it again, up to `retries` times in a
 * row. After that they are dropped and counted, and the member waits for something new.
 */
function settled(member: SwarmMemberState, failed: boolean, retries: number): SwarmMemberState {
  const { delivered, failures } = member

  if (!failed || delivered.length === 0) {
    return { ...member, delivered: [], failures: 0 }
  }

  if (failures >= retries) {
    return { ...member, delivered: [], failures: 0, dropped: member.dropped + delivered.length }
  }

  const inbox = [...delivered, ...member.inbox]
  const overflow = Math.max(0, inbox.length - INBOX_LIMIT)

  return {
    ...member,
    delivered: [],
    failures: failures + 1,
    inbox: inbox.slice(overflow),
    dropped: member.dropped + overflow,
  }
}

/** Whether the member is idle with board activity it has not been woken for. */
function waiting(member: SwarmMemberState): boolean {
  return member.batch === null && member.runId === null && member.inbox.length > 0
}

/** When the first resting member with something in its inbox may be woken, if any is resting. */
function nextRestEnd(state: SwarmState): number | null {
  const ends = Object.values(state.members).flatMap((member) =>
    waiting(member) && member.restUntil !== null ? [member.restUntil] : [],
  )

  return ends.length > 0 ? Math.min(...ends) : null
}

/**
 * Turn each idle member's inbox into its next activation. The batch is fixed here, in the
 * reducer, so the activation effect has the same input however often its thread is asked for it.
 */
function cutBatches(state: SwarmState, now: number): SwarmState {
  if (state.stopped || state.paused || state.invalid !== null) {
    return state
  }

  let changed = false
  const members: { [name: string]: SwarmMemberState } = {}

  for (const [name, member] of Object.entries(state.members)) {
    if (waiting(member) && (member.restUntil === null || member.restUntil <= now)) {
      changed = true

      members[name] = {
        ...member,
        activations: member.activations + 1,
        batch: member.inbox,
        inbox: [],
        restUntil: null,
      }
    } else {
      members[name] = member
    }
  }

  return changed ? { ...state, members } : state
}

/** When the swarm reads the board next if nothing asks it to sooner, or null if it waits. */
function nextScheduledPull(state: SwarmState): number | null {
  const times = [state.nextPullAt, nextRestEnd(state)].flatMap((at) => (at === null ? [] : [at]))

  return times.length > 0 ? Math.min(...times) : null
}

/**
 * Ask for a pull now, and for one more after the pull in flight when one may already be reading
 * the board: one asked for now, or a scheduled one whose time has come. That pull may have read
 * the board before whatever prompted this request was written to it.
 */
function requestPull(state: SwarmState, now: number): SwarmState {
  const scheduled = nextScheduledPull(state)
  const inFlight = state.pullNow || (scheduled !== null && scheduled <= now)

  return { ...state, pullNow: true, dirty: state.dirty || inFlight }
}

/** The longest a swarm waits before it tries an unreachable board again. */
export const MAX_PULL_BACKOFF_MS = 15 * 60_000

const PULL_BACKOFF_MS = 30_000

function pullTag(state: SwarmState, when: string): string {
  return `pull:${state.pulls}:${state.pullFailures}:${when}`
}

/** Activation tags of the first generation keep the form they had before generations. */
function activationTag(generation: number, member: string, activation: number): string {
  const tag = `activate:${member}:${activation}`

  return generation > 1 ? `${tag}@${generation}` : tag
}

function unknownDefinition(name: string, version: string): string {
  return `Unknown swarm definition "${name}@${version}"`
}

/**
 * The next generation. Members still mid-run keep their run, so they are not woken again before
 * it ends; everything else about them starts over.
 */
function nextGeneration(
  state: SwarmState,
  restart: { readonly board?: string; readonly after?: string | null },
  known: boolean,
): SwarmState {
  const board = restart.board ?? state.board

  const after =
    restart.after === undefined ? (board === state.board ? state.cursor : null) : restart.after

  const members: { [name: string]: SwarmMemberState } = {}

  for (const [name, member] of Object.entries(state.members)) {
    if (member.runId !== null) {
      members[name] = { ...EMPTY_MEMBER, runId: member.runId }
    }
  }

  return {
    ...state,
    generation: state.generation + 1,
    board,
    cursor: after,
    // A pull still in flight answers for the earlier generation, so it is ignored.
    pulls: state.pulls + 1,
    pullFailures: 0,
    pullNow: true,
    nextPullAt: null,
    dirty: false,
    members,
    paused: false,
    stopped: false,
    invalid: known ? null : unknownDefinition(state.definitionName, state.definitionVersion),
    halted: false,
  }
}

export function createSwarmThread(
  definitions: DefinitionStore<SwarmDefinition>,
): ThreadDefinition<SwarmState> {
  return swarmModule.thread({
    kind: 'swarm',
    shape: SwarmStateSchema,
    input: SwarmStartSchema,
    forgetsCompletedEffects: true,
    // A failed activation is recorded on its member, and the swarm goes on.
    handlesEffectFailures: true,
    initialState: (ctx): SwarmState => {
      const definition = definitions.get(ctx.definitionName, ctx.definitionVersion)
      const start = Option.getOrUndefined(decodeStart(ctx.input))
      const config = start && start !== null ? start : {}

      const base: SwarmState = {
        generation: 1,
        definitionName: ctx.definitionName,
        definitionVersion: ctx.definitionVersion,
        board: config.board ?? ctx.runId,
        cursor: config.after ?? null,
        pulls: 0,
        pullFailures: 0,
        pullNow: true,
        nextPullAt: null,
        dirty: false,
        roster: definition ? buildRoster(definition.members) : {},
        instructions: definition?.instructions ?? null,
        pollIntervalMs: definition ? definition.pollIntervalMs : null,
        revision: null,
        members: {},
        paused: false,
        stopped: false,
        invalid: definition ? null : unknownDefinition(ctx.definitionName, ctx.definitionVersion),
        halted: false,
      }

      return definition?.channels !== undefined
        ? { ...base, channels: [...definition.channels] }
        : base
    },
    step(state, event, ctx) {
      switch (event.type) {
        case 'swarm.board.pulled': {
          if (event.payload.pull !== state.pulls) {
            return state
          }

          return cutBatches(
            {
              ...state,
              cursor: event.payload.cursor,
              pulls: state.pulls + 1,
              pullFailures: 0,
              pullNow: state.dirty || event.payload.more,
              nextPullAt: event.payload.nextPullAt,
              dirty: false,
              members: deliver(state, event.payload.events),
            },
            event.ts,
          )
        }

        case 'swarm.member.activated': {
          const member = state.members[event.payload.member]

          if (
            !member ||
            member.activations !== event.payload.activation ||
            (event.payload.generation ?? 1) !== state.generation
          ) {
            return state
          }

          return {
            ...state,
            members: {
              ...state.members,
              [event.payload.member]: {
                ...member,
                batch: null,
                runId: event.payload.runId,
                delivered: member.batch ?? [],
              },
            },
          }
        }

        case 'runtime.child.settled': {
          const entry = Object.entries(state.members).find(
            ([, member]) => member.runId === event.payload.runId,
          )

          if (!entry) {
            return state
          }

          const [name, member] = entry
          const defined = state.roster[name]

          // A member removed from the roster mid-run is never retried and is dropped once idle.
          if (!defined) {
            const members: { [key: string]: SwarmMemberState } = {}

            for (const [key, item] of Object.entries(state.members)) {
              if (key !== name) {
                members[key] = item
              }
            }

            return cutBatches(requestPull({ ...state, members }, event.ts), event.ts)
          }

          const rest = defined.restMs

          // The member most likely wrote to the board, so read it again before going idle.
          return cutBatches(
            requestPull(
              {
                ...state,
                members: {
                  ...state.members,
                  [name]: {
                    ...settled(
                      member,
                      event.payload.status === 'failed' && !state.stopped,
                      defined.retries ?? DEFAULT_ACTIVATION_RETRIES,
                    ),
                    runId: null,
                    restUntil: rest === undefined ? null : event.ts + rest,
                    lastError: event.payload.error,
                  },
                },
              },
              event.ts,
            ),
            event.ts,
          )
        }

        case 'runtime.effect.failed': {
          const tag = event.effectId ? parseEffectId(event.effectId)?.tag : undefined

          if (event.threadId === ctx.threadId && tag?.startsWith(pullTag(state, ''))) {
            // A board that refuses the swarm will refuse it again, so the swarm fails where
            // someone will see it. An unreachable board is tried again, less and less often.
            if (event.payload.nonRetryable) {
              return {
                ...state,
                invalid: event.payload.error || 'the board refused the swarm',
                halted: false,
              }
            }

            const backoff = Math.min(PULL_BACKOFF_MS * 2 ** state.pullFailures, MAX_PULL_BACKOFF_MS)

            return {
              ...state,
              pullFailures: state.pullFailures + 1,
              pullNow: false,
              nextPullAt: event.ts + backoff,
            }
          }

          const entry = Object.entries(state.members).find(
            ([name, member]) =>
              member.batch !== null &&
              tag === activationTag(state.generation, name, member.activations),
          )

          if (!entry || event.threadId !== ctx.threadId) {
            return state
          }

          const [name, member] = entry

          // The activation could not start. Drop its batch so the member can be woken again by
          // what reaches the board next.
          return cutBatches(
            {
              ...state,
              members: {
                ...state.members,
                [name]: {
                  ...member,
                  batch: null,
                  dropped: member.dropped + (member.batch?.length ?? 0),
                  lastError: event.payload.error || 'activation failed',
                },
              },
            },
            event.ts,
          )
        }

        case 'swarm.nudged':
          return state.stopped || state.invalid !== null ? state : requestPull(state, event.ts)

        case 'swarm.paused':
          return state.stopped || state.invalid !== null ? state : { ...state, paused: true }

        case 'swarm.resumed':
          return state.paused
            ? cutBatches(requestPull({ ...state, paused: false }, event.ts), event.ts)
            : state

        case 'swarm.stopped': {
          if (state.invalid !== null) {
            return state
          }

          const members: { [name: string]: SwarmMemberState } = {}

          for (const [name, member] of Object.entries(state.members)) {
            members[name] = { ...member, batch: null, inbox: [] }
          }

          return { ...state, stopped: true, paused: false, members }
        }

        case 'swarm.reconfigured': {
          if (state.invalid !== null) {
            return state
          }

          if (
            swarmMembersError(event.payload.members) !== null ||
            swarmChannelsError(event.payload.channels) !== null ||
            swarmPollIntervalError(event.payload.pollIntervalMs) !== null
          ) {
            return state
          }

          const nextRoster = buildRoster(event.payload.members)

          const nextChannels =
            event.payload.channels === undefined ? state.channels : [...event.payload.channels]

          const nextInstructions =
            event.payload.instructions === undefined
              ? state.instructions
              : event.payload.instructions

          const nextPollIntervalMs =
            event.payload.pollIntervalMs === undefined
              ? state.pollIntervalMs
              : event.payload.pollIntervalMs

          const nextRevision =
            event.payload.revision === undefined ? state.revision : event.payload.revision

          const nextMembers: { [name: string]: SwarmMemberState } = {}

          for (const [name, member] of Object.entries(state.members)) {
            if (Object.hasOwn(nextRoster, name)) {
              nextMembers[name] = member
            } else if (member.runId !== null) {
              nextMembers[name] = { ...member, inbox: [], batch: null }
            }
          }

          const pollChanged = nextPollIntervalMs !== state.pollIntervalMs
          const rosterExpanded = hasRosterExpansion(state.roster, nextRoster)

          let next: SwarmState = {
            ...state,
            roster: nextRoster,
            instructions: nextInstructions,
            pollIntervalMs: nextPollIntervalMs,
            revision: nextRevision,
            members: nextMembers,
          }

          if (nextChannels !== undefined) {
            next = { ...next, channels: nextChannels }
          }

          if (!next.stopped && !next.paused) {
            if (pollChanged || rosterExpanded) {
              next = requestPull(next, event.ts)
            }

            next = cutBatches(next, event.ts)
          }

          return next
        }

        case 'swarm.restarted': {
          if (Object.keys(state.roster).length > 0) {
            return nextGeneration(state, event.payload, true)
          }

          const definition = definitions.get(state.definitionName, state.definitionVersion)

          if (!definition) {
            return nextGeneration(state, event.payload, state.revision !== null)
          }

          const seeded =
            state.invalid !== null && state.revision === null
              ? {
                  ...state,
                  roster: buildRoster(definition.members),
                  instructions: definition.instructions ?? null,
                  pollIntervalMs: definition.pollIntervalMs,
                }
              : state

          return nextGeneration(seeded, event.payload, true)
        }

        case 'swarm.halted':
          return event.payload.generation === state.generation ? { ...state, halted: true } : state

        default:
          return state
      }
    },
    effects(state): RuntimeEffect[] {
      // A halted, stopped or paused swarm keeps its run open and waits for a signal. Members
      // that are mid-run finish on their own.
      if (state.invalid !== null) {
        return state.halted
          ? []
          : [
              emit(
                swarmModule.input('halted', {
                  error: state.invalid,
                  generation: state.generation,
                }),
                `halt:${state.generation}`,
              ),
            ]
      }

      if (state.stopped || state.paused) {
        return []
      }

      const members = Object.entries(state.members)

      const definition = {
        definitionName: state.definitionName,
        definitionVersion: state.definitionVersion,
      }

      const effects: RuntimeEffect[] = []

      const pull = {
        ...definition,
        board: state.board,
        after: state.cursor,
        pull: state.pulls,
        pollIntervalMs: state.pollIntervalMs,
      }

      // A resting member is woken by the pull that follows its rest, so one is due by then.
      const at = nextScheduledPull(state)

      if (state.pullNow) {
        effects.push(invoke(pullEffect, pull, pullTag(state, 'now')))
      } else if (at !== null) {
        effects.push(invoke(pullEffect, pull, pullTag(state, String(at)), { at }))
      }

      const allMembers = Object.values(state.roster)

      for (const [name, member] of members) {
        if (member.batch !== null && member.runId === null) {
          const memberConfig = state.roster[name]

          if (!memberConfig) {
            continue
          }

          const others = allMembers
            .filter((other) => other.name !== name)
            .map((other) => {
              const base = { name: other.name }

              const withDescription =
                other.description === undefined ? base : { ...base, description: other.description }

              return other.canWake === undefined
                ? withDescription
                : { ...withDescription, canWake: other.canWake }
            })

          const activateInput = {
            ...definition,
            board: state.board,
            member: name,
            activation: member.activations,
            generation: state.generation,
            events: member.batch,
            retry:
              member.failures > 0
                ? { attempt: member.failures, error: member.lastError }
                : undefined,
            memberConfig,
            others,
            instructions: state.instructions,
            swarmName: state.definitionName,
          }

          effects.push(
            invoke(
              activateEffect,
              state.channels !== undefined
                ? { ...activateInput, channels: state.channels }
                : activateInput,
              activationTag(state.generation, name, member.activations),
            ),
          )
        }
      }

      return effects
    },
  })
}
