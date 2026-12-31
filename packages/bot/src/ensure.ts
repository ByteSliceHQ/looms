import { Option, Schema } from 'effect'

import type { EventInput, LaunchRunArgs, RunAttributes, RunState } from '@looms/core'

import type { BotDefinition, BotStart } from './definitions'
import { restart } from './signals'

const BotEnsureSnapshotSchema = Schema.Struct({
  generation: Schema.Finite,
  paused: Schema.Boolean,
  stopped: Schema.Boolean,
  invalid: Schema.NullOr(Schema.String),
  activeTurn: Schema.NullOr(Schema.Json),
})

export type BotEnsureSnapshot = Schema.Schema.Type<typeof BotEnsureSnapshotSchema>

const decodeSnapshot = Schema.decodeUnknownOption(BotEnsureSnapshotSchema)

/**
 * The three host operations `ensureBot` needs. `createLooms`, `createLoomsClient`, and Cloudflare's
 * `durableObjectScheduleHost` all satisfy this interface directly.
 */
export interface BotHost {
  startRun(args: LaunchRunArgs): Promise<{ readonly runId: string }>
  getRun(runId: string): Promise<RunState>
  signal(
    runId: string,
    events: ReadonlyArray<EventInput>,
    options?: { readonly idempotencyKey?: string },
  ): Promise<RunState>
}

export type BotEnsureResult = 'started' | 'running' | 'paused' | 'restarted' | 'stopped' | 'halted'

export interface BotEnsureOptions {
  /**
   * Immutable attributes attached to the bot run (e.g. `orgId`, `userId`). Every child turn,
   * memory consolidation, and Looms delegation run inherits them automatically.
   */
  readonly attributes?: RunAttributes
  /**
   * Whether to restart a stopped or halted bot. Defaults to `true`; pass `false` to leave it as is.
   */
  readonly restart?: boolean
}

/** Read the bot thread's lifecycle snapshot from a `RunState`, or null if the run has not started. */
export function readBotState(state: RunState): BotEnsureSnapshot | null {
  const threadId = state.rootThreadId

  if (!threadId) {
    return null
  }

  const thread = state.threads[threadId]

  if (!thread) {
    return null
  }

  const decoded = decodeSnapshot(thread.state)

  if (Option.isNone(decoded)) {
    throw new Error(`Bot "${state.runId}" state is unreadable`)
  }

  return decoded.value
}

function restartStopped(
  host: BotHost,
  runId: string,
  snapshot: BotEnsureSnapshot,
  config: NonNullable<BotStart>,
  options: BotEnsureOptions,
): Promise<BotEnsureResult> {
  if (options.restart === false) {
    return Promise.resolve(snapshot.invalid !== null ? 'halted' : 'stopped')
  }

  const signal = restart({ transcript: config.transcript, memory: config.memory })
  const idempotencyKey = `bot-restart:${snapshot.generation}`

  return host.signal(runId, [signal], { idempotencyKey }).then((): BotEnsureResult => 'restarted')
}

/**
 * Make sure a bot is running under a fixed run id (for example `bot_${userId}`), so a host can
 * call it on boot or before sending a user message. Starts the bot when the run does not exist,
 * restarts a stopped or halted bot into a new generation, and leaves a paused bot paused.
 *
 * Works directly with `createLooms`, `createLoomsClient`, and Cloudflare's `durableObjectScheduleHost`.
 */
export function ensureBot(
  host: BotHost,
  definition: BotDefinition,
  runId: string,
  config: NonNullable<BotStart> = {},
  options: BotEnsureOptions = {},
): Promise<BotEnsureResult> {
  return host.getRun(runId).then((state) => {
    const snapshot = readBotState(state)

    if (!snapshot) {
      return host
        .startRun({
          runId,
          kind: definition.kind,
          definitionName: definition.name,
          definitionVersion: definition.version,
          input: config,
          attributes: options.attributes,
        })
        .then((): BotEnsureResult => 'started')
    }

    if (state.status !== 'running') {
      throw new Error(`Bot "${runId}" is ${state.status}; start it again under a new run id`)
    }

    if (snapshot.invalid !== null || snapshot.stopped) {
      return restartStopped(host, runId, snapshot, config, options)
    }

    return snapshot.paused ? 'paused' : 'running'
  })
}
