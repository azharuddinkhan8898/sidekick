// A Replayer stand-in for component tests: records what the controller asks of it.
import { vi } from 'vitest'

export function fakeReplayer() {
  const r = {
    calls: [], current: 0, handlers: {},
    play(o) { r.calls.push(['play', o]); r.current = o },
    pause(o) { r.calls.push(['pause', o]); if (o !== undefined) r.current = o },
    getCurrentTime() { return r.current },
    setConfig(c) { r.calls.push(['setConfig', c]) },
    on(ev, fn) { r.handlers[ev] = fn },
    destroy() { r.calls.push(['destroy']) }
  }
  return r
}

export function replayerFactory() {
  const made = []
  const make = vi.fn(() => { const r = fakeReplayer(); made.push(r); return r })
  return { make, made, last: () => made[made.length - 1] }
}
