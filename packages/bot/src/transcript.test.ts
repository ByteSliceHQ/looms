import { describe, expect, test } from 'bun:test'

import {
  BotTranscriptError,
  createMemoryTranscript,
  remoteTranscript,
  transcriptConformance,
  transcriptHandler,
} from './transcript'

describe('BotTranscript', () => {
  test('createMemoryTranscript passes transcriptConformance', async () => {
    expect(
      await transcriptConformance((clock) => createMemoryTranscript({ now: () => clock.now() })),
    ).toEqual([])
  })

  test('remoteTranscript over transcriptHandler passes transcriptConformance', async () => {
    expect(
      await transcriptConformance((clock) => {
        const local = createMemoryTranscript({ now: () => clock.now() })
        const handler = transcriptHandler(() => local)

        return remoteTranscript({
          url: 'https://transcript.example.test/t1',
          fetch: handler,
        })
      }),
    ).toEqual([])
  })

  test('transcriptHandler surfaces BotTranscriptError refusals and masks faults as 500', async () => {
    const deniedHandler = transcriptHandler(() => {
      throw new BotTranscriptError({ code: 'transcript_denied', message: 'not yours' })
    })

    const deniedClient = remoteTranscript({
      url: 'https://transcript.example.test/denied',
      fetch: deniedHandler,
    })

    let refusalCode: string | null = null

    try {
      await deniedClient.list()
    } catch (error) {
      refusalCode = error instanceof BotTranscriptError ? error.code : null
    }

    expect(refusalCode).toBe('transcript_denied')

    const faultHandler = transcriptHandler(() => {
      throw new Error('database connection refused')
    })

    const res = await faultHandler(
      new Request('https://transcript.example.test/fault', {
        method: 'POST',
        body: JSON.stringify({ method: 'list', input: {} }),
      }),
    )

    expect(res.status).toBe(500)

    const badMethod = await faultHandler(
      new Request('https://transcript.example.test/fault', { method: 'GET' }),
    )

    expect(badMethod.status).toBe(405)
  })
})
