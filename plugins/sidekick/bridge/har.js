// plugins/sidekick/bridge/har.js
// HAR 1.2 from Sidekick's recorded calls (HAR spec §5, Plan 13). Pure: entries and actions in, an object out.
// Every export (a run's zip, GET /api/har, `sidekick har`, the panel's button, a recording's .har) uses it.
'use strict'
const { DROPPED } = require('./redact')
const { scrubStrings } = require('./credentials')

const MAX_LABEL_TEXT = 60

const clip = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_TEXT)

function pathOf(url) {
  try {
    return new URL(String(url || ''), 'http://sidekick.invalid').pathname
  } catch {
    return clip(url)
  }
}

// One label per action (ruling 7), the same for a run step, a recorded step and a session action, so a
// HAR page reads `3 · click "Add todo"` whichever source it came from. A run step's result carries its
// own `label` and no target, so the label comes first. Typed values are never part of one.
function actionLabel(step) {
  const s = step || {}
  const target = s.target || {}
  const text = clip(s.label || target.text)
  switch (s.verb) {
    case 'click': return text ? `click "${text}"` : 'click'
    case 'fill': return `fill ${clip(s.label || s.field || target.text)}`.trim()
    case 'select': return `select "${s.secret ? DROPPED : clip(s.value !== undefined ? s.value : s.label)}"`
    case 'check': return `${s.checked === false ? 'uncheck' : 'check'} ${text}`.trim()
    case 'press': return `press ${clip(s.key || s.label)}`.trim()
    case 'navigate': return `${s.cause === 'load' ? 'load' : 'navigate'} ${pathOf(s.url || s.label)}`
    case 'capture': return `capture ${clip(s.name || s.label)}`.trim()
    case 'checkpoint': return `checkpoint ${clip(s.label)}`.trim()
    default: return clip(s.verb) || 'action'
  }
}

// ---------------------------------------------------------------------------------------------------------
// Actions: one shape for a run step, a recorded step and a session action (HAR spec §5.2, G5)
// ---------------------------------------------------------------------------------------------------------

// A run step that ran carries its own three times (replay-exec.js); a skipped step, or one from an artifact
// saved before Plan 13, has none and owns nothing.
function actionsFromRun(steps) {
  return (steps || [])
    .filter((step) => step && step.status !== 'skipped' && Number.isFinite(step.startedAt))
    .map((step) => ({
      n: step.n, verb: step.verb, label: actionLabel(step), ...(step.status ? { status: step.status } : {}),
      startedAt: step.startedAt,
      ...(Number.isFinite(step.actedAt) ? { actedAt: step.actedAt } : {}),
      ...(Number.isFinite(step.endedAt) ? { endedAt: step.endedAt } : {}),
      source: 'run'
    }))
}

// The bridge's ring, renumbered from 1 within the export window.
function actionsFromSession(ring) {
  return (ring || [])
    .filter((action) => action && Number.isFinite(action.at))
    .map((action, i) => ({
      n: i + 1, verb: action.verb, label: action.label || actionLabel(action), startedAt: action.at, actedAt: action.at, source: 'session'
    }))
}

const actedOf = (action) => (Number.isFinite(action.actedAt) ? action.actedAt : action.startedAt)

const requestTsOf = (entry) => {
  if (Number.isFinite(entry.requestTs)) return entry.requestTs
  if (entry.timing && Number(entry.timing.startTime) > 0) return Number(entry.timing.startTime)
  return Number(entry.ts) || 0
}

// Ruling 8: an entry belongs to the action that acted last at or before its request started; before the
// first one, to action 0 ("page already open").
function attribute(entries, actions) {
  const ordered = (actions || []).filter((a) => Number.isFinite(actedOf(a))).slice().sort((a, b) => actedOf(a) - actedOf(b))
  const owner = new Map()
  for (const entry of entries || []) {
    const ts = requestTsOf(entry)
    let n = 0
    for (const action of ordered) {
      if (actedOf(action) <= ts) n = action.n
      else break
    }
    owner.set(entry.id, n)
  }
  return owner
}

// A recorded or session action "ended" when its calls finished: the latest response end among the entries
// it owns, else when it acted. A run step keeps the endedAt it measured.
function deriveEndedAt(actions, entries, owner) {
  const lastEnd = new Map()
  for (const entry of entries || []) {
    const n = owner.get(entry.id)
    if (n === undefined) continue
    const end = requestTsOf(entry) + (entry.timing && entry.timing.responseEnd > 0 ? entry.timing.responseEnd : 0)
    if (!lastEnd.has(n) || end > lastEnd.get(n)) lastEnd.set(n, end)
  }
  return (actions || []).map((action) => {
    if (Number.isFinite(action.endedAt)) return { ...action }
    return { ...action, endedAt: lastEnd.has(action.n) ? lastEnd.get(action.n) : actedOf(action) }
  })
}

// ---------------------------------------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------------------------------------

const span = (from, to) => (Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to >= 0 && to >= from ? to - from : -1)

// From Playwright's timing (ms relative to startTime, -1 where unknown). Playwright has no separate send
// phase, so the request-to-response span is all `wait` and `send` is 0 (spec §7's builder's call); with no
// request start (an auth-routed request without the route's stamp), neither is known.
function harTimings(entry) {
  const t = entry && entry.timing
  const failed = !entry || entry.status === 0 || entry.failure
  if (!t || failed) return { blocked: -1, dns: -1, connect: -1, ssl: -1, send: -1, wait: -1, receive: -1 }
  const requestKnown = Number.isFinite(t.requestStart) && t.requestStart >= 0
  return {
    blocked: -1,
    dns: span(t.domainLookupStart, t.domainLookupEnd),
    connect: span(t.connectStart, t.connectEnd),
    ssl: Number.isFinite(t.secureConnectionStart) && t.secureConnectionStart >= 0 ? span(t.secureConnectionStart, t.connectEnd) : -1,
    send: requestKnown ? 0 : -1,
    wait: span(t.requestStart, t.responseStart),
    receive: span(t.responseStart, t.responseEnd)
  }
}

// HAR 1.2: `time` is the sum of the known timings; ssl is already part of connect, so it is not added twice.
const TIME_PARTS = ['blocked', 'dns', 'connect', 'send', 'wait', 'receive']
const totalTime = (timings) => TIME_PARTS.reduce((sum, k) => (timings[k] >= 0 ? sum + timings[k] : sum), 0)

const pairs = (headers) => Object.entries(headers || {}).map(([name, value]) => ({ name, value: String(value) }))

const decode = (s) => {
  try {
    return decodeURIComponent(String(s).replace(/\+/g, ' '))
  } catch {
    return String(s)
  }
}

function queryOf(url) {
  const text = String(url || '')
  const q = text.indexOf('?')
  if (q < 0) return []
  const hash = text.indexOf('#', q)
  return text.slice(q + 1, hash < 0 ? undefined : hash).split('&').filter(Boolean).map((part) => {
    const eq = part.indexOf('=')
    return eq < 0 ? { name: decode(part), value: '' } : { name: decode(part.slice(0, eq)), value: decode(part.slice(eq + 1)) }
  })
}

const iso = (ms) => new Date(Number(ms) || 0).toISOString()
const headerOf = (headers, name) => (headers && headers[name]) || ''

function toEntry(entry, pageref) {
  const timings = harTimings(entry)
  const failed = entry.status === 0 || Boolean(entry.failure)
  const httpVersion = entry.httpVersion || 'HTTP/1.1'
  const started = entry.timing && Number(entry.timing.startTime) > 0 ? Number(entry.timing.startTime) : requestTsOf(entry)
  const mimeType = headerOf(entry.responseHeaders, 'content-type') || entry.contentType || 'x-unknown'
  const size = failed ? 0 : (Number.isFinite(entry.size) ? entry.size : (entry.sizes && entry.sizes.responseBodySize >= 0 ? entry.sizes.responseBodySize : 0))
  const sidekick = {
    id: entry.id,
    action: Number(pageref.slice('action-'.length)),
    ...(entry.operation ? { operation: entry.operation } : {}),
    ...(entry.truncated ? { truncated: true } : {}),
    ...(entry.bodySkipped ? { bodySkipped: entry.bodySkipped } : {}),
    ...(entry.postDataTruncated ? { postDataTruncated: true } : {}),
    ...(entry.timingSource === 'route' ? { timing: 'route' } : {})
  }
  return {
    pageref,
    startedDateTime: iso(started),
    time: totalTime(timings),
    request: {
      method: String(entry.method || 'GET'),
      url: String(entry.url || ''),
      httpVersion,
      cookies: [],
      headers: pairs(entry.requestHeaders),
      queryString: queryOf(entry.url),
      ...(typeof entry.postData === 'string'
        ? { postData: { mimeType: headerOf(entry.requestHeaders, 'content-type') || 'application/octet-stream', text: entry.postData } }
        : {}),
      headersSize: -1,
      bodySize: entry.sizes && entry.sizes.requestBodySize >= 0 ? entry.sizes.requestBodySize : -1
    },
    response: {
      status: Number(entry.status) || 0,
      statusText: String(entry.statusText || ''),
      httpVersion,
      cookies: [],
      headers: pairs(entry.responseHeaders),
      content: { size, mimeType, ...(!failed && typeof entry.body === 'string' ? { text: entry.body } : {}) },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1
    },
    cache: {},
    timings,
    _resourceType: entry.resourceType || 'fetch',
    ...(entry.failure ? { _error: String(entry.failure) } : {}),
    _sidekick: sidekick
  }
}

// HAR 1.2 (spec §5.1). Pages, one per action (ruling 9): action-0 first, "page already open", titled with
// `title` when there are no actions at all; then `<n> · <label>`. Every entry's pageref is its action's page,
// so viewers that group by page show calls under the action that caused them.
function toHar(entries, { version = '', title = 'Sidekick session', actions = [], comment = '', startedAt } = {}) {
  const prepared = (entries || [])
    .map((entry, i) => ({ ...entry, id: entry.id || `e${i + 1}`, requestTs: requestTsOf(entry) }))
    .sort((a, b) => a.requestTs - b.requestTs)
  const usable = (actions || []).filter((a) => Number.isFinite(a.startedAt))
  const owner = attribute(prepared, usable)
  const ended = deriveEndedAt(usable, prepared, owner)
  const zero = ended.find((a) => a.n === 0) // a run's start-page step, when it failed
  const others = ended.filter((a) => a.n !== 0)
  const earliest = [...prepared.map((e) => e.requestTs), ...ended.map((a) => a.startedAt)].filter(Number.isFinite)
  const pages = [{
    startedDateTime: iso(earliest.length ? Math.min(...earliest) : (Number.isFinite(startedAt) ? startedAt : Date.now())),
    id: 'action-0',
    title: zero ? `0 · ${zero.label}` : (ended.length ? '0 · page already open' : title),
    pageTimings: {}
  }]
  for (const action of others) {
    pages.push({ startedDateTime: iso(action.startedAt), id: `action-${action.n}`, title: `${action.n} · ${action.label}`, pageTimings: {} })
  }
  // Every HAR this writes (a zip's network.har, Download HAR, `sidekick har`, a recording's) leaves the
  // machine: no credential in any field, whatever the capture rules let through (Backlog S1).
  return scrubStrings({
    log: {
      version: '1.2',
      creator: { name: 'Sidekick', version: String(version) },
      pages,
      entries: prepared.map((entry) => toEntry(entry, `action-${owner.get(entry.id) || 0}`)),
      ...(comment ? { comment: String(comment) } : {}),
      _sidekick: { actions: ended }
    }
  })
}

// ---------------------------------------------------------------------------------------------------------
// A hand-written HAR 1.2 check, for the tests (the plugin has no runtime dependencies, so no JSON schema)
// ---------------------------------------------------------------------------------------------------------

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

function harProblems(har) {
  const problems = []
  const need = (ok, where) => { if (!ok) problems.push(where) }
  const isStr = (v) => typeof v === 'string'
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
  const isTiming = (v) => isNum(v) && v >= -1
  const nameValues = (list, where) => {
    need(Array.isArray(list), `${where}: not an array`)
    if (Array.isArray(list)) list.forEach((p, i) => need(p && isStr(p.name) && isStr(p.value), `${where}[${i}]: needs a string name and value`))
  }
  const log = har && har.log
  if (!log || typeof log !== 'object') return ['log: missing']
  need(isStr(log.version), 'log.version: not a string')
  need(log.creator && isStr(log.creator.name) && isStr(log.creator.version), 'log.creator: needs a name and version')
  const pageIds = new Set()
  if (log.pages !== undefined) {
    need(Array.isArray(log.pages), 'log.pages: not an array')
    for (const [i, page] of (Array.isArray(log.pages) ? log.pages : []).entries()) {
      const where = `log.pages[${i}]`
      need(isStr(page.startedDateTime) && ISO.test(page.startedDateTime), `${where}.startedDateTime: not an ISO date`)
      need(isStr(page.id), `${where}.id: not a string`)
      need(!pageIds.has(page.id), `${where}.id: "${page.id}" is not unique`)
      pageIds.add(page.id)
      need(isStr(page.title), `${where}.title: not a string`)
      need(page.pageTimings && typeof page.pageTimings === 'object', `${where}.pageTimings: missing`)
    }
  }
  need(Array.isArray(log.entries), 'log.entries: not an array')
  for (const [i, entry] of (Array.isArray(log.entries) ? log.entries : []).entries()) {
    const where = `log.entries[${i}]`
    if (entry.pageref !== undefined) need(pageIds.has(entry.pageref), `${where}.pageref: "${entry.pageref}" names no page`)
    need(isStr(entry.startedDateTime) && ISO.test(entry.startedDateTime), `${where}.startedDateTime: not an ISO date`)
    const req = entry.request || {}
    need(isStr(req.method) && isStr(req.url) && isStr(req.httpVersion), `${where}.request: needs method, url and httpVersion`)
    need(Array.isArray(req.cookies), `${where}.request.cookies: not an array`)
    nameValues(req.headers, `${where}.request.headers`)
    nameValues(req.queryString, `${where}.request.queryString`)
    need(isNum(req.headersSize) && isNum(req.bodySize), `${where}.request: headersSize and bodySize must be numbers`)
    if (req.postData !== undefined) need(isStr(req.postData.mimeType) && isStr(req.postData.text), `${where}.request.postData: needs mimeType and text`)
    const res = entry.response || {}
    need(isNum(res.status) && isStr(res.statusText) && isStr(res.httpVersion), `${where}.response: needs status, statusText and httpVersion`)
    need(Array.isArray(res.cookies), `${where}.response.cookies: not an array`)
    nameValues(res.headers, `${where}.response.headers`)
    const content = res.content || {}
    need(isNum(content.size) && isStr(content.mimeType), `${where}.response.content: needs size and mimeType`)
    if (content.text !== undefined) need(isStr(content.text), `${where}.response.content.text: not a string`)
    need(isStr(res.redirectURL), `${where}.response.redirectURL: not a string`)
    need(isNum(res.headersSize) && isNum(res.bodySize), `${where}.response: headersSize and bodySize must be numbers`)
    need(entry.cache && typeof entry.cache === 'object', `${where}.cache: missing`)
    const timings = entry.timings || {}
    for (const k of ['send', 'wait', 'receive']) need(isTiming(timings[k]), `${where}.timings.${k}: required, a number >= -1`)
    for (const k of ['blocked', 'dns', 'connect', 'ssl']) if (timings[k] !== undefined) need(isTiming(timings[k]), `${where}.timings.${k}: a number >= -1`)
    need(isNum(entry.time) && Math.abs(entry.time - totalTime(timings)) < 1e-6, `${where}.time: not the sum of its known timings`)
  }
  return problems
}

// What `sidekick har` and GET /api/har print instead of the HAR (spec §4: the agent never reads one).
// A failure is a request that never got a response, or an error status.
function summarize(har) {
  const entries = (har && har.log && har.log.entries) || []
  const pathOfUrl = (url) => {
    try {
      return new URL(url).pathname
    } catch {
      return String(url).split('?')[0]
    }
  }
  const slowest = entries.slice().sort((a, b) => b.time - a.time).slice(0, 3)
    .map((e) => ({ method: e.request.method, path: pathOfUrl(e.request.url), ms: Math.round(e.time) }))
  return {
    entries: entries.length,
    failures: entries.filter((e) => e.response.status === 0 || e.response.status >= 400).length,
    slowest
  }
}

// `20261019-123005`, local time: the CLI's file names and the panel's download name.
function stamp(ms) {
  const d = new Date(ms)
  const two = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`
}

module.exports = {
  summarize, stamp,
  actionLabel, actionsFromRun, actionsFromSession, attribute, deriveEndedAt,
  harTimings, toHar, harProblems, MAX_LABEL_TEXT
}
