import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import { awakeDelivery } from './awake-delivery'

describe('awakeDelivery', () => {
  test('delivers at once, then for each request made while the work runs', async () => {
    let delivered = 0

    const awake = awakeDelivery(() => {
      delivered += 1
    })

    const work = Promise.withResolvers<string>()
    const running = Effect.runPromise(awake.during(Effect.promise(() => work.promise)))

    await Bun.sleep(5)
    expect(delivered).toBe(1)

    await Effect.runPromise(awake.request(Date.now()))
    await Bun.sleep(5)
    expect(delivered).toBe(2)

    await Effect.runPromise(awake.request(Date.now()))
    await Bun.sleep(5)
    expect(delivered).toBe(3)

    work.resolve('done')
    expect(await running).toBe('done')
  })

  test('keeps a retry for its time, and lets a request before it go first', async () => {
    const start = Date.now()
    const delivered: number[] = []

    const awake = awakeDelivery(() => {
      delivered.push(Date.now() - start)
    })

    const work = Promise.withResolvers<void>()
    const running = Effect.runPromise(awake.during(Effect.promise(() => work.promise)))

    await Bun.sleep(5)
    await Effect.runPromise(awake.request(start + 80))
    await Bun.sleep(20)
    expect(delivered).toHaveLength(1)

    await Bun.sleep(80)
    expect(delivered).toHaveLength(2)
    expect(delivered[1]).toBeGreaterThanOrEqual(79)

    work.resolve()
    await running
  })

  test('delivers nothing once the work is over, and fails as the work does', async () => {
    let delivered = 0

    const awake = awakeDelivery(() => {
      delivered += 1
    })

    const failed = await Effect.runPromise(Effect.flip(awake.during(Effect.fail('gone'))))
    expect(failed).toBe('gone')

    const before = delivered
    await Effect.runPromise(awake.request(Date.now()))
    await Bun.sleep(5)
    expect(delivered).toBe(before)
  })
})
