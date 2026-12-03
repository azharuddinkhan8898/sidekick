import { beforeEach, describe, expect, test } from 'vitest'
import { createController } from './controller'

// A Replayer stand-in: records calls; its clock is whatever the test sets.
function fakeReplayer() {
  return {
    calls: [], current: 0, handlers: {},
    play(o) { this.calls.push(['play', o]); this.current = o },
    pause(o) { this.calls.push(['pause', o]); if (o !== undefined) this.current = o },
    getCurrentTime() { return this.current },
    setConfig(c) { this.calls.push(['setConfig', c]) },
    on(ev, fn) { this.handlers[ev] = fn },
    destroy() { this.calls.push(['destroy']) }
  }
}

// A clock the test drives: schedule() queues, advance() runs what falls due in time order.
function fakeClock() {
  let t = 0
  let seq = 0
  let timers = []
  return {
    now: () => t,
    schedule: (fn, ms) => { const id = ++seq; timers.push({ id, fn, at: t + ms }); return id },
    cancel: (id) => { timers = timers.filter((x) => x.id !== id) },
    advance(ms) {
      const end = t + ms
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id)
        const next = timers[0]
        if (!next || next.at > end) break
        timers.shift()
        t = next.at
        next.fn()
      }
      t = end
    }
  }
}

const RANGE = { startTs: 0, endTs: 10000, initialTs: 1000 }
let clock
let replayer
const make = (extra = {}) => createController({ replayer, range: RANGE, firstTs: 1000, lastTs: 8000, gaps: [], ...clock, ...extra })

beforeEach(() => { clock = fakeClock(); replayer = fakeReplayer() })

describe('controller', () => {
  test('controller: starts paused at range.initialTs; seek inside the replay pauses the Replayer at ts − firstTs', () => {
    const c = make()
    expect(c.getTs()).toBe(1000)
    expect(c.isPlaying()).toBe(false)
    expect(replayer.calls).toContainEqual(['pause', 0])
    c.seek(3000)
    expect(replayer.calls.at(-1)).toEqual(['pause', 2000])
    expect(c.getTs()).toBe(3000)
  })

  test('controller: seeking before or after the replay pauses the Replayer at its first or last frame; seeks clamp to the range', () => {
    const c = make()
    c.seek(500)
    expect(replayer.calls.at(-1)).toEqual(['pause', 0])
    c.seek(9000)
    expect(replayer.calls.at(-1)).toEqual(['pause', 7000])
    c.seek(-50)
    expect(c.getTs()).toBe(0)
    c.seek(99999)
    expect(c.getTs()).toBe(10000)
  })

  test('controller: playing from before firstTs runs the plain clock, then calls replayer.play(0) on reaching firstTs', () => {
    const c = make()
    c.seek(0)
    c.play()
    clock.advance(500)
    expect(c.getTs()).toBe(500)
    expect(replayer.calls.some(([k]) => k === 'play')).toBe(false)
    clock.advance(500)
    expect(replayer.calls.at(-1)).toEqual(['play', 0])
    replayer.current = 250
    expect(c.getTs()).toBe(1250)
  })

  test('controller: inside the replay getTs follows the Replayer (skip-inactive may run it fast)', () => {
    const c = make()
    c.seek(2000)
    c.play()
    expect(replayer.calls.at(-1)).toEqual(['play', 1000])
    replayer.current = 5000
    expect(c.getTs()).toBe(6000)
  })

  test('controller: on finish it continues on the plain clock from lastTs and stops at endTs', () => {
    const c = make()
    const events = []
    c.subscribe((e) => events.push(e))
    c.seek(7000)
    c.play()
    replayer.current = 7000
    replayer.handlers.finish()
    expect(c.getTs()).toBe(8000)
    clock.advance(1000)
    expect(c.getTs()).toBe(9000)
    clock.advance(1500)
    expect(c.isPlaying()).toBe(false)
    expect(c.getTs()).toBe(10000)
    expect(events.at(-1)).toEqual({ type: 'state', ts: 10000 })
  })

  test('controller: skip idle jumps the stretch before firstTs and a gap; off, it plays through them', () => {
    const c = make()
    c.setSkipIdle(true)
    expect(replayer.calls.at(-1)).toEqual(['setConfig', { skipInactive: true }])
    c.seek(0)
    c.play()
    expect(replayer.calls.at(-1)).toEqual(['play', 0])
    expect(c.getTs()).toBe(1000)

    const plain = createController({ replayer: null, range: RANGE, gaps: [{ from: 2000, to: 6000, reason: 'missed batches' }], ...clock })
    plain.setSkipIdle(true)
    plain.seek(1900)
    plain.play()
    clock.advance(200)
    expect(plain.getTs()).toBeGreaterThanOrEqual(6000)
    expect(plain.getTs()).toBeLessThan(6200)

    const through = createController({ replayer: null, range: RANGE, gaps: [{ from: 2000, to: 6000, reason: 'missed batches' }], ...clock })
    through.seek(1900)
    through.play()
    clock.advance(200)
    expect(through.getTs()).toBe(2100)
  })

  test('controller: setSpeed(4) reaches the Replayer and the plain clock', () => {
    const c = make()
    c.setSpeed(4)
    expect(replayer.calls.at(-1)).toEqual(['setConfig', { speed: 4 }])
    c.seek(0)
    c.play()
    clock.advance(100)
    expect(c.getTs()).toBe(400)
  })

  test('controller: no replayer → the plain clock only; gapAt answers the manifest gaps, and "before/after the screen recording" only with a replay', () => {
    const plain = createController({ replayer: null, range: RANGE, gaps: [{ from: 2000, to: 3000, reason: 'missed batches' }], ...clock })
    expect(plain.getTs()).toBe(1000)
    expect(plain.gapAt(500)).toBeNull()
    expect(plain.gapAt(2500)).toEqual({ from: 2000, to: 3000, reason: 'missed batches' })
    const c = make({ gaps: [{ from: 4000, to: 5000, reason: 'missed batches' }] })
    expect(c.gapAt(500)).toEqual({ from: 0, to: 1000, reason: 'before the screen recording' })
    expect(c.gapAt(9000)).toEqual({ from: 8000, to: 10000, reason: 'after the screen recording' })
    expect(c.gapAt(4500).reason).toBe('missed batches')
    expect(c.gapAt(3000)).toBeNull()
  })

  test('controller: a manifest gap at the start wins over "before the screen recording"', () => {
    const c = make({ gaps: [{ from: 0, to: 1000, reason: 'before the recording' }] })
    expect(c.gapAt(500).reason).toBe('before the recording')
  })

  test('controller: ticks every 100 ms while playing, none while paused, one per seek', () => {
    const c = make()
    const events = []
    c.subscribe((e) => events.push(e.type))
    c.seek(2000)
    c.play()
    clock.advance(1000)
    expect(events.filter((t) => t === 'tick').length).toBe(10)
    c.pause()
    events.length = 0
    clock.advance(1000)
    expect(events).toEqual([])
    c.seek(3000)
    expect(events).toEqual(['seek'])
  })

  test('controller: changing speed while playing before firstTs reschedules the hand-over (review I1)', () => {
    const c = make()
    c.seek(0)
    c.play()
    clock.advance(100)
    c.setSpeed(4)
    clock.advance(225)
    expect(replayer.calls.at(-1)).toEqual(['play', 0])
    replayer.current = 0
    expect(c.getTs()).toBe(1000)
  })

  test('controller: with skip idle on, a gap inside the replay is jumped (review I2)', () => {
    const c = make({ gaps: [{ from: 4000, to: 5000, reason: 'missed batches' }] })
    c.setSkipIdle(true)
    c.seek(3000)
    c.play()
    replayer.current = 3100 // the Replayer reaches T+4100, inside the gap
    clock.advance(100)
    expect(replayer.calls.at(-1)).toEqual(['play', 4000])
    expect(c.getTs()).toBe(5000)
  })

  test('controller: pausing inside the replay pauses the Replayer where it is, with no rebuild (review M3)', () => {
    const c = make()
    c.seek(2000)
    c.play()
    replayer.current = 1500
    c.pause()
    expect(replayer.calls.at(-1)).toEqual(['pause', undefined])
    expect(c.getTs()).toBe(2500)
  })

  test('controller: destroy stops ticking and destroys the Replayer', () => {
    const c = make()
    c.play()
    c.destroy()
    expect(replayer.calls.at(-1)).toEqual(['destroy'])
    expect(c.isPlaying()).toBe(false)
  })
})
