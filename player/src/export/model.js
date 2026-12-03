// What the player's panes show, derived from a LoadedExport (Plan 15 Task 5): the time range, the
// timeline's marks, the right-hand list, and the Network and Console rows.
const finite = (...values) => values.filter(Number.isFinite)
const actedOf = (a) => (Number.isFinite(a.actedAt) ? a.actedAt : (Number.isFinite(a.startedAt) ? a.startedAt : null))

// Ruling 11: the range covers the manifest's window and the replay's events; playback opens at the first
// event, so an export whose recording covers only its end doesn't open on a blank stretch.
// Spec §9 (Plan 20 ruling 19): a run's or a recording's replay begins at the last full copy before it
// started, up to minutes early. Its range starts at startedAt, and rrweb builds the page there without the
// lead-in ever being shown. A session's window is its last N minutes, so it keeps ruling 11.
const startsAtStartedAt = (m) => (m.kind === 'run' || m.kind === 'recording') && Number.isFinite(m.startedAt)

export function rangeOf(exp) {
  const m = exp.manifest
  const first = exp.replay ? exp.replay.firstTs : null
  const last = exp.replay ? exp.replay.lastTs : null
  const starts = finite(m.startedAt, first)
  const ends = finite(m.endedAt, last)
  const startTs = startsAtStartedAt(m) ? m.startedAt : (starts.length ? Math.min(...starts) : 0)
  const endTs = Math.max(startTs, ends.length ? Math.max(...ends) : startTs)
  return { startTs, endTs, initialTs: Number.isFinite(first) ? Math.max(startTs, first) : startTs }
}

// Network and Console rows from the range's start on (spec §9: nothing of a run's lead-in).
export const clipRows = (rows, startTs) => rows.filter((r) => !(r.ts < startTs))

export function marksOf(exp, range) {
  const actions = exp.actions
    .map((a) => ({ n: a.n, ts: actedOf(a), label: a.label || a.verb || '' }))
    .filter((a) => Number.isFinite(a.ts) && a.ts >= range.startTs)
  const problems = exp.manifest.problems
    .map((p) => ({ id: p.id, ts: p.at, title: p.title, kind: p.kind }))
    .filter((p) => !(p.ts < range.startTs))
  const gaps = exp.manifest.gaps
    .map((g) => ({ from: Math.max(g.from, range.startTs), to: Math.min(g.to, range.endTs), reason: g.reason }))
    .filter((g) => g.to > g.from)
  return { actions, problems, gaps }
}

const STATUS = { ok: 'pass', failed: 'fail', na: 'na', skipped: 'skipped' }
const statusOf = (s) => (s == null ? null : STATUS[s] || String(s))

// Ruling 15.
export function sideListOf(exp) {
  const kind = exp.manifest.kind
  if (kind === 'run' && exp.steps) {
    return {
      title: 'Steps & checkpoints',
      items: exp.steps.map((s) => ({ key: `step:${s.n}`, n: s.n, label: s.label || s.verb || '', status: statusOf(s.status), reason: s.reason || '', ts: actedOf(s) }))
    }
  }
  const title = kind === 'run' ? 'Steps & checkpoints' : kind === 'recording' ? 'Steps' : 'What you did'
  return {
    title,
    items: exp.actions.map((a) => ({
      key: `step:${a.n}`, n: a.n, label: a.label || a.verb || '', status: kind === 'run' ? statusOf(a.status) : null, reason: '', ts: actedOf(a)
    }))
  }
}

function nameOf(url) {
  try {
    const u = new URL(url)
    const last = u.pathname.split('/').filter(Boolean).pop()
    return last ? `${last}${u.search}` : u.host
  } catch {
    return String(url || '')
  }
}

const byTs = (a, b) => a.ts - b.ts

export function callRowsOf(har) {
  const entries = (har && har.log && har.log.entries) || []
  return entries.map((e, i) => {
    const sk = e._sidekick || {}
    const content = (e.response && e.response.content) || {}
    const status = e.response ? e.response.status : 0
    return {
      id: sk.id || `e${i + 1}`,
      ts: Date.parse(e.startedDateTime),
      name: nameOf(e.request && e.request.url),
      url: (e.request && e.request.url) || '',
      method: (e.request && e.request.method) || '',
      status,
      statusLabel: status === 0 ? '(failed)' : String(status),
      type: e._resourceType || '',
      size: content.size > 0 ? content.size : (typeof content.text === 'string' ? content.text.length : 0),
      timeMs: Number(e.time) || 0,
      error: e._error || '',
      isError: status === 0 || status >= 400,
      truncated: Boolean(sk.truncated),
      bodySkipped: sk.bodySkipped || null,
      timingSource: sk.timing || null,
      entry: e
    }
  }).sort(byTs)
}

const GROUP = { error: 'error', exception: 'error', assert: 'error', warning: 'warning', debug: 'debug' }

export function consoleRowsOf(entries) {
  return (entries || []).map((e) => ({
    id: e.id, ts: e.at, level: e.level, group: GROUP[e.level] || 'info', text: e.text || '',
    stack: e.stack || '', location: e.location || null, args: e.args
  })).sort(byTs)
}

const REF_KIND = { 'console.json': 'console', 'network.har': 'call', 'actions.json': 'step' }

export function problemIndex(manifest) {
  const index = new Map()
  for (const p of manifest.problems || []) {
    const kind = p.ref && REF_KIND[p.ref.file]
    if (kind) index.set(`${kind}:${p.ref.id}`, p.id)
  }
  return index
}

// Rows sorted by ts: the last one at or before `ts`, or -1.
export function currentIndex(rows, ts) {
  let lo = 0
  let hi = rows.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (rows[mid].ts <= ts) { found = mid; lo = mid + 1 } else hi = mid - 1
  }
  return found
}
