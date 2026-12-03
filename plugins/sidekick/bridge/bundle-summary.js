// plugins/sidekick/bridge/bundle-summary.js
// summary.md (replay spec §9.1): the brief any AI can read with nothing installed. What this export is,
// its problems first, a timeline of actions with their calls and console warnings, then what else the
// zip holds. It's the file most likely to be pasted somewhere, so the bodies it quotes go through
// redact() and the console text through redactText(), on top of the filters applied at capture.
// At most 200 KB: the timeline is cut first, then the problems' bodies, and the cut is said.
'use strict'
const { redactBody, redactText } = require('./redact')
const { groupProblems, groupLabel } = require('./problem-groups')

const MAX_SUMMARY_BYTES = 200 * 1024
const MAX_BODY_CHARS = 4096
const KIND_TITLE = { run: 'Run', recording: 'Recording', session: 'Session' }
const IN_THIS_ZIP = [
  '## In this zip',
  '',
  '- `manifest.json`: what this is, its problems (with ids) and its gaps.',
  '- `network.har`: every call, with headers, timing and bodies; open it in Chrome DevTools → Network → Import.',
  '- `console.json`: every console line and uncaught exception, with stacks.',
  '- `actions.json`: every action, with when it started, acted and ended.',
  '- `context.json`: the page, its route and the app state when the export was taken.',
  '- `replay/`: the screen recording (open the zip in the Sidekick player).',
  '',
  'Open `network.har` for every call; `console.json` for every log line; with Sidekick, `sidekick investigate <this zip>`.',
  ''
].join('\n')

const two = (n) => String(n).padStart(2, '0')
function clock(ms) {
  const d = new Date(ms)
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
}
const localAndIso = (ms) => (Number.isFinite(ms) ? `${new Date(ms).toLocaleString()} (${new Date(ms).toISOString()})` : 'unknown')

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown'
  if (ms < 60000) return `${Math.round(ms / 100) / 10} s`
  const m = Math.floor(ms / 60000)
  return `${m} min ${Math.round((ms % 60000) / 1000)} s`
}

function pathOf(url) {
  try { return new URL(url).pathname } catch { return String(url || '') }
}

// redact() before the trim: a JSON body is parsed whole, so its key rules (password, token…) apply.
function quoteBody(text) {
  if (typeof text !== 'string' || !text) return ''
  const safe = redactBody(text)
  const trimmed = safe.length > MAX_BODY_CHARS ? `${safe.slice(0, MAX_BODY_CHARS)}… (${safe.length - MAX_BODY_CHARS} more characters)` : safe
  const lang = /^\s*[[{]/.test(safe) ? 'json' : 'text'
  return `\`\`\`${lang}\n${trimmed.replace(/```/g, '` ` `')}\n\`\`\``
}

const fence = (text) => `\`\`\`text\n${redactText(String(text || '')).replace(/```/g, '` ` `')}\n\`\`\``

function header(manifest) {
  const m = manifest || {}
  const lines = [`# ${KIND_TITLE[m.kind] || 'Export'}: ${m.title || 'untitled'}`, '']
  lines.push(`- Env: ${m.env || 'unknown'}${m.origin ? ` (${m.origin})` : ''}`)
  lines.push(`- User: ${m.user || 'unknown'}`)
  lines.push(`- Started: ${localAndIso(m.startedAt)}`)
  lines.push(`- Ended: ${localAndIso(m.endedAt)}`)
  lines.push(`- Duration: ${duration(m.durationMs)}`)
  if (m.app) lines.push(`- App: ${m.app.branch} @ ${m.app.commit}${m.app.dirty ? ' (uncommitted changes)' : ''}`)
  lines.push(`- Sidekick ${m.sidekick || ''}`.trimEnd())
  const gaps = m.gaps || []
  if (!gaps.length) lines.push('- Gaps: none')
  else {
    lines.push('- Gaps:')
    for (const g of gaps) lines.push(`  - ${clock(g.from)}–${clock(g.to)}: ${g.reason}`)
  }
  return `${lines.join('\n')}\n`
}

function problemBlocks({ manifest, actions, har, console: consoleEntries, steps }) {
  const byAction = new Map((actions || []).map((a) => [a.n, a]))
  const entries = new Map(((har && har.log && har.log.entries) || []).map((e) => [e._sidekick && e._sidekick.id, e]))
  const lines = new Map((consoleEntries || []).map((e) => [e.id, e]))
  const stepsByN = new Map((steps || []).map((s) => [s.n, s]))
  // Plan 16a: one block per group of repeats, real problems first; React's dev warnings fold into one block.
  const { real, devWarnings } = groupProblems((manifest && manifest.problems) || [])
  const blocks = real.map((group) => {
    const p = group.first
    const action = byAction.get(p.action)
    const head = [`### ${groupLabel(group)} · ${redactText(p.title)}`, `${clock(p.at)} · ${p.action && action ? `after action ${p.action} · ${action.label}` : 'before the first action'}`]
    const bodies = []
    if (p.kind === 'step' || p.kind === 'checkpoint') {
      const step = stepsByN.get(p.ref.id) || {}
      if (step.reason) head.push(`- Expected vs observed: ${redactText(step.reason)}`)
      if (step.observed !== undefined) head.push(`- Observed: ${redactText(String(step.observed))}`)
    } else if (p.kind === 'console' || p.kind === 'exception') {
      const entry = lines.get(p.ref.id) || {}
      head.push(fence([entry.text, entry.stack].filter(Boolean).join('\n')))
    } else if (p.kind === 'call') {
      const entry = entries.get(p.ref.id)
      if (entry) {
        head.push(`- ${entry.request.method} ${redactText(entry.request.url)} → ${entry.response.status || 'failed'} · ${entry.time} ms${entry._error ? ` · ${entry._error}` : ''}`)
        const req = entry.request.postData && entry.request.postData.text
        const res = entry.response.content && entry.response.content.text
        if (req) bodies.push(`Request body:\n\n${quoteBody(req)}`)
        if (res) bodies.push(`Response body:\n\n${quoteBody(res)}`)
      }
    }
    return { head: head.join('\n'), bodies }
  })
  if (devWarnings.length) {
    const count = devWarnings.reduce((n, g) => n + g.count, 0)
    const head = [`### Dev warnings (${count} in ${devWarnings.length} ${devWarnings.length === 1 ? 'kind' : 'kinds'})`, '']
    for (const g of devWarnings) head.push(`- ${groupLabel(g)} · ${redactText(String(g.title).split('\n')[0]).slice(0, 160)}`)
    blocks.push({ head: head.join('\n'), bodies: [] })
  }
  return blocks
}

function timelineLines({ actions, har, console: consoleEntries }) {
  const ordered = (actions || []).slice().sort((a, b) => a.n - b.n)
  const actedOf = (a) => (Number.isFinite(a.actedAt) ? a.actedAt : a.startedAt)
  const entries = (har && har.log && har.log.entries) || []
  const ownerOfTime = (ts) => {
    let n = 0
    for (const a of ordered) if (actedOf(a) <= ts) n = a.n
    return n
  }
  const out = []
  const action0Calls = entries.filter((e) => (e._sidekick ? e._sidekick.action : 0) === 0)
  const action0Console = (consoleEntries || []).filter((c) => ['warning', 'error', 'exception'].includes(c.level) && ownerOfTime(c.at) === 0)
  const nested = (calls, lines) => [
    ...calls.map((e) => `  - ${e.request.method} ${pathOf(e.request.url)} ${e.response.status || 'failed'} ${e.time} ms`),
    ...lines.map((c) => `  - ${c.level}: ${redactText(String(c.text || '').split('\n')[0]).slice(0, 200)}`)
  ]
  if (action0Calls.length || action0Console.length) out.push('- before the first action', ...nested(action0Calls, action0Console))
  for (const a of ordered.filter((x) => x.n !== 0)) {
    const calls = entries.filter((e) => e._sidekick && e._sidekick.action === a.n)
    const lines = (consoleEntries || []).filter((c) => ['warning', 'error', 'exception'].includes(c.level) && ownerOfTime(c.at) === a.n)
    out.push(`- ${clock(actedOf(a))} ${a.n} · ${a.label}`, ...nested(calls, lines))
  }
  return out
}

const bytes = (s) => Buffer.byteLength(s)

function summaryOf({ manifest, actions = [], har = null, console: consoleEntries = [], steps = [] } = {}) {
  const top = header(manifest)
  const problems = problemBlocks({ manifest, actions, har, console: consoleEntries, steps })
  const timeline = timelineLines({ actions, har, console: consoleEntries })
  const render = ({ timelineKeep, bodies, notes }) => {
    const parts = [top, '## Problems', '']
    if (!problems.length) parts.push('None.', '')
    for (const p of problems) {
      parts.push(p.head)
      if (bodies) for (const b of p.bodies) parts.push('', b)
      parts.push('')
    }
    parts.push('## Timeline', '')
    const shown = timeline.slice(0, timelineKeep)
    parts.push(...shown)
    if (!timeline.length) parts.push('No actions.')
    parts.push('')
    if (notes.length) parts.push(...notes.map((n) => `_${n}_`), '')
    parts.push(IN_THIS_ZIP)
    return parts.join('\n')
  }
  let md = render({ timelineKeep: timeline.length, bodies: true, notes: [] })
  if (bytes(md) <= MAX_SUMMARY_BYTES) return md

  // The timeline goes first, from its end; then the problems' bodies. Either cut is said.
  const note = (kept) => `Timeline cut to fit 200 KB: ${timeline.length - kept} of ${timeline.length} lines not shown (they are in actions.json, network.har and console.json).`
  const fixed = bytes(render({ timelineKeep: 0, bodies: true, notes: [note(0)] }))
  if (fixed <= MAX_SUMMARY_BYTES) {
    let room = MAX_SUMMARY_BYTES - fixed
    let keep = 0
    while (keep < timeline.length && room - bytes(`${timeline[keep]}\n`) >= 0) { room -= bytes(`${timeline[keep]}\n`); keep += 1 }
    return render({ timelineKeep: keep, bodies: true, notes: [note(keep)] })
  }
  const bodiesNote = 'Request and response bodies cut to fit 200 KB: read them in network.har.'
  md = render({ timelineKeep: 0, bodies: false, notes: [note(0), bodiesNote] })
  if (bytes(md) <= MAX_SUMMARY_BYTES) {
    let room = MAX_SUMMARY_BYTES - bytes(md)
    let keep = 0
    while (keep < timeline.length && room - bytes(`${timeline[keep]}\n`) >= 0) { room -= bytes(`${timeline[keep]}\n`); keep += 1 }
    return render({ timelineKeep: keep, bodies: false, notes: [note(keep), bodiesNote] })
  }
  // Problems alone are too long (200 problems with long stacks): keep the head and the closing section.
  const tail = `\n_Problems cut to fit 200 KB: the full list is in manifest.json._\n\n${IN_THIS_ZIP}`
  const budget = MAX_SUMMARY_BYTES - bytes(tail)
  let head = md.slice(0, md.indexOf('## Timeline'))
  while (bytes(head) > budget) head = head.slice(0, Math.floor(head.length * 0.9))
  return `${head}${tail}`
}

module.exports = { summaryOf, timelineLines, clock, duration, MAX_SUMMARY_BYTES, MAX_BODY_CHARS }
