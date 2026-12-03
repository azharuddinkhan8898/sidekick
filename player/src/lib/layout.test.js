import { describe, expect, test } from 'vitest'
import { LAYOUT_KEY, clampBottom, clampSide, readLayout, writeLayout } from './layout'

describe('layout', () => {
  test('clampSide keeps 240 ≤ px ≤ 60 % of the width', () => {
    expect(clampSide(100, 1400)).toBe(240)
    expect(clampSide(1000, 1400)).toBe(840)
    expect(clampSide(500, 1400)).toBe(500)
  })

  test('clampBottom keeps 160 ≤ px ≤ 70 % of the height', () => {
    expect(clampBottom(50, 900)).toBe(160)
    expect(clampBottom(800, 900)).toBe(630)
    expect(clampBottom(300, 900)).toBe(300)
  })

  test('readLayout returns nulls for a missing, unparsable or throwing storage; writeLayout swallows a throwing setItem', () => {
    const none = { side: null, bottom: null }
    expect(readLayout({ getItem: () => null })).toEqual(none)
    expect(readLayout({ getItem: () => 'nope' })).toEqual(none)
    expect(readLayout({ getItem: () => { throw new Error('blocked') } })).toEqual(none)
    expect(readLayout(undefined)).toEqual(none)
    expect(readLayout({ getItem: (k) => (k === LAYOUT_KEY ? '{"side":400,"bottom":"x"}' : null) })).toEqual({ side: 400, bottom: null })
    const saved = {}
    writeLayout({ setItem: (k, v) => { saved[k] = v } }, { side: 300, bottom: null })
    expect(JSON.parse(saved[LAYOUT_KEY])).toEqual({ side: 300, bottom: null })
    expect(() => writeLayout({ setItem: () => { throw new Error('full') } }, { side: 1, bottom: 1 })).not.toThrow()
  })
})
