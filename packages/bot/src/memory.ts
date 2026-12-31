import { Data, Option, Schema } from 'effect'

import { MessageSchema, type Message } from '@looms/agent'
import {
  JsonValueSchema,
  RunAttributesSchema,
  cleanUndefined,
  type JsonObject,
  type JsonValue,
  type RunAttributes,
} from '@looms/core'

import { TranscriptEntrySchema, type BotCaller, type TranscriptEntry } from './transcript'

export const DEFAULT_WINDOW_MESSAGES = 24
export const DEFAULT_MAX_MEMORY_ITEMS = 200
export const DEFAULT_MAX_SUMMARY_CHARS = 4_000

export const MemorySectionSchema = Schema.Struct({
  title: Schema.String,
  content: Schema.String,
})
export type MemorySection = Schema.Schema.Type<typeof MemorySectionSchema>

export const MemoryItemSchema = Schema.Struct({
  id: Schema.String,
  content: Schema.String,
  tags: Schema.Array(Schema.String),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
})
export type MemoryItem = Schema.Schema.Type<typeof MemoryItemSchema>

export const MemoryConsolidateResultSchema = Schema.Struct({
  summaryUpdated: Schema.optional(Schema.Boolean),
  factsAdded: Schema.optional(Schema.Finite),
  notes: Schema.optional(Schema.String),
})
export type MemoryConsolidateResult = Schema.Schema.Type<typeof MemoryConsolidateResultSchema>

export const BotMemoryErrorCodeSchema = Schema.Union([
  Schema.Literal('memory_denied'),
  Schema.Literal('invalid_input'),
  Schema.Literal('not_supported'),
  Schema.Literal('not_found'),
])
export type BotMemoryErrorCode = Schema.Schema.Type<typeof BotMemoryErrorCodeSchema>

/** A refusal from a memory backend. Recorded and not retried. */
export class BotMemoryError extends Data.TaggedError('BotMemoryError')<{
  readonly code: BotMemoryErrorCode
  readonly message: string
}> {}

export interface MemoryAssembly {
  /** Prompt sections injected as system context for the upcoming turn. */
  readonly sections: readonly MemorySection[]
  /** Recent conversation lines carried into the turn agent's `history`. */
  readonly history: readonly Message[]
}

export interface MemoryAssembleContext {
  readonly botId: string
  readonly runId: string
  readonly attributes: RunAttributes
  readonly turn: number
  readonly triggerKind: 'message' | 'notification' | 'watch' | 'delegation'
  /** Recent chronological entries read from the bot's transcript. */
  readonly recentEntries: readonly TranscriptEntry[]
  /** Text of the current incoming trigger(s), useful for semantic/hybrid retrieval. */
  readonly queryText: string
}

export interface MemoryConsolidateContext {
  readonly botId: string
  readonly runId: string
  readonly attributes: RunAttributes
  readonly turn: number
  readonly turnRunId: string
  readonly triggerKind: 'message' | 'notification' | 'watch' | 'delegation'
  readonly userText: string
  readonly assistantText: string | null
  readonly silent: boolean
  readonly recentEntries: readonly TranscriptEntry[]
}

export interface RememberInput {
  readonly content: string
  readonly tags?: readonly string[]
  readonly metadata?: JsonObject
  readonly key?: string
}

export interface RecallQuery {
  readonly query?: string
  readonly tags?: readonly string[]
  readonly limit?: number
}

/**
 * Pluggable long-term memory for a bot.
 *
 * - `assemble` runs before each turn to build prompt sections and recent history.
 * - `consolidate` runs asynchronously after a turn settles (never blocking the reply).
 * - `remember`, `recall`, and `forget` power the bot's explicit memory tools when provided.
 */
export interface BotMemory {
  readonly assemble: (ctx: MemoryAssembleContext) => Promise<MemoryAssembly>
  readonly consolidate?: (
    ctx: MemoryConsolidateContext,
  ) => Promise<MemoryConsolidateResult | undefined | void>
  readonly remember?: (input: RememberInput) => Promise<MemoryItem>
  readonly recall?: (query?: RecallQuery) => Promise<readonly MemoryItem[]>
  readonly forget?: (input: { readonly id: string }) => Promise<{ readonly deleted: boolean }>
}

/** Resolves a memory backend by id for a caller. Throw `BotMemoryError('memory_denied')` to refuse. */
export type MemoryResolver = (memoryId: string, caller: BotCaller) => BotMemory | Promise<BotMemory>

/** Convert transcript entries into agent `Message` lines (excluding empty entries). */
export function entriesToHistory(entries: readonly TranscriptEntry[]): Message[] {
  const messages: Message[] = []

  for (const entry of entries) {
    if (entry.role === 'assistant') {
      messages.push({ role: 'assistant', content: entry.content })
    } else if (entry.role === 'user') {
      messages.push(
        entry.attachments.length > 0
          ? { role: 'user', content: entry.content, attachments: [...entry.attachments] }
          : { role: 'user', content: entry.content },
      )
    } else {
      messages.push({ role: 'user', content: entry.content, report: true })
    }
  }

  return messages
}

interface ItemStore {
  readonly remember: (input: RememberInput) => Promise<MemoryItem>
  readonly recall: (query?: RecallQuery) => Promise<readonly MemoryItem[]>
  readonly forget: (input: { readonly id: string }) => Promise<{ readonly deleted: boolean }>
  readonly all: () => readonly MemoryItem[]
}

function createInMemoryItemStore(options: {
  readonly now: () => number
  readonly maxItems: number
}): ItemStore {
  const items: MemoryItem[] = []
  const byKey = new Map<string, MemoryItem>()
  let seq = 0

  return {
    remember(input) {
      const content = input.content.trim()

      if (content === '') {
        return Promise.reject(
          new BotMemoryError({ code: 'invalid_input', message: 'Memory content cannot be empty' }),
        )
      }

      if (input.key !== undefined) {
        const existing = byKey.get(input.key)

        if (existing) {
          return Promise.resolve(existing)
        }
      }

      seq += 1
      const timestamp = options.now()

      const tags = (input.tags ?? [])
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag !== '')

      let item: MemoryItem = {
        id: `mem_${seq}`,
        content,
        tags: [...new Set(tags)],
        createdAt: timestamp,
        updatedAt: timestamp,
      }

      if (input.metadata !== undefined) {
        item = { ...item, metadata: input.metadata }
      }

      items.push(item)

      if (input.key !== undefined) {
        byKey.set(input.key, item)
      }

      while (items.length > options.maxItems) {
        items.shift()
      }

      return Promise.resolve(item)
    },

    recall(query = {}) {
      const needle = query.query?.trim().toLowerCase() ?? ''

      const requiredTags = (query.tags ?? [])
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag !== '')

      const limit = query.limit !== undefined && query.limit > 0 ? Math.floor(query.limit) : 20

      const matched = items.filter((item) => {
        if (requiredTags.length > 0 && !requiredTags.every((tag) => item.tags.includes(tag))) {
          return false
        }

        if (needle === '') {
          return true
        }

        return (
          item.content.toLowerCase().includes(needle) ||
          item.tags.some((tag) => tag.includes(needle))
        )
      })

      return Promise.resolve(matched.slice(-limit))
    },

    forget(input) {
      const index = items.findIndex((item) => item.id === input.id)

      if (index === -1) {
        return Promise.resolve({ deleted: false })
      }

      const [removed] = items.splice(index, 1)

      if (removed) {
        for (const [key, item] of byKey) {
          if (item.id === removed.id) {
            byKey.delete(key)
          }
        }
      }

      return Promise.resolve({ deleted: true })
    },

    all: () => items,
  }
}

function formatFactsSection(items: readonly MemoryItem[], maxItems: number): MemorySection | null {
  if (items.length === 0) {
    return null
  }

  const shown = items.slice(-maxItems)

  const lines = shown.map((item) => {
    const tagSuffix = item.tags.length > 0 ? ` [${item.tags.join(', ')}]` : ''
    return `- (${item.id}) ${item.content}${tagSuffix}`
  })

  return {
    title: 'Remembered facts',
    content: lines.join('\n'),
  }
}

export interface WindowMemoryOptions {
  /** Maximum recent transcript entries included verbatim in `history`. Defaults to 24. */
  readonly maxMessages?: number
  /** Maximum stored explicit facts. Defaults to 200. */
  readonly maxItems?: number
  /** Maximum remembered facts injected into each turn prompt. Defaults to 25. */
  readonly maxFactsInPrompt?: number
  readonly now?: () => number
}

/**
 * Zero-dependency sliding-window memory with explicit `remember` / `recall` / `forget` facts.
 * Ideal for tests, local development, and lightweight bots.
 */
export function windowMemory(options: WindowMemoryOptions = {}): BotMemory {
  const maxMessages = options.maxMessages ?? DEFAULT_WINDOW_MESSAGES
  const maxItems = options.maxItems ?? DEFAULT_MAX_MEMORY_ITEMS
  const maxFactsInPrompt = options.maxFactsInPrompt ?? 25
  // oxlint-disable-next-line effecttsgo/global-date -- default wall-clock fallback for plain JS callers
  const now = options.now ?? (() => Date.now())
  const store = createInMemoryItemStore({ now, maxItems })

  return {
    assemble(ctx) {
      const recent = ctx.recentEntries.slice(-maxMessages)
      const sections: MemorySection[] = []
      const facts = formatFactsSection(store.all(), maxFactsInPrompt)

      if (facts) {
        sections.push(facts)
      }

      return Promise.resolve({
        sections,
        history: entriesToHistory(recent),
      })
    },
    remember: store.remember,
    recall: store.recall,
    forget: store.forget,
  }
}

export interface RollingSummaryMemoryOptions {
  /** Number of most recent transcript entries kept verbatim in `history`. Defaults to 12. */
  readonly maxRecentMessages?: number
  /** Maximum character budget for the rolling summary. Defaults to 4,000. */
  readonly maxSummaryChars?: number
  /** Maximum stored explicit facts. Defaults to 200. */
  readonly maxItems?: number
  /** Maximum remembered facts injected into each turn prompt. Defaults to 25. */
  readonly maxFactsInPrompt?: number
  /**
   * Custom summarizer called during post-turn `consolidate` whenever transcript entries roll out of
   * the recent window. Defaults to a deterministic extractive summarizer that needs no LLM.
   */
  readonly summarize?: (input: {
    readonly previousSummary: string | null
    readonly droppedEntries: readonly TranscriptEntry[]
  }) => Promise<string> | string
  readonly now?: () => number
}

function defaultSummarize(
  previousSummary: string | null,
  droppedEntries: readonly TranscriptEntry[],
  maxChars: number,
): string {
  const additions = droppedEntries.map((entry) => {
    const snippet = entry.content.replaceAll(/\s+/g, ' ').trim().slice(0, 240)
    return `- ${entry.role}: ${snippet}`
  })

  const combined =
    previousSummary === null || previousSummary.trim() === ''
      ? additions.join('\n')
      : `${previousSummary.trim()}\n${additions.join('\n')}`

  if (combined.length <= maxChars) {
    return combined
  }

  return `…${combined.slice(combined.length - (maxChars - 1))}`
}

/**
 * Memory that keeps recent messages verbatim and compacts older messages into a bounded rolling
 * summary asynchronously during `consolidate`, alongside explicit remembered facts.
 */
export function rollingSummaryMemory(options: RollingSummaryMemoryOptions = {}): BotMemory {
  const maxRecent = options.maxRecentMessages ?? 12
  const maxSummaryChars = options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS
  const maxItems = options.maxItems ?? DEFAULT_MAX_MEMORY_ITEMS
  const maxFactsInPrompt = options.maxFactsInPrompt ?? 25
  // oxlint-disable-next-line effecttsgo/global-date -- default wall-clock fallback for plain JS callers
  const now = options.now ?? (() => Date.now())
  const store = createInMemoryItemStore({ now, maxItems })

  let summary: string | null = null
  const summarizedIds = new Set<string>()

  return {
    assemble(ctx) {
      const recent = ctx.recentEntries.slice(-maxRecent)
      const sections: MemorySection[] = []

      if (summary !== null && summary.trim() !== '') {
        sections.push({ title: 'Conversation summary', content: summary })
      }

      const facts = formatFactsSection(store.all(), maxFactsInPrompt)

      if (facts) {
        sections.push(facts)
      }

      return Promise.resolve({
        sections,
        history: entriesToHistory(recent),
      })
    },

    consolidate(ctx) {
      const overflowCount = ctx.recentEntries.length - maxRecent

      if (overflowCount <= 0) {
        return Promise.resolve({ summaryUpdated: false })
      }

      const candidates = ctx.recentEntries
        .slice(0, overflowCount)
        .filter((entry) => !summarizedIds.has(entry.id))

      if (candidates.length === 0) {
        return Promise.resolve({ summaryUpdated: false })
      }

      const summarize = options.summarize
        ? Promise.resolve(
            options.summarize({
              previousSummary: summary,
              droppedEntries: candidates,
            }),
          )
        : Promise.resolve(defaultSummarize(summary, candidates, maxSummaryChars))

      return summarize.then((nextSummary) => {
        const clipped =
          nextSummary.length <= maxSummaryChars
            ? nextSummary
            : `…${nextSummary.slice(nextSummary.length - (maxSummaryChars - 1))}`

        summary = clipped

        for (const entry of candidates) {
          summarizedIds.add(entry.id)
        }

        // Keep the dedupe set bounded in case a long-lived in-memory instance runs for years.
        while (summarizedIds.size > 1_000) {
          const oldest = summarizedIds.values().next().value

          if (oldest === undefined) {
            break
          }

          summarizedIds.delete(oldest)
        }

        return {
          summaryUpdated: true,
          notes: `Compacted ${candidates.length} entries`,
        }
      })
    },

    remember: store.remember,
    recall: store.recall,
    forget: store.forget,
  }
}

// ---------------------------------------------------------------------------
// Remote HTTP bridge (for Durable Objects / separate-process memory stores)
// ---------------------------------------------------------------------------

const TriggerKindField = Schema.Union([
  Schema.Literal('message'),
  Schema.Literal('notification'),
  Schema.Literal('watch'),
  Schema.Literal('delegation'),
])

const MemoryAssemblySchema = Schema.Struct({
  sections: Schema.Array(MemorySectionSchema),
  history: Schema.Array(MessageSchema),
})

const memoryCalls = {
  assemble: {
    input: Schema.Struct({
      botId: Schema.String,
      runId: Schema.String,
      attributes: RunAttributesSchema,
      turn: Schema.Finite,
      triggerKind: TriggerKindField,
      recentEntries: Schema.Array(TranscriptEntrySchema),
      queryText: Schema.String,
    }),
    output: MemoryAssemblySchema,
  },
  consolidate: {
    input: Schema.Struct({
      botId: Schema.String,
      runId: Schema.String,
      attributes: RunAttributesSchema,
      turn: Schema.Finite,
      turnRunId: Schema.String,
      triggerKind: TriggerKindField,
      userText: Schema.String,
      assistantText: Schema.NullOr(Schema.String),
      silent: Schema.Boolean,
      recentEntries: Schema.Array(TranscriptEntrySchema),
    }),
    output: Schema.NullOr(MemoryConsolidateResultSchema),
  },
  remember: {
    input: Schema.Struct({
      content: Schema.String,
      tags: Schema.optional(Schema.Array(Schema.String)),
      metadata: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
      key: Schema.optional(Schema.String),
    }),
    output: MemoryItemSchema,
  },
  recall: {
    input: Schema.Struct({
      query: Schema.optional(Schema.String),
      tags: Schema.optional(Schema.Array(Schema.String)),
      limit: Schema.optional(Schema.Finite),
    }),
    output: Schema.Array(MemoryItemSchema),
  },
  forget: {
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ deleted: Schema.Boolean }),
  },
}

export type MemoryMethod = keyof typeof memoryCalls

export type MemoryCallValue =
  | MemoryAssembly
  | MemoryConsolidateResult
  | MemoryItem
  | readonly MemoryItem[]
  | { readonly deleted: boolean }
  | null

export type MemoryReply =
  | { readonly ok: true; readonly value: MemoryCallValue }
  | { readonly ok: false; readonly code: BotMemoryErrorCode; readonly message: string }

const MemoryCallSchema = Schema.Struct({
  method: Schema.String,
  input: Schema.optional(JsonValueSchema),
})

const MemoryAnswerSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: JsonValueSchema }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: BotMemoryErrorCodeSchema,
    message: Schema.String,
  }),
])

const decodeMemoryCall = Schema.decodeUnknownOption(MemoryCallSchema)
const decodeMemoryCallText = Schema.decodeUnknownOption(Schema.fromJsonString(MemoryCallSchema))
const decodeMemoryAnswerText = Schema.decodeUnknownOption(Schema.fromJsonString(MemoryAnswerSchema))

function isMemoryMethod(name: string): name is MemoryMethod {
  return Object.hasOwn(memoryCalls, name)
}

function memoryRefusal(code: BotMemoryErrorCode, message: string): MemoryReply {
  return { ok: false, code, message }
}

function parseMemoryInput<A, I>(
  method: MemoryMethod,
  schema: Schema.Codec<A, I>,
  input: JsonValue,
): A {
  const decoded = Schema.decodeUnknownOption(schema)(input)

  if (Option.isNone(decoded)) {
    throw new BotMemoryError({
      code: 'invalid_input',
      message: `Invalid input for memory method "${method}"`,
    })
  }

  return decoded.value
}

/** Run one untrusted JSON memory call against a local {@link BotMemory}. */
export async function answerMemoryCall(memory: BotMemory, call: JsonValue): Promise<MemoryReply> {
  const decoded = decodeMemoryCall(call)

  if (Option.isNone(decoded)) {
    return memoryRefusal('invalid_input', 'A memory call is { method, input }')
  }

  const { method, input } = decoded.value

  if (!isMemoryMethod(method)) {
    return memoryRefusal('invalid_input', `The memory backend has no call "${method}"`)
  }

  try {
    switch (method) {
      case 'assemble': {
        const parsed = parseMemoryInput('assemble', memoryCalls.assemble.input, input ?? {})
        return { ok: true, value: await memory.assemble(parsed) }
      }

      case 'consolidate': {
        const parsed = parseMemoryInput('consolidate', memoryCalls.consolidate.input, input ?? {})

        if (!memory.consolidate) {
          return { ok: true, value: null }
        }

        const result = await memory.consolidate(parsed)
        return { ok: true, value: result ?? null }
      }

      case 'remember': {
        const parsed = parseMemoryInput('remember', memoryCalls.remember.input, input ?? {})

        if (!memory.remember) {
          return memoryRefusal(
            'not_supported',
            'This memory backend does not support explicit remember()',
          )
        }

        return { ok: true, value: await memory.remember(parsed) }
      }

      case 'recall': {
        const parsed = parseMemoryInput('recall', memoryCalls.recall.input, input ?? {})

        if (!memory.recall) {
          return memoryRefusal(
            'not_supported',
            'This memory backend does not support explicit recall()',
          )
        }

        return { ok: true, value: [...(await memory.recall(parsed))] }
      }

      case 'forget': {
        const parsed = parseMemoryInput('forget', memoryCalls.forget.input, input ?? {})

        if (!memory.forget) {
          return memoryRefusal(
            'not_supported',
            'This memory backend does not support explicit forget()',
          )
        }

        return { ok: true, value: await memory.forget(parsed) }
      }

      default: {
        const unexpected: never = method
        return unexpected
      }
    }
  } catch (error) {
    if (error instanceof BotMemoryError) {
      return memoryRefusal(error.code, error.message)
    }

    throw error
  }
}

function respondMemory(reply: MemoryReply, status = 200): Response {
  return new Response(JSON.stringify(reply), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Serve {@link BotMemory} backends over HTTP. Authenticate the caller inside `resolve`. */
export function memoryHandler(
  resolve: (request: Request) => BotMemory | Promise<BotMemory>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== 'POST') {
      return respondMemory(memoryRefusal('invalid_input', 'A memory call is a POST'), 405)
    }

    const call = decodeMemoryCallText(await request.text())

    if (Option.isNone(call)) {
      return respondMemory(
        memoryRefusal('invalid_input', 'A memory call is JSON of { method, input }'),
      )
    }

    try {
      const memory = await resolve(request)
      return respondMemory(await answerMemoryCall(memory, call.value))
    } catch (error) {
      if (error instanceof BotMemoryError) {
        return respondMemory(memoryRefusal(error.code, error.message))
      }

      return new Response(null, { status: 500 })
    }
  }
}

export interface RemoteMemoryOptions {
  readonly url: string
  readonly fetch?: (request: Request) => Promise<Response>
  readonly headers?: () => Record<string, string> | Promise<Record<string, string>>
  /** Per-request timeout in milliseconds. Defaults to 30,000ms. Set `null` to disable. */
  readonly timeoutMs?: number | null
}

const DEFAULT_MEMORY_TIMEOUT_MS = 30_000

/** Client for a {@link BotMemory} served via {@link memoryHandler}. */
export function remoteMemory(options: RemoteMemoryOptions): BotMemory {
  // oxlint-disable-next-line effecttsgo/global-fetch -- default HTTP transport for plain JS callers
  const send = options.fetch ?? ((request: Request) => fetch(request))
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_MEMORY_TIMEOUT_MS : options.timeoutMs

  async function call<A, I>(
    method: MemoryMethod,
    input: JsonValue,
    output: Schema.Codec<A, I>,
  ): Promise<A> {
    const signal = timeoutMs !== null && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined

    const response = await send(
      new Request(options.url, {
        method: 'POST',
        headers: { ...(await options.headers?.()), 'content-type': 'application/json' },
        body: JSON.stringify({ method, input }),
        signal,
      }),
    )

    if (response.status !== 200) {
      throw new Error(`The memory backend answered ${response.status} to "${method}"`)
    }

    const answer = decodeMemoryAnswerText(await response.text())

    if (Option.isNone(answer)) {
      throw new Error(`The memory backend gave an unreadable answer to "${method}"`)
    }

    if (!answer.value.ok) {
      throw new BotMemoryError({ code: answer.value.code, message: answer.value.message })
    }

    const value = Schema.decodeUnknownOption(output)(answer.value.value)

    if (Option.isNone(value)) {
      throw new Error(`The memory backend gave an unreadable result for "${method}"`)
    }

    return value.value
  }

  return {
    assemble: (ctx) =>
      call(
        'assemble',
        {
          botId: ctx.botId,
          runId: ctx.runId,
          attributes: ctx.attributes,
          turn: ctx.turn,
          triggerKind: ctx.triggerKind,
          recentEntries: [...ctx.recentEntries],
          queryText: ctx.queryText,
        },
        memoryCalls.assemble.output,
      ),
    consolidate: (ctx) =>
      call(
        'consolidate',
        {
          botId: ctx.botId,
          runId: ctx.runId,
          attributes: ctx.attributes,
          turn: ctx.turn,
          turnRunId: ctx.turnRunId,
          triggerKind: ctx.triggerKind,
          userText: ctx.userText,
          assistantText: ctx.assistantText,
          silent: ctx.silent,
          recentEntries: [...ctx.recentEntries],
        },
        memoryCalls.consolidate.output,
      ).then((res) => res ?? undefined),
    remember: (input) =>
      call(
        'remember',
        cleanUndefined({
          content: input.content,
          tags: input.tags ? [...input.tags] : undefined,
          metadata: input.metadata,
          key: input.key,
        }),
        memoryCalls.remember.output,
      ),
    recall: (query = {}) =>
      call(
        'recall',
        cleanUndefined({
          query: query.query,
          tags: query.tags ? [...query.tags] : undefined,
          limit: query.limit,
        }),
        memoryCalls.recall.output,
      ),
    forget: (input) => call('forget', { id: input.id }, memoryCalls.forget.output),
  }
}

// ---------------------------------------------------------------------------
// Conformance suite
// ---------------------------------------------------------------------------

function assertMemory(cond: boolean, message: string): void {
  if (!cond) {
    throw new Error(message)
  }
}

/** Verifies a {@link BotMemory} implementation against the bot memory contract. */
export async function memoryConformance(
  create: () => BotMemory | Promise<BotMemory>,
): Promise<string[]> {
  const failures: string[] = []

  const check = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const sampleEntries: TranscriptEntry[] = [
    {
      id: 'e1',
      cursor: 'c1',
      role: 'user',
      content: 'Remember that we deploy on Tuesdays.',
      attachments: [],
      createdAt: 1_000,
    },
    {
      id: 'e2',
      cursor: 'c2',
      role: 'assistant',
      content: 'Got it, deployments are on Tuesdays.',
      attachments: [],
      createdAt: 1_100,
    },
  ]

  await check('assemble returns valid sections and history', async () => {
    const memory = await create()

    const assembled = await memory.assemble({
      botId: 'bot_1',
      runId: 'run_1',
      attributes: {},
      turn: 1,
      triggerKind: 'message',
      recentEntries: sampleEntries,
      queryText: 'When do we deploy?',
    })

    assertMemory(Array.isArray(assembled.sections), 'sections must be an array')
    assertMemory(Array.isArray(assembled.history), 'history must be an array')
  })

  await check('remember, recall, and forget work consistently when implemented', async () => {
    const memory = await create()

    if (!memory.remember || !memory.recall || !memory.forget) {
      return
    }

    const first = await memory.remember({
      content: 'Prefers concise bullet summaries',
      tags: ['style', 'preference'],
      key: 'pref_1',
    })

    const dup = await memory.remember({
      content: 'Different text same key',
      key: 'pref_1',
    })

    assertMemory(first.id === dup.id, 'remember should be idempotent on key')

    const found = await memory.recall({ query: 'concise', tags: ['style'] })

    assertMemory(
      found.some((item) => item.id === first.id),
      'recall did not return remembered item',
    )

    const removed = await memory.forget({ id: first.id })
    assertMemory(removed.deleted, 'forget did not delete item')

    const after = await memory.recall({ query: 'concise' })

    assertMemory(
      !after.some((item) => item.id === first.id),
      'recalled item was still returned after forget',
    )
  })

  await check('consolidate settles cleanly when implemented', async () => {
    const memory = await create()

    if (!memory.consolidate) {
      return
    }

    await memory.consolidate({
      botId: 'bot_1',
      runId: 'run_1',
      attributes: {},
      turn: 1,
      turnRunId: 'run_turn_1',
      triggerKind: 'message',
      userText: 'When do we deploy?',
      assistantText: 'On Tuesdays.',
      silent: false,
      recentEntries: sampleEntries,
    })
  })

  await check('separate memory instances do not leak state', async () => {
    const m1 = await create()
    const m2 = await create()

    if (!m1.remember || !m2.recall) {
      return
    }

    await m1.remember({ content: 'secret alpha fact', tags: ['alpha'] })
    const leaked = await m2.recall({ query: 'secret alpha fact' })
    assertMemory(leaked.length === 0, 'memory leaked across separate instances')
  })

  return failures
}
