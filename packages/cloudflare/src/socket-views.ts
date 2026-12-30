import { Effect, Schema } from 'effect'

import {
  encodeRunViewFrame,
  EVENT_PAGE_SIZE,
  SUBSCRIPTION_BACKPRESSURE_BYTES,
  SUBSCRIPTION_RESYNC_CODE,
  type EventStore,
  type EventStoreError,
  type JsonValue,
  type RunViewReader,
  type RunViews,
} from '@looms/core'
import { readSubscriptionBounds } from '@looms/runtime'

/** The close code of a view that is over. */
const ENDED_CODE = 1000

/** The close code of a view this host does not offer. */
const REFUSED_CODE = 1008

/**
 * What a view's socket keeps while the object sleeps. It has no `cursor`, which is what the fan-out
 * of the log looks for, so a view's socket is never sent an event.
 */
export const ViewAttachment = Schema.Struct({
  view: Schema.String,
  viewId: Schema.String,
  /** The last event whose items were sent. */
  sentSeq: Schema.Finite,
})

export type ViewAttachment = typeof ViewAttachment.Type

/** A hibernating WebSocket, as a view uses it. */
export interface ViewSocket {
  readonly bufferedAmount: number
  send(data: string): void
  close(code: number, reason: string): void
  attachment(): ViewAttachment | undefined
  setAttachment(attachment: ViewAttachment): void
}

/** A view being read for one socket. Lost when the object sleeps, and read again from the log. */
interface Reading {
  readonly read: RunViewReader
  nextSeq: number
  busy: boolean
  /** Events were appended while it was busy. */
  again: boolean
}

export interface SocketViews {
  /** Whether the host offers the view. */
  offers(view: string): boolean
  /** Sends `socket` what `view` shows of the events after `sentSeq`, and keeps it up to date. */
  open(socket: ViewSocket, view: string, sentSeq: number): Effect.Effect<void, EventStoreError>
  /** Brings every open view up to date with the log. */
  readonly push: Effect.Effect<void>
}

export interface SocketViewsOptions {
  readonly runId: string
  readonly store: EventStore
  readonly views: RunViews
  /** The run's accepted sockets, of views and of the log. */
  readonly sockets: () => readonly ViewSocket[]
}

/**
 * Views of one run over hibernating WebSockets. A view is read from the log's first retained event
 * whatever the subscriber has seen, since what an event shows can depend on the ones before it.
 */
export function socketViews(options: SocketViewsOptions): SocketViews {
  const { runId, store, views } = options
  const readings = new Map<string, Reading>()

  const finish = (socket: ViewSocket, viewId: string, code: number, reason: string) => {
    readings.delete(viewId)

    try {
      socket.close(code, reason)
    } catch {
      // The platform may already have dropped the socket.
    }
  }

  const readingOf = (attachment: ViewAttachment) =>
    Effect.gen(function* () {
      const held = readings.get(attachment.viewId)

      if (held) {
        return held
      }

      const read = views(attachment.view)

      if (!read) {
        return undefined
      }

      const { head } = yield* readSubscriptionBounds(store, runId)

      // An append that came meanwhile may have begun the same reading.
      const begun = readings.get(attachment.viewId)

      if (begun) {
        return begun
      }

      const reading: Reading = { read, nextSeq: head, busy: false, again: false }
      readings.set(attachment.viewId, reading)

      return reading
    })

  /** Reads a page and sends what it shows. False once the view is over. */
  const sendPage = (
    socket: ViewSocket,
    attachment: ViewAttachment,
    reading: Reading,
    page: Effect.Success<ReturnType<EventStore['read']>>,
  ): ViewAttachment | undefined => {
    const items: JsonValue[] = []
    let ended = false

    for (const event of page) {
      const step = reading.read(event)
      reading.nextSeq = event.seq + 1

      if (event.seq > attachment.sentSeq) {
        items.push(...step.items)
      }

      if (step.ended) {
        ended = true
        break
      }
    }

    const next = {
      ...attachment,
      sentSeq: Math.max(attachment.sentSeq, reading.nextSeq - 1),
    }

    if (items.length > 0 || ended) {
      try {
        socket.send(encodeRunViewFrame({ type: 'view', seq: next.sentSeq, items, ended }))
      } catch {
        finish(socket, attachment.viewId, SUBSCRIPTION_RESYNC_CODE, 'backpressure')
        return undefined
      }
    }

    if (ended) {
      finish(socket, attachment.viewId, ENDED_CODE, 'ended')
      return undefined
    }

    socket.setAttachment(next)

    return next
  }

  const catchUp = (socket: ViewSocket, from: ViewAttachment) =>
    Effect.gen(function* () {
      const reading = yield* readingOf(from)

      if (!reading) {
        finish(socket, from.viewId, REFUSED_CODE, 'unknown view')
        return
      }

      // One reader reads one log in order, so an append that comes meanwhile is left to it.
      if (reading.busy) {
        reading.again = true
        return
      }

      reading.busy = true

      yield* Effect.gen(function* () {
        let attachment: ViewAttachment | undefined = from

        while (attachment) {
          const page = yield* store.read(runId, {
            fromSeq: reading.nextSeq,
            limit: EVENT_PAGE_SIZE,
          })

          if (page.length > 0) {
            attachment = sendPage(socket, attachment, reading, page)
          } else if (reading.again) {
            reading.again = false
          } else {
            reading.busy = false
            return
          }
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            reading.busy = false
          }),
        ),
      )
    })

  return {
    offers: (view) => views(view) !== undefined,

    open: (socket, view, sentSeq) => {
      const attachment = { view, viewId: crypto.randomUUID(), sentSeq }
      socket.setAttachment(attachment)

      return catchUp(socket, attachment)
    },

    push: Effect.suspend(() => {
      const open = options.sockets().flatMap((socket) => {
        const attachment = socket.attachment()

        return attachment ? [{ socket, attachment }] : []
      })

      const live = new Set(open.map(({ attachment }) => attachment.viewId))

      for (const viewId of readings.keys()) {
        if (!live.has(viewId)) {
          readings.delete(viewId)
        }
      }

      return Effect.forEach(
        open,
        ({ socket, attachment }) => {
          if (socket.bufferedAmount > SUBSCRIPTION_BACKPRESSURE_BYTES) {
            finish(socket, attachment.viewId, SUBSCRIPTION_RESYNC_CODE, 'backpressure')
            return Effect.void
          }

          return Effect.ignore(catchUp(socket, attachment))
        },
        { discard: true },
      )
    }),
  }
}
