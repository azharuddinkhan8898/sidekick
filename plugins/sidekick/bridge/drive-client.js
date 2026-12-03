// plugins/sidekick/bridge/drive-client.js
// The agent's side of the drive channel, shared by the CLI and the MCP server so the two cannot drift:
// one request function, one rule for timeouts, one rendering of what came back.
'use strict'
const http = require('http')
const snapshot = require('./snapshot')
const { defang } = require('./element-context')
const { PORT, HOST } = require('./constants')

const BASE = `http://${HOST}:${PORT}`
// Just past the bridge's own expiries (120s single, 180s batch), so the bridge's reason is what you see.
const DRIVE_TIMEOUT_MS = 130000
const BATCH_TIMEOUT_MS = 190000

// node:http, deliberately NOT the global fetch. Node's fetch (undici) enforces a 300s
// headersTimeout that cannot be raised through the public API, and AGENT_POLL_TIMEOUT_MS is 600s.
// So a poll that sat idle past five minutes always died with a bare `fetch failed`
// (UND_ERR_HEADERS_TIMEOUT) — the loop stopped and the panel looked ignored while the user typed
// into it. Measured: rejection at 302.1s against a server holding headers open.
// node:http applies no such ceiling; the only deadline is the one we set below.
function request(pathname, { method = 'GET', body, timeoutMs = 10000 } = {}) {
  // Every POST is JSON, body or not: the bridge refuses anything else (D1).
  const payload = body ? JSON.stringify(body) : (method === 'POST' ? '{}' : null)
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST,
      port: PORT,
      path: pathname,
      method,
      headers: payload
        ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
        : {}
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} })
        } catch {
          reject(new Error(`[sidekick] ${pathname} returned a non-JSON body: ${text.slice(0, 120)}`))
        }
      })
    })
    // Inactivity deadline. A parked poll is silent by design, so this is what bounds it.
    if (timeoutMs) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`[sidekick] ${pathname} timed out after ${timeoutMs}ms`))
      })
    }
    // Name the bridge in connection errors — "fetch failed" told nobody anything.
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED'
      ? new Error(`[sidekick] bridge is not reachable on ${BASE} (${e.code}). Start it with \`sidekick serve\`.`)
      : e))
    req.end(payload)
  })
}

async function drive(action, payload = {}, { requestImpl = request } = {}) {
  const timeoutMs = action === 'batch' ? BATCH_TIMEOUT_MS : DRIVE_TIMEOUT_MS
  const { status, body } = await requestImpl('/api/drive', { method: 'POST', body: { action, ...payload }, timeoutMs })
  if (status === 400) return { ok: false, reason: (body && body.reason) || 'bad request', invalid: true }
  return body || {}
}

// Everything that came off the page — url, title, error text, names — goes inside one fence.
function formatState(state) {
  const lines = [`${snapshot.header(state)}${state.navigated ? ' (navigated)' : ''}`]
  if (state.settled === false) lines.push(`settled: no — ${state.unsettled || 'app requests were still running after 3s'}`)
  if (state.errors && state.errors.length) {
    lines.push(`errors: ${state.errors.length} new`)
    for (const e of state.errors) lines.push(`  - ${e}`)
  }
  if (state.reactWarnings) lines.push(`react dev warnings: ${state.reactWarnings} (not shown)`)
  if (state.snapshotError) lines.push(`snapshot failed: ${state.snapshotError}`)
  else if (state.snapshot && state.snapshot.kind === 'full') lines.push(snapshot.body(state.snapshot.snap, { withHeader: false }))
  else if (state.snapshot) lines.push(snapshot.formatChanges(state.snapshot.changes || []))
  return snapshot.fence(lines.join('\n'))
}

const MARK = { ok: '✔', failed: '✖', skipped: '·' }

function failureDetail(v) {
  const lines = []
  if (v && v.blockedBy) lines.push(`  blocked by: ${v.blockedBy}`)
  if (v && v.hint) lines.push(`  hint: ${v.hint}`)
  if (v && Array.isArray(v.refs) && v.refs.length) lines.push(`  candidates: ${v.refs.join(' ')} — act on one by ref, or snapshot again`)
  return lines
}

function formatBatch(value) {
  return (value.steps || []).map((s) => {
    const what = `${MARK[s.status] || '?'} ${s.n} ${s.verb}${s.target ? ` ${s.target}` : ''}`
    if (s.status === 'failed') return [`${what} — ${s.reason}`, ...failureDetail(s)].join('\n')
    // Page values are always JSON: a raw string could carry a newline and a forged line of our output.
    if (s.snapshot) return `${what}\n${snapshot.format(s.snapshot)}`
    if (s.value !== undefined) return `${what} → ${defang(String(JSON.stringify(s.value)))}`
    return what
  }).join('\n')
}

function formatResult(action, result) {
  const r = result || {}
  if (r.denied) return '[sidekick] the user declined. Explain in the panel what you needed and ask them to do it by hand.'
  const v = r.value
  if (action === 'batch' && v && Array.isArray(v.steps)) {
    const head = r.ok ? '[sidekick] do ok' : `[sidekick] do stopped: ${r.reason}`
    return [head, formatBatch(v), v.state ? formatState(v.state) : ''].filter(Boolean).join('\n')
  }
  if (!r.ok) {
    const reason = String(r.reason || 'unknown failure')
    const stale = /unknown action/.test(reason)
      ? ['  hint: the running bridge predates this command — `sidekick stop`, then relaunch with `sidekick launch`']
      : []
    return [`[sidekick] ${action} failed: ${reason}`, ...failureDetail(v), ...stale].join('\n')
  }
  if (action === 'eval') return `[sidekick] eval ok${v === undefined ? '' : `\n${JSON.stringify(v, null, 2)}`}`
  if (action === 'snapshot') return snapshot.format(v.snapshot)
  if (action === 'screenshot') return '[sidekick] screenshot ok'
  const recovered = v && v.resolvedBy === 'fallback' ? ' (ref re-found after a re-render)' : ''
  return [`[sidekick] ${action} ok${recovered}`, v && v.state ? formatState(v.state) : ''].filter(Boolean).join('\n')
}

module.exports = { request, drive, formatResult, formatState, BASE, DRIVE_TIMEOUT_MS, BATCH_TIMEOUT_MS }
