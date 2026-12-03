// plugins/sidekick/bridge/run-responses.js
// Full response bodies for a replay run, recorded launcher-side from Playwright's `response` event.
//
// Why here and not in the page: extension/runtime.js keeps a body only for a failed request, in a 50-entry
// ring, and only a failed run collects it. That left the question a run most often raises unanswerable:
// a run stalls because the todo list never rendered, and whether /api/todos (a 200) came back
// with any `items` is exactly what nothing had kept. Listening in the launcher costs the page
// nothing, has no ring, and covers passing runs as well.
//
// Stored raw, like an evidence bundle: artifact.json is 0600, pruned to the last 20 runs, and the run zip
// ships it whole on purpose, so a person it is shared with sees the real data. The agent never reads it
// raw: GET /api/run passes evidence through redact(), whose `body` rule parses each body and drops or
// masks field by field (bridge/redact.js), and the CLI defaults to shapes (shapeOfBody below).
//
// One exception, the user's call: a login or token response is never stored, not even on disk, so a run
// artifact (or a zip of one) can never be enough to sign in as the account. Matched by URL, and again by
// the body itself, since a token can come back from an endpoint whose name says nothing about auth.
'use strict'
const callMatch = require('./call-match')
const harRedact = require('./har-redact')
const routeTiming = require('./route-timing')

const RESOURCE_TYPES = ['fetch', 'xhr']
const MAX_BODY_BYTES = 256 * 1024
const MAX_TOTAL_BYTES = 8 * 1024 * 1024
const DRAIN_TIMEOUT_MS = 2000

const AUTH_PATH = /\/(login|logout|signin|sign-in|oauth2?|openid|sso|authorize|token|tokens|session|auth)(\/|$|\?|\.)/i
const TOKEN_FIELD = /"(access_?token|id_?token|refresh_?token|jwt|accessToken|idToken|refreshToken|tokenId|authToken)"\s*:/i
const SKIPPED_AUTH = 'login/token response, never stored'

function isAuthUrl(url) {
  try {
    return AUTH_PATH.test(new URL(String(url)).pathname)
  } catch {
    return false
  }
}

function carriesToken(text) {
  return TOKEN_FIELD.test(String(text || ''))
}

// Shape, never content: the default view the CLI prints, so a run's 40 responses fit on a screen and
// still answer "did /api/todos return any items". Booleans and numbers survive, as in --contexts and
// --responses for chat messages, because `loading: false` or `remaining: 3` is often the answer.
// Three levels deep, because a GraphQL response wraps everything in `data`, and one level only ever says
// `{ data: <obj:1 keys> }`.
const SHAPE_DEPTH = 3
const SHAPE_KEYS = 20

function shapeOf(value, depth = 0) {
  if (value === null) return null
  if (Array.isArray(value)) {
    if (!value.length || depth >= SHAPE_DEPTH) return `<arr:${value.length}>`
    return { [`<arr:${value.length}>`]: shapeOf(value[0], depth + 1) }
  }
  const type = typeof value
  if (type === 'string') return `<str:${value.length}>`
  if (type === 'number' || type === 'boolean') return value
  if (type !== 'object') return `<${type}>`
  const keys = Object.keys(value)
  if (depth >= SHAPE_DEPTH) return `<obj:${keys.length} keys>`
  const out = {}
  for (const key of keys.slice(0, SHAPE_KEYS)) out[key] = shapeOf(value[key], depth + 1)
  if (keys.length > SHAPE_KEYS) out['…'] = `${keys.length - SHAPE_KEYS} more keys`
  return out
}

function shapeOfBody(text) {
  if (text === undefined || text === null) return undefined
  try {
    return shapeOf(JSON.parse(String(text)))
  } catch {
    return `<non-json:${String(text).length}>`
  }
}

// Two modes. A run's recorder (the default) keeps every entry and stops storing bodies once its budget
// is used, so a run's evidence is complete in what it lists. The session log (`rolling`, spec §6) runs
// for the whole launcher session and feeds the panel's API picker, so it keeps the newest calls instead:
// past maxEntries or maxTotal it drops the oldest. Neither ever writes to disk; a run's entries reach
// disk only through its artifact.
//
// Both modes also know, per entry, when its request started (`requestTs`, from the `request` event),
// its GraphQL operation and its params (call-match.js). Those live beside the entry, not on it, so a
// run artifact's `responses` keep exactly the shape they had; list() and latest() are where they show.
const MAX_SESSION_ENTRIES = 200
// The second list (Plan 13, HAR spec §3.1): everything else a HAR shows — documents, assets, and failed
// requests of any type — on the session's app and asset origins, without bodies. Its own cap, so a page
// load's hundred assets can never evict a call. A run keeps its first 1000 and counts the rest; the
// session log keeps its newest (control-client.js sets 3000).
const HEADER_READ_TIMEOUT_MS = 2000
const NETWORK_TYPES = ['document', 'fetch', 'xhr', 'script', 'stylesheet', 'image', 'font', 'other']
const MAX_NETWORK_ENTRIES = 1000
const NO_BREAKDOWN = {
  domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1
}
const LATEST_POLL_MS = 250
const LATEST_TIMEOUT_MS = 90000

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createResponseRecorder({
  isAppOrigin = () => false, types = RESOURCE_TYPES,
  maxBody = MAX_BODY_BYTES, maxTotal = MAX_TOTAL_BYTES, now = Date.now,
  rolling = false, maxEntries = MAX_SESSION_ENTRIES,
  maxNetwork = MAX_NETWORK_ENTRIES, isAssetOrigin = () => false, routeTimingOf = routeTiming.of,
  headerTimeoutMs = HEADER_READ_TIMEOUT_MS
} = {}) {
  const entries = []
  const meta = new Map() // entry → { id, seq, requestTs, method, path, operation, params, bytes, done }
  const pending = new Set()
  const requestStarted = new WeakMap()
  const entryOf = new WeakMap() // request → its entry, for requestfinished's sizes
  const networkEntries = []
  let networkSeq = 0
  let networkDropped = 0
  let total = 0
  let seq = 0

  // A HAR read that never settles (Playwright's extra-info headers can wait until the page closes) must
  // cost only that field, never the call's body or a run's drain: each one gives up after headerTimeoutMs.
  const within = (fn) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), headerTimeoutMs)
    attemptAsync(fn, null).then((value) => { clearTimeout(timer); resolve(value) })
  })

  const track = (job) => {
    pending.add(job)
    job.finally(() => pending.delete(job))
  }

  // Chromium's breakdown when it has one; else the auth route's own interval, marked (HAR spec §3.3: a
  // fulfilled request has responseStart but no requestStart, the Plan 13 probe); else what Chromium gave.
  function applyTiming(entry, request, timing) {
    delete entry.timingSource
    if (timing && timing.requestStart >= 0 && timing.responseStart > 0) {
      entry.timing = { ...timing }
      entry.timingSource = 'chromium'
      return
    }
    const routed = attempt(() => routeTimingOf(request), null)
    if (routed) {
      const span = routed.end - routed.start
      entry.timing = { startTime: routed.start, ...NO_BREAKDOWN, requestStart: 0, responseStart: span, responseEnd: span }
      entry.timingSource = 'route'
      return
    }
    if (timing) entry.timing = { ...timing }
  }

  const requestTsOf = (request, timing) => {
    if (timing && Number(timing.startTime) > 0) return Number(timing.startTime)
    return requestStarted.has(request) ? requestStarted.get(request) : now()
  }

  // A request no `calls` entry took: a document, an asset, or a request that failed before any response.
  function recordNetwork(request, { failed }) {
    const url = attempt(() => request.url(), '')
    if (!url || !(isAppOrigin(url) || isAssetOrigin(url))) return
    const resourceType = attempt(() => request.resourceType(), 'other')
    if (!NETWORK_TYPES.includes(resourceType)) return
    if (!rolling && networkEntries.length >= maxNetwork) {
      networkDropped += 1
      return
    }
    const timing = attempt(() => request.timing(), null)
    networkSeq += 1
    const entry = {
      id: `n${networkSeq}`,
      method: attempt(() => request.method(), 'GET'),
      url: harRedact.dropQuery(url),
      status: 0,
      ts: now(),
      contentType: '',
      resourceType,
      requestTs: requestTsOf(request, timing)
    }
    networkEntries.push(entry)
    if (rolling) while (networkEntries.length > maxNetwork) networkEntries.shift()
    if (failed) entry.failure = attempt(() => (request.failure() || {}).errorText, '') || 'failed'
    track((async () => {
      const response = failed ? null : await within(() => request.response())
      if (response) {
        entry.status = attempt(() => response.status(), 0)
        entry.statusText = attempt(() => response.statusText(), '')
        entry.httpVersion = (await within(() => response.httpVersion())) || 'HTTP/1.1'
        entry.contentType = (attempt(() => response.headers()['content-type'], '') || '').split(';')[0]
        entry.responseHeaders = harRedact.dropHeaders((await within(() => response.allHeaders())) || {}, { response: true })
      }
      entry.requestHeaders = harRedact.dropHeaders((await within(() => request.allHeaders())) || {})
      applyTiming(entry, request, timing)
      if (!failed) {
        const sizes = await within(() => request.sizes())
        if (sizes) entry.sizes = sizes
      }
    })().catch(() => {}))
  }

  const drop = (entry) => {
    const index = entries.indexOf(entry)
    if (index >= 0) entries.splice(index, 1)
    const m = meta.get(entry)
    if (m) total -= m.bytes
    meta.delete(entry)
  }

  async function record(response) {
    const request = response.request()
    if (!types.includes(request.resourceType())) return
    const url = response.url()
    if (!isAppOrigin(url)) return
    const timing = typeof request.timing === 'function' ? request.timing() : null
    const entry = {
      method: request.method(),
      url: harRedact.dropQuery(url),
      status: response.status(),
      ts: now(),
      ...(timing && timing.responseEnd > 0 ? { ms: Math.round(timing.responseEnd) } : {}),
      contentType: (response.headers()['content-type'] || '').split(';')[0],
      resourceType: request.resourceType()
    }
    applyTiming(entry, request, timing)
    entryOf.set(request, entry)
    let described
    try {
      described = callMatch.describeRequest({
        method: entry.method, url, postData: typeof request.postData === 'function' ? request.postData() : null
      })
    } catch {
      described = callMatch.describeRequest({ method: entry.method, url })
    }
    seq += 1
    // When the browser started the request (Playwright's timing, wall-clock ms), not when its `request`
    // event reached this process: on a real page the start page's own fetch is often heard after the
    // next step has begun, and would then pass for a fresh response (spec §4.3). The event time, then
    // the response time, are fallbacks for a request with no timing.
    const startTime = timing && Number(timing.startTime) > 0 ? Number(timing.startTime) : null
    const m = {
      id: `c${seq}`, seq,
      requestTs: startTime !== null ? startTime : (requestStarted.has(request) ? requestStarted.get(request) : entry.ts),
      ...described, bytes: 0, done: false
    }
    entries.push(entry)
    meta.set(entry, m)
    if (rolling) while (entries.length > maxEntries) drop(entries[0])
    // A login or token call keeps no request params either: a GraphQL login's variables are the
    // password, an OAuth redirect's query the code.
    const forget = () => {
      entry.bodySkipped = SKIPPED_AUTH
      m.params = []
      // Nor its request body: a call that hands back a token was sent a credential (an OTP, a passcode),
      // whatever its fields are called.
      m.forgotten = true
      delete entry.postData
      delete entry.postDataTruncated
    }
    // The HAR fields come beside the body read, never before it: a header read that hangs must not hold
    // up body(), latest() or a run's variables.
    track(addHarFields(entry, request, response, url, m).catch(() => {}))
    try {
      if (isAuthUrl(url)) return forget()
      let text
      try {
        text = await response.text()
      } catch {
        // A redirect, a 204, or a body Chromium already evicted: there is nothing to keep.
        entry.bodySkipped = 'no body available'
        return
      }
      if (carriesToken(text)) return forget()
      if (!meta.has(entry)) return // dropped from the session log while its body was being read
      if (rolling) {
        const want = Math.min(Buffer.byteLength(text), maxBody)
        for (const old of entries.slice()) {
          if (total + want <= maxTotal || old === entry) break
          drop(old)
        }
      }
      if (total >= maxTotal) {
        entry.bodySkipped = `run body budget (${Math.round(maxTotal / 1024 / 1024)}MB) used up`
        return
      }
      const room = Math.min(maxBody, maxTotal - total)
      entry.size = Buffer.byteLength(text)
      if (entry.size > room) {
        entry.body = Buffer.from(text).subarray(0, room).toString()
        entry.truncated = true
      } else {
        entry.body = text
      }
      m.bytes = Math.min(entry.size, room)
      total += m.bytes
    } finally {
      m.done = true
    }
  }

  // What a HAR needs beyond today's fields (HAR spec §3.2), credentials and payment fields already gone
  // (har-redact.js). Each read on its own: a navigation can detach the request or response mid-way.
  async function addHarFields(entry, request, response, url, m) {
    entry.statusText = attempt(() => response.statusText(), '')
    const rawPost = attempt(() => request.postData(), null)
    const sentType = attempt(() => request.headers()['content-type'], '') || ''
    entry.httpVersion = (await within(() => response.httpVersion())) || 'HTTP/1.1'
    const requestHeaders = (await within(() => request.allHeaders())) || {}
    entry.requestHeaders = harRedact.dropHeaders(requestHeaders)
    entry.responseHeaders = harRedact.dropHeaders((await within(() => response.allHeaders())) || {}, { response: true })
    const postData = harRedact.redactPostData(rawPost, { contentType: requestHeaders['content-type'] || sentType, url })
    if (postData !== undefined && !m.forgotten) {
      if (Buffer.byteLength(postData) > maxBody) {
        entry.postData = Buffer.from(postData).subarray(0, maxBody).toString()
        entry.postDataTruncated = true
      } else {
        entry.postData = postData
      }
    }
  }

  // Sizes are known only once the request finished, and the timing's responseEnd only then is final.
  function noteFinished(request) {
    const entry = entryOf.get(request)
    if (!entry) return recordNetwork(request, { failed: false })
    track((async () => {
      const sizes = await within(() => request.sizes())
      if (sizes) entry.sizes = sizes
      const timing = attempt(() => request.timing(), null)
      if (timing) applyTiming(entry, request, timing)
    })().catch(() => {}))
  }

  // A call that got its response and then failed (a body cut off by a navigation) stays a call and says
  // so; anything else that failed is a network entry with status 0.
  function noteFailed(request) {
    const entry = entryOf.get(request)
    if (!entry) return recordNetwork(request, { failed: true })
    entry.failure = attempt(() => (request.failure() || {}).errorText, '') || 'failed'
  }

  const withMeta = (entry) => {
    const m = meta.get(entry)
    return {
      ...entry, id: m.id, seq: m.seq, requestTs: m.requestTs, path: m.path, operation: m.operation, params: m.params
    }
  }

  const findById = (id) => entries.find((entry) => meta.get(entry).id === id)

  return {
    attach(page) {
      if (!page || typeof page.on !== 'function') return
      page.on('request', (request) => {
        try {
          requestStarted.set(request, now())
        } catch {
          // Only a timestamp; an entry without one falls back to its response time.
        }
      })
      // Bookkeeping only: a throw here must never reach Playwright's emitter.
      page.on('requestfinished', (request) => { try { noteFinished(request) } catch { /* see above */ } })
      page.on('requestfailed', (request) => { try { noteFailed(request) } catch { /* see above */ } })
      page.on('response', (response) => {
        // Bookkeeping must never take the run down: a response can throw on any accessor mid-navigation.
        const job = record(response).catch(() => {})
        pending.add(job)
        job.finally(() => pending.delete(job))
      })
    },
    // Bodies arrive after the response event, so wait briefly for the ones still being read.
    async drain({ timeoutMs = DRAIN_TIMEOUT_MS, sleep = defaultSleep } = {}) {
      if (pending.size) await Promise.race([Promise.all([...pending]), sleep(timeoutMs)])
      return entries.slice()
    },
    // The bodiless list, oldest first (a copy), and how many a run's recorder turned away past its cap.
    network() {
      return networkEntries.slice()
    },
    networkDropped() {
      return networkDropped
    },
    // Both lists as a HAR sees them: calls with bodies and their ids, the network list, by request start.
    harEntries({ sinceTs = 0 } = {}) {
      const calls = entries.map((entry) => {
        const m = meta.get(entry)
        return { ...entry, id: m.id, requestTs: m.requestTs, operation: m.operation }
      })
      return [...calls, ...networkEntries.map((entry) => ({ ...entry }))]
        .filter((entry) => entry.requestTs >= sinceTs)
        .sort((a, b) => a.requestTs - b.requestTs)
    },
    // The panel's call list: newest first, never a body.
    list() {
      return entries.slice().reverse().map((entry) => {
        const m = meta.get(entry)
        return {
          id: m.id, method: m.method, path: m.path, operation: m.operation, params: m.params,
          status: entry.status, ts: entry.ts, requestTs: m.requestTs,
          ...(entry.size !== undefined ? { size: entry.size } : {}),
          ...(entry.truncated ? { truncated: true } : {}),
          ...(entry.bodySkipped ? { bodySkipped: entry.bodySkipped } : {})
        }
      })
    },
    body(id) {
      const entry = findById(String(id))
      if (!entry) {
        const n = /^c(\d+)$/.exec(String(id))
        return n && Number(n[1]) <= seq
          ? { ok: false, reason: `no longer kept — the session log keeps the latest ${maxEntries} calls` }
          : { ok: false, reason: `no such call "${id}"` }
      }
      if (entry.bodySkipped) return { ok: false, reason: entry.bodySkipped }
      if (!meta.get(entry).done) return { ok: false, reason: 'its body is still being read' }
      return { ok: true, text: entry.body, truncated: Boolean(entry.truncated) }
    },
    // The newest response matching `match` whose request started at or after `sinceTs` (spec §4.3),
    // once its body has been read. Waits for one up to `timeoutMs`.
    async latest(match, { sinceTs = 0, timeoutMs = LATEST_TIMEOUT_MS, sleep = defaultSleep, now: clock = now } = {}) {
      const deadline = clock() + timeoutMs
      for (;;) {
        const matching = entries.filter((entry) => callMatch.matches(match, meta.get(entry)))
        const fresh = matching.filter((entry) => meta.get(entry).requestTs >= sinceTs)
        const done = fresh.filter((entry) => meta.get(entry).done)
        const out = clock() >= deadline
        if (done.length && (done.length === fresh.length || out)) return { ok: true, entry: withMeta(done[done.length - 1]) }
        if (out) {
          const stale = matching.length > fresh.length ? ' (only from before this step)' : ''
          return { ok: false, reason: `no ${callMatch.label(match)} response within ${Math.round(timeoutMs / 1000)}s${stale}` }
        }
        if (fresh.length > done.length && pending.size) {
          await Promise.race([Promise.all([...pending]), sleep(LATEST_POLL_MS)])
        } else {
          await sleep(LATEST_POLL_MS)
        }
      }
    }
  }
}

function attempt(fn, fallback) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

async function attemptAsync(fn, fallback) {
  try {
    return await fn()
  } catch {
    return fallback
  }
}

module.exports = {
  createResponseRecorder, shapeOf, shapeOfBody, isAuthUrl, carriesToken,
  MAX_BODY_BYTES, MAX_TOTAL_BYTES, SKIPPED_AUTH, RESOURCE_TYPES, MAX_SESSION_ENTRIES, LATEST_TIMEOUT_MS,
  NETWORK_TYPES, MAX_NETWORK_ENTRIES
}
