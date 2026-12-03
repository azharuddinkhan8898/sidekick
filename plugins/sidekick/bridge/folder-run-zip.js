// plugins/sidekick/bridge/folder-run-zip.js
// A folder run as one zip (Plan 21, folders spec §8.1). Each test's run export, exactly as its own zip would
// hold it (bundle.js bundleParts), in a folder of its own; the stylesheets and fonts every test brings are
// content-hashed, so they are stored once in shared/ and each test's replay/shared.json names the ones it uses:
//
//   manifest.json                                  format 2, kind folder-run: the tests, failed or not
//   summary.md                                     failed tests first, for any AI
//   tests/01-overview-loads/manifest.json          …that test's run zip, unchanged
//   tests/01-overview-loads/replay/shared.json     { "files": ["replay/sheets/<hash>.css"] }
//   shared/replay/sheets/<hash>.css
//
// The zip is written one test at a time (zip.js createZipWriter), so the bridge holds one test's files at a
// time. testFiles() puts a test's files back as its own zip had them; the player has its own copy, kept in
// step by the folder-run fixture both read.
'use strict'
const { createZipWriter, readZip } = require('./zip')
const { scrubEntry } = require('./bundle')
const { slugify } = require('./recordings')
const { position } = require('./folder-file')
const { duration } = require('./bundle-summary')
const har = require('./har')

const FOLDER_RUN_FORMAT = 2
const FOLDER_RUN_KIND = 'folder-run'
// Content-hashed names (bundle.js fontEntries, replay-store hashOfSheet): one name is always the same bytes.
const SHARED_ENTRY = /^replay\/(sheets\/[0-9a-f]{32}\.css|fonts\/[^/]+)$/
const MAX_FOLDER_RUN_ENTRIES = 65534
const MAX_WHY = 160
const TEST_DIR = /^tests\/([^/]+)\/$/
const json = (value) => `${JSON.stringify(value, null, 2)}\n`

// slugify() falls back to 'recording'; a name with nothing to slug is a `test` (or a `folder`) here.
const slugOr = (name, fallback) => (String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '') ? slugify(name) : fallback)

function testDirs(report) {
  const dirs = new Map()
  for (const row of (report && report.rows) || []) {
    const rows = Number(row.recordingRows) || 1
    dirs.set(row.row, `tests/${position(row.row - 1)}-${slugOr(row.recording, 'test')}${rows > 1 ? `-row-${row.recordingRow}` : ''}/`)
  }
  return dirs
}

const clip = (text) => {
  const line = String(text || '').replace(/\s*\n\s*/g, ' ')
  return line.length > MAX_WHY ? `${line.slice(0, MAX_WHY - 1)}…` : line
}

function whyOf(row) {
  if (row.failure) return clip(`step ${row.failure.n}: ${row.failure.label}${row.failure.detail ? ` — ${row.failure.detail}` : ''}`)
  if (row.abortReason) return clip(`aborted: ${row.abortReason}`)
  if (row.outcome === 'inconclusive') return 'no checkpoint applied'
  return ''
}

const notRunWhy = (reason) => `not run${reason ? ` (${reason})` : ''}`

function folderRunManifest({ report, artifacts = [], env = '', origin = '', user = '', version = '', app = null }) {
  const dirs = testDirs(report)
  const reason = report.notRun ? report.notRun.reason : null
  const tests = Array.from({ length: Number(report.of) || 0 }, (_, i) => i + 1).map((n) => {
    const row = report.rows.find((r) => r.row === n)
    if (!row) return { n, outcome: 'not-run', why: notRunWhy(reason) }
    const artifact = artifacts.find((a) => a && a.batch && a.batch.row === n) || {}
    return {
      n,
      recording: row.recording || artifact.name || '',
      recordingId: artifact.recordingId || '',
      runId: row.runId,
      recordingRow: row.recordingRow,
      recordingRows: row.recordingRows,
      inputs: row.inputs || [],
      outcome: row.outcome,
      why: whyOf(row),
      ms: row.ms,
      dir: dirs.get(n)
    }
  })
  const first = artifacts[0]
  const last = artifacts[artifacts.length - 1]
  const startedAt = first ? Date.parse(first.startedAt || '') : NaN
  const endedAt = last ? Date.parse(last.finishedAt || '') : NaN
  const count = (outcome) => tests.filter((t) => t.outcome === outcome).length
  return {
    format: FOLDER_RUN_FORMAT,
    kind: FOLDER_RUN_KIND,
    title: (report.folder && report.folder.name) || report.name || '',
    folder: report.folder || null,
    batchId: report.batchId,
    env, origin, user,
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    endedAt: Number.isFinite(endedAt) ? endedAt : null,
    durationMs: Number.isFinite(startedAt) && Number.isFinite(endedAt) ? endedAt - startedAt : null,
    sidekick: version,
    app: app || null,
    totals: {
      tests: tests.length,
      passed: count('passed'),
      failed: count('failed') + count('aborted'),
      inconclusive: count('inconclusive'),
      notRun: count('not-run')
    },
    notRun: report.notRun ? { tests: report.notRun.rows, reason } : null,
    tests
  }
}

const isFailed = (t) => t.outcome === 'failed' || t.outcome === 'aborted'
const two = (n) => String(n).padStart(2, '0')
function dateTime(ms) {
  if (!Number.isFinite(ms)) return 'unknown time'
  const d = new Date(ms)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}
const rowOf = (t) => (Number(t.recordingRows) > 1 ? ` · row ${t.recordingRow} of ${t.recordingRows}` : '')

function folderRunSummary(m) {
  const t = m.totals
  const head = [
    `${t.tests} tests`, dateTime(m.startedAt), m.env || 'unknown env', m.user || 'unknown user', duration(m.durationMs),
    `${t.passed} passed`, `${t.failed} failed`, ...(t.notRun ? [`${t.notRun} not run`] : [])
  ].join(' · ')
  const failed = m.tests.filter(isFailed)
  const testLine = (x) => {
    if (x.outcome === 'not-run') return `- ${x.n} · ${x.why}`
    const inputs = (x.inputs || []).length ? ` · ${x.inputs.map((i) => `${i.name} = ${i.value}`).join(', ')}` : ''
    return `- ${x.n} · ${x.outcome} · ${x.recording}${rowOf(x)}${inputs} · ${duration(x.ms)}${x.why ? ` · ${x.why}` : ''}`
  }
  return [
    `# Folder run: ${m.title}`,
    head,
    '',
    ...(failed.length ? ['## Failed', ...failed.map((x) => `- ${x.n} · ${x.recording}${rowOf(x)} — ${x.why} · ${x.dir}summary.md`), ''] : []),
    '## Tests',
    ...m.tests.map(testLine),
    '',
    'Each folder under tests/ is one test\'s run export, read the same way as a run zip; the screen recordings',
    'play in the Sidekick player, which opens this zip on a list of the tests.',
    ''
  ].join('\n')
}

// partsOf(test) → { entries } for each test that ran, in order; its entries go into the zip and are let go.
async function buildFolderRunZip({ manifest, partsOf, writerLimits }) {
  const writer = createZipWriter({ limits: writerLimits || {} })
  writer.add(scrubEntry({ name: 'manifest.json', data: json(manifest) }))
  writer.add(scrubEntry({ name: 'summary.md', data: folderRunSummary(manifest) }))
  const stored = new Set()
  for (const test of manifest.tests) {
    if (test.outcome === 'not-run' || !test.dir) continue
    const { entries } = await partsOf(test)
    const own = []
    for (const entry of entries) {
      const clean = scrubEntry(entry)
      if (SHARED_ENTRY.test(entry.name)) {
        own.push(entry.name)
        if (!stored.has(entry.name)) {
          writer.add({ name: `shared/${entry.name}`, data: clean.data })
          stored.add(entry.name)
        }
      } else {
        writer.add({ name: `${test.dir}${entry.name}`, data: clean.data })
      }
    }
    if (own.length) writer.add({ name: `${test.dir}replay/shared.json`, data: json({ files: own }) })
  }
  const buffer = writer.finish()
  const name = slugOr(manifest.title, 'folder')
  return { buffer, filename: `${name}-run-${har.stamp(manifest.endedAt)}.zip`, bytes: buffer.length }
}

// One test's files as its own zip had them: its folder re-rooted, plus the shared files it lists.
function testFiles(files, dir) {
  const m = TEST_DIR.exec(String(dir))
  if (!m || m[1] === '.' || m[1] === '..') throw new Error('a test folder is tests/<name>/')
  const out = new Map()
  for (const [name, data] of files) if (name.startsWith(dir)) out.set(name.slice(dir.length), data)
  let listed = []
  try { listed = JSON.parse(out.get('replay/shared.json').toString('utf8')).files || [] } catch { listed = [] }
  for (const name of Array.isArray(listed) ? listed : []) {
    if (typeof name !== 'string' || !SHARED_ENTRY.test(name)) continue
    const data = files.get(`shared/${name}`)
    if (data) out.set(name, data)
  }
  return out
}

const isFolderRun = (m) => Boolean(m && typeof m === 'object' && m.format === FOLDER_RUN_FORMAT && m.kind === FOLDER_RUN_KIND && Array.isArray(m.tests))

// The root manifest of a folder-run zip, read without unpacking anything else; null for any other zip.
function readFolderRunManifest(buffer) {
  const files = readZip(buffer, { maxEntries: MAX_FOLDER_RUN_ENTRIES, filter: (n) => n === 'manifest.json' })
  if (!files.has('manifest.json')) return null
  let m
  try { m = JSON.parse(files.get('manifest.json').toString('utf8')) } catch { return null }
  return isFolderRun(m) ? m : null
}

module.exports = {
  FOLDER_RUN_FORMAT, FOLDER_RUN_KIND, SHARED_ENTRY, MAX_FOLDER_RUN_ENTRIES,
  testDirs, folderRunManifest, folderRunSummary, buildFolderRunZip, testFiles, readFolderRunManifest, dateTime
}
