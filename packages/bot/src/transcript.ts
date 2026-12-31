import { Data, Option, Schema } from 'effect'

import { AttachmentSchema, type Attachment } from '@looms/agent'
import {
  JsonValueSchema,
  cleanUndefined,
  type JsonObject,
  type JsonValue,
  type RunAttributes,
} from '@looms/core'

export const MAX_ATTACHMENTS = 10
export const DEFAULT_TRANSCRIPT_LIMIT = 50
export const MAX_TRANSCRIPT_LIMIT = 200

export const TranscriptRoleSchema = Schema.Union([
  Schema.Literal('user'),
  Schema.Literal('assistant'),
  Schema.Literal('event'),
])
export type TranscriptRole = Schema.Schema.Type<typeof TranscriptRoleSchema>

export const TranscriptMetadataSchema = Schema.Record(Schema.String, Schema.Json)
export type TranscriptMetadata = Schema.Schema.Type<typeof TranscriptMetadataSchema>

export const TranscriptEntrySchema = Schema.Struct({
  id: Schema.String,
  cursor: Schema.String,
  role: TranscriptRoleSchema,
  content: Schema.String,
  attachments: Schema.Array(AttachmentSchema),
  metadata: Schema.optional(TranscriptMetadataSchema),
  turnRunId: Schema.optional(Schema.String),
  createdAt: Schema.Finite,
})
export type TranscriptEntry = Schema.Schema.Type<typeof TranscriptEntrySchema>

export const TranscriptPageSchema = Schema.Struct({
  entries: Schema.Array(TranscriptEntrySchema),
  nextCursor: Schema.NullOr(Schema.String),
  prevCursor: Schema.NullOr(Schema.String),
  hasMore: Schema.Boolean,
})
export type TranscriptPage = Schema.Schema.Type<typeof TranscriptPageSchema>

export const BotTranscriptErrorCodeSchema = Schema.Union([
  Schema.Literal('transcript_denied'),
  Schema.Literal('cursor_unknown'),
  Schema.Literal('invalid_input'),
  Schema.Literal('entry_not_found'),
])
export type BotTranscriptErrorCode = Schema.Schema.Type<typeof BotTranscriptErrorCodeSchema>

/** A refusal from a transcript store. Recorded and not retried. */
export class BotTranscriptError extends Data.TaggedError('BotTranscriptError')<{
  readonly code: BotTranscriptErrorCode
  readonly message: string
}> {}

export interface AppendTranscriptInput {
  readonly role: TranscriptRole
  readonly content: string
  readonly attachments?: readonly Attachment[]
  readonly metadata?: JsonObject
  readonly turnRunId?: string
  /** Idempotency key. Repeated appends with the same key return the original entry. */
  readonly key?: string
}

export interface TranscriptQuery {
  /** Return entries strictly before this cursor (for scrolling older history). */
  readonly before?: string
  /** Return entries strictly after this cursor (for following forward). */
  readonly after?: string
  /** Maximum entries to return. Without `before` or `after`, returns the latest `limit` entries. */
  readonly limit?: number
}

/**
 * Append-only, cursor-paginated timeline for a long-lived bot. Kept outside the Looms run log so
 * multi-year conversations stay O(1) to page and never bloat run snapshots.
 */
export interface BotTranscript {
  readonly append: (input: AppendTranscriptInput) => Promise<TranscriptEntry>
  readonly list: (query?: TranscriptQuery) => Promise<TranscriptPage>
  readonly get: (id: string) => Promise<TranscriptEntry | null>
}

export interface BotCaller {
  readonly runId: string
  readonly attributes: RunAttributes
}

/** Resolves a transcript by id for a caller. Throw `BotTranscriptError('transcript_denied')` to refuse. */
export type TranscriptResolver = (
  transcriptId: string,
  caller: BotCaller,
) => BotTranscript | Promise<BotTranscript>

export interface MemoryTranscriptOptions {
  /** Epoch milliseconds. Tests pass a deterministic clock. */
  readonly now?: () => number
  /** Identifies this transcript log inside its cursors so foreign cursors are refused. */
  readonly logId?: string
}

const CURSOR_WIDTH = 12

function refuse(code: BotTranscriptErrorCode, message: string): never {
  throw new BotTranscriptError({ code, message })
}

function checkAttachments(attachments: readonly Attachment[] | undefined): Attachment[] {
  const files = attachments ?? []

  if (files.length > MAX_ATTACHMENTS) {
    refuse('invalid_input', `A transcript entry carries at most ${MAX_ATTACHMENTS} attachments`)
  }

  if (files.some((file) => file.id === '' || file.mediaType === '')) {
    refuse('invalid_input', 'An attachment needs an id and a media type')
  }

  return [...files]
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_TRANSCRIPT_LIMIT
  }

  if (!Number.isInteger(limit) || limit <= 0) {
    refuse('invalid_input', 'Transcript limit must be a positive integer')
  }

  return Math.min(limit, MAX_TRANSCRIPT_LIMIT)
}

function makeCursor(logId: string, index: number): string {
  return `${logId}:${String(index).padStart(CURSOR_WIDTH, '0')}`
}

function parseCursor(logId: string, cursor: string, length: number): number {
  const prefix = `${logId}:`

  if (!cursor.startsWith(prefix)) {
    refuse('cursor_unknown', `Unknown transcript cursor "${cursor}"`)
  }

  const raw = cursor.slice(prefix.length)

  if (!/^\d+$/.test(raw)) {
    refuse('cursor_unknown', `Unknown transcript cursor "${cursor}"`)
  }

  const index = Number(raw)

  if (!Number.isInteger(index) || index < 0 || index >= length) {
    refuse('cursor_unknown', `Unknown transcript cursor "${cursor}"`)
  }

  return index
}

/** Reference in-memory implementation of {@link BotTranscript}. */
export function createMemoryTranscript(options: MemoryTranscriptOptions = {}): BotTranscript {
  // oxlint-disable-next-line effecttsgo/global-date -- default wall-clock fallback for plain JS callers
  const now = options.now ?? (() => Date.now())
  const logId = options.logId ?? crypto.randomUUID().slice(0, 8)
  const entries: TranscriptEntry[] = []
  const byId = new Map<string, TranscriptEntry>()
  const byKey = new Map<string, TranscriptEntry>()

  return {
    append(input) {
      if (input.key !== undefined) {
        const existing = byKey.get(input.key)

        if (existing) {
          return Promise.resolve(existing)
        }
      }

      const attachments = checkAttachments(input.attachments)
      const index = entries.length
      const cursor = makeCursor(logId, index)
      const id = `entry_${logId}_${index + 1}`

      let entry: TranscriptEntry = {
        id,
        cursor,
        role: input.role,
        content: input.content,
        attachments,
        createdAt: now(),
      }

      if (input.metadata !== undefined) {
        entry = { ...entry, metadata: input.metadata }
      }

      if (input.turnRunId !== undefined) {
        entry = { ...entry, turnRunId: input.turnRunId }
      }

      entries.push(entry)
      byId.set(id, entry)

      if (input.key !== undefined) {
        byKey.set(input.key, entry)
      }

      return Promise.resolve(entry)
    },

    list(query = {}) {
      if (query.before !== undefined && query.after !== undefined) {
        return Promise.reject(
          new BotTranscriptError({
            code: 'invalid_input',
            message: 'Pass either "before" or "after", not both',
          }),
        )
      }

      let limit: number

      try {
        limit = clampLimit(query.limit)
      } catch (error) {
        return Promise.reject(error)
      }

      if (query.before !== undefined) {
        let beforeIndex: number

        try {
          beforeIndex = parseCursor(logId, query.before, entries.length)
        } catch (error) {
          return Promise.reject(error)
        }

        const start = Math.max(0, beforeIndex - limit)
        const slice = entries.slice(start, beforeIndex)

        return Promise.resolve({
          entries: slice,
          prevCursor: slice[0]?.cursor ?? null,
          nextCursor: slice.at(-1)?.cursor ?? null,
          hasMore: start > 0,
        })
      }

      if (query.after !== undefined) {
        let afterIndex: number

        try {
          afterIndex = parseCursor(logId, query.after, entries.length)
        } catch (error) {
          return Promise.reject(error)
        }

        const start = afterIndex + 1
        const end = Math.min(entries.length, start + limit)
        const slice = entries.slice(start, end)

        return Promise.resolve({
          entries: slice,
          prevCursor: slice[0]?.cursor ?? null,
          nextCursor: slice.at(-1)?.cursor ?? null,
          hasMore: end < entries.length,
        })
      }

      const start = Math.max(0, entries.length - limit)
      const slice = entries.slice(start)

      return Promise.resolve({
        entries: slice,
        prevCursor: slice[0]?.cursor ?? null,
        nextCursor: slice.at(-1)?.cursor ?? null,
        hasMore: start > 0,
      })
    },

    get(id) {
      return Promise.resolve(byId.get(id) ?? null)
    },
  }
}

// ---------------------------------------------------------------------------
// Remote HTTP bridge (for Durable Objects / separate-process storage)
// ---------------------------------------------------------------------------

const transcriptCalls = {
  append: {
    input: Schema.Struct({
      role: TranscriptRoleSchema,
      content: Schema.String,
      attachments: Schema.optional(Schema.Array(AttachmentSchema)),
      metadata: Schema.optional(TranscriptMetadataSchema),
      turnRunId: Schema.optional(Schema.String),
      key: Schema.optional(Schema.String),
    }),
    output: TranscriptEntrySchema,
  },
  list: {
    input: Schema.Struct({
      before: Schema.optional(Schema.String),
      after: Schema.optional(Schema.String),
      limit: Schema.optional(Schema.Finite),
    }),
    output: TranscriptPageSchema,
  },
  get: {
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.NullOr(TranscriptEntrySchema),
  },
}

export type TranscriptMethod = keyof typeof transcriptCalls

export type TranscriptCallValue = TranscriptEntry | TranscriptPage | null

export type TranscriptReply =
  | { readonly ok: true; readonly value: TranscriptCallValue }
  | { readonly ok: false; readonly code: BotTranscriptErrorCode; readonly message: string }

const TranscriptCallSchema = Schema.Struct({
  method: Schema.String,
  input: Schema.optional(JsonValueSchema),
})

const TranscriptAnswerSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: JsonValueSchema }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: BotTranscriptErrorCodeSchema,
    message: Schema.String,
  }),
])

const decodeCall = Schema.decodeUnknownOption(TranscriptCallSchema)
const decodeCallText = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptCallSchema))
const decodeAnswerText = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptAnswerSchema))

function isMethod(name: string): name is TranscriptMethod {
  return Object.hasOwn(transcriptCalls, name)
}

function refusal(code: BotTranscriptErrorCode, message: string): TranscriptReply {
  return { ok: false, code, message }
}

function parseInput<A, I>(
  method: TranscriptMethod,
  schema: Schema.Codec<A, I>,
  input: JsonValue,
): A {
  const decoded = Schema.decodeUnknownOption(schema)(input)

  if (Option.isNone(decoded)) {
    throw new BotTranscriptError({
      code: 'invalid_input',
      message: `Invalid input for transcript method "${method}"`,
    })
  }

  return decoded.value
}

/** Run one untrusted JSON transcript call against a local {@link BotTranscript}. */
export async function answerTranscriptCall(
  transcript: BotTranscript,
  call: JsonValue,
): Promise<TranscriptReply> {
  const decoded = decodeCall(call)

  if (Option.isNone(decoded)) {
    return refusal('invalid_input', 'A transcript call is { method, input }')
  }

  const { method, input } = decoded.value

  if (!isMethod(method)) {
    return refusal('invalid_input', `The transcript has no call "${method}"`)
  }

  try {
    switch (method) {
      case 'append': {
        const parsed = parseInput('append', transcriptCalls.append.input, input ?? {})
        return { ok: true, value: await transcript.append(parsed) }
      }

      case 'list': {
        const parsed = parseInput('list', transcriptCalls.list.input, input ?? {})
        return { ok: true, value: await transcript.list(parsed) }
      }

      case 'get': {
        const parsed = parseInput('get', transcriptCalls.get.input, input ?? {})
        return { ok: true, value: await transcript.get(parsed.id) }
      }

      default: {
        const unexpected: never = method
        return unexpected
      }
    }
  } catch (error) {
    if (error instanceof BotTranscriptError) {
      return refusal(error.code, error.message)
    }

    throw error
  }
}

function respond(reply: TranscriptReply, status = 200): Response {
  return new Response(JSON.stringify(reply), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Serve transcripts over HTTP. Authenticate the caller inside `resolve`. */
export function transcriptHandler(
  resolve: (request: Request) => BotTranscript | Promise<BotTranscript>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== 'POST') {
      return respond(refusal('invalid_input', 'A transcript call is a POST'), 405)
    }

    const call = decodeCallText(await request.text())

    if (Option.isNone(call)) {
      return respond(refusal('invalid_input', 'A transcript call is JSON of { method, input }'))
    }

    try {
      const transcript = await resolve(request)
      return respond(await answerTranscriptCall(transcript, call.value))
    } catch (error) {
      if (error instanceof BotTranscriptError) {
        return respond(refusal(error.code, error.message))
      }

      return new Response(null, { status: 500 })
    }
  }
}

export interface RemoteTranscriptOptions {
  readonly url: string
  readonly fetch?: (request: Request) => Promise<Response>
  readonly headers?: () => Record<string, string> | Promise<Record<string, string>>
  /** Per-request timeout in milliseconds. Defaults to 30,000ms. Set `null` to disable. */
  readonly timeoutMs?: number | null
}

const DEFAULT_REMOTE_TIMEOUT_MS = 30_000

/** Client for a {@link BotTranscript} served via {@link transcriptHandler}. */
export function remoteTranscript(options: RemoteTranscriptOptions): BotTranscript {
  // oxlint-disable-next-line effecttsgo/global-fetch -- default HTTP transport for plain JS callers
  const send = options.fetch ?? ((request: Request) => fetch(request))
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_REMOTE_TIMEOUT_MS : options.timeoutMs

  async function call<A, I>(
    method: TranscriptMethod,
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
      throw new Error(`The transcript answered ${response.status} to "${method}"`)
    }

    const answer = decodeAnswerText(await response.text())

    if (Option.isNone(answer)) {
      throw new Error(`The transcript gave an unreadable answer to "${method}"`)
    }

    if (!answer.value.ok) {
      throw new BotTranscriptError({ code: answer.value.code, message: answer.value.message })
    }

    const value = Schema.decodeUnknownOption(output)(answer.value.value)

    if (Option.isNone(value)) {
      throw new Error(`The transcript gave an unreadable result for "${method}"`)
    }

    return value.value
  }

  return {
    append: (input) => {
      const payload = cleanUndefined({
        role: input.role,
        content: input.content,
        attachments: input.attachments ? [...input.attachments] : undefined,
        metadata: input.metadata,
        turnRunId: input.turnRunId,
        key: input.key,
      })

      return call('append', payload, transcriptCalls.append.output)
    },
    list: (query = {}) => {
      const payload = cleanUndefined({
        before: query.before,
        after: query.after,
        limit: query.limit,
      })

      return call('list', payload, transcriptCalls.list.output)
    },
    get: (id) => call('get', { id }, transcriptCalls.get.output),
  }
}

// ---------------------------------------------------------------------------
// Conformance suite
// ---------------------------------------------------------------------------

export interface TranscriptClock {
  now(): number
  advance(ms: number): void
}

function makeTranscriptClock(start = 1_000): TranscriptClock {
  let time = start

  return {
    now: () => time,
    advance: (ms) => {
      time += ms
    },
  }
}

function assertCondition(cond: boolean, message: string): void {
  if (!cond) {
    throw new Error(message)
  }
}

/** Verifies a {@link BotTranscript} implementation against the bot transcript contract. */
export async function transcriptConformance(
  create: (clock: TranscriptClock) => BotTranscript | Promise<BotTranscript>,
): Promise<string[]> {
  const failures: string[] = []

  const check = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  await check('append and get preserve content, order, attachments, and metadata', async () => {
    const clock = makeTranscriptClock()
    const t = await create(clock)

    const a = await t.append({
      role: 'user',
      content: 'first',
      attachments: [{ id: 'f1', mediaType: 'image/png', name: 'shot.png' }],
      metadata: { source: 'web' },
    })

    clock.advance(100)
    const b = await t.append({ role: 'assistant', content: 'second', turnRunId: 'run_1' })

    assertCondition(a.content === 'first', 'first entry content mismatch')

    assertCondition(
      a.attachments.length === 1 && a.attachments[0]?.id === 'f1',
      'attachment missing',
    )

    assertCondition(b.turnRunId === 'run_1', 'turnRunId missing')
    assertCondition(b.createdAt >= a.createdAt, 'timestamps out of order')

    const found = await t.get(a.id)
    assertCondition(found !== null && found.id === a.id, 'get did not find appended entry')

    assertCondition(
      (await t.get('missing_entry_id')) === null,
      'get should return null for missing id',
    )
  })

  await check('append is idempotent on key', async () => {
    const t = await create(makeTranscriptClock())
    const first = await t.append({ role: 'user', content: 'hello', key: 'k1' })
    const second = await t.append({ role: 'user', content: 'hello again', key: 'k1' })

    assertCondition(
      first.id === second.id && first.cursor === second.cursor,
      'duplicate key created entry',
    )

    const page = await t.list()
    assertCondition(page.entries.length === 1, `expected 1 entry, got ${page.entries.length}`)
  })

  await check('list supports latest, before, and after cursor pagination', async () => {
    const t = await create(makeTranscriptClock())

    for (let i = 1; i <= 5; i += 1) {
      await t.append({ role: 'user', content: `m${i}` })
    }

    const latest = await t.list({ limit: 2 })

    assertCondition(
      latest.entries.map((e) => e.content).join(',') === 'm4,m5',
      'latest page did not return tail chronologically',
    )

    assertCondition(latest.hasMore, 'latest should report hasMore')
    assertCondition(latest.prevCursor !== null, 'latest should set prevCursor')

    const older = await t.list({ before: latest.prevCursor ?? undefined, limit: 2 })

    assertCondition(
      older.entries.map((e) => e.content).join(',') === 'm2,m3',
      'before page did not return previous slice',
    )

    assertCondition(older.hasMore, 'older page should report hasMore')

    const forward = await t.list({ after: older.entries[0]?.cursor, limit: 2 })

    assertCondition(
      forward.entries.map((e) => e.content).join(',') === 'm3,m4',
      'after page did not advance forward',
    )
  })

  await check('rejects unknown cursors and invalid attachment lists', async () => {
    const t1 = await create(makeTranscriptClock())
    const t2 = await create(makeTranscriptClock())
    const e1 = await t1.append({ role: 'user', content: 'one' })

    let caughtForeign = false

    try {
      await t2.list({ before: e1.cursor })
    } catch (error) {
      caughtForeign = error instanceof BotTranscriptError && error.code === 'cursor_unknown'
    }

    assertCondition(caughtForeign, 'foreign cursor was not refused with cursor_unknown')

    let caughtTooMany = false

    try {
      await t1.append({
        role: 'user',
        content: 'too many',
        attachments: Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, idx) => ({
          id: `f${idx}`,
          mediaType: 'text/plain',
        })),
      })
    } catch (error) {
      caughtTooMany = error instanceof BotTranscriptError && error.code === 'invalid_input'
    }

    assertCondition(caughtTooMany, 'over-limit attachments were not refused with invalid_input')
  })

  return failures
}
