import type { EventCatalog, EventsOfCatalog, InferPayload } from './catalog'
import type { EventEnvelope } from './envelope'
import type { JsonValue } from './types'
import { findCatalogEntry, InvalidEventError, validateEventInputSync } from './validate-event'

/** The events a list of catalogs declares, as a union of typed envelopes. */
export type DecodedEvent<TCatalogs extends readonly EventCatalog[]> = EventsOfCatalog<
  TCatalogs[number]
>

/**
 * What `decodeEvent` made of an envelope: the typed event, or why there is none. `unknown` is an
 * event no catalog declares; `invalid` is one whose payload its catalog's schema rejects.
 */
export type EventDecoding<TEvent> =
  | { readonly _tag: 'decoded'; readonly event: TEvent }
  | { readonly _tag: 'unknown'; readonly event: EventEnvelope }
  | { readonly _tag: 'invalid'; readonly event: EventEnvelope; readonly error: InvalidEventError }

/**
 * Decode an envelope read from a log, a pull or a stream into the typed event its catalog
 * declares. A payload is decoded by its catalog entry's schema; an entry declared with
 * `payload<T>()` has none, and its payload is taken as `T`.
 *
 * Reducers and views that switch on `event.type` then read typed payloads, with no digging in
 * JSON and no assertion of their own.
 */
export function decodeEvent<const TCatalogs extends readonly EventCatalog[]>(
  catalogs: TCatalogs,
  event: EventEnvelope,
): EventDecoding<DecodedEvent<TCatalogs>> {
  if (findCatalogEntry(catalogs, event.type) === undefined) {
    return { _tag: 'unknown', event }
  }

  try {
    const { payload } = validateEventInputSync(catalogs, {
      type: event.type,
      payload: event.payload,
    })

    const decoded = { ...event, payload }

    // SAFETY: the catalog that declares `event.type` decoded `payload` with that type's schema
    // (or, for `payload<T>()`, declares it as `T`), which is the member of the union for the type.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { _tag: 'decoded', event: decoded as DecodedEvent<TCatalogs> }
  } catch (error) {
    if (error instanceof InvalidEventError) {
      return { _tag: 'invalid', event, error }
    }

    throw error
  }
}

/**
 * A decoder for these catalogs that remembers each envelope's decoding, for folds that see the
 * same events again and again. It returns the typed event, or undefined for an event the
 * catalogs do not declare or whose payload they reject.
 */
export function eventDecoder<const TCatalogs extends readonly EventCatalog[]>(
  catalogs: TCatalogs,
): (event: EventEnvelope) => DecodedEvent<TCatalogs> | undefined {
  const decoded = new WeakMap<EventEnvelope, DecodedEvent<TCatalogs> | undefined>()

  return (event) => {
    if (decoded.has(event)) {
      return decoded.get(event)
    }

    const decoding = decodeEvent(catalogs, event)
    const typed = decoding._tag === 'decoded' ? decoding.event : undefined

    decoded.set(event, typed)

    return typed
  }
}

/**
 * The type and payload of each event a catalog declares, as a union: an event as it is embedded
 * in another, such as the one a wait's wake-up carries, with no envelope of its own.
 */
export type EventInputsOfCatalog<T> =
  T extends EventCatalog<infer TNamespace, infer TEntries>
    ? {
        [K in keyof TEntries & string]: {
          readonly type: `${TNamespace}.${K}`
          readonly payload: InferPayload<TEntries[K]>
        }
      }[keyof TEntries & string]
    : never

/**
 * Decode an event that has a type and a payload but no envelope, such as the one embedded in
 * `runtime.wait.satisfied`, into the typed member its catalog declares. Undefined for one no
 * catalog declares or whose payload its catalog's schema rejects.
 */
export function decodeEventInput<const TCatalogs extends readonly EventCatalog[]>(
  catalogs: TCatalogs,
  event: { readonly type: string; readonly payload: JsonValue },
): EventInputsOfCatalog<TCatalogs[number]> | undefined {
  if (findCatalogEntry(catalogs, event.type) === undefined) {
    return undefined
  }

  try {
    const { payload } = validateEventInputSync(catalogs, {
      type: event.type,
      payload: event.payload,
    })

    const decoded = { type: event.type, payload }

    // SAFETY: the catalog that declares `event.type` decoded `payload` with that type's schema
    // (or, for `payload<T>()`, declares it as `T`), which is the member of the union for the type.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return decoded as EventInputsOfCatalog<TCatalogs[number]>
  } catch (error) {
    if (error instanceof InvalidEventError) {
      return undefined
    }

    throw error
  }
}
