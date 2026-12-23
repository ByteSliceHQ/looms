import { Clock, Deferred, Effect } from 'effect'

/**
 * Delivers projectors from inside an alarm that is still running.
 *
 * A Durable Object runs one alarm at a time: an alarm set while the handler runs fires only once it
 * returns. The handler holds on to the wake it started, which lasts as long as the effects the wake
 * runs in process, so delivery left to the next alarm would wait for all of them. An effect that
 * needs what a projector does, such as an agent's turn waiting for an answer the projector passes
 * on, would then wait for itself. The handler takes the requests made meanwhile instead, which
 * keeps the I/O off the requests that appended.
 */
export interface AwakeDelivery {
  /** Asks a running alarm to deliver at `at`. The alarm set beside it covers the case of none. */
  readonly request: (at: number) => Effect.Effect<void>
  /** Runs `work`, calling `deliver` whenever delivery is due until the work is over. */
  readonly during: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>
}

export function awakeDelivery(deliver: () => void): AwakeDelivery {
  let due: number | null = null
  let changed = Deferred.makeUnsafe<void>()

  const deliverWhenDue = Effect.gen(function* () {
    // Taken before `due` is read, so a request in between is not missed.
    const next = changed
    const now = yield* Clock.currentTimeMillis

    if (due !== null && due <= now) {
      due = null
      deliver()
      return
    }

    yield* Effect.raceFirst(
      Deferred.await(next),
      due === null ? Effect.never : Effect.sleep(due - now),
    )
  })

  return {
    request: (at) =>
      Effect.suspend(() => {
        const waiting = changed

        due = due === null ? at : Math.min(due, at)
        changed = Deferred.makeUnsafe<void>()

        return Deferred.succeed(waiting, undefined)
      }).pipe(Effect.asVoid),
    during: (work) =>
      Effect.suspend(() => {
        // What was owed before the alarm fired is delivered by it.
        due = null
        deliver()

        return Effect.raceFirst(work, Effect.forever(deliverWhenDue))
      }),
  }
}
