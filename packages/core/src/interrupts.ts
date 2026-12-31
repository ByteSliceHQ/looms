import { Predicate } from 'effect'

import type { EventInput } from './envelope'
import type { SignalInterruptRule } from './module'
import { descendantThreadIds, type RunState } from './state'

/** Threads whose in-process effects an admitted signal interrupts: each named one and its subtree. */
export function interruptedThreadIds(
  events: readonly EventInput[],
  rules: readonly SignalInterruptRule[],
  state: RunState,
): ReadonlySet<string> {
  const named = events.flatMap((event) => {
    const payload = Predicate.isObject(event.payload) ? event.payload : {}

    const cancelled =
      event.type === 'runtime.thread.cancel.requested' && Predicate.isString(payload.threadId)
        ? [payload.threadId]
        : []

    // A signal without a thread id is delivered to the root thread, so the rules see it there.
    const delivered = { ...event, threadId: event.threadId ?? state.rootThreadId }

    return [...cancelled, ...rules.flatMap((rule) => rule(delivered))]
  })

  return new Set(named.flatMap((threadId) => [threadId, ...descendantThreadIds(state, threadId)]))
}
