import { Context, Data, Effect, Layer, Predicate } from 'effect'

import type { DefinitionStore, JsonObject, RunAttributes } from '@looms/core'

import type { BotDefinition } from './definitions'
import { DelegationError, type DelegationAdapter, type DelegationSummary } from './delegations'
import type { BotTriggerKind } from './events'
import {
  BotMemoryError,
  windowMemory,
  type BotMemory,
  type MemoryResolver,
  type MemorySection,
} from './memory'
import {
  BotTranscriptError,
  createMemoryTranscript,
  type BotCaller,
  type BotTranscript,
  type TranscriptResolver,
} from './transcript'

export type BotDefinitionStore = DefinitionStore<BotDefinition>

export class BotDefinitionsTag extends Context.Service<BotDefinitionsTag, BotDefinitionStore>()(
  'looms/BotDefinitions',
) {}

/** The transcript store faulted (network/transient). Retried by Looms. */
export class BotTranscriptFaultError extends Data.TaggedError('BotTranscriptFaultError')<{
  readonly message: string
  readonly cause: unknown
}> {}

/** The memory store faulted (network/transient). Retried by Looms. */
export class BotMemoryFaultError extends Data.TaggedError('BotMemoryFaultError')<{
  readonly message: string
  readonly cause: unknown
}> {}

/** A delegation adapter faulted (network/transient). Retried by Looms. */
export class DelegationFaultError extends Data.TaggedError('DelegationFaultError')<{
  readonly message: string
  readonly cause: unknown
}> {}

/** The ephemeral context resolver faulted. Retried by Looms. */
export class BotContextFaultError extends Data.TaggedError('BotContextFaultError')<{
  readonly message: string
  readonly cause: unknown
}> {}

export interface Transcripts {
  readonly call: <A>(
    transcriptId: string,
    caller: BotCaller,
    run: (transcript: BotTranscript) => Promise<A>,
  ) => Effect.Effect<A, BotTranscriptError | BotTranscriptFaultError>
}

export class TranscriptsTag extends Context.Service<TranscriptsTag, Transcripts>()(
  'looms/BotTranscripts',
) {}

export interface Memories {
  readonly call: <A>(
    memoryId: string,
    caller: BotCaller,
    run: (memory: BotMemory) => Promise<A>,
  ) => Effect.Effect<A, BotMemoryError | BotMemoryFaultError>
}

export class MemoriesTag extends Context.Service<MemoriesTag, Memories>()('looms/BotMemories') {}

export interface BotContextInput {
  readonly botId: string
  readonly runId: string
  readonly attributes: RunAttributes
  readonly turn: number
  readonly triggerKind: BotTriggerKind
  readonly messageContext: JsonObject | null
}

/** Resolves ephemeral per-turn situational context (never persisted into long-term memory). */
export type BotContextResolver = (
  ctx: BotContextInput,
) =>
  | Promise<string | readonly MemorySection[] | null | undefined>
  | string
  | readonly MemorySection[]
  | null
  | undefined

export interface ContextResolverService {
  readonly resolve: (
    ctx: BotContextInput,
  ) => Effect.Effect<readonly MemorySection[], BotContextFaultError>
}

export class ContextResolverTag extends Context.Service<
  ContextResolverTag,
  ContextResolverService
>()('looms/BotContextResolver') {}

export interface DelegationRegistry {
  readonly list: () => readonly DelegationSummary[]
  readonly get: (kind: string) => DelegationAdapter | undefined
  readonly call: <A>(
    kind: string,
    run: (adapter: DelegationAdapter) => Promise<A>,
  ) => Effect.Effect<A, DelegationError | DelegationFaultError>
}

export class DelegationsTag extends Context.Service<DelegationsTag, DelegationRegistry>()(
  'looms/BotDelegations',
) {}

function transcriptFault(cause: unknown): BotTranscriptError | BotTranscriptFaultError {
  return cause instanceof BotTranscriptError
    ? cause
    : new BotTranscriptFaultError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      })
}

function memoryFault(cause: unknown): BotMemoryError | BotMemoryFaultError {
  return cause instanceof BotMemoryError
    ? cause
    : new BotMemoryFaultError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      })
}

function delegationFault(cause: unknown): DelegationError | DelegationFaultError {
  return cause instanceof DelegationError
    ? cause
    : new DelegationFaultError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      })
}

export function makeTranscripts(resolve: TranscriptResolver): Transcripts {
  return {
    call: (transcriptId, caller, run) =>
      Effect.tryPromise({
        try: () =>
          Promise.resolve()
            .then(() => resolve(transcriptId, caller))
            .then(run),
        catch: transcriptFault,
      }),
  }
}

export function makeMemories(resolve: MemoryResolver): Memories {
  return {
    call: (memoryId, caller, run) =>
      Effect.tryPromise({
        try: () =>
          Promise.resolve()
            .then(() => resolve(memoryId, caller))
            .then(run),
        catch: memoryFault,
      }),
  }
}

export function makeContextResolver(resolver?: BotContextResolver): ContextResolverService {
  if (!resolver) {
    return { resolve: () => Effect.succeed([]) }
  }

  return {
    resolve: (ctx) =>
      Effect.tryPromise({
        try: () => Promise.resolve(resolver(ctx)),
        catch: (cause) =>
          new BotContextFaultError({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }).pipe(
        Effect.map((result): readonly MemorySection[] => {
          if (result === null || result === undefined) {
            return []
          }

          if (Predicate.isString(result)) {
            return result.trim() === '' ? [] : [{ title: 'Live context', content: result }]
          }

          return result
        }),
      ),
  }
}

export function makeDelegations(adapters: readonly DelegationAdapter[]): DelegationRegistry {
  const byKind = new Map<string, DelegationAdapter>()

  for (const adapter of adapters) {
    if (byKind.has(adapter.kind)) {
      throw new Error(`Duplicate bot delegation adapter kind "${adapter.kind}"`)
    }

    byKind.set(adapter.kind, adapter)
  }

  const summaries: DelegationSummary[] = adapters.map((adapter) => ({
    kind: adapter.kind,
    description: adapter.description,
  }))

  return {
    list: () => summaries,
    get: (kind) => byKind.get(kind),
    call: (kind, run) => {
      const adapter = byKind.get(kind)

      if (!adapter) {
        return Effect.fail(
          new DelegationError({
            code: 'unknown_kind',
            message: `Unknown delegation kind "${kind}"`,
          }),
        )
      }

      return Effect.tryPromise({
        try: () => run(adapter),
        catch: delegationFault,
      })
    },
  }
}

/** One in-memory transcript per id, created on first use. */
export function memoryTranscripts(): TranscriptResolver {
  const transcripts = new Map<string, BotTranscript>()

  return (transcriptId) => {
    const existing = transcripts.get(transcriptId)

    if (existing) {
      return existing
    }

    const created = createMemoryTranscript()
    transcripts.set(transcriptId, created)
    return created
  }
}

/** One default window memory per id, created on first use. */
export function defaultMemories(): MemoryResolver {
  const memories = new Map<string, BotMemory>()

  return (memoryId) => {
    const existing = memories.get(memoryId)

    if (existing) {
      return existing
    }

    const created = windowMemory()
    memories.set(memoryId, created)
    return created
  }
}

export const BotServicesLive = (options: {
  readonly definitions: BotDefinitionStore
  readonly transcripts: TranscriptResolver
  readonly memories: MemoryResolver
  readonly resolveContext?: BotContextResolver
  readonly delegations: readonly DelegationAdapter[]
}) =>
  Layer.mergeAll(
    Layer.succeed(BotDefinitionsTag, options.definitions),
    Layer.succeed(TranscriptsTag, makeTranscripts(options.transcripts)),
    Layer.succeed(MemoriesTag, makeMemories(options.memories)),
    Layer.succeed(ContextResolverTag, makeContextResolver(options.resolveContext)),
    Layer.succeed(DelegationsTag, makeDelegations(options.delegations)),
  )
