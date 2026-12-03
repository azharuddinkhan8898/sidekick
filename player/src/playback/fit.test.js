import { describe, expect, test } from 'vitest'
import { fitScale } from './fit'

describe('fit', () => {
  test('fit: 1280 × 720 in 640 × 600 → 0.5; never above 1; 1 for non-positive inputs', () => {
    expect(fitScale(640, 600, 1280, 720)).toBe(0.5)
    expect(fitScale(4000, 4000, 1280, 720)).toBe(1)
    expect(fitScale(640, 180, 1280, 720)).toBe(0.25)
    expect(fitScale(0, 600, 1280, 720)).toBe(1)
    expect(fitScale(640, 600, 0, 720)).toBe(1)
  })
})
