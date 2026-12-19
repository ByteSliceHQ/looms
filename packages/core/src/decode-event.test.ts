import { describe, expect, test } from 'bun:test'

import { Schema } from 'effect'

import { defineEventCatalog, payload } from './catalog'
import { decodeEvent, decodeEventInput, eventDecoder } from './decode-event'
import { createEvent } from './envelope'
import type { JsonValue } from './types'

const orders = defineEventCatalog('orders', {
  placed: Schema.Struct({ id: Schema.String, total: Schema.Finite }),
  noted: payload<{ text: string }>(),
})

const event = (type: string, body: JsonValue) =>
  createEvent('run_1', { type, payload: body }, { seq: 1 })

describe('decodeEvent', () => {
  test('gives the typed event its catalog declares', () => {
    const decoding = decodeEvent([orders], event('orders.placed', { id: 'o_1', total: 12 }))

    expect(decoding._tag).toBe('decoded')

    if (decoding._tag === 'decoded' && decoding.event.type === 'orders.placed') {
      const total: number = decoding.event.payload.total

      expect(total).toBe(12)
    }
  })

  test('takes a payload<T>() event as declared', () => {
    const decoding = decodeEvent([orders], event('orders.noted', { text: 'gift' }))

    expect(decoding).toMatchObject({ _tag: 'decoded', event: { payload: { text: 'gift' } } })
  })

  test('says an event no catalog declares is unknown', () => {
    expect(decodeEvent([orders], event('billing.paid', {}))._tag).toBe('unknown')
    expect(decodeEvent([orders], event('orders.refunded', {}))._tag).toBe('unknown')
  })

  test('says a payload its schema rejects is invalid, and why', () => {
    const decoding = decodeEvent([orders], event('orders.placed', { id: 'o_1', total: 'lots' }))

    expect(decoding._tag).toBe('invalid')
    expect(decoding._tag === 'invalid' && decoding.error.type).toBe('orders.placed')
  })
})

describe('eventDecoder', () => {
  test('decodes each envelope once', () => {
    const decode = eventDecoder([orders])
    const placed = event('orders.placed', { id: 'o_1', total: 12 })

    const first = decode(placed)

    expect(first?.type).toBe('orders.placed')
    expect(decode(placed)).toBe(first)
    expect(decode(event('orders.placed', { id: 1 }))).toBeUndefined()
    expect(decode(event('billing.paid', {}))).toBeUndefined()
  })
})

describe('decodeEventInput', () => {
  test('gives the typed type and payload of an event with no envelope', () => {
    const decoded = decodeEventInput([orders], {
      type: 'orders.placed',
      payload: { id: 'o_1', total: 3 },
    })

    expect(decoded).toEqual({ type: 'orders.placed', payload: { id: 'o_1', total: 3 } })

    if (decoded?.type === 'orders.placed') {
      const id: string = decoded.payload.id

      expect(id).toBe('o_1')
    }
  })

  test('is undefined for an event no catalog declares, or a payload its schema rejects', () => {
    expect(decodeEventInput([orders], { type: 'billing.paid', payload: {} })).toBeUndefined()

    expect(
      decodeEventInput([orders], { type: 'orders.placed', payload: { id: 1 } }),
    ).toBeUndefined()
  })
})
