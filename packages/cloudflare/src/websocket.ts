import { Effect, Option, Predicate, Schema } from 'effect'

import {
  attachmentFromFilter,
  EVENT_PAGE_SIZE,
  fanoutSubscription,
  openSubscription,
  pushSubscriptionEvents,
  subscriptionFilter,
  subscriptionFromSeq,
  type AttachedSubscriptionSocket,
  type EventEnvelope,
  type EventStore,
  type EventStoreError,
  type SubscriptionAttachment,
  type SubscriptionOpening,
} from '@looms/core'
import {
  authResponse,
  defaultAuthorize,
  grantSubprotocol,
  loadSubscriptionOpening,
  readSubscriptionBounds,
  runRouteInfo,
  type Authorize,
  type LoomsRuntime,
} from '@looms/runtime'

import { ViewAttachment, type SocketViews, type ViewSocket } from './socket-views'

const EVENTS_PATH = /^\/runs\/([^/]+)\/events\/?$/

export interface HibernatingSocketState {
  acceptWebSocket(ws: WebSocket, tags?: string[]): void
  getWebSockets?(tag?: string): readonly WebSocket[]
  setWebSocketAutoResponse?(pair: WebSocketRequestResponsePair): void
}

export interface OpenRunSocketOptions {
  readonly ctx: HibernatingSocketState
  readonly runtime: LoomsRuntime
  readonly store: EventStore
  readonly request: Request
  readonly runId: string
  readonly authorize?: Authorize
  /** The views a request that may not read the log can open instead. */
  readonly views?: SocketViews
  readonly createPair?: () => { readonly client: WebSocket; readonly server: WebSocket } | undefined
}

const autoResponseInstalled = new WeakSet<object>()

export function isRunSocketUpgrade(request: Request): boolean {
  if (request.method !== 'GET') {
    return false
  }

  const upgrade = request.headers.get('upgrade')

  if (upgrade === null || upgrade.toLowerCase() !== 'websocket') {
    return false
  }

  return runEventsPath(new URL(request.url)) !== undefined
}

/**
 * Wakes on append, not on a socket subscription, so a hibernated object can sleep
 * while its WebSockets stay accepted.
 */
export function attachSocketFanout(
  ctx: HibernatingSocketState,
  store: EventStore,
  runId: string,
  views?: SocketViews,
): EventStore {
  return tapAppend(store, (events) =>
    readSubscriptionBounds(store, runId).pipe(
      Effect.map((bounds) => {
        fanoutSubscription(acceptedSockets(ctx, runId), events, { head: bounds.head })
      }),
      Effect.orElseSucceed(() => {
        fanoutSubscription(acceptedSockets(ctx, runId), events, { head: 1 })
      }),
      Effect.andThen(views?.push ?? Effect.void),
    ),
  )
}

export function openRunSocket(options: OpenRunSocketOptions): Effect.Effect<Response> {
  const url = new URL(options.request.url)
  const requested = runEventsPath(url)

  if (requested !== options.runId) {
    return Effect.succeed(Response.json({ error: 'Run not found' }, { status: 404 }))
  }

  const authorize = options.authorize ?? defaultAuthorize

  return Effect.gen(function* () {
    const route = yield* runRouteInfo(options.runtime, options.store, {
      access: 'read',
      name: 'runs.events',
      runId: options.runId,
    }).pipe(Effect.option)

    if (Option.isNone(route)) {
      return Response.json({ error: 'Event log is unavailable' }, { status: 500 })
    }

    const decision = yield* authorize(options.request, route.value)

    const view = decision.allowed ? undefined : decision.view
    const views = view !== undefined && options.views?.offers(view) ? options.views : undefined
    const denied = views ? null : authResponse(decision)

    if (denied) {
      return denied
    }

    const cursor = subscriptionFromSeq(url, options.request.headers.get('last-event-id'))

    if (!cursor.ok) {
      return Response.json({ error: cursor.message }, { status: 400 })
    }

    const createPair = options.createPair ?? createWebSocketPair
    const pair = createPair()

    if (!pair) {
      return new Response('WebSocket upgrade is not available', { status: 426 })
    }

    installAutoResponse(options.ctx)
    options.ctx.acceptWebSocket(pair.server, [options.runId])

    const protocol = grantSubprotocol(options.request)

    const connected = () =>
      new Response(null, {
        status: 101,
        webSocket: pair.client,
        headers: protocol ? { 'sec-websocket-protocol': protocol } : undefined,
      })

    if (views && view !== undefined) {
      const opened = yield* views
        .open(wrapViewSocket(pair.server), view, cursor.fromSeq - 1)
        .pipe(Effect.option)

      return Option.isNone(opened)
        ? Response.json({ error: 'Event log is unavailable' }, { status: 500 })
        : connected()
    }

    const filter = subscriptionFilter(url)
    const attachment = attachmentFromFilter(filter, cursor.fromSeq, null)
    const socket = wrapSocket(pair.server)

    const loaded = yield* loadSubscriptionOpening(
      options.store,
      options.runId,
      cursor.fromSeq,
    ).pipe(Effect.option)

    if (Option.isNone(loaded)) {
      return Response.json({ error: 'Event log is unavailable' }, { status: 500 })
    }

    const opened = openSubscription(socket, attachment, loaded.value)

    if (opened && loaded.value.kind === 'open') {
      const replayed = yield* replayLog(socket, opened, options, loaded.value).pipe(Effect.option)

      if (Option.isNone(replayed)) {
        return Response.json({ error: 'Event log is unavailable' }, { status: 500 })
      }

      // Fanout skips a socket with no attachment. Attached before the replay caught up, a live
      // event would move its cursor past the history still to be sent.
      if (replayed.value) {
        socket.setAttachment(replayed.value)
      }
    }

    return connected()
  })
}

/** Sends the log a page at a time until it has caught up. Undefined once the socket is closed. */
function replayLog(
  socket: AttachedSubscriptionSocket,
  opened: SubscriptionAttachment,
  options: OpenRunSocketOptions,
  opening: Extract<SubscriptionOpening, { kind: 'open' }>,
): Effect.Effect<SubscriptionAttachment | undefined, EventStoreError> {
  return Effect.gen(function* () {
    let current: SubscriptionAttachment | undefined = opened
    let fromSeq = opening.fromSeq

    while (current) {
      const page = yield* options.store.read(options.runId, { fromSeq, limit: EVENT_PAGE_SIZE })
      const last = page.at(-1)

      if (last === undefined) {
        return current
      }

      // The client has not connected yet, so everything sent here waits for it. That is not a
      // subscriber falling behind.
      current = pushSubscriptionEvents(socket, page, current, {
        head: opening.hello.head,
        bufferLimitBytes: Number.POSITIVE_INFINITY,
      })

      fromSeq = last.seq + 1
    }

    return undefined
  })
}

function tapAppend(
  store: EventStore,
  onAppend: (events: readonly EventEnvelope[]) => Effect.Effect<void>,
): EventStore {
  return {
    ...store,
    append: (runId, events, appendOptions) =>
      Effect.gen(function* () {
        const result = yield* store.append(runId, events, appendOptions)
        const first = result.sequences[0]

        if (first === undefined) {
          return result
        }

        yield* Effect.gen(function* () {
          const appended = yield* store.read(runId, {
            fromSeq: first,
            limit: result.sequences.length,
          })

          if (appended.length === 0) {
            return
          }

          yield* onAppend(appended)
        }).pipe(Effect.ignore)

        return result
      }),
  }
}

/** The run's accepted sockets, for its views. */
export function viewSockets(ctx: HibernatingSocketState, runId: string): readonly ViewSocket[] {
  return (ctx.getWebSockets?.(runId) ?? []).map(wrapViewSocket)
}

function acceptedSockets(
  ctx: HibernatingSocketState,
  runId: string,
): readonly AttachedSubscriptionSocket[] {
  if (!ctx.getWebSockets) {
    return []
  }

  return ctx.getWebSockets(runId).map(wrapSocket)
}

/** What a socket of the log keeps while the object sleeps. */
const LogAttachment = Schema.Struct({
  principal: Schema.NullOr(Schema.String),
  cursor: Schema.Finite,
  threadId: Schema.NullOr(Schema.String),
  includeEphemeral: Schema.Boolean,
})

/** A platform socket that keeps a `schema` value while the object sleeps. */
function socketKeeping<T>(ws: WebSocket, schema: Schema.ConstraintDecoder<T>) {
  const decode = Schema.decodeUnknownOption(schema)

  return {
    send: (data: string) => {
      ws.send(data)
    },
    close: (code: number, reason: string) => {
      ws.close(code, reason)
    },
    get bufferedAmount() {
      return Predicate.isNumber(ws.bufferedAmount) ? ws.bufferedAmount : 0
    },
    attachment: () => {
      if (!('deserializeAttachment' in ws)) {
        return undefined
      }

      // oxlint-disable-next-line typescript/unbound-method -- hibernation methods are own properties of the platform socket
      const read: unknown = ws.deserializeAttachment

      return Predicate.isFunction(read) ? Option.getOrUndefined(decode(read.call(ws))) : undefined
    },
    setAttachment: (attachment: T) => {
      if (!('serializeAttachment' in ws)) {
        return
      }

      // oxlint-disable-next-line typescript/unbound-method -- hibernation methods are own properties of the platform socket
      const write: unknown = ws.serializeAttachment

      if (Predicate.isFunction(write)) {
        write.call(ws, attachment)
      }
    },
  }
}

function wrapSocket(ws: WebSocket): AttachedSubscriptionSocket {
  return socketKeeping(ws, LogAttachment)
}

function wrapViewSocket(ws: WebSocket): ViewSocket {
  return socketKeeping(ws, ViewAttachment)
}

function installAutoResponse(ctx: HibernatingSocketState): void {
  if (autoResponseInstalled.has(ctx) || !ctx.setWebSocketAutoResponse) {
    return
  }

  try {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    autoResponseInstalled.add(ctx)
  } catch {
    // Hosts without the hibernation helper still accept the socket.
  }
}

interface WorkersSocketPair {
  readonly 0: WebSocket
  readonly 1: WebSocket
}

interface WorkersGlobals {
  readonly WebSocketPair?: new () => WorkersSocketPair
}

function createWebSocketPair(): { client: WebSocket; server: WebSocket } | undefined {
  // SAFETY: Workers adds WebSocketPair to the global object. Other hosts leave it absent.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const candidate = (globalThis as WorkersGlobals).WebSocketPair

  if (!Predicate.isFunction(candidate)) {
    return undefined
  }

  let pair: unknown

  try {
    pair = Reflect.construct(candidate, [])
  } catch {
    return undefined
  }

  if (!isSocketPair(pair)) {
    return undefined
  }

  return { client: pair[0], server: pair[1] }
}

function isSocket(value: unknown): value is WebSocket {
  return (
    Predicate.isObject(value) &&
    'send' in value &&
    Predicate.isFunction(value.send) &&
    'close' in value &&
    Predicate.isFunction(value.close)
  )
}

function isSocketPair(value: unknown): value is { 0: WebSocket; 1: WebSocket } {
  return Predicate.isObject(value) && isSocket(value[0]) && isSocket(value[1])
}

function runEventsPath(url: URL): string | undefined {
  const match = EVENTS_PATH.exec(url.pathname)
  const raw = match?.[1]

  if (!raw) {
    return undefined
  }

  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}
