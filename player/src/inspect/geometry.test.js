import { describe, expect, test } from 'vitest'
import { toFramePoint, toPaneBox } from './geometry'

const fit = { scale: 0.5, left: 100, top: 20, width: 1280, height: 720 }
const pane = { left: 0, top: 0 }

describe('geometry', () => {
  test('toFramePoint: scale 0.5 at offset (100, 20) maps client (300, 120) in a pane at (0, 0) to (400, 200); outside the frame is null', () => {
    expect(toFramePoint(300, 120, pane, fit)).toEqual({ x: 400, y: 200 })
    expect(toFramePoint(350, 170, { left: 50, top: 50 }, fit)).toEqual({ x: 400, y: 200 })
    expect(toFramePoint(99, 120, pane, fit)).toBeNull()
    expect(toFramePoint(300, 19, pane, fit)).toBeNull()
    expect(toFramePoint(100 + 640 + 1, 120, pane, fit)).toBeNull()
    expect(toFramePoint(300, 20 + 360 + 1, pane, fit)).toBeNull()
    expect(toFramePoint(300, 120, pane, null)).toBeNull()
  })

  test('toPaneBox is the inverse: a frame rect becomes the scaled box in the pane', () => {
    expect(toPaneBox({ left: 400, top: 200, width: 100, height: 40 }, fit)).toEqual({ left: 300, top: 120, width: 50, height: 20 })
  })
})
