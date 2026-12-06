import { describe, expect, test } from 'bun:test'

import { turnLimitReached } from './effects'

describe('the turn limit', () => {
  test('says how many turns the agent took without finishing, and the limit set', () => {
    expect(turnLimitReached(8, false)).toBe(
      'The agent stopped after 8 turns without finishing: its limit is maxTurns: 8',
    )

    expect(turnLimitReached(1, false)).toBe(
      'The agent stopped after 1 turn without finishing: its limit is maxTurns: 1',
    )
  })

  test('says a conversational agent counts its limit per message', () => {
    expect(turnLimitReached(3, true)).toBe(
      'The agent stopped after 3 turns without answering this message: its limit is maxTurns: 3 per message',
    )
  })
})
