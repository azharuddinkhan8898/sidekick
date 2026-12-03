// plugins/sidekick/bridge/route-timing.js
// When the auth route fetched each request it fulfilled (HAR spec §3.3). A request the launcher fulfils
// through route.fetch → route.fulfill has no network breakdown in Chromium (the Plan 13 probe: requestStart
// is -1), so the recorder falls back to this interval and marks it (`timingSource: 'route'`). Keyed by the
// Playwright Request; one map per process, since the launcher is one process.
'use strict'

const stamps = new WeakMap()

function noteStart(request, ts) {
  if (request && typeof request === 'object') stamps.set(request, { start: ts })
}

function noteEnd(request, ts) {
  const stamp = request && typeof request === 'object' ? stamps.get(request) : null
  if (stamp) stamp.end = ts
}

function of(request) {
  const stamp = request && typeof request === 'object' ? stamps.get(request) : null
  return stamp && stamp.end !== undefined ? { start: stamp.start, end: stamp.end } : null
}

module.exports = { noteStart, noteEnd, of }
