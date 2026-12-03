// The one clock the player reads (ruling 12). Inside the screen recording, while playing, rrweb's Replayer
// is the clock: its skip-inactive changes its own speed. Before the first event, after the last, or with no
// recording at all, a plain clock is. Times are epoch ms, like everything in an export.

/**
 * @typedef {object} ReplayerLike rrweb's Replayer, as far as the player uses it
 * @property {(offsetMs: number) => void} play
 * @property {(offsetMs?: number) => void} pause
 * @property {() => number} getCurrentTime
 * @property {(config: { speed?: number, skipInactive?: boolean }) => void} setConfig
 * @property {(event: string, fn: () => void) => void} on
 * @property {() => void} destroy
 */

const TICK_MS = 100

export function createController({
  replayer = null, range, firstTs = null, lastTs = null, gaps = [],
  now = () => performance.now(), schedule = (fn, ms) => setTimeout(fn, ms), cancel = (id) => clearTimeout(id)
}) {
  const hasReplay = Boolean(replayer) && Number.isFinite(firstTs) && Number.isFinite(lastTs)
  const listeners = new Set()
  let playing = false
  let mode = 'plain' // 'plain' | 'replayer'
  let speed = 1
  let skipIdle = false
  let pausedTs = range.initialTs
  let baseTs = pausedTs
  let baseNow = now()
  let tickTimer = null
  let handoffTimer = null

  const clamp = (ts) => Math.min(range.endTs, Math.max(range.startTs, ts))
  const inside = (ts) => hasReplay && ts >= firstTs && ts < lastTs
  const emit = (type) => { const ts = getTs(); for (const fn of [...listeners]) fn({ type, ts }) }

  function getTs() {
    if (!playing) return pausedTs
    if (mode === 'replayer') return Math.min(lastTs, firstTs + replayer.getCurrentTime())
    return Math.min(range.endTs, baseTs + (now() - baseNow) * speed)
  }

  function manifestGapAt(ts) {
    return gaps.find((g) => ts >= g.from && ts < g.to) || null
  }

  function gapAt(ts) {
    const own = manifestGapAt(ts)
    if (own) return { from: own.from, to: own.to, reason: own.reason }
    if (hasReplay && ts < firstTs) return { from: range.startTs, to: firstTs, reason: 'before the screen recording' }
    if (hasReplay && ts > lastTs) return { from: lastTs, to: range.endTs, reason: 'after the screen recording' }
    return null
  }

  // With skip idle, the plain clock doesn't sit through what the recording doesn't cover.
  function skipTarget(ts) {
    if (!skipIdle) return ts
    let at = ts
    for (let guard = 0; guard < gaps.length + 3; guard++) {
      if (hasReplay && at < firstTs) at = firstTs
      else if (hasReplay && at >= lastTs) at = range.endTs
      else {
        const g = manifestGapAt(at)
        if (!g) break
        at = g.to
      }
    }
    return Math.min(range.endTs, at)
  }

  function stopTimers() {
    if (tickTimer !== null) cancel(tickTimer)
    if (handoffTimer !== null) cancel(handoffTimer)
    tickTimer = null
    handoffTimer = null
  }

  // Start (or restart) playing at ts, on whichever clock owns it.
  function runFrom(ts) {
    stopTimers()
    const at = skipTarget(ts)
    if (at >= range.endTs) { finishAt(range.endTs); return }
    if (inside(at)) {
      mode = 'replayer'
      replayer.play(at - firstTs)
    } else {
      mode = 'plain'
      baseTs = at
      baseNow = now()
      if (hasReplay && at < firstTs) {
        replayer.pause(0)
        handoffTimer = schedule(() => { handoffTimer = null; if (playing) { mode = 'replayer'; replayer.play(0) } }, (firstTs - at) / speed)
      } else if (hasReplay) {
        replayer.pause(lastTs - firstTs)
      }
    }
    tickTimer = schedule(tick, TICK_MS)
  }

  function finishAt(ts) {
    stopTimers()
    playing = false
    mode = 'plain'
    pausedTs = ts
    emit('state')
  }

  function tick() {
    tickTimer = null
    if (!playing) return
    let ts = getTs()
    if (mode === 'replayer' && ts >= lastTs) { toPlainAt(lastTs); ts = lastTs }
    // Skip idle jumps a gap inside the recording too; rrweb's skip-inactive only speeds up long idle stretches.
    if (mode === 'replayer' && skipIdle && manifestGapAt(ts)) { runFrom(skipTarget(ts)); emit('tick'); return }
    // A plain clock that reached the recording hands over even if its timer came late (a throttled tab).
    if (mode === 'plain' && inside(ts)) { runFrom(ts); emit('tick'); return }
    if (mode === 'plain') {
      const target = skipTarget(ts)
      if (target !== ts) { runFrom(target); emit('tick'); return }
    }
    if (ts >= range.endTs) { finishAt(range.endTs); return }
    emit('tick')
    tickTimer = schedule(tick, TICK_MS)
  }

  function toPlainAt(ts) {
    mode = 'plain'
    baseTs = ts
    baseNow = now()
  }

  if (hasReplay) {
    replayer.on('finish', () => { if (playing && mode === 'replayer') toPlainAt(lastTs) })
    replayer.pause(Math.min(lastTs, Math.max(firstTs, pausedTs)) - firstTs)
  }

  return {
    getTs,
    isPlaying: () => playing,
    gapAt,
    play() {
      if (playing) return
      let ts = pausedTs
      if (ts >= range.endTs) ts = range.initialTs
      playing = true
      runFrom(ts)
      emit('state')
    },
    pause() {
      if (!playing) return
      const ts = getTs()
      stopTimers()
      playing = false
      // Paused where it is: an offset would make rrweb rebuild the page from its last full copy.
      if (mode === 'replayer') replayer.pause()
      mode = 'plain'
      pausedTs = ts
      emit('state')
    },
    seek(ts) {
      const at = clamp(ts)
      if (playing) runFrom(at)
      else {
        pausedTs = at
        if (hasReplay) replayer.pause(Math.min(lastTs, Math.max(firstTs, at)) - firstTs)
      }
      emit('seek')
    },
    setSpeed(n) {
      const ts = getTs()
      speed = n
      if (replayer) replayer.setConfig({ speed: n })
      // The plain clock restarts at the new speed, and with it the timer that hands over to the Replayer.
      if (playing && mode === 'plain') runFrom(ts)
    },
    setSkipIdle(on) {
      skipIdle = Boolean(on)
      if (replayer) replayer.setConfig({ skipInactive: skipIdle })
      if (playing && mode === 'plain') runFrom(getTs())
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    destroy() {
      stopTimers()
      playing = false
      listeners.clear()
      if (replayer) replayer.destroy()
    }
  }
}
