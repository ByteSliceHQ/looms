import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import {
  createEvent,
  decodeRunViewFrame,
  EVENT_PAGE_SIZE,
  makeMemoryEventStore,
  type EventStore,
  type RunViewReader,
} from '@looms/core'
import { createRuntime, grantAuth, issueRunGrant, type Authorize } from '@looms/runtime'

import { socketViews, type SocketViews, type ViewAttachment } from './socket-views'
import {
  attachSocketFanout,
  openRunSocket,
  viewSockets,
  type HibernatingSocketState,
} from './websocket'

const RUN = 'run_1'
const SECRET = 'grant-secret'
const runtime = createRuntime({ modules: [] })

class FakeSocket {
  readonly sent: string[] = []
  closed: { code: number; reason: string } | undefined
  bufferedAmount = 0
  private kept: string | undefined

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closed = { code: code ?? 0, reason: reason ?? '' }
  }

  serializeAttachment(value: ViewAttachment): void {
    this.kept = JSON.stringify(value)
  }

  deserializeAttachment(): ViewAttachment | null {
    return this.kept === undefined ? null : JSON.parse(this.kept)
  }

  frames() {
    return this.sent.map((data) => decodeRunViewFrame(data))
  }

  items() {
    return this.frames().flatMap((frame) => frame?.items ?? [])
  }
}

const asSocket = (socket: FakeSocket): WebSocket =>
  // SAFETY: the test socket implements send, close, bufferedAmount, and attachment.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  socket as WebSocket

/** Numbers what was said after a `begin`, so a reader that missed an event says so. */
const counted = (): RunViewReader => {
  let begun = false
  let count = 0

  return (event) => {
    if (event.type === 'test.begin') {
      begun = true
    }

    if (!begun || event.type === 'test.private') {
      return { items: [], ended: false }
    }

    if (event.type === 'test.end') {
      return { items: ['end'], ended: true }
    }

    count += 1

    return { items: [`${event.type}#${count}`], ended: false }
  }
}

const said = (type: string) =>
  createEvent(RUN, { type, payload: { secret: 'do not send' }, origin: { type: 'system' } })

async function host() {
  const store = await Effect.runPromise(makeMemoryEventStore)
  const sockets: FakeSocket[] = []

  const ctx: HibernatingSocketState = {
    acceptWebSocket: () => {},
    getWebSockets: () => sockets.filter((socket) => socket.closed === undefined).map(asSocket),
  }

  const wake = (over: EventStore = store) =>
    socketViews({
      runId: RUN,
      store: over,
      views: (view) => (view === 'counted' ? counted() : undefined),
      sockets: () => viewSockets(ctx, RUN),
    })

  const append = (views: SocketViews | undefined, ...types: string[]) =>
    Effect.runPromise(attachSocketFanout(ctx, store, RUN, views).append(RUN, types.map(said)))

  const open = async (
    views: SocketViews | undefined,
    options: { view?: string; query?: string; authorize?: Authorize; over?: EventStore } = {},
  ) => {
    const socket = new FakeSocket()

    const grant = await Effect.runPromise(
      issueRunGrant(SECRET, {
        runId: RUN,
        principal: 'user_1',
        access: 'view',
        view: options.view ?? 'counted',
        exp: 5_000,
      }),
    )

    const response = await Effect.runPromise(
      openRunSocket({
        runtime,
        ctx,
        store: options.over ?? store,
        views,
        runId: RUN,
        authorize: options.authorize ?? grantAuth({ secret: SECRET, now: () => 4_000 }),
        request: new Request(`http://looms.test/runs/${RUN}/events${options.query ?? ''}`, {
          headers: { upgrade: 'websocket', 'sec-websocket-protocol': grant },
        }),
        createPair: () => {
          sockets.push(socket)

          return { client: asSocket(new FakeSocket()), server: asSocket(socket) }
        },
      }),
    )

    return { socket, response, grant }
  }

  return { store, wake, append, open }
}

describe('views of a run over a socket', () => {
  test('sends what the view shows, then what each append adds, and closes at its end', async () => {
    const { wake, append, open } = await host()
    const views = wake()
    await append(views, 'test.private', 'test.begin', 'test.private')

    const { socket, response, grant } = await open(views)

    expect(response.status).toBe(101)
    expect(response.headers.get('sec-websocket-protocol')).toBe(grant)

    expect(socket.frames()).toEqual([
      { type: 'view', seq: 3, items: ['test.begin#1'], ended: false },
    ])

    await append(views, 'test.said')
    await append(views, 'test.private')
    await append(views, 'test.end', 'test.said')

    expect(socket.items()).toEqual(['test.begin#1', 'test.said#2', 'end'])
    expect(socket.frames().at(-1)?.ended).toBe(true)
    expect(socket.closed).toEqual({ code: 1000, reason: 'ended' })
    expect(socket.sent.join('')).not.toContain('do not send')
    expect(socket.sent.join('')).not.toContain('batch')
  })

  test('goes on after the object slept, reading the log again and repeating nothing', async () => {
    const { wake, append, open } = await host()
    const views = wake()
    await append(views, 'test.begin', 'test.said')
    const { socket } = await open(views)

    // A new instance knows only what the socket itself kept.
    await append(wake(), 'test.said')

    expect(socket.items()).toEqual(['test.begin#1', 'test.said#2', 'test.said#3'])
  })

  test('a subscriber that comes back is sent only what came after what it has', async () => {
    const { wake, append, open } = await host()
    const views = wake()
    await append(views, 'test.begin', 'test.said', 'test.said')

    const { socket } = await open(views, { query: '?fromSeq=3' })

    expect(socket.items()).toEqual(['test.said#3'])

    await append(views, 'test.end')
    const late = await open(views, { query: '?fromSeq=5' })

    expect(late.socket.frames()).toEqual([{ type: 'view', seq: 4, items: [], ended: true }])
  })

  test('keeps the order of events appended while a long log is read', async () => {
    const { store, wake, append, open } = await host()
    await append(undefined, 'test.begin', ...Array(EVENT_PAGE_SIZE).fill('test.said'))
    let appended = false
    let views: SocketViews | undefined

    const interrupted: EventStore = {
      ...store,
      read: (runId, options) =>
        Effect.gen(function* () {
          const page = yield* store.read(runId, options)

          if (!appended && page.length === EVENT_PAGE_SIZE) {
            appended = true
            yield* Effect.promise(() => append(views, 'test.said'))
          }

          return page
        }),
    }

    views = wake(interrupted)

    const { socket } = await open(views, { over: interrupted })
    await append(views, 'test.said')

    const numbers = socket.items().map((item) => Number(JSON.stringify(item).replace(/\D/gu, '')))
    expect(numbers).toEqual(Array.from({ length: EVENT_PAGE_SIZE + 3 }, (_, index) => index + 1))
  })

  test('is refused where the host has no such view, or no views', async () => {
    const { wake, append, open } = await host()
    await append(undefined, 'test.begin')

    for (const { response, socket } of [
      await open(wake(), { view: 'everything' }),
      await open(undefined),
    ]) {
      expect(response.status).toBe(403)
      expect(socket.sent).toEqual([])
    }
  })

  test('closes a subscriber that has fallen far behind', async () => {
    const { wake, append, open } = await host()
    const views = wake()
    await append(views, 'test.begin')
    const { socket } = await open(views)

    socket.bufferedAmount = 2 * 1024 * 1024
    await append(views, 'test.said')

    expect(socket.closed).toEqual({ code: 4000, reason: 'backpressure' })
  })
})
