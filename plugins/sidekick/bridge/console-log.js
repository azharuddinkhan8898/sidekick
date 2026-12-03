// plugins/sidekick/bridge/console-log.js
// The console, kept in the launcher for exports (replay spec §6). runtime.js's 50-entry tap stays as it
// is for chat context; this listens through Playwright instead, so it keeps far more and sees uncaught
// exceptions with their stacks: a ring of the last 10 minutes or 5,000 entries, whichever is smaller,
// plus a list per run. Arguments are bounded like everything else the page hands over (plain.js), and
// anything shaped like a bearer token or a JWT becomes [dropped] (spec §4).
'use strict'
const { plain } = require('../extension/plain')

const MAX_ENTRIES = 5000
const MAX_AGE_MS = 10 * 60000
const ARG_TIMEOUT_MS = 500
const DROPPED = '[dropped]'
// A line's text and an exception's stack are bounded like everything else kept per entry (final review M5).
const MAX_TEXT = 4000
const MAX_STACK = 8000
const clip = (value, max) => { const s = String(value); return s.length > max ? `${s.slice(0, max)}…` : s }
const BEARER = /\bbearer\s+[A-Za-z0-9._~+/-]+=*/gi
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g

function dropTokens(value) {
  if (typeof value === 'string') return value.replace(JWT, DROPPED).replace(BEARER, DROPPED)
  if (Array.isArray(value)) return value.map(dropTokens)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = dropTokens(v)
    return out
  }
  return value
}

function readArg(handle, timeoutMs) {
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('<unreadable>'), timeoutMs) })
  const read = Promise.resolve()
    .then(() => handle.jsonValue())
    .then((v) => dropTokens(plain(v)), () => '<unreadable>')
  return Promise.race([read, late]).finally(() => clearTimeout(timer))
}

function createConsoleLog({ maxEntries = MAX_ENTRIES, maxAgeMs = MAX_AGE_MS, now = Date.now, argTimeoutMs = ARG_TIMEOUT_MS } = {}) {
  let ring = []
  let n = 0
  let attached = null
  const collectors = new Set()

  function add(entry) {
    ring.push(entry)
    const oldest = now() - maxAgeMs
    if (ring.length > maxEntries || (ring.length && ring[0].at < oldest)) {
      ring = ring.filter((e) => e.at >= oldest).slice(-maxEntries)
    }
    for (const c of collectors) {
      if (c.entries.length < maxEntries) c.entries.push(entry)
      else c.dropped += 1
    }
  }

  // Listeners never throw: an exception here would reach Playwright's emitter (run-responses.js does the same).
  function onConsole(message) {
    try {
      const entry = { id: `k${++n}`, at: now(), level: String(message.type()), text: dropTokens(clip(message.text(), MAX_TEXT)) }
      const handles = typeof message.args === 'function' ? message.args() : []
      const loc = typeof message.location === 'function' ? message.location() : null
      if (loc && loc.url) entry.location = { url: loc.url, line: loc.lineNumber, column: loc.columnNumber }
      add(entry)
      if (handles.length) {
        Promise.all(handles.map((h) => readArg(h, argTimeoutMs))).then((args) => {
          entry.args = args
          // Keep the key order stable for readers: args before location.
          if (entry.location) { const l = entry.location; delete entry.location; entry.location = l }
        }, () => {})
      }
    } catch { /* a malformed message is skipped */ }
  }

  function onPageError(error) {
    try {
      const entry = { id: `k${++n}`, at: now(), level: 'exception', text: dropTokens(clip((error && error.message) || error, MAX_TEXT)) }
      if (error && error.stack) entry.stack = dropTokens(clip(error.stack, MAX_STACK))
      add(entry)
    } catch { /* see onConsole */ }
  }

  function attach(page) {
    if (!page || typeof page.on !== 'function') return
    page.on('console', onConsole)
    page.on('pageerror', onPageError)
    attached = page
  }

  function detach() {
    if (!attached) return
    const off = typeof attached.off === 'function' ? attached.off : attached.removeListener
    if (typeof off === 'function') {
      off.call(attached, 'console', onConsole)
      off.call(attached, 'pageerror', onPageError)
    }
    attached = null
  }

  const since = (ts) => ring.filter((e) => e.at >= ts).map((e) => ({ ...e }))

  // A run's own list (ruling 8): from now until stop(), the first maxEntries kept and the rest counted.
  function collect() {
    const c = { entries: [], dropped: 0 }
    collectors.add(c)
    return {
      stop() {
        collectors.delete(c)
        return { entries: c.entries.map((e) => ({ ...e })), ...(c.dropped ? { dropped: c.dropped } : {}) }
      }
    }
  }

  return { attach, detach, since, collect }
}

// Stack frames to project files where the dev server serves maps (local); best effort, within a budget.
async function mapStacks(entries, { mapStackImpl, origins, projectRoot, budgetMs = 3000, now = Date.now } = {}) {
  const deadline = now() + budgetMs
  const out = []
  for (const entry of entries) {
    const copy = { ...entry }
    const left = deadline - now()
    if (copy.stack && left > 0 && mapStackImpl) {
      let timer
      try {
        const mapped = await Promise.race([
          mapStackImpl(copy.stack, { origins, projectRoot }),
          new Promise((resolve) => { timer = setTimeout(() => resolve(null), left) })
        ])
        if (typeof mapped === 'string' && mapped) copy.stack = mapped
      } catch { /* that frame keeps its URL */ } finally {
        clearTimeout(timer)
      }
    }
    out.push(copy)
  }
  return out
}

// Plan 16a ruling 9: a run from before Plan 14 kept only the page's tail (evidence.console, the in-page
// recorder read once at the failure). Shaped like the launcher's entries so an export reads the same.
function consoleFromPage(entries) {
  return (entries || []).filter(Boolean).map((entry, i) => ({
    id: `k${i + 1}`,
    at: Number(entry.ts) || 0,
    level: entry.level === 'warn' ? 'warning' : entry.level,
    text: entry.text,
    ...(entry.stack ? { stack: entry.stack } : {})
  }))
}

module.exports = { createConsoleLog, dropTokens, mapStacks, consoleFromPage, MAX_ENTRIES, MAX_AGE_MS }
