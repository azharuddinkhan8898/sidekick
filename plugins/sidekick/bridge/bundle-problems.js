// plugins/sidekick/bridge/bundle-problems.js
// One problem list for an export (replay spec §3 G5, §7.1, ruling 11): failed steps and checkpoints,
// console errors, uncaught exceptions, and calls that failed or answered 4xx/5xx. Each has a time, the
// action just before it, and a ref into actions.json, console.json or network.har. The player marks them
// on the timeline, summary.md leads with them, and `investigate` starts from them.
'use strict'
const har = require('./har')

const MAX_PROBLEMS = 200
const MAX_TITLE = 120
// What survives the cap first: a failed step says why the run failed, an exception why the page broke.
const PRIORITY = { step: 0, checkpoint: 0, exception: 1, call: 2, console: 3 }

const firstLine = (text) => String(text == null ? '' : text).split('\n')[0].slice(0, MAX_TITLE)

function pathOf(url) {
  try { return new URL(url).pathname } catch { return String(url || '') }
}

function problemsOf({ actions = [], steps = [], console: consoleEntries = [], har: built } = {}) {
  const found = []
  for (const step of steps || []) {
    if (!step || step.status !== 'failed') continue
    const kind = step.verb === 'checkpoint' ? 'checkpoint' : 'step'
    found.push({
      kind, at: Number(step.endedAt || step.startedAt) || 0,
      title: `step ${step.n} · ${har.actionLabel(step)}: ${step.reason || 'failed'}`,
      ref: { file: 'actions.json', id: step.n }
    })
  }
  for (const entry of consoleEntries || []) {
    if (!entry || (entry.level !== 'error' && entry.level !== 'exception')) continue
    found.push({
      kind: entry.level === 'exception' ? 'exception' : 'console', at: Number(entry.at) || 0,
      title: firstLine(entry.text), ref: { file: 'console.json', id: entry.id }
    })
  }
  const entries = (built && built.log && built.log.entries) || []
  for (const entry of entries) {
    const status = entry.response && entry.response.status
    if (!(status === 0 || status >= 400)) continue
    found.push({
      kind: 'call', at: Date.parse(entry.startedDateTime) || 0,
      title: `${entry.request.method} ${pathOf(entry.request.url)} → ${status || 'failed'}`,
      ref: { file: 'network.har', id: entry._sidekick && entry._sidekick.id }
    })
  }
  const kept = found
    .map((p, i) => ({ p, i }))
    .sort((a, b) => PRIORITY[a.p.kind] - PRIORITY[b.p.kind] || a.p.at - b.p.at || a.i - b.i)
    .slice(0, MAX_PROBLEMS)
    .sort((a, b) => a.p.at - b.p.at || a.i - b.i)
    .map(({ p }) => p)
  const owner = har.attribute(kept.map((p, i) => ({ id: i, requestTs: p.at })), actions)
  const problems = kept.map((p, i) => ({ id: `p${i + 1}`, kind: p.kind, at: p.at, action: owner.get(i) || 0, title: p.title, ref: p.ref }))
  return { problems, dropped: found.length - kept.length }
}

module.exports = { problemsOf, MAX_PROBLEMS, PRIORITY }
