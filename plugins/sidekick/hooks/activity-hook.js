#!/usr/bin/env node
// plugins/sidekick/hooks/activity-hook.js
// A Claude Code PostToolUse hook. Fires once per tool call and reports "what the agent is doing now"
// to the dev-chat bridge, so the panel can show a live activity feed at zero cost to the agent loop.
//
// This runs on EVERY tool call in the session, which dictates everything about how it is written:
//
//   * It must never fail. A non-zero exit or a thrown error here would surface on unrelated tool
//     calls. Every failure path is a silent exit 0 — including no bridge, bad JSON, and timeouts.
//   * It must never hang. HARD_TIMEOUT_MS is the ceiling on how long any tool call can be delayed
//     by this hook; the request is abandoned rather than awaited.
//   * It must be cheap to load. node:http only, no requires from the rest of the skill, so process
//     startup stays near the floor. That is also why nothing here redacts: `bridge/redact.js` does
//     it on arrival, before anything is stored or served, so this stays a dumb, fast forwarder.
//
// It sends four fields: `tool`, a short `target` for the one-line row, and — since the feed was
// otherwise uninformative — a bounded `detail` (what was actually run) and `result` (what came back)
// for the expanded row. That is a deliberate widening of an earlier rule that sent no payload at all.
// The bounds below are the safeguard, together with bridge-side redaction: nothing here is unbounded,
// so a Write of a 4000-line file still costs the feed a few hundred bytes.
//
// The bridge drops what it receives unless a dev-chat turn is actually in flight, or when the `cwd` it
// carries is outside the session's project (spec §4.5), so wiring this globally does not mean the
// panel narrates work nobody asked about.
'use strict'
const http = require('http')

// Both spellings, inline: a relative require here would load plugin code on every tool call (see
// activity-hook.test.js). bridge/env.js is the same rule for everything that isn't a hook.
const PORT = Number(process.env.SIDEKICK_PORT || process.env.DEV_CHAT_PORT || 4599)
const HARD_TIMEOUT_MS = 200
const STDIN_LIMIT = 1024 * 1024
const DETAIL_LIMIT = 600 // what was run — a long shell pipeline still fits
const RESULT_LIMIT = 400 // what came back — enough to see an error, not enough to be a file dump

const clamp = (s, n) => {
  // Trim only. Newlines survive on purpose: a multi-line command or a stack trace is far
  // easier to read with its breaks intact, and the panel renders these in a <pre>.
  const t = String(s == null ? '' : s).trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

// Bash calls are often prefixed with `cd '<absolute repo path>' && …`, and a repo path is easily
// over 60 characters — so a 60-char head of the command would be just the `cd`,
// and every such Bash row in the panel rendered identically with zero information. Strip it for display;
// the directory is never the interesting part of a command the agent chose to run.
function stripLeadingCd(command) {
  return String(command).replace(/^\s*cd\s+(?:'[^']*'|"[^"]*"|[^\s;&|]+)\s*(?:&&|;)\s*/, '')
}

// Tool responses have no single shape: a string, `{stdout, stderr}`, `{content}`, a file object, an
// array of matches. Reach for the human-readable part and fall back to a compact JSON tail.
function summariseResult(response) {
  if (response == null) return ''
  if (typeof response === 'string') return response.trim()
  if (typeof response !== 'object') return String(response)

  const r = response
  if (typeof r.stdout === 'string' || typeof r.stderr === 'string') {
    const out = [r.stdout, r.stderr].filter((s) => typeof s === 'string' && s.trim()).join('\n').trim()
    if (r.interrupted) return `[interrupted] ${out}`.trim()
    // A command that printed nothing succeeded silently; saying so beats an empty row.
    return out || '(no output)'
  }
  if (typeof r.content === 'string') return r.content.trim()
  if (Array.isArray(r)) return `${r.length} result(s)`
  // Structured results (Edit/Write) — the useful part is usually a path plus a count, not the body.
  try {
    const compact = {}
    for (const [k, v] of Object.entries(r)) {
      if (v == null || typeof v === 'object') continue
      compact[k] = typeof v === 'string' ? clamp(v, 80) : v
    }
    const keys = Object.keys(compact)
    return keys.length ? keys.map((k) => `${k}: ${compact[k]}`).join(' · ') : ''
  } catch {
    return ''
  }
}

// The Sidekick MCP server's tools. Their generic shape (`url`, `query`, `description`) would otherwise
// route them into branches written for WebFetch and friends — sidekick_navigate would report only the
// host, which is the one part of an app URL that never changes.
//
// The in-repo copy registered mcp__dev-chat__devchat_<verb>; the plugin registers
// mcp__plugin_sidekick_sidekick__sidekick_<verb>. Both are ours, and both summarise by verb.
const SIDEKICK_TOOL_RE = /^mcp__(?:plugin_sidekick_sidekick|dev-chat)__(?:sidekick|devchat)_(\w+)$/
const isSidekickTool = (name) => SIDEKICK_TOOL_RE.test(String(name))
const shortTool = (name) => {
  const m = SIDEKICK_TOOL_RE.exec(String(name))
  return m ? `sidekick_${m[1]}` : String(name)
}

function describeSidekick(toolName, i) {
  const why = i.why ? ` · ${String(i.why).slice(0, 40)}` : ''
  const short = shortTool(toolName)
  if (short === 'sidekick_eval') return clamp(String(i.expression || ''), 60)
  if (short === 'sidekick_do') return `${Array.isArray(i.steps) ? i.steps.length : 0} steps${why}`
  if (short === 'sidekick_navigate') return `${i.url || ''}${why}`
  if (short === 'sidekick_press') return `${i.key || ''}${i.target ? ` in ${i.target}` : ''}${why}`
  if (short === 'sidekick_snapshot') return i.within ? `within ${i.within}` : 'page'
  return `${i.target || ''}${why}`.trim()
}

// The fuller "what was actually run", for the expanded row. Bounded, and never the whole payload:
// Write's `content` and Edit's replacement text are the two fields most likely to be enormous and
// least likely to be worth reading in a 420px panel, so they are reported as a shape, not a value.
function detailOf(toolName, input) {
  const i = input && typeof input === 'object' ? input : {}
  if (isSidekickTool(toolName)) return clamp(JSON.stringify(i), DETAIL_LIMIT)
  const lines = (s) => String(s).split('\n').length

  if (toolName === 'Bash' && i.command) return clamp(stripLeadingCd(i.command), DETAIL_LIMIT)
  if (toolName === 'Write' && i.file_path) return `${i.file_path} (${lines(i.content || '')} lines)`
  if (toolName === 'Edit' && i.file_path) {
    const removed = i.old_string ? lines(i.old_string) : 0
    const added = i.new_string ? lines(i.new_string) : 0
    return `${i.file_path}  −${removed} +${added}${i.replace_all ? ' (all)' : ''}`
  }
  if (i.file_path) {
    const range = i.offset || i.limit ? ` @${i.offset || 0}${i.limit ? `+${i.limit}` : ''}` : ''
    return `${i.file_path}${range}`
  }
  if (i.pattern) return clamp(`${i.pattern}${i.path ? `  in ${i.path}` : ''}${i.glob ? `  ${i.glob}` : ''}`, DETAIL_LIMIT)
  if (i.url) return clamp(i.url, DETAIL_LIMIT)
  if (i.query) return clamp(i.query, DETAIL_LIMIT)
  if (i.prompt) return clamp(i.prompt, DETAIL_LIMIT)
  return ''
}

const done = () => process.exit(0) // the only way this process ever ends

// Turn a tool's input into something a human can read in a narrow panel. Basenames rather than full
// paths: the panel is ~420px wide and the leaf is the informative part.
function describe(toolName, input) {
  const i = input && typeof input === 'object' ? input : {}
  if (isSidekickTool(toolName)) return describeSidekick(toolName, i)
  const base = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p) // either slash: Windows paths too

  if (i.file_path) return base(i.file_path)
  if (i.notebook_path) return base(i.notebook_path)

  if (toolName === 'Bash' && i.command) {
    // First meaningful token or two — enough to tell `npm test` from `git status`. The `cd` strip is
    // what makes that true: without it a row could read only `cd '/Users/…/my-app'`,
    // because a repo path alone can be longer than this budget.
    const cmd = stripLeadingCd(String(i.command).replace(/\s+/g, ' ').trim())
    return cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd
  }
  if (i.pattern) {
    const where = i.path ? ` in ${base(i.path)}` : ''
    return `"${String(i.pattern).slice(0, 40)}"${where}`
  }
  if (i.url) {
    try {
      return new URL(String(i.url)).host
    } catch {
      return ''
    }
  }
  if (i.query) return String(i.query).slice(0, 50)
  if (i.description) return String(i.description).slice(0, 50)
  return ''
}

function post(payload) {
  const body = JSON.stringify(payload)
  const req = http.request({
    host: '127.0.0.1',
    port: PORT,
    path: '/api/activity',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
  })
  // Every one of these is a normal outcome, not an error worth reporting: the bridge is simply not
  // running most of the time.
  req.on('error', done)
  req.on('response', (res) => { res.resume(); res.on('end', done) })
  req.setTimeout(HARD_TIMEOUT_MS, () => { req.destroy(); done() })
  req.end(body)
}

let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  raw += chunk
  if (raw.length > STDIN_LIMIT) { raw = raw.slice(0, STDIN_LIMIT); process.stdin.destroy() }
})
process.stdin.on('error', done)
process.stdin.on('end', () => {
  let tool = ''
  let target = ''
  let detail = ''
  let result = ''
  let cwd = ''
  try {
    const payload = JSON.parse(raw)
    tool = String(payload.tool_name || '')
    target = describe(tool, payload.tool_input)
    detail = detailOf(tool, payload.tool_input)
    result = clamp(summariseResult(payload.tool_response), RESULT_LIMIT)
    cwd = String(payload.cwd || '')
  } catch {
    return done() // malformed hook payload is not this script's problem to report
  }
  if (!tool) return done()
  // The one-line row has always worked; `detail` and `result` only populate the expanded view, so a
  // tool whose shape this script does not recognise degrades to exactly the old behaviour.
  post({ tool: shortTool(tool), target, detail, result, cwd })
})

// A belt-and-braces ceiling: if stdin never closes for some reason, do not hold the tool call open.
setTimeout(done, HARD_TIMEOUT_MS * 3).unref()

module.exports = { describe, detailOf, shortTool, isSidekickTool, summariseResult, stripLeadingCd, clamp, DETAIL_LIMIT, RESULT_LIMIT }
