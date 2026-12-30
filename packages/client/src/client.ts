import { Data, Effect, Option, Predicate, Schema, Stream } from 'effect'

import {
  resolveIds,
  type LoomsIds,
  DefinitionCatalogSchema,
  EffectCatalogSchema,
  EventEnvelopeSchema,
  cleanUndefined,
  EventTypeCatalogSchema,
  JsonValueSchema,
  readSubscriptionData,
  ReplayStepSchema,
  RunStateSchema,
  RunSummariesSchema,
  SecretContextSchema,
  SignalCatalogSchema,
  stringifyJson,
  traceHeaders,
  type DefinitionInput,
  type DefinitionRef,
  type EventEnvelope,
  type EventInput,
  type HasRequiredAttributes,
  type JsonValue,
  type RunAttributeFields,
  type RunAttributesOption,
  type RunState,
  type SecretContext,
  type SubscriptionTransport,
  type TraceContext,
  type WorkerCallback,
  type WorkerCallbackInput,
  type WorkerCallbackResult,
  type WorkerSecretsResult,
} from '@looms/core'

import { consumeSseStreamEffect, eventsFromSseData, sseFrames } from './sse'

class LoomsClientError extends Data.TaggedError('LoomsClientError')<{
  readonly cause?: unknown
  readonly message: string
  /** The host's answer, when it gave one. */
  readonly status?: number
}> {
  constructor(message: string, cause?: unknown, status?: number) {
    super({ cause, message, status })
    this.name = 'LoomsClientError'
  }
}

const decodeStreamError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
)

const StartResultSchema = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.String,
  state: RunStateSchema,
})

const RunResultSchema = Schema.Struct({ runId: Schema.String, state: RunStateSchema })

interface WorkerFailRequestBody {
  error: string
  nonRetryable?: boolean
  retryAfterMs?: number
}

function attemptPath(runId: string, attempt: WorkerCallback): string {
  return `/runs/${encodeURIComponent(runId)}/effects/${encodeURIComponent(attempt.effectId)}/${attempt.attempt}`
}

function workerCallbackBody(input: WorkerCallbackInput) {
  switch (input.kind) {
    case 'complete':
      return { events: input.events }

    case 'fail': {
      const body: WorkerFailRequestBody = { error: input.error }

      if (input.nonRetryable !== undefined) {
        body.nonRetryable = input.nonRetryable
      }

      if (input.retryAfterMs !== undefined) {
        body.retryAfterMs = input.retryAfterMs
      }

      return body
    }

    case 'heartbeat':
      return input.details === undefined ? {} : { details: input.details }
    case 'started':
      return input.withSecrets ? { withSecrets: true } : {}
    case 'cancelled':
      return {}

    default: {
      const exhaustive: never = input
      return exhaustive
    }
  }
}

const WorkerSecretsResultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('accepted'), secrets: SecretContextSchema }),
  Schema.Struct({
    status: Schema.Union([
      Schema.Literal('stale'),
      Schema.Literal('cancelled'),
      Schema.Literal('unavailable'),
    ]),
  }),
])

const WorkerCallbackResultSchema = Schema.Struct({
  status: Schema.Union([
    Schema.Literal('accepted'),
    Schema.Literal('stale'),
    Schema.Literal('cancelled'),
  ]),
  cancelRequested: Schema.Boolean,
  secrets: Schema.optional(WorkerSecretsResultSchema),
})

/** `appended` counts the events the run gained while the wake ran. */
const WakeResultSchema = Schema.Struct({
  runId: Schema.String,
  state: RunStateSchema,
  appended: Schema.Finite,
})

const EventsResultSchema = Schema.Struct({
  runId: Schema.String,
  events: Schema.Array(EventEnvelopeSchema),
})

const ReplayResultSchema = Schema.Struct({
  runId: Schema.String,
  step: Schema.NullOr(ReplayStepSchema),
})

const ProjectionResultSchema = Schema.Struct({
  runId: Schema.String,
  name: Schema.String,
  value: Schema.Unknown,
})

const PreviewEventSchema = Schema.Struct({
  type: Schema.String,
  payload: JsonValueSchema,
  threadId: Schema.optional(Schema.NullOr(Schema.String)),
  idempotencyKey: Schema.optional(Schema.NullOr(Schema.String)),
})

const PreviewEventsResultSchema = Schema.Struct({
  events: Schema.Array(PreviewEventSchema),
})

export interface LoomsClientOptions<Fields extends RunAttributeFields = RunAttributeFields> {
  baseUrl?: string
  fetch?: typeof fetch
  workerCallbackToken?: string
  /**
   * Appended as `grant` to the event-stream URL, for both SSE and WebSocket subscriptions. A read
   * grant cannot authorize other requests, so it is not sent on them.
   */
  grant?: string
  /** Declared run attributes, from `defineRunAttributes`. Types `attributes` on starts. */
  attributes?: Fields
  /**
   * The id format for the run id of a `stream` started without one. Match the host's `ids`. Defaults to `typeIds` (TypeID).
   */
  ids?: LoomsIds
}

type ClientStartArgs<Fields extends RunAttributeFields> = {
  kind: string
  definitionName: string
  definitionVersion?: string
  input?: JsonValue
  runId?: string
  /** Sent as the W3C `traceparent` and `tracestate` headers. */
  trace?: TraceContext
} & RunAttributesOption<Fields>

/** `stream`'s arguments after the definition. Options are required when an attribute is. */
export type ClientStreamArgs<
  TDef extends DefinitionRef,
  Fields extends RunAttributeFields = RunAttributeFields,
> =
  HasRequiredAttributes<Fields> extends true
    ? [input: DefinitionInput<TDef> | undefined, options: RunAttributesOption<Fields>]
    : [input?: DefinitionInput<TDef>, options?: RunAttributesOption<Fields>]

export interface StartResult {
  runId: string
  threadId: string
  state: RunState
}

export interface StreamHandle extends AsyncIterable<EventEnvelope> {
  readonly runId: string
}

export function createLoomsClient<const Fields extends RunAttributeFields = RunAttributeFields>(
  options: LoomsClientOptions<Fields> = {},
) {
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '')
  const fetchImpl = options.fetch ?? fetch
  const ids = resolveIds(options.ids)

  function request<T>(
    path: string,
    schema: Schema.ConstraintDecoder<T>,
    init?: RequestInit,
  ): Promise<T> {
    const headers = new Headers(init?.headers)

    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }

    return Effect.runPromise(
      Effect.gen(function* () {
        const res = yield* Effect.tryPromise({
          try: (signal) => fetchImpl(`${baseUrl}${path}`, { ...init, headers, signal }),
          catch: (cause) => new LoomsClientError('Request failed', cause),
        })

        if (!res.ok) {
          const body = yield* Effect.promise(() => res.text())
          return yield* new LoomsClientError(body || `HTTP ${res.status}`, undefined, res.status)
        }

        const body = yield* Effect.promise(() => res.json())
        return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
          Effect.mapError((cause) => new LoomsClientError('Invalid response body', cause)),
        )
      }),
    )
  }

  const subscribeEvents = (
    runId: string,
    onEvent: (event: EventEnvelope) => void,
    third: number | SubscribeEventsOptions = 1_000,
  ) => {
    const settings = subscriptionSettings(third, options.grant)
    let fromSeq = 1
    const controller = new AbortController()

    const run = Effect.gen(function* () {
      while (!controller.signal.aborted) {
        yield* Effect.gen(function* () {
          if (useWebSocket(settings)) {
            return yield* consumeWebSocket({
              baseUrl,
              runId,
              settings,
              signal: controller.signal,
              currentSeq: () => fromSeq,
              setSeq: (next) => {
                fromSeq = next
              },
              onEvent,
            })
          }

          const cursor = Math.max(0, fromSeq - 1)
          const headers = new Headers({ accept: 'text/event-stream' })

          if (cursor > 0) {
            headers.set('last-event-id', String(cursor))
          }

          const grant = yield* currentGrant(settings)

          const res = yield* Effect.tryPromise({
            try: (signal) =>
              fetchImpl(`${baseUrl}${eventsQuery(runId, fromSeq, settings, grant)}`, {
                headers,
                signal,
              }),
            catch: (cause) => new LoomsClientError('Event subscription failed', cause),
          })

          const body = res.body

          if (res.ok && body) {
            return yield* consumeSseStreamEffect(body, (frame) => {
              let resync = false

              deliverSubscriptionData({
                data: frame.data,
                runId,
                currentSeq: () => fromSeq,
                setSeq: (next) => {
                  fromSeq = next
                },
                onEvent,
                onResync: () => {
                  resync = true
                },
              })

              return resync ? false : undefined
            })
          }

          return yield* new LoomsClientError(
            res.ok ? 'event stream missing body' : `HTTP ${res.status}`,
          )
        }).pipe(Effect.ignore)

        if (controller.signal.aborted) {
          break
        }

        yield* Effect.sleep(settings.reconnectDelayMs)
      }
    })

    void Effect.runPromise(run, { signal: controller.signal }).catch(() => undefined)

    return () => {
      controller.abort()
    }
  }

  const postStart = (
    path: '/runs' | '/runs/launch',
    args: ClientStartArgs<Fields> & { secrets?: SecretContext },
  ) => {
    const { trace, ...body } = args

    return request(path, StartResultSchema, {
      method: 'POST',
      headers: traceHeaders(trace),
      body: stringifyJson(body),
    })
  }

  const startRun = (args: ClientStartArgs<Fields> & { secrets?: SecretContext }) =>
    postStart('/runs', args)

  const launchRun = (args: ClientStartArgs<Fields> & { secrets?: SecretContext }) =>
    postStart('/runs/launch', args)

  const startFromDefinition = <TDef extends DefinitionRef>(
    path: '/runs' | '/runs/launch',
    definition: TDef,
    input?: DefinitionInput<TDef>,
  ) =>
    request(path, StartResultSchema, {
      method: 'POST',
      body: stringifyJson({
        kind: definition.kind,
        definitionName: definition.name,
        definitionVersion: definition.version,
        input,
      }),
    })

  const workerHeaders = options.workerCallbackToken
    ? { authorization: `Bearer ${options.workerCallbackToken}` }
    : undefined

  const workerCallback = (
    runId: string,
    input: WorkerCallbackInput,
  ): Promise<WorkerCallbackResult> => {
    const body = workerCallbackBody(input)

    return request(`${attemptPath(runId, input)}/${input.kind}`, WorkerCallbackResultSchema, {
      method: 'POST',
      headers: workerHeaders,
      body: stringifyJson(body),
    })
  }

  /** Read the secrets for one attempt. Only the attempt that is currently running gets them. */
  const workerSecrets = (runId: string, attempt: WorkerCallback): Promise<WorkerSecretsResult> =>
    request(`${attemptPath(runId, attempt)}/secrets`, WorkerSecretsResultSchema, {
      method: 'POST',
      headers: workerHeaders,
      body: '{}',
    })

  const streamRun = (args: ClientStartArgs<Fields>): StreamHandle => {
    const { trace, ...body } = args
    const runId = body.runId ?? ids.create('run')

    const stream = Stream.unwrap(
      Effect.tryPromise({
        try: (signal) =>
          fetchImpl(`${baseUrl}/runs`, {
            method: 'POST',
            headers: {
              ...traceHeaders(trace),
              'content-type': 'application/json',
              accept: 'text/event-stream',
            },
            body: stringifyJson({ ...body, runId }),
            signal,
          }),
        catch: (cause) => new LoomsClientError('Failed to start event stream', cause),
      }).pipe(
        Effect.flatMap((res) =>
          res.ok && res.body
            ? Effect.succeed(sseFrames(res.body))
            : new LoomsClientError(res.ok ? 'SSE stream missing body' : `HTTP ${res.status}`),
        ),
      ),
    ).pipe(
      Stream.takeWhile((frame) => frame.event !== 'done'),
      Stream.mapEffect((frame) => {
        if (frame.event !== 'error') {
          return Effect.succeed(eventsFromSseData(frame.data, runId))
        }

        const decoded = decodeStreamError(frame.data)
        return new LoomsClientError(Option.isSome(decoded) ? decoded.value.error : frame.data)
      }),
      Stream.flatMap(Stream.fromIterable),
    )

    return Object.assign(Stream.toAsyncIterable(stream), { runId })
  }

  return {
    /** The id format this client draws from. */
    ids,
    /**
     * Start a run by `{ kind, definitionName }` when you only have names. Answers after the first
     * wake, so a short run can come back finished.
     */
    startRun,
    /**
     * Like `startRun`, but answers once the start is committed and leaves the first wake to the
     * host's scheduler. The returned state is the freshly started run; read or subscribe for progress.
     */
    launchRun,
    /** Start a run from a definition object (agent, workflow, or your own kind). */
    start: <TDef extends DefinitionRef>(definition: TDef, input?: DefinitionInput<TDef>) =>
      startFromDefinition('/runs', definition, input),
    /**
     * Like `start`, but answers once the start is committed and leaves the first wake to the
     * host's scheduler.
     */
    launch: <TDef extends DefinitionRef>(definition: TDef, input?: DefinitionInput<TDef>) =>
      startFromDefinition('/runs/launch', definition, input),
    getRun: (runId: string) => request(`/runs/${encodeURIComponent(runId)}`, RunResultSchema),
    getState: (runId: string) => request(`/runs/${encodeURIComponent(runId)}`, RunResultSchema),
    getEvents: (runId: string, opts?: { fromSeq?: number; limit?: number }) => {
      const params = new URLSearchParams()

      if (opts?.fromSeq !== undefined) {
        params.set('fromSeq', String(opts.fromSeq))
      }

      if (opts?.limit !== undefined) {
        params.set('limit', String(opts.limit))
      }

      const q = params.toString()
      return request(
        `/runs/${encodeURIComponent(runId)}/events${q ? `?${q}` : ''}`,
        EventsResultSchema,
      )
    },
    signal: (runId: string, events: ReadonlyArray<EventInput>) =>
      request(`/runs/${encodeURIComponent(runId)}/events`, RunResultSchema, {
        method: 'POST',
        body: stringifyJson({ events }),
      }),
    sendSignal: (
      runId: string,
      namespace: string,
      name: string,
      body: { input?: JsonValue; threadId?: string; idempotencyKey?: string } = {},
    ) =>
      request(
        `/runs/${encodeURIComponent(runId)}/signals/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
        RunResultSchema,
        { method: 'POST', body: stringifyJson(body) },
      ),
    wake: (runId: string) =>
      request(`/runs/${encodeURIComponent(runId)}/wake`, WakeResultSchema, { method: 'POST' }),
    /** Cancel a thread and its descendants; omit `threadId` to cancel the whole run. */
    cancel: (runId: string, threadId?: string) =>
      request(`/runs/${encodeURIComponent(runId)}/cancel`, RunResultSchema, {
        method: 'POST',
        body: stringifyJson(threadId === undefined ? {} : { threadId }),
      }),
    /** Start a new run that continues where a finished run ended. */
    fork: (sourceRunId: string, forkOptions?: { runId?: string; secrets?: SecretContext }) =>
      request(`/runs/${encodeURIComponent(sourceRunId)}/fork`, StartResultSchema, {
        method: 'POST',
        body: stringifyJson(
          cleanUndefined({ runId: forkOptions?.runId, secrets: forkOptions?.secrets }),
        ),
      }),
    workerCallback,
    workerSecrets,
    listRunSummaries: () => request('/runs/summaries', RunSummariesSchema),
    listDefinitions: () => request('/definitions', DefinitionCatalogSchema),
    listEffects: () => request('/definitions/effects', EffectCatalogSchema),
    listSignals: () => request('/definitions/signals', SignalCatalogSchema),
    listEvents: () => request('/definitions/events', EventTypeCatalogSchema),
    previewSignal: (
      namespace: string,
      name: string,
      body: { input?: JsonValue; threadId?: string } = {},
    ) =>
      request(
        `/definitions/signals/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/preview`,
        PreviewEventsResultSchema,
        { method: 'POST', body: stringifyJson(body) },
      ),
    previewEvents: (events: ReadonlyArray<EventInput>) =>
      request('/definitions/events/preview', PreviewEventsResultSchema, {
        method: 'POST',
        body: stringifyJson({ events }),
      }),
    replayTo: (runId: string, seq: number) =>
      request(`/runs/${encodeURIComponent(runId)}/replay?seq=${seq}`, ReplayResultSchema),
    project: (runId: string, name: string) =>
      request(
        `/runs/${encodeURIComponent(runId)}/projections/${encodeURIComponent(name)}`,
        ProjectionResultSchema,
      ),
    subscribeEvents,
    /**
     * Subscribe to the run log, then start execution so deltas arrive live.
     * Yields events in store order, including live module events such as `agent.turn.text_delta`.
     */
    streamRun,
    stream: <TDef extends DefinitionRef>(
      definition: TDef,
      ...[input, streamOptions]: ClientStreamArgs<TDef, Fields>
    ): StreamHandle =>
      streamRun({
        ...streamOptions,
        kind: definition.kind,
        definitionName: definition.name,
        definitionVersion: definition.version,
        input,
      }),
  }
}

export type LoomsClient = ReturnType<typeof createLoomsClient>

export interface SubscribeEventsOptions {
  readonly transport?: SubscriptionTransport
  readonly reconnectDelayMs?: number
  readonly threadId?: string
  readonly includeEphemeral?: boolean
  readonly webSocket?: SubscriptionSocketConstructor
  /**
   * A read grant for the run, or what gives the current one, in place of the client's `grant`.
   * Asked again on every connection, so a short-lived grant can be renewed. A WebSocket carries it
   * as its subprotocol, kept out of URLs and logs; SSE carries it as `grant`.
   */
  readonly grant?: string | (() => string | undefined | Promise<string | undefined>)
  /** How often an open WebSocket is pinged; one silent for two of these is reconnected. `0` turns it off. */
  readonly heartbeatMs?: number
}

export interface SubscriptionSocket {
  addEventListener(type: string, listener: (event: { readonly data?: unknown }) => void): void
  close(code?: number, reason?: string): void
  /** Sends a text frame. The heartbeat uses it; a socket without it is not pinged. */
  send?(data: string): void
}

export interface SubscriptionSocketConstructor {
  new (url: string, protocols?: string | string[]): SubscriptionSocket
}

/** How often an open subscription socket is pinged. The Durable Object answers `ping` with `pong`. */
export const SOCKET_HEARTBEAT_MS = 30_000

/** The close code for a socket that went silent past its heartbeat. */
export const SOCKET_SILENT_CLOSE = 4_001

/**
 * Keeps a subscription socket honest: sends `ping` every `intervalMs` and closes the socket when
 * nothing at all, `pong` included, has arrived for two intervals, so a dead connection that never
 * reported closing is reconnected. Call `received` on every message; call the returned `stop` once
 * the socket closes. An interval of `0`, or a socket that cannot send, does nothing.
 */
/** What `socketHeartbeat` gives back: tell it a message arrived, and stop it. */
export interface SocketHeartbeat {
  readonly received: () => void
  readonly stop: () => void
}

export function socketHeartbeat(
  socket: SubscriptionSocket,
  intervalMs: number = SOCKET_HEARTBEAT_MS,
): SocketHeartbeat {
  const send = socket.send?.bind(socket)

  if (intervalMs <= 0 || send === undefined) {
    return { received: () => undefined, stop: () => undefined }
  }

  let lastHeard = Date.now()

  const timer = setInterval(() => {
    if (Date.now() - lastHeard > intervalMs * 2) {
      clearInterval(timer)
      socket.close(SOCKET_SILENT_CLOSE, 'heartbeat timed out')
      return
    }

    try {
      send('ping')
    } catch {
      // A socket closing under the timer throws on send; its close listener reconnects.
    }
  }, intervalMs)

  return {
    received: () => {
      lastHeard = Date.now()
    },
    stop: () => {
      clearInterval(timer)
    },
  }
}

/** The subprotocols a socket opens with to carry a read grant, or none without one. */
export function grantProtocols(grant: string | undefined): string[] | undefined {
  return grant === undefined || grant === '' ? undefined : [grant]
}

interface SubscriptionDelivery {
  readonly data: string
  readonly runId: string
  readonly currentSeq: () => number
  readonly setSeq: (seq: number) => void
  readonly onEvent: (event: EventEnvelope) => void
  readonly onResync: () => void
}

interface WebSocketSubscription {
  readonly baseUrl: string
  readonly runId: string
  readonly settings: ResolvedSubscription
  readonly signal: AbortSignal
  readonly currentSeq: () => number
  readonly setSeq: (seq: number) => void
  readonly onEvent: (event: EventEnvelope) => void
}

interface ResolvedSubscription extends SubscribeEventsOptions {
  readonly transport: SubscriptionTransport
  readonly reconnectDelayMs: number
}

function subscriptionSettings(
  third: number | SubscribeEventsOptions,
  grant: string | undefined,
): ResolvedSubscription {
  if (Predicate.isNumber(third)) {
    return { transport: 'sse', reconnectDelayMs: third, grant }
  }

  return {
    transport: third.transport ?? 'sse',
    reconnectDelayMs: third.reconnectDelayMs ?? 1_000,
    threadId: third.threadId,
    includeEphemeral: third.includeEphemeral,
    webSocket: third.webSocket,
    heartbeatMs: third.heartbeatMs,
    grant: third.grant ?? grant,
  }
}

/** The grant for one connection: the subscription's, asked again each time when it is a function. */
const currentGrant = (settings: ResolvedSubscription): Effect.Effect<string | undefined> =>
  Effect.promise(async () => {
    const grant = settings.grant
    return Predicate.isFunction(grant) ? await grant() : grant
  })

function useWebSocket(settings: ResolvedSubscription): boolean {
  if (settings.transport !== 'websocket' && settings.transport !== 'auto') {
    return false
  }

  return settings.webSocket !== undefined || globalWebSocket() !== undefined
}

function eventsQuery(
  runId: string,
  fromSeq: number,
  settings: ResolvedSubscription,
  grant: string | undefined,
): string {
  const params = new URLSearchParams({ fromSeq: String(fromSeq) })

  if (settings.threadId) {
    params.set('threadId', settings.threadId)
  }

  if (settings.includeEphemeral === false) {
    params.set('includeEphemeral', 'false')
  }

  if (grant !== undefined && grant !== '') {
    params.set('grant', grant)
  }

  return `/runs/${encodeURIComponent(runId)}/events?${params.toString()}`
}

/** Resolve a possibly-relative HTTP base so `new URL(path, base)` never throws on `''` or `/app`. */
export function absoluteHttpBase(baseUrl: string): string {
  try {
    return new URL(baseUrl).toString()
  } catch {
    const page =
      typeof globalThis.location !== 'undefined' && Predicate.isString(globalThis.location.href)
        ? globalThis.location.href
        : 'http://localhost/'

    return new URL(baseUrl === '' ? '.' : baseUrl, page).toString()
  }
}

function webSocketUrl(baseUrl: string, path: string): string {
  const url = new URL(path, absoluteHttpBase(baseUrl))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

function globalWebSocket(): SubscriptionSocketConstructor | undefined {
  if (!('WebSocket' in globalThis) || !Predicate.isFunction(globalThis.WebSocket)) {
    return undefined
  }

  return globalThis.WebSocket
}

function consumeWebSocket(
  subscription: WebSocketSubscription,
): Effect.Effect<void, LoomsClientError> {
  const Socket = subscription.settings.webSocket ?? globalWebSocket()

  if (!Socket) {
    return Effect.void
  }

  return Effect.flatMap(currentGrant(subscription.settings), (grant) => openSocket(Socket, grant))

  function openSocket(
    Ctor: SubscriptionSocketConstructor,
    grant: string | undefined,
  ): Effect.Effect<void, LoomsClientError> {
    // The grant rides as the subprotocol, not in the URL.
    const url = webSocketUrl(
      subscription.baseUrl,
      eventsQuery(subscription.runId, subscription.currentSeq(), subscription.settings, undefined),
    )

    return Effect.callback((resume) => {
      const protocols = grantProtocols(grant)
      const socket = protocols === undefined ? new Ctor(url) : new Ctor(url, protocols)
      const heartbeat = socketHeartbeat(socket, subscription.settings.heartbeatMs)

      const finish = () => {
        heartbeat.stop()
        resume(Effect.void)
      }

      if (subscription.signal.aborted) {
        socket.close()
        finish()
        return Effect.void
      }

      const onAbort = () => {
        socket.close()
        finish()
      }

      subscription.signal.addEventListener('abort', onAbort)

      socket.addEventListener('message', (event) => {
        heartbeat.received()

        if (!Predicate.isString(event.data)) {
          return
        }

        deliverSubscriptionData({
          data: event.data,
          runId: subscription.runId,
          currentSeq: subscription.currentSeq,
          setSeq: subscription.setSeq,
          onEvent: subscription.onEvent,
          onResync: () => {
            socket.close()
          },
        })
      })

      socket.addEventListener('close', finish)
      socket.addEventListener('error', finish)

      return Effect.sync(() => {
        heartbeat.stop()
        subscription.signal.removeEventListener('abort', onAbort)
        socket.close()
      })
    })
  }
}

function deliverSubscriptionData(delivery: SubscriptionDelivery): void {
  const read = readSubscriptionData(delivery.data, delivery.runId)

  switch (read.kind) {
    case 'events': {
      const fromSeq = delivery.currentSeq()
      let next = fromSeq

      for (const event of read.events) {
        if (event.seq < fromSeq) {
          continue
        }

        delivery.onEvent(event)
        next = Math.max(next, event.seq + 1)
      }

      delivery.setSeq(next)
      return
    }

    case 'resync':
      delivery.setSeq(read.head)
      delivery.onResync()
      return

    case 'hello':
    case 'ignore':
      return

    default: {
      const unexpected: never = read
      return unexpected
    }
  }
}
