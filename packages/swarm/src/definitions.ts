import { Option, Schema } from 'effect'

import { AttachmentSchema } from '@looms/agent'
import {
  DEFAULT_DEFINITION_VERSION,
  createKind,
  type DefinitionRef,
  type JsonValue,
} from '@looms/core'

import { BoardEventSchema, type ChannelConfig } from './board'

const swarmKind = createKind('swarm')

const MEMBER_NAME = /^[a-z][a-z0-9-]*$/

export const DEFAULT_POLL_INTERVAL_MS = 60_000

export const SwarmStartSchema = Schema.Union([
  Schema.Struct({
    /** The board this swarm follows. Defaults to the swarm's run id. */
    board: Schema.optional(Schema.String),
    /** Start after this board cursor. Omit to read the board's log from the start. */
    after: Schema.optional(Schema.String),
  }),
  Schema.Null,
])
export type SwarmStart = Schema.Schema.Type<typeof SwarmStartSchema>

/** One agent in a swarm. Its name is how it signs board messages and how others `@mention` it. */
export interface SwarmMember {
  readonly name: string
  /** What the swarm starts when the board has something for this member. */
  readonly agent: DefinitionRef
  /** Told to the other members so they know what to hand over. */
  readonly description?: string
  /**
   * Channel filters the member listens to: `support` for one channel, `support/` for a subtree.
   * The member is woken for every message there and for unassigned tasks that become ready
   * there. Without channels it is woken only when mentioned or assigned a task.
   */
  readonly channels?: readonly string[]
  /**
   * The least time between the end of one activation and the start of the next. Board activity
   * that arrives meanwhile waits in the member's inbox and wakes it once, so a busy board costs
   * at most one run per `restMs`. Without it the member is woken as soon as it is idle.
   */
  readonly restMs?: number
  /**
   * How many times in a row the member is woken again for the same board activity after its run
   * failed, such as one that reached its agent's turn limit. The next run is told why the last
   * one ended. After that many the activity is dropped and counted, and the member waits for
   * something new. Defaults to `DEFAULT_ACTIVATION_RETRIES`; 0 never wakes it again.
   */
  readonly retries?: number
  /**
   * Optional wake topology allowlist: member names this member is permitted to wake via explicit
   * `wake` (or `@mention` fallback). When omitted, the member may wake any teammate. An empty
   * array prevents the member from directly waking teammates.
   */
  readonly canWake?: readonly string[]
}

/** Serializable reference to the definition a swarm member launches. */
export const SwarmAgentRefSchema = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  version: Schema.optional(Schema.String),
})
export type SwarmAgentRef = Schema.Schema.Type<typeof SwarmAgentRefSchema>

/** Serializable member configuration stored in `SwarmState` and `swarm.reconfigured` events. */
export const SwarmMemberConfigSchema = Schema.Struct({
  name: Schema.String,
  agent: SwarmAgentRefSchema,
  description: Schema.optional(Schema.String),
  channels: Schema.optional(Schema.Array(Schema.String)),
  restMs: Schema.optional(Schema.Finite),
  retries: Schema.optional(Schema.Finite),
  canWake: Schema.optional(Schema.Array(Schema.String)),
})
export type SwarmMemberConfig = Schema.Schema.Type<typeof SwarmMemberConfigSchema>

/** Convert a `SwarmMember` into its JSON-serializable config, stripping non-serializable ref fields. */
export function toMemberConfig(member: SwarmMember): SwarmMemberConfig {
  const agent: SwarmAgentRef =
    member.agent.version === undefined
      ? { kind: member.agent.kind, name: member.agent.name }
      : { kind: member.agent.kind, name: member.agent.name, version: member.agent.version }

  let config: SwarmMemberConfig = { name: member.name, agent }

  if (member.description !== undefined) {
    config = { ...config, description: member.description }
  }

  if (member.channels !== undefined) {
    config = { ...config, channels: [...member.channels] }
  }

  if (member.restMs !== undefined) {
    config = { ...config, restMs: member.restMs }
  }

  if (member.retries !== undefined) {
    config = { ...config, retries: member.retries }
  }

  if (member.canWake !== undefined) {
    config = { ...config, canWake: [...new Set(member.canWake)] }
  }

  return config
}

/** Return the first validation error across `members`, or null when all members are valid. */
export function swarmMembersError(
  members: readonly SwarmMember[],
  swarmName?: string,
): string | null {
  const names = new Set<string>()

  for (const member of members) {
    if (!MEMBER_NAME.test(member.name)) {
      return `Swarm member name "${member.name}" must be lowercase letters, digits and hyphens`
    }

    if (names.has(member.name)) {
      return swarmName === undefined
        ? `Swarm lists member "${member.name}" twice`
        : `Swarm "${swarmName}" lists member "${member.name}" twice`
    }

    names.add(member.name)

    if (member.restMs !== undefined && !(Number.isFinite(member.restMs) && member.restMs > 0)) {
      return `Swarm member "${member.name}" has a restMs that is not above zero`
    }

    if (
      member.retries !== undefined &&
      !(Number.isInteger(member.retries) && member.retries >= 0)
    ) {
      return `Swarm member "${member.name}" has retries that are not a whole number`
    }

    if (member.canWake !== undefined) {
      for (const target of member.canWake) {
        if (!MEMBER_NAME.test(target)) {
          return `Swarm member "${member.name}" has invalid canWake target "${target}"`
        }
      }
    }
  }

  return null
}

/** Throw if any member in `members` fails swarm member validation. */
export function validateSwarmMembers(members: readonly SwarmMember[], swarmName?: string): void {
  const error = swarmMembersError(members, swarmName)

  if (error !== null) {
    throw new Error(error)
  }
}

/** Return a validation error when `pollIntervalMs` is neither null/undefined nor a positive finite number. */
export function swarmPollIntervalError(pollIntervalMs: number | null | undefined): string | null {
  if (
    pollIntervalMs !== undefined &&
    pollIntervalMs !== null &&
    !(Number.isFinite(pollIntervalMs) && pollIntervalMs > 0)
  ) {
    return 'Swarm pollIntervalMs must be above zero or null'
  }

  return null
}

/** Throw if `pollIntervalMs` is set to a non-positive or non-finite number. */
export function validatePollIntervalMs(pollIntervalMs: number | null | undefined): void {
  const error = swarmPollIntervalError(pollIntervalMs)

  if (error !== null) {
    throw new Error(error)
  }
}

/** Return a validation error if any channel config is malformed or duplicated, or null when valid. */
export function swarmChannelsError(
  channels: readonly ChannelConfig[] | undefined,
  swarmName?: string,
): string | null {
  if (!channels) {
    return null
  }

  const seen = new Set<string>()

  for (const channel of channels) {
    if (channel.name.trim() === '') {
      return 'Swarm channel name cannot be empty'
    }

    if (seen.has(channel.name)) {
      return swarmName === undefined
        ? `Swarm lists channel "${channel.name}" twice`
        : `Swarm "${swarmName}" lists channel "${channel.name}" twice`
    }

    seen.add(channel.name)

    if (
      channel.maxPeerHops !== undefined &&
      !(Number.isInteger(channel.maxPeerHops) && channel.maxPeerHops >= 0)
    ) {
      return `Swarm channel "${channel.name}" has maxPeerHops that is not a whole number`
    }

    if (
      channel.maxWake !== undefined &&
      !(Number.isInteger(channel.maxWake) && channel.maxWake >= 0)
    ) {
      return `Swarm channel "${channel.name}" has maxWake that is not a whole number`
    }
  }

  return null
}

/** Throw if `channels` fails channel config validation. */
export function validateSwarmChannels(
  channels: readonly ChannelConfig[] | undefined,
  swarmName?: string,
): void {
  const error = swarmChannelsError(channels, swarmName)

  if (error !== null) {
    throw new Error(error)
  }
}

/** How often a member whose run failed is woken again for the same activity, unless it says. */
export const DEFAULT_ACTIVATION_RETRIES = 2

export interface SwarmDefinition<TName extends string = string> extends DefinitionRef {
  readonly kind: 'swarm'
  readonly name: TName
  readonly version: string
  readonly description?: string
  readonly input: typeof SwarmStartSchema
  readonly members: readonly SwarmMember[]
  /** Optional channel physics configuration enforced on wake routing and surfaced in prompts. */
  readonly channels?: readonly ChannelConfig[]
  /** Added to every member's activation prompt. */
  readonly instructions?: string
  /**
   * How often the swarm reads the board when nothing nudges it. `null` reads only on a nudge and
   * after a member finishes, for hosts that signal `nudge()` on every outside write.
   */
  readonly pollIntervalMs: number | null
}

export type AnySwarmDefinition = SwarmDefinition

export function defineSwarm<TName extends string>(def: {
  readonly name: TName
  readonly version?: string
  readonly description?: string
  readonly members: readonly SwarmMember[]
  readonly channels?: readonly ChannelConfig[]
  readonly instructions?: string
  readonly pollIntervalMs?: number | null
}): SwarmDefinition<TName> {
  validateSwarmMembers(def.members, def.name)
  validateSwarmChannels(def.channels, def.name)
  validatePollIntervalMs(def.pollIntervalMs)

  return swarmKind.define({
    ...def,
    version: def.version ?? DEFAULT_DEFINITION_VERSION,
    input: SwarmStartSchema,
    pollIntervalMs:
      def.pollIntervalMs === undefined ? DEFAULT_POLL_INTERVAL_MS : def.pollIntervalMs,
  })
}

/** The input of a member's run: who it is, which board it is on, and why it was woken. */
export const ActivationSchema = Schema.Struct({
  /** Becomes the agent's first user message. */
  prompt: Schema.String,
  swarm: Schema.Struct({
    name: Schema.String,
    runId: Schema.String,
    board: Schema.String,
    member: Schema.String,
    activation: Schema.Finite,
  }),
  events: Schema.Array(BoardEventSchema),
  /** Files on the messages that woke the member. They travel with its first user message. */
  attachments: Schema.optional(Schema.Array(AttachmentSchema)),
})
export type Activation = Schema.Schema.Type<typeof ActivationSchema>

const decodeActivation = Schema.decodeUnknownOption(ActivationSchema)

/** The activation in a member run's input, or null when the run was not started by a swarm. */
export function readActivation(input: JsonValue | undefined): Activation | null {
  return input === undefined ? null : Option.getOrNull(decodeActivation(input))
}
