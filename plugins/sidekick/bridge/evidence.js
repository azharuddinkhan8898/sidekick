// plugins/sidekick/bridge/evidence.js
// One JSON bundle per message, on disk, holding everything too heavy to render inline.
//
// Why disk rather than bridge memory: retention stops being a design problem. An in-memory
// latest-wins snapshot means the evidence for the message you asked about three turns ago is simply
// gone — and once styles and markup are pull-only, that blocks a basic answer rather than an extra.
// Files also let the agent `grep` a bundle instead of printing a whole section, and let the human
// open one when a payload looks wrong.
//
// The state file and these bundles have one home each and never duplicate: state.json is the
// transcript (small, persistent, replayable), a bundle is the evidence for one message (large,
// prunable, disposable).
'use strict'
const fs = require('fs')
const path = require('path')
const { STATE_DIR } = require('./state')

const EVIDENCE_DIR = path.join(STATE_DIR, 'evidence')
const KEEP_BUNDLES = 20 // enough to reach back across a working session, bounded enough to forget
const PULL_LOG = 'pulls.log'

// Named sections a pull can ask for, and where each lives in the captured payload. `el` sections are
// per-element; the rest are page-wide.
const SECTIONS = {
  styles: { scope: 'element', pick: (el) => el.styles },
  html: { scope: 'element', pick: (el) => el.outerHTML },
  props: { scope: 'element', pick: (el) => el.react && el.react.props },
  // Positional, in declaration order — hook 0 is the first useState in the file.
  hooks: { scope: 'element', pick: (el) => el.react && el.react.hooks },
  ancestors: { scope: 'element', pick: (el) => el.ancestors },
  // `recorder: true` marks the sections that come from runtime.js in the page's MAIN world. They all
  // arrive on one handshake, so they are all absent together when it fails — and an absent section
  // then means something completely different from "the page had none". See recorderNote().
  // The one recorder section built from primitives alone, so it survives a payload that does not.
  heartbeat: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.heartbeat },
  console: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.console },
  errors: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.errors },
  network: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.network },
  analytics: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.analytics },
  serverData: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.serverData },
  storage: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.storage },
  // From observe.js, which rides the same handshake as the rest of the recorder.
  responses: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.responses },
  clicks: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.clicks },
  timing: { scope: 'page', recorder: true, pick: (p) => p.runtime && p.runtime.timing },
  page: { scope: 'page', pick: (p) => p.page },
  router: { scope: 'page', pick: (p) => p.page && p.page.router },
  iframes: { scope: 'page', pick: (p) => p.page && p.page.iframes },
  contexts: { scope: 'page', pick: (p) => p.runtime && p.runtime.contexts },
  // Not in the bundle at all: the bytes are a sibling PNG written by the launcher. Listed here so
  // `--screenshot` is a recognised flag rather than a typo, and flagged `external` so the generic
  // bundle walkers skip it.
  screenshot: { scope: 'element', external: true, pick: () => null },
  // Also not in the bundle: the dev server's own stdout, tee'd to the state folder's server.log by
  // the launcher. The CLI reads the file directly and never asks the bridge for it.
  serverLog: { scope: 'page', external: true, pick: () => null }
}

// A project's probe contributions (spec §5.5), pulled as `extra:<name>`. Not in SECTIONS: the names
// are the project's. Page-scope ones ride on the runtime, element-scope ones on each element.
const EXTRA_PREFIX = 'extra:'

function extraNames(payload) {
  const names = new Set(Object.keys((payload.runtime && payload.runtime.extra) || {}))
  for (const element of payload.elements || []) for (const name of Object.keys((element && element.extra) || {})) names.add(name)
  return [...names]
}

function extraSection(payload, name, el) {
  const key = `${EXTRA_PREFIX}${name}`
  const page = payload.runtime && payload.runtime.extra && payload.runtime.extra[name]
  if (page) return { ok: true, key, value: page }
  const element = (payload.elements || [])[el - 1]
  const own = element && element.extra && element.extra[name]
  if (own) return { ok: true, key, el, value: own }
  const known = extraNames(payload)
  return { ok: false, error: `no extra "${name}" on that message — ${known.length ? `captured: ${known.join(', ')}` : 'no probe contributions were captured'}` }
}

function extraRows(payload) {
  const rows = []
  for (const [name, entry] of Object.entries((payload.runtime && payload.runtime.extra) || {})) {
    rows.push({ key: `${EXTRA_PREFIX}${name}`, el: null, size: sizeOf(entry), summary: describe(entry && entry.value) })
  }
  ;(payload.elements || []).forEach((element, i) => {
    for (const [name, entry] of Object.entries((element && element.extra) || {})) {
      rows.push({ key: `${EXTRA_PREFIX}${name}`, el: i + 1, size: sizeOf(entry), summary: describe(entry && entry.value) })
    }
  })
  return rows
}

// `--server-data` on the command line, `serverData` in the payload.
// Strip the flag prefix *before* camel-casing: otherwise the leading dash is itself treated as a
// word boundary and `--server-data` resolves to `-ServerData`.
const normaliseSection = (name) => String(name || '')
  .replace(/^-+/, '')
  .replace(/-([a-z])/g, (_, c) => c.toUpperCase())

const dirFor = (sessionKey, { root = EVIDENCE_DIR } = {}) => path.join(root, sessionKey)
const fileFor = (sessionKey, messageId, opts) => path.join(dirFor(sessionKey, opts), `${messageId}.json`)

// Deterministic, so the launcher can write the PNG without telling anyone where it went and the
// pull can find it without asking the launcher. One less round trip, and it survives a bridge
// restart that would have lost any in-memory mapping.
const screenshotPathFor = (sessionKey, messageId, el = 1, opts) =>
  path.join(dirFor(sessionKey, opts), `${messageId}.el${el}.png`)

function screenshotFor(sessionKey, messageId, el = 1, opts) {
  const file = screenshotPathFor(sessionKey, messageId, el, opts)
  return fs.existsSync(file) ? file : null
}

function screenshotsOf(sessionKey, messageId, opts = {}) {
  try {
    return fs.readdirSync(dirFor(sessionKey, opts))
      .filter((n) => n.startsWith(`${messageId}.el`) && n.endsWith('.png'))
      .map((n) => path.join(dirFor(sessionKey, opts), n))
  } catch {
    return []
  }
}

// 0600, and 0700 on the directory: a bundle holds whatever the app had on screen.
function write(sessionKey, messageId, payload, opts = {}) {
  const dir = dirFor(sessionKey, opts)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = fileFor(sessionKey, messageId, opts)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file) // same write-then-rename discipline as state.json
  prune(sessionKey, opts)
  return file
}

function read(sessionKey, messageId, opts = {}) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(sessionKey, messageId, opts), 'utf8'))
  } catch {
    return null // pruned, or never written — callers must say so rather than render an empty block
  }
}

// Newest first. Used both for pruning and for resolving "the latest message".
function list(sessionKey, opts = {}) {
  let names = []
  try {
    names = fs.readdirSync(dirFor(sessionKey, opts)).filter((n) => n.endsWith('.json'))
  } catch {
    return []
  }
  return names
    .map((name) => {
      const file = path.join(dirFor(sessionKey, opts), name)
      let mtime = 0
      try { mtime = fs.statSync(file).mtimeMs } catch { /* raced with a prune */ }
      return { messageId: name.replace(/\.json$/, ''), file, mtime }
    })
    .sort((a, b) => b.mtime - a.mtime)
}

function prune(sessionKey, { keep = KEEP_BUNDLES, ...opts } = {}) {
  const stale = list(sessionKey, opts).slice(keep)
  for (const entry of stale) {
    try { fs.unlinkSync(entry.file) } catch { /* already gone */ }
    // The PNGs are siblings of the bundle, not entries in it, so nothing else would ever collect
    // them — a pruned session would leave screenshots of a signed-in account lying around for good.
    for (const shot of screenshotsOf(sessionKey, entry.messageId, opts)) {
      try { fs.unlinkSync(shot) } catch { /* already gone */ }
    }
  }
  return stale.length
}

const latest = (sessionKey, opts = {}) => list(sessionKey, opts)[0] || null

// ---- reading sections out of a bundle ---------------------------------------------------------

// "nothing captured" is only the truth when the recorder was actually there to capture nothing. When
// its handshake failed, the same empty result means the opposite — the page may have been busy and we
// simply lost the recording — and an agent told the former will confidently report a quiet page.
function recorderNote(payload) {
  const status = payload && payload.runtime && payload.runtime.status
  if (status === 'unavailable') {
    return 'the page recorder never answered for this message, so console, network, storage and ' +
      'serverData were not recorded at all. This is NOT evidence that the page was quiet. Ask the ' +
      'user to reload the page and send again.'
  }
  if (status === 'recovered') {
    return 'the page recorder had to be re-injected mid-session, so anything before that moment — ' +
      'including page load and hydration — was never recorded.'
  }
  return null
}

function section(payload, name, { el = 1 } = {}) {
  if (String(name || '').startsWith(EXTRA_PREFIX)) {
    if (!payload) return { ok: false, error: 'no evidence bundle for that message' }
    return extraSection(payload, String(name).slice(EXTRA_PREFIX.length), el)
  }
  const key = normaliseSection(name)
  const spec = SECTIONS[key]
  if (!spec) return { ok: false, error: `unknown section "${name}". One of: ${Object.keys(SECTIONS).join(', ')}` }
  if (!payload) return { ok: false, error: 'no evidence bundle for that message' }

  if (spec.scope === 'page') {
    const value = spec.pick(payload)
    if (value != null) return { ok: true, key, value }
    const note = spec.recorder ? recorderNote(payload) : null
    return { ok: false, error: note ? `no "${key}" — ${note}` : `nothing captured for "${key}"` }
  }

  const elements = payload.elements || []
  const element = elements[el - 1]
  if (!element) {
    return { ok: false, error: `no element #${el} on that message (${elements.length} attached)` }
  }
  const value = spec.pick(element)
  return value == null
    ? { ok: false, error: `nothing captured for "${key}" on element #${el}` }
    : { ok: true, key, el, value }
}

const sizeOf = (value) => (value == null ? 0 : JSON.stringify(value).length)

function describe(value) {
  if (value == null) return 'absent'
  if (Array.isArray(value)) return `${value.length} item(s)`
  if (typeof value === 'string') return `${value.length} chars`
  if (typeof value === 'object') return `${Object.keys(value).length} key(s)`
  return String(value)
}

// The `--all` index: what is here and how big, so the agent pulls the one section that matters
// instead of dumping a bundle into its context.
function index(payload) {
  if (!payload) return []
  const rows = []
  for (const [key, spec] of Object.entries(SECTIONS)) {
    if (spec.external) continue // no bytes in the bundle to size or summarise
    if (spec.scope === 'page') {
      const value = spec.pick(payload)
      if (value != null) rows.push({ key, el: null, size: sizeOf(value), summary: describe(value) })
    } else {
      ;(payload.elements || []).forEach((element, i) => {
        const value = spec.pick(element)
        if (value != null) rows.push({ key, el: i + 1, size: sizeOf(value), summary: describe(value) })
      })
    }
  }
  rows.push(...extraRows(payload))
  return rows.sort((a, b) => b.size - a.size)
}

// ---- pull telemetry ---------------------------------------------------------------------------
//
// Which sections actually get pulled is the only honest input for deciding what should be always-on.
// One line per pull, appended, never read by the hot path.
function logPull({ sessionKey, messageId, section: name, el }, { root = EVIDENCE_DIR } = {}) {
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const line = `${JSON.stringify({ ts: new Date().toISOString(), sessionKey, messageId, section: name, el })}\n`
    fs.appendFileSync(path.join(root, PULL_LOG), line, { mode: 0o600 })
  } catch {
    // Telemetry must never be able to fail a pull.
  }
}

function pullStats({ root = EVIDENCE_DIR } = {}) {
  let lines = []
  try {
    lines = fs.readFileSync(path.join(root, PULL_LOG), 'utf8').split('\n').filter(Boolean)
  } catch {
    return { total: 0, bySection: {} }
  }
  const bySection = {}
  for (const line of lines) {
    try {
      const { section: name } = JSON.parse(line)
      bySection[name] = (bySection[name] || 0) + 1
    } catch { /* a torn line is not worth failing over */ }
  }
  return { total: lines.length, bySection }
}

module.exports = {
  EVIDENCE_DIR, KEEP_BUNDLES, SECTIONS, PULL_LOG, EXTRA_PREFIX,
  write, read, list, prune, latest, section, index, describe, sizeOf, recorderNote,
  normaliseSection, logPull, pullStats, dirFor, fileFor,
  screenshotPathFor, screenshotFor, screenshotsOf
}
