import { defineModule, makeDefinitionStore } from '@looms/core'

import type { BotDefinition } from './definitions'
import type { DelegationAdapter } from './delegations'
import {
  cancelDelegationEffect,
  cancelTurnEffect,
  consolidateMemoryEffect,
  delegateCancelToolEffect,
  delegateMessageToolEffect,
  delegateStartToolEffect,
  fireWatchEffect,
  forgetToolEffect,
  messageDelegationEffect,
  prepareTurnEffect,
  recallToolEffect,
  rememberToolEffect,
  settleTurnEffect,
  startDelegationEffect,
  staySilentToolEffect,
  steerTurnEffect,
  watchCancelToolEffect,
  watchCreateToolEffect,
} from './effects'
import type { BotMemory, MemoryResolver } from './memory'
import { botStatus } from './projections'
import { botModule } from './scope'
import {
  BotServicesLive,
  defaultMemories,
  memoryTranscripts,
  type BotContextResolver,
} from './services'
import {
  cancelDelegation,
  cancelTurn,
  cancelWatch,
  delegationUpdated,
  messageDelegation,
  notify,
  pause,
  reconfigure,
  restart,
  resume,
  scheduleWatch,
  send,
  startDelegation,
  stop,
} from './signals'
import { createBotThread } from './threads'
import type { BotTranscript, TranscriptResolver } from './transcript'

export interface BotModuleOptions {
  readonly definitions?: readonly BotDefinition[]
  /** One transcript shared by every bot on this host (for single-tenant or local dev). */
  readonly transcript?: BotTranscript
  /** Look up a transcript by id (for multi-tenant hosts). Takes precedence over `transcript`. */
  readonly transcripts?: TranscriptResolver
  /** One memory backend shared by every bot on this host (for single-tenant or local dev). */
  readonly memory?: BotMemory
  /** Look up a memory backend by id (for multi-tenant hosts). Takes precedence over `memory`. */
  readonly memories?: MemoryResolver
  /** Ephemeral per-turn context resolver (e.g. current page, active workspace, timezone). */
  readonly resolveContext?: BotContextResolver
  /** Pluggable asynchronous delegation adapters (Looms child runs or external workers). */
  readonly delegations?: readonly DelegationAdapter[]
}

export function bot(options: BotModuleOptions = {}) {
  const listed = options.definitions ?? []
  const definitions = makeDefinitionStore('bot', listed)
  const sharedTranscript = options.transcript

  const transcripts =
    options.transcripts ?? (sharedTranscript ? () => sharedTranscript : memoryTranscripts())

  const sharedMemory = options.memory
  const memories = options.memories ?? (sharedMemory ? () => sharedMemory : defaultMemories())
  const delegations = options.delegations ?? []

  return defineModule(botModule, () => ({
    definitions: listed,
    threads: { bot: createBotThread(definitions) },
    effects: {
      prepareTurn: prepareTurnEffect,
      settleTurn: settleTurnEffect,
      consolidateMemory: consolidateMemoryEffect,
      steerTurn: steerTurnEffect,
      cancelTurn: cancelTurnEffect,
      startDelegation: startDelegationEffect,
      messageDelegation: messageDelegationEffect,
      cancelDelegation: cancelDelegationEffect,
      fireWatch: fireWatchEffect,
      rememberTool: rememberToolEffect,
      recallTool: recallToolEffect,
      forgetTool: forgetToolEffect,
      delegateStartTool: delegateStartToolEffect,
      delegateMessageTool: delegateMessageToolEffect,
      delegateCancelTool: delegateCancelToolEffect,
      watchCreateTool: watchCreateToolEffect,
      watchCancelTool: watchCancelToolEffect,
      staySilentTool: staySilentToolEffect,
    },
    projections: { botStatus },
    signals: {
      send,
      notify,
      startDelegation,
      messageDelegation,
      cancelDelegation,
      delegationUpdated,
      scheduleWatch,
      cancelWatch,
      cancelTurn,
      pause,
      resume,
      stop,
      restart,
      reconfigure,
    },
    examples: [
      {
        name: 'a message wakes a bot turn and settles into recentTurns',
        events: [
          botModule.input('message.received', {
            messageId: 'msg_1',
            text: 'Check status of our deploy',
          }),
          botModule.input('turn.started', {
            generation: 1,
            turn: 1,
            runId: 'run_turn_1',
            triggerKind: 'message',
            triggerCount: 1,
            at: 1_000,
          }),
          botModule.input('turn.settled', {
            generation: 1,
            turn: 1,
            runId: 'run_turn_1',
            triggerKind: 'message',
            status: 'completed',
            entryId: 'entry_1',
            error: null,
            at: 1_500,
          }),
        ],
        projections: {
          botStatus: {
            status: 'running',
            generation: 1,
            revision: null,
            transcriptId: null,
            memoryId: null,
            turns: 1,
            activeTurn: null,
            queuedCount: 0,
            delegations: [],
            watches: [],
            recentTurns: [
              {
                generation: 1,
                turn: 1,
                runId: 'run_turn_1',
                triggerKind: 'message',
                status: 'completed',
                entryId: 'entry_1',
                error: null,
                at: 1_500,
              },
            ],
            consolidations: 0,
            memoryFailures: 0,
            error: null,
            lastError: null,
          },
        },
      },
    ],
    services: () =>
      BotServicesLive({
        definitions,
        transcripts,
        memories,
        resolveContext: options.resolveContext,
        delegations,
      }),
    bindHost(host) {
      definitions.useResolver(host.definitionResolver)
    },
  }))
}
