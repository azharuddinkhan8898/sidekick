import { describe, expect, test } from 'vitest'
import { fmtBytes, fmtClock, fmtDuration, fmtOffset } from './format'

describe('format', () => {
  test('fmtOffset: mm:ss.mmm, h:mm:ss.mmm past an hour, never negative', () => {
    expect(fmtOffset(0)).toBe('00:00.000')
    expect(fmtOffset(62050)).toBe('01:02.050')
    expect(fmtOffset(3723004)).toBe('1:02:03.004')
    expect(fmtOffset(-5)).toBe('00:00.000')
  })

  test('fmtClock: local HH:MM:SS', () => {
    const ts = new Date(2026, 9, 20, 9, 5, 7).getTime()
    expect(fmtClock(ts)).toBe('09:05:07')
  })

  test("fmtDuration: like summary.md's", () => {
    expect(fmtDuration(10000)).toBe('10 s')
    expect(fmtDuration(1234)).toBe('1.2 s')
    expect(fmtDuration(300000)).toBe('5 min 0 s')
    expect(fmtDuration(NaN)).toBe('unknown')
  })

  test('fmtBytes: B, kB, MB', () => {
    expect(fmtBytes(512)).toBe('512 B')
    expect(fmtBytes(1234)).toBe('1.2 kB')
    expect(fmtBytes(3400000)).toBe('3.4 MB')
    expect(fmtBytes(-1)).toBe('')
  })
})
