// plugins/sidekick/bridge/investigate.js
// `sidekick investigate` (replay spec §9.3 as changed by HANDOFF decision 34): an export read a little at a
// time. The default view is a short index (the header and one line per group of problems, real ones first,
// React's dev warnings folded into one line); the other views each pull one thing, capped, and every view
// ends with one `Next:` line naming the most useful follow-up, written out in full. It reads what
// bundle.readBundle() returns — a zip a colleague sent, or a local run built in memory by the bridge — and
// writes nothing. Everything quoted goes through redact(), on top of the scrub applied at export.
'use strict'
const fs = require('fs')
const path = require('path')
const { redact, redactBody, redactText } = require('./redact')
const { groupProblems, groupLabel } = require('./problem-groups')
const { clock, duration, timelineLines } = require('./bundle-summary')
const { readBundle, FORMAT, MAX_UNZIPPED_BYTES, MAX_ENTRIES } = require('./bundle')
const { readZip } = require('./zip')
const { FOLDER_RUN_FORMAT, FOLDER_RUN_KIND, MAX_FOLDER_RUN_ENTRIES, testFiles, dateTime } = require('./folder-run-zip')

const MAX_INDEX_GROUPS = 20
const MAX_TITLE = 120
const MAX_CONSOLE_LINES = 40
const AROUND_MS = 5000
const MAX_BODY_CHARS = 8192
const MAX_TIMELINE_LINES = 80
const TIME_FORMS = 'a time is a problem id (p3), seconds from the export\'s start (12s, 12.5s) or a clock time (14:38:01, 14:38:01.120)'
// --level is a floor: `error` keeps errors and exceptions, `warning` adds warnings.
const LEVEL_RANK = { debug: 0, log: 1, info: 1, warning: 2, error: 3, exception: 4 }
const KIND_TITLE = { run: 'Run', recording: 'Recording', session: 'Session' }
const EXPORT_KINDS = Object.keys(KIND_TITLE)

// What a hint prints: a path a shell can take back as one word.
const shellArg = (value) => (/^[\w@%+=:,./~-]+$/.test(String(value)) ? String(value) : `'${String(value).replace(/'/g, "'\\''")}'`)

// A wrong id or time: the message is the one line the CLI prints.
class InvestigateError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InvestigateError'
  }
}

// A file someone gave us, read as an export or refused in one line (Review Focus 1): not a zip, a zip
// that isn't Sidekick's (a .recording.zip from before Plan 14 has no manifest.json), a truncated download.
// Plan 20 (spec §5.5): a recording file or a folder zip is a Sidekick file, just not an export. The same
// sentences as the player's.
const RECORDING_FILE = "This is a recording, not an export: run it in Sidekick and open the run's zip."
const FOLDER_FILE = 'This is a folder of recordings, not an export: import it in Sidekick.'

function sharedFileSentence(buf) {
  let names
  try { names = readZip(buf, { maxBytes: MAX_UNZIPPED_BYTES, maxEntries: MAX_ENTRIES }) } catch { return '' }
  if (names.has('manifest.json')) return ''
  if (names.has('folder.json')) return FOLDER_FILE
  if (names.has('recording.json')) return RECORDING_FILE
  return ''
}

// A lean download without images is a bare .recording.json.
function isRecordingJson(buf) {
  if (!/^\s*\{/.test(buf.subarray(0, 64).toString('utf8'))) return false
  try { return JSON.parse(buf.toString('utf8')).format === 'sidekick-recording' } catch { return false }
}

// Plan 21 ruling 4: the root manifest alone, nothing else unpacked; null when there is none to read.
function rootManifest(buf) {
  let files
  try { files = readZip(buf, { maxEntries: MAX_FOLDER_RUN_ENTRIES, filter: (n) => n === 'manifest.json' }) } catch { return null }
  try { return JSON.parse(files.get('manifest.json').toString('utf8')) } catch { return null }
}

// Plan 21 ruling 7: one test of a folder-run zip, read with the run caps and without replay/ or shared/.
function folderRunTest(buf, manifest, name, k) {
  const test = testOf(manifest, k)
  const dir = String(test.dir || '')
  let files
  try {
    files = readZip(buf, {
      maxBytes: MAX_UNZIPPED_BYTES, maxEntries: MAX_FOLDER_RUN_ENTRIES,
      filter: (n) => n.startsWith(dir) && !n.startsWith(`${dir}replay/`)
    })
    if (files.size > MAX_ENTRIES) throw new Error(`the test holds more than ${MAX_ENTRIES} files`)
    files = testFiles(files, dir)
  } catch (e) {
    throw new InvestigateError(`${name}: test ${test.n} can't be read: ${String((e && e.message) || e)}`)
  }
  const m = files.has('manifest.json') ? (() => { try { return JSON.parse(files.get('manifest.json').toString('utf8')) } catch { return null } })() : null
  if (!m || m.format !== FORMAT || !EXPORT_KINDS.includes(m.kind) || !Array.isArray(m.problems)) {
    throw new InvestigateError(`${name}: test ${test.n} is not a Sidekick export (its manifest.json is missing or another tool's)`)
  }
  return { manifest: m, files }
}

function readExport(buffer, name = 'this file') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    if (isRecordingJson(buf)) throw new InvestigateError(`${name}: ${RECORDING_FILE}`)
    throw new InvestigateError(`${name} is not a zip file — investigate reads a Sidekick export (.zip)`)
  }
  // Plan 21: a folder run is probed first, so a big one unpacks nothing until a --test asks.
  const root = rootManifest(buf)
  if (root && typeof root === 'object' && Number(root.format) >= FOLDER_RUN_FORMAT) {
    if (root.format !== FOLDER_RUN_FORMAT || root.kind !== FOLDER_RUN_KIND || !Array.isArray(root.tests)) {
      throw new InvestigateError(`${name} is a folder run this Sidekick can't read (format ${root.format}) — update the plugin`)
    }
    return { folderRun: true, manifest: root, test: (k) => folderRunTest(buf, root, name, k) }
  }
  let bundle
  try {
    bundle = readBundle(buf)
  } catch (e) {
    const message = String((e && e.message) || e)
    const shared = sharedFileSentence(buf)
    if (shared) throw new InvestigateError(`${name}: ${shared}`)
    throw new InvestigateError(/^not /.test(message) ? `${name} is ${message}` : `${name}: ${message}`)
  }
  // Final review I1: a Chrome extension's zip (and any other tool's) has a root manifest.json too.
  const m = bundle.manifest
  if (!m || typeof m !== 'object' || m.format !== FORMAT || !EXPORT_KINDS.includes(m.kind) || !Array.isArray(m.problems)) {
    throw new InvestigateError(`${name} is not a Sidekick export (its manifest.json is another tool's)`)
  }
  return bundle
}

// The bundle's JSON files, parsed once each.
function reader(bundle) {
  const cache = new Map()
  return (name, fallback) => {
    if (!cache.has(name)) {
      const data = bundle.files.get(name)
      let value = fallback
      if (data) {
        try { value = JSON.parse(data.toString('utf8')) } catch { value = fallback }
      }
      cache.set(name, value)
    }
    return cache.get(name)
  }
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const oneLine = (text, max) => redactText(String(text == null ? '' : text).split('\n')[0]).slice(0, max)

function headerLines(manifest, read) {
  const m = manifest || {}
  const lines = [[`${KIND_TITLE[m.kind] || 'Export'}: ${m.title || 'untitled'}`, m.env || 'unknown env', m.user || 'unknown user'].join(' · ')]
  const when = Number.isFinite(m.startedAt) ? `${new Date(m.startedAt).toISOString().slice(0, 10)} ${clock(m.startedAt)}` : 'unknown start'
  lines.push(`${when} · ${duration(m.durationMs)}${m.origin ? ` · ${m.origin}` : ''}`)
  const app = m.app ? `app ${m.app.branch} @ ${m.app.commit}${m.app.dirty ? ' (uncommitted changes)' : ''}` : 'app: unknown commit'
  lines.push(`${app} · Sidekick ${m.sidekick || 'unknown'}`)
  const gaps = m.gaps || []
  lines.push(`gaps: ${gaps.length ? gaps.map((g) => `${clock(g.from)}–${clock(g.to)} ${g.reason}`).join('; ') : 'none'}`)
  const comment = (read('network.har', {}).log || {}).comment
  if (comment) lines.push(`network: ${comment}`)
  if (m.consoleSource === 'page') lines.push('console: the page\'s last lines at the failure, not the whole run')
  return lines
}

function actionsOf(read) {
  return new Map(((read('actions.json', {}) || {}).actions || []).map((a) => [a.n, a]))
}

function problemLine(group, actions) {
  const action = group.action ? actions.get(group.action) : null
  const after = action ? `  (after ${action.n} · ${action.label})` : ''
  return `  ${groupLabel(group)} · ${group.kind} · ${clock(group.firstAt)} · ${oneLine(group.title, MAX_TITLE)}${after}`
}

const next = (source, rest) => `Next: sidekick investigate ${source} ${rest}`.trimEnd()

function devWarningsLine(devWarnings) {
  const count = devWarnings.reduce((n, g) => n + g.count, 0)
  return `${plural(count, 'dev warning')} in ${plural(devWarnings.length, 'kind')} — \`--warnings\` to list`
}

function indexView(bundle, read, source, { all = false } = {}) {
  const { real, devWarnings } = groupProblems(bundle.manifest.problems || [])
  const actions = actionsOf(read)
  const out = all ? [] : [...headerLines(bundle.manifest, read), '']
  if (!real.length && !devWarnings.length) {
    out.push('No problems.', '', next(source, '--timeline'))
    return out
  }
  const shown = all ? real : real.slice(0, MAX_INDEX_GROUPS)
  const count = real.reduce((n, g) => n + g.count, 0)
  out.push(real.length ? `Problems (${count}${count === real.length ? '' : ` in ${plural(real.length, 'group')}`}):` : 'No problems besides dev warnings.')
  for (const group of shown) out.push(problemLine(group, actions))
  if (shown.length < real.length) out.push(`  ${real.length - shown.length} more — \`--problems\` lists them all`)
  if (bundle.manifest.problemsDropped) out.push(`  ${bundle.manifest.problemsDropped} more were past the export's 200-problem limit`)
  if (devWarnings.length && !all) out.push(devWarningsLine(devWarnings))
  out.push('', next(source, real.length ? `--problem ${real[0].ids[0]}` : '--warnings'))
  return out
}

function warningsView(bundle, read, source) {
  const { devWarnings } = groupProblems(bundle.manifest.problems || [])
  if (!devWarnings.length) return ['No dev warnings.', '', next(source, '')]
  const actions = actionsOf(read)
  const out = [`${devWarningsLine(devWarnings).split(' — ')[0]}:`]
  for (const group of devWarnings) {
    const action = group.action ? actions.get(group.action) : null
    const ids = group.count > 1 ? `${group.ids.join(', ')} ×${group.count}` : group.ids[0]
    out.push(`  ${ids} · ${clock(group.firstAt)} · ${oneLine(group.title, 160)}${action ? `  (after ${action.n} · ${action.label})` : ''}`)
  }
  out.push('', next(source, `--problem ${devWarnings[0].ids[0]}`))
  return out
}

// ---------------------------------------------------------------------------------------------------------
// Times (ruling 5) and ids
// ---------------------------------------------------------------------------------------------------------

const range = (ids) => (ids.length ? `${ids[0]}–${ids[ids.length - 1]}` : 'none')
const problemsOf = (bundle) => (bundle.manifest && bundle.manifest.problems) || []

function problemById(bundle, id) {
  const problem = problemsOf(bundle).find((p) => p.id === id)
  if (!problem) throw new InvestigateError(`no problem ${id} — this export has ${range(problemsOf(bundle).map((p) => p.id))}`)
  return problem
}

// In epoch ms: a problem id (its time), seconds from the export's start, or a local clock time on the
// start's date.
function parseTime(value, { manifest } = {}) {
  const text = String(value == null ? '' : value).trim()
  const startedAt = manifest && Number(manifest.startedAt)
  if (/^p\d+$/.test(text)) return problemById({ manifest }, text).at
  const secs = /^(\d+(?:\.\d+)?)s$/.exec(text)
  if (secs && Number.isFinite(startedAt)) return startedAt + Math.round(Number(secs[1]) * 1000)
  const hms = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text)
  if (hms && Number.isFinite(startedAt) && Number(hms[1]) < 24 && Number(hms[2]) < 60 && Number(hms[3]) < 60) {
    const d = new Date(startedAt)
    d.setHours(Number(hms[1]), Number(hms[2]), Number(hms[3]), Number((hms[4] || '0').padEnd(3, '0')))
    return d.getTime()
  }
  // Final review M3: say what's there too (Review Focus 2).
  const span = manifest && Number.isFinite(manifest.startedAt) && Number.isFinite(manifest.endedAt) ? `; ${covers(manifest)}` : ''
  throw new InvestigateError(`${TIME_FORMS} — not "${text}"${span}`)
}

const covers = (manifest) => `the export covers ${clock(manifest.startedAt)}–${clock(manifest.endedAt)}`
const since = (manifest, at) => `+${(Math.max(0, at - (Number(manifest.startedAt) || at)) / 1000).toFixed(1)}s`

// ---------------------------------------------------------------------------------------------------------
// Steps and their screenshots
// ---------------------------------------------------------------------------------------------------------

function stepsOf(read) {
  const artifact = read('run/artifact.json', null)
  if (artifact && Array.isArray(artifact.steps)) return artifact.steps
  return ((read('actions.json', {}) || {}).actions || [])
}

// The failed step's screenshot: the zip's own entry, which the CLI extracts. Final review I2: a path on this
// disk is used only with `trustPaths` (a local run, whose artifact the bridge wrote) — a zip someone sent
// could name any file here as "a PNG".
function stepShot(bundle, n, { trustPaths = false } = {}) {
  const step = stepsOf(reader(bundle)).find((s) => s && s.n === n)
  if (trustPaths && step && typeof step.screenshot === 'string' && path.isAbsolute(step.screenshot) && fs.existsSync(step.screenshot)) return { path: step.screenshot }
  const names = [step && typeof step.screenshot === 'string' ? `run/${path.basename(step.screenshot)}` : null, `run/${String(n).padStart(2, '0')}.png`]
  const file = names.find((name) => name && bundle.files.has(name))
  return file ? { file } : {}
}

// ---------------------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------------------

function whenLine(problem, actions) {
  const action = problem.action ? actions.get(problem.action) : null
  return `${clock(problem.at)} · ${action ? `after ${action.n} · ${action.label}` : 'before the first action'}`
}

function problemView(bundle, query, read, source, opts) {
  const problem = problemById(bundle, query.id)
  if (problem.kind === 'call') return callView(bundle, { ...query, id: problem.ref && problem.ref.id }, read, source)
  const actions = actionsOf(read)
  const out = [`${problem.id} · ${problem.kind} · ${oneLine(problem.title, MAX_TITLE)}`, whenLine(problem, actions)]
  if (problem.kind === 'step' || problem.kind === 'checkpoint') {
    const n = problem.ref && problem.ref.id
    const step = stepsOf(read).find((s) => s && s.n === n) || {}
    if (step.reason) out.push(`expected vs observed: ${redactText(step.reason)}`)
    if (step.observed !== undefined) out.push(`observed: ${redactText(typeof step.observed === 'string' ? step.observed : JSON.stringify(step.observed))}`)
    for (const a of step.asserts || []) if (a && a.status === 'failed') out.push(`assert ${a.kind || a.type || ''}: ${redactText(a.reason || 'failed')}`.replace(/ {2,}/g, ' '))
    const shot = stepShot(bundle, n, { trustPaths: opts.trustPaths })
    const shown = opts.shotOf ? opts.shotOf(shot, n) : (shot.path || shot.file)
    if (shown) out.push(`screenshot: ${shown}`)
  } else {
    const entry = consoleEntries(read).find((e) => e.id === (problem.ref && problem.ref.id))
    if (entry) out.push('', ...fullText(entry))
  }
  out.push('', next(source, `--console --around ${problem.id}`))
  return out
}

function headerPairs(headers) {
  const safe = redact(Object.fromEntries((headers || []).map((h) => [String(h.name).toLowerCase(), h.value])))
  return Object.entries(safe).map(([name, value]) => `  ${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
}

function bodyLines(text, full) {
  const safe = redactBody(text)
  if (full || safe.length <= MAX_BODY_CHARS) return [safe]
  return [safe.slice(0, MAX_BODY_CHARS), `… ${safe.length - MAX_BODY_CHARS} more characters — --full`]
}

function callView(bundle, query, read, source) {
  const entries = (read('network.har', {}).log || {}).entries || []
  const entry = entries.find((e) => e._sidekick && e._sidekick.id === query.id)
  if (!entry) throw new InvestigateError(`no call ${query.id} — \`--problems\` lists the failed ones; every call is in network.har`)
  const actions = actionsOf(read)
  const action = entry._sidekick.action ? actions.get(entry._sidekick.action) : null
  const at = Date.parse(entry.startedDateTime)
  const out = [
    `${query.id} · ${entry.request.method} ${redactText(entry.request.url)} → ${entry.response.status || 'failed'}${entry._error ? ` (${redactText(entry._error)})` : ''} · ${entry.time} ms · ${entry._resourceType || 'fetch'}`,
    `${Number.isFinite(at) ? clock(at) : 'unknown time'} · ${action ? `after ${action.n} · ${action.label}` : 'before the first action'}`
  ]
  const notes = ['truncated', 'bodySkipped', 'postDataTruncated'].filter((k) => entry._sidekick[k])
  if (notes.length) out.push(`note: ${notes.map((k) => (k === 'bodySkipped' ? `body not kept (${entry._sidekick.bodySkipped})` : k === 'truncated' ? 'response body cut at capture' : 'request body cut at capture')).join('; ')}`)
  out.push('', 'Request headers:', ...headerPairs(entry.request.headers))
  if (entry.request.postData && entry.request.postData.text) out.push('', 'Request body:', ...bodyLines(entry.request.postData.text, query.full))
  out.push('', 'Response headers:', ...headerPairs(entry.response.headers))
  const text = entry.response.content && entry.response.content.text
  out.push('', 'Response body:', ...(text ? bodyLines(text, query.full) : ['(none kept)']))
  out.push('', next(source, Number.isFinite(at) ? `--console --around ${clock(at)}` : '--console'))
  return out
}

function consoleEntries(read) {
  return ((read('console.json', {}) || {}).entries || []).filter(Boolean)
}

function fullText(entry) {
  const lines = [redactText(String(entry.text == null ? '' : entry.text))]
  if (entry.stack) lines.push(redactText(String(entry.stack)))
  if (entry.location && entry.location.url) lines.push(`at ${redactText(entry.location.url)}:${entry.location.line}:${entry.location.column}`)
  return lines
}

const consoleLine = (manifest, e) => `${e.id} · ${since(manifest, e.at)} · ${clock(e.at)} · ${e.level} · ${oneLine(e.text, 200)}`

function consoleView(bundle, query, read, source) {
  const manifest = bundle.manifest
  const entries = consoleEntries(read)
  if (query.id) {
    const entry = entries.find((e) => e.id === query.id)
    if (!entry) throw new InvestigateError(`no console line ${query.id} — this export has ${range(entries.map((e) => e.id))}`)
    const problem = problemsOf(bundle).find((p) => p.ref && p.ref.file === 'console.json' && p.ref.id === entry.id)
    return [consoleLine(manifest, entry), '', ...fullText(entry), '', next(source, `--console --around ${problem ? problem.id : clock(entry.at)}`)]
  }
  let list = entries
  let window = null
  if (query.level) {
    const floor = LEVEL_RANK[query.level]
    if (floor === undefined) throw new InvestigateError(`--level takes ${Object.keys(LEVEL_RANK).join(', ')} — not "${query.level}"`)
    list = list.filter((e) => (LEVEL_RANK[e.level] ?? 1) >= floor)
  }
  if (query.around) {
    const at = parseTime(query.around, bundle)
    window = [at - AROUND_MS, at + AROUND_MS]
    list = list.filter((e) => e.at >= window[0] && e.at <= window[1])
  }
  if (!list.length) {
    const what = window ? `no console lines between ${clock(window[0])} and ${clock(window[1])}` : 'no console lines'
    return [`${what}${query.level ? ` at ${query.level} or above` : ''} — ${covers(manifest)}`, '', next(source, '--timeline')]
  }
  const shown = list.slice(0, MAX_CONSOLE_LINES)
  const out = shown.map((e) => consoleLine(manifest, e))
  if (list.length > shown.length) out.push(`… ${list.length - shown.length} more — narrow with --around <t> or --level <l>`)
  const worst = shown.find((e) => (LEVEL_RANK[e.level] ?? 1) >= LEVEL_RANK.error) || shown[0]
  out.push('', next(source, `--console ${worst.id}`))
  return out
}

// The timeline, one block per action (summary.md's), kept when the action acted inside --from/--to.
function timelineView(bundle, query, read, source) {
  const actions = (read('actions.json', {}) || {}).actions || []
  const lines = timelineLines({ actions, har: read('network.har', null), console: consoleEntries(read) })
  const ordered = actions.filter((a) => a.n !== 0).sort((a, b) => a.n - b.n)
  const blocks = []
  for (const line of lines) {
    if (line.startsWith('- ')) blocks.push({ lines: [line] })
    else if (blocks.length) blocks[blocks.length - 1].lines.push(line)
  }
  const hasBefore = blocks.length && blocks[0].lines[0] === '- before the first action'
  blocks.forEach((b, i) => {
    const action = ordered[hasBefore ? i - 1 : i]
    b.at = action ? (Number.isFinite(action.actedAt) ? action.actedAt : action.startedAt) : null
  })
  const from = query.from ? parseTime(query.from, bundle) : -Infinity
  const to = query.to ? parseTime(query.to, bundle) : Infinity
  const narrowed = Boolean(query.from || query.to)
  const kept = blocks.filter((b) => (b.at === null ? !narrowed : b.at >= from && b.at <= to)).flatMap((b) => b.lines)
  if (!kept.length) {
    return [`no actions ${narrowed ? `between ${query.from ? clock(from) : 'the start'} and ${query.to ? clock(to) : 'the end'}` : 'in this export'} — ${covers(bundle.manifest)}`, '', next(source, '--console')]
  }
  const shown = kept.slice(0, MAX_TIMELINE_LINES)
  const out = [...shown]
  if (kept.length > shown.length) out.push(`… ${kept.length - shown.length} more lines — narrow with --from <t> --to <t>`)
  const first = groupProblems(problemsOf(bundle)).real[0]
  out.push('', next(source, first ? `--problem ${first.ids[0]}` : '--console'))
  return out
}

// ---------------------------------------------------------------------------------------------------------
// A folder run (Plan 21 ruling 7)
// ---------------------------------------------------------------------------------------------------------

function testOf(manifest, k) {
  const tests = (manifest && manifest.tests) || []
  const text = String(k == null ? '' : k).trim()
  const n = /^\d+$/.test(text) ? Number(text) : NaN
  if (!(n >= 1 && n <= tests.length)) throw new InvestigateError(`--test takes a test number (1–${tests.length})`)
  const test = tests.find((t) => t.n === n) || tests[n - 1]
  if (test.outcome === 'not-run') throw new InvestigateError(`test ${n} was ${test.why || 'not run'}`)
  return test
}

const GROUP = { failed: 0, aborted: 0, inconclusive: 1, passed: 2, 'not-run': 3 }
const rowOfTest = (t) => (Number(t.recordingRows) > 1 ? ` · row ${t.recordingRow} of ${t.recordingRows}` : '')

function folderIndex(manifest, source) {
  const m = manifest || {}
  const t = m.totals || {}
  const tests = (m.tests || []).slice().sort((a, b) => (GROUP[a.outcome] ?? 2) - (GROUP[b.outcome] ?? 2) || a.n - b.n)
  const failed = tests.filter((x) => GROUP[x.outcome] === 0)
  const line = (x) => (x.outcome === 'not-run'
    ? `  ${x.n} · ${x.why || 'not run'}`
    : `  ${x.n} · ${x.outcome} · ${oneLine(x.recording, MAX_TITLE)}${rowOfTest(x)} · ${duration(x.ms)}${x.why ? ` · ${oneLine(x.why, 200)}` : ''} · ${x.runId}`)
  const first = failed[0] || tests.find((x) => x.outcome !== 'not-run') || { n: 1 }
  return `${[
    [`Folder run: ${m.title || 'untitled'}`, m.env || 'unknown env', m.user || 'unknown user'].join(' · '),
    `${dateTime(m.startedAt)} · ${duration(m.durationMs)} · Sidekick ${m.sidekick || 'unknown'}`,
    `${t.tests} tests: ${t.passed} passed · ${t.failed} failed${t.notRun ? ` · ${t.notRun} not run` : ''}`,
    '',
    failed.length ? 'Failed first:' : 'Tests:',
    ...tests.map(line),
    '',
    next(source, `--test ${first.n}`)
  ].join('\n')}\n`
}

const VIEWS = {
  index: (bundle, query, read, source) => indexView(bundle, read, source),
  problems: (bundle, query, read, source) => indexView(bundle, read, source, { all: true }),
  warnings: (bundle, query, read, source) => warningsView(bundle, read, source),
  problem: problemView,
  call: callView,
  console: consoleView,
  timeline: timelineView
}

// `shotOf({ path?, file? }, n)` lets the CLI extract a screenshot that is only in the zip and print its path.
// `trustPaths` only for a local run (see stepShot).
function render(bundle, query = { view: 'index' }, { source = '<zip>', shotOf = null, trustPaths = false } = {}) {
  const view = VIEWS[(query && query.view) || 'index']
  if (!view) throw new InvestigateError(`unknown view ${query.view}`)
  const lines = view(bundle, query || {}, reader(bundle), source, { shotOf, trustPaths })
  return `${lines.join('\n')}\n`
}

module.exports = { readExport, render, folderIndex, testOf, parseTime, stepShot, shellArg, InvestigateError }
