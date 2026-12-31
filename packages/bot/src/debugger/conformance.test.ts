import { describe, expect, test } from 'bun:test'

import { debuggerConformance } from '@looms/debugger'
import { moduleConformance } from '@looms/testing'

import { bot } from '../module'
import { botDebugger } from './index'

describe('bot debugger', () => {
  test('covers the bot module', () => {
    expect(debuggerConformance(bot(), botDebugger)).toEqual([])
  })

  test('passes module conformance', () => {
    expect(moduleConformance(bot())).toEqual([])
  })
})
