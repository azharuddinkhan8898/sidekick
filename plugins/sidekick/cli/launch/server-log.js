// plugins/sidekick/cli/launch/server-log.js
// The dev server's log is one shared file in the state folder, appended to by whoever starts the server
// (spec §7.6). The marker beside it says whose it is — origin, when, by what — so `context --server-log`
// can tell this session's server from an old local log still sitting there after `launch staging`.
'use strict'
const fs = require('fs')
const path = require('path')

const markerFile = (serverLog) => `${serverLog}.json`

// `owner` says which Terminal tab ({ kind: 'terminal', tty }) or process group ({ kind: 'process-group',
// pgid }) runs the server, so `sidekick kill` can stop that one and never a server the user started.
function writeMarker({ serverLog, origin, startedBy, owner, now = () => new Date(), fsImpl = fs }) {
  const marker = { origin, startedAt: now().toISOString(), startedBy, ...(owner ? { owner } : {}) }
  fsImpl.mkdirSync(path.dirname(serverLog), { recursive: true })
  fsImpl.writeFileSync(markerFile(serverLog), `${JSON.stringify(marker)}\n`)
  // The log is appended to, never truncated (tee -a): a boundary line shows where this server begins.
  fsImpl.appendFileSync(serverLog, `\n--- ${marker.startedAt} ${startedBy} started the dev server for ${origin} ---\n`)
  return marker
}

function readMarker(serverLog, { fsImpl = fs } = {}) {
  try {
    const marker = JSON.parse(fsImpl.readFileSync(markerFile(serverLog), 'utf8'))
    return marker && typeof marker.origin === 'string' ? marker : null
  } catch {
    return null
  }
}

// After `sidekick kill` stopped the server: the record of who owns it goes, so a later kill can't act on
// a tty or pgid that something else may be using by then.
function markStopped({ serverLog, now = () => new Date(), fsImpl = fs }) {
  const marker = readMarker(serverLog, { fsImpl })
  if (!marker) return null
  const { owner, ...rest } = marker
  const stopped = { ...rest, stoppedAt: now().toISOString() }
  fsImpl.writeFileSync(markerFile(serverLog), `${JSON.stringify(stopped)}\n`)
  return stopped
}

// Shown only for this session's server, running now; otherwise say why not.
function judge({ marker, origins = [], up }) {
  if (!marker) {
    return { ok: false, why: "the server log has no marker, so nothing ties it to this session's server. Restart the dev server through `sidekick launch` (it writes one)." }
  }
  if (!origins.includes(marker.origin)) {
    return { ok: false, why: `the server log belongs to ${marker.origin}, not this session (${origins.length ? origins.join(', ') : 'no session — start one with `sidekick launch`'}).` }
  }
  if (!up) return { ok: false, why: `the server log belongs to ${marker.origin}, which is not answering now — it is a stopped server's log.` }
  return { ok: true }
}

module.exports = { writeMarker, readMarker, markStopped, judge, markerFile }
