// Plan 21 (spec §8.1): a folder run as one zip — each test's run export in its own folder, stylesheets and
// fonts once in shared/, and a root manifest (format 2, kind folder-run) any reader can probe alone.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readZip } = require('./zip')
const { buildBatchReport } = require('./replay')
const har = require('./har')
const {
  FOLDER_RUN_FORMAT, FOLDER_RUN_KIND, SHARED_ENTRY, MAX_FOLDER_RUN_ENTRIES,
  testDirs, folderRunManifest, folderRunSummary, buildFolderRunZip, testFiles, readFolderRunManifest
} = require('./folder-run-zip')

const T = Date.UTC(2026, 9, 26, 10, 0, 0)
const iso = (ms) => new Date(ms).toISOString()
const S = 'a'.repeat(32)
const F = 'b'.repeat(32)
const FOLDER = { id: 'f_1', name: 'Add todo regression' }

function artifact(n, { name, outcome, steps = [], inputs = {}, recordingRow = 1, recordingRows = 1, abortReason = null }) {
  return {
    runId: `run_${n}`, recordingId: `rec_${name.length}_${recordingRow}`, name, outcome, inputs, abortReason,
    startedAt: iso(T + n * 10000), finishedAt: iso(T + n * 10000 + 4000),
    steps,
    batch: { id: 'batch_1', row: n, of: 4, folder: FOLDER, recordingRow, recordingRows }
  }
}

function fixture({ detail = 'not found', notRun = false } = {}) {
  const artifacts = [
    artifact(1, { name: 'Overview loads', outcome: 'passed', steps: [{ n: 1, verb: 'navigate', label: 'Overview', status: 'passed', ms: 100 }] }),
    artifact(2, { name: 'Add todo · Work tab', outcome: 'failed', steps: [
      { n: 1, verb: 'click', label: 'Add todo', status: 'passed', ms: 100 },
      { n: 4, verb: 'click', label: '"Continue"', status: 'failed', reason: detail, ms: 100 }
    ] }),
    artifact(3, { name: 'Todos (inputs)', outcome: 'passed', inputs: { todo_tab: 'Active' }, recordingRow: 1, recordingRows: 2 }),
    artifact(4, { name: 'Todos (inputs)', outcome: 'passed', inputs: { todo_tab: 'Done' }, recordingRow: 2, recordingRows: 2 })
  ]
  const ran = notRun ? artifacts.slice(0, 3) : artifacts
  if (notRun) ran[2].batch.notRun = 'stopped'
  const report = buildBatchReport({ batchId: 'batch_1', name: FOLDER.name, of: 4, artifacts: ran })
  return { report, artifacts: ran }
}

const manifestOf = (opts) => {
  const { report, artifacts } = fixture(opts)
  return folderRunManifest({ report, artifacts, env: 'local', origin: 'http://local.test:3000', user: 'test.user@example.com', version: '0.41.0', app: { branch: 'b', commit: 'c', dirty: false } })
}

// A fake partsOf, entries exactly as bundleParts would hand them over.
function partsFor(test) {
  const base = [
    { name: 'summary.md', data: `# Run: ${test.recording}\n` },
    { name: 'manifest.json', data: `${JSON.stringify({ format: 1, kind: 'run', title: test.recording }, null, 2)}\n` }
  ]
  const replay = []
  if (test.n === 1 || test.n === 2) replay.push({ name: 'replay/events.json', data: '[]' }, { name: `replay/sheets/${S}.css`, data: Buffer.from('.a{color:red}') })
  if (test.n === 2) replay.push({ name: `replay/fonts/${F}.woff2`, data: Buffer.from('wOF2') }, { name: 'replay/fonts.json', data: '{"fonts":[]}' })
  if (test.n === 4) replay.push({ name: 'replay/events.json', data: '[]' }, { name: `replay/sheets/${S}.css`, data: Buffer.from('.a{color:red}') })
  return Promise.resolve({ entries: [...base, ...replay, { name: 'run/artifact.json', data: JSON.stringify({ runId: test.runId }) }] })
}

test('constants', () => {
  assert.equal(FOLDER_RUN_FORMAT, 2)
  assert.equal(FOLDER_RUN_KIND, 'folder-run')
  assert.equal(MAX_FOLDER_RUN_ENTRIES, 65534)
  assert.ok(SHARED_ENTRY.test(`replay/sheets/${S}.css`))
  assert.ok(SHARED_ENTRY.test(`replay/fonts/${F}.woff2`))
  assert.ok(!SHARED_ENTRY.test('replay/fonts.json'))
  assert.ok(!SHARED_ENTRY.test('replay/events.json'))
})

test('testDirs: position, slug, -row-r only when a recording ran with more than one row; a bad slug is "test"', () => {
  const { report } = fixture()
  assert.deepEqual([...testDirs(report)], [
    [1, 'tests/01-overview-loads/'], [2, 'tests/02-add-todo-work-tab/'],
    [3, 'tests/03-todos-inputs-row-1/'], [4, 'tests/04-todos-inputs-row-2/']
  ])
  const odd = buildBatchReport({ batchId: 'b', name: 'X', of: 1, artifacts: [artifact(1, { name: '!!!', outcome: 'passed' })] })
  assert.deepEqual([...testDirs(odd)], [[1, 'tests/01-test/']])
})

test('folderRunManifest: format 2, totals, why, inputs, a clipped detail, a not-run test', () => {
  const m = manifestOf()
  assert.equal(m.format, 2)
  assert.equal(m.kind, 'folder-run')
  assert.equal(m.title, 'Add todo regression')
  assert.deepEqual(m.folder, FOLDER)
  assert.equal(m.batchId, 'batch_1')
  assert.equal(m.env, 'local')
  assert.equal(m.sidekick, '0.41.0')
  assert.equal(m.startedAt, T + 10000)
  assert.equal(m.endedAt, T + 44000)
  assert.equal(m.durationMs, 34000)
  assert.deepEqual(m.totals, { tests: 4, passed: 3, failed: 1, inconclusive: 0, notRun: 0 })
  assert.equal(m.notRun, null)
  assert.deepEqual(m.tests.map((t) => t.n), [1, 2, 3, 4])
  assert.equal(m.tests[1].why, 'step 4: "Continue" — not found')
  assert.equal(m.tests[1].outcome, 'failed')
  assert.equal(m.tests[0].why, '')
  assert.deepEqual(m.tests[2].inputs, [{ name: 'todo_tab', value: 'Active' }])
  assert.deepEqual(Object.keys(m.tests[2]).sort(), ['dir', 'inputs', 'ms', 'n', 'outcome', 'recording', 'recordingId', 'recordingRow', 'recordingRows', 'runId', 'why'])
  assert.equal(m.tests[2].dir, 'tests/03-todos-inputs-row-1/')
  assert.equal(m.tests[2].recordingRow, 1)
  assert.equal(m.tests[2].recordingRows, 2)
  assert.equal(m.tests[0].runId, 'run_1')
  assert.equal(m.tests[0].recordingId, 'rec_14_1')

  const long = manifestOf({ detail: 'x'.repeat(400) })
  assert.ok(long.tests[1].why.length <= 160, String(long.tests[1].why.length))
  assert.match(long.tests[1].why, /^step 4: "Continue" — x+/)

  const stopped = manifestOf({ notRun: true })
  assert.deepEqual(stopped.tests[3], { n: 4, outcome: 'not-run', why: 'not run (stopped)' })
  assert.equal(stopped.totals.notRun, 1)
  assert.deepEqual(stopped.notRun, { tests: [4], reason: 'stopped' })
})

test('folderRunManifest: an aborted test and an inconclusive one have their own why', () => {
  const a = artifact(1, { name: 'A', outcome: 'aborted', abortReason: 'the page closed' })
  const b = artifact(2, { name: 'B', outcome: 'inconclusive' })
  const report = buildBatchReport({ batchId: 'batch_1', name: 'F', of: 2, artifacts: [a, b] })
  const m = folderRunManifest({ report, artifacts: [a, b], env: 'local', origin: '', user: '', version: '0.41.0', app: null })
  assert.equal(m.tests[0].why, 'aborted: the page closed')
  assert.equal(m.tests[1].why, 'no checkpoint applied')
  assert.deepEqual(m.totals, { tests: 2, passed: 0, failed: 1, inconclusive: 1, notRun: 0 })
})

test('folderRunSummary: the head, failed first, then every test; no ## Failed when nothing failed', () => {
  const m = manifestOf()
  const text = folderRunSummary(m)
  const lines = text.split('\n')
  assert.equal(lines[0], '# Folder run: Add todo regression')
  assert.match(lines[1], /^4 tests · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d · local · test.user@example\.com · 34 s · 3 passed · 1 failed$/)
  const failedAt = lines.indexOf('## Failed')
  const testsAt = lines.indexOf('## Tests')
  assert.ok(failedAt > 0 && testsAt > failedAt)
  const failed = lines.slice(failedAt + 1, testsAt).filter((l) => l.startsWith('- '))
  assert.deepEqual(failed, ['- 2 · Add todo · Work tab — step 4: "Continue" — not found · tests/02-add-todo-work-tab/summary.md'])
  const tests = lines.slice(testsAt + 1).filter((l) => l.startsWith('- '))
  assert.equal(tests.length, 4)
  assert.equal(tests[2], '- 3 · passed · Todos (inputs) · row 1 of 2 · todo_tab = Active · 4 s')
  assert.match(text, /Each folder under tests\/ is one test's run export/)

  const stopped = folderRunSummary(manifestOf({ notRun: true }))
  assert.match(stopped.split('\n')[1], / · 1 not run$/)
  assert.match(stopped, /^- 4 · not run \(stopped\)$/m)

  const passed = { ...m, totals: { ...m.totals, passed: 4, failed: 0 }, tests: m.tests.map((t) => ({ ...t, outcome: 'passed', why: '' })) }
  assert.ok(!folderRunSummary(passed).includes('## Failed'))
})

async function built(opts = {}) {
  const m = manifestOf(opts)
  const calls = []
  const out = await buildFolderRunZip({ manifest: m, partsOf: (t) => { calls.push(t.n); return partsFor(t) } })
  return { m, calls, out, files: readZip(out.buffer, { maxEntries: MAX_FOLDER_RUN_ENTRIES, maxBytes: 1e9 }) }
}

test('buildFolderRunZip: the layout — root manifest, shared/ once, each test\'s shared.json lists its own', async () => {
  const { m, out, files, calls } = await built()
  assert.equal(out.filename, `add-todo-regression-run-${har.stamp(m.endedAt)}.zip`)
  assert.equal(out.bytes, out.buffer.length)
  assert.deepEqual(calls, [1, 2, 3, 4])
  const names = [...files.keys()]
  assert.deepEqual(names.slice(0, 2), ['manifest.json', 'summary.md'])
  assert.deepEqual(JSON.parse(files.get('manifest.json')), m)
  assert.equal(names.filter((n) => n === `shared/replay/sheets/${S}.css`).length, 1)
  assert.ok(files.has(`shared/replay/fonts/${F}.woff2`))
  assert.deepEqual(JSON.parse(files.get('tests/01-overview-loads/replay/shared.json')), { files: [`replay/sheets/${S}.css`] })
  assert.deepEqual(JSON.parse(files.get('tests/02-add-todo-work-tab/replay/shared.json')), { files: [`replay/sheets/${S}.css`, `replay/fonts/${F}.woff2`] })
  assert.deepEqual(JSON.parse(files.get('tests/04-todos-inputs-row-2/replay/shared.json')), { files: [`replay/sheets/${S}.css`] })
  assert.ok(files.has('tests/02-add-todo-work-tab/replay/fonts.json'))
  assert.ok(!files.has('tests/03-todos-inputs-row-1/replay/shared.json'), 'a test with no replay has no shared.json (Review Focus 1)')
  assert.ok(files.has('tests/03-todos-inputs-row-1/run/artifact.json'))
  for (const name of names.filter((n) => n.startsWith('tests/'))) {
    const inner = name.replace(/^tests\/[^/]+\//, '')
    assert.ok(!SHARED_ENTRY.test(inner), name)
  }
  assert.match(files.get('summary.md').toString(), /^# Folder run: Add todo regression/)
})

test('testFiles: a test\'s own files re-rooted plus its shared ones, and nothing it did not use', async () => {
  const { files } = await built()
  const one = testFiles(files, 'tests/01-overview-loads/')
  assert.deepEqual([...one.keys()].sort(), ['manifest.json', `replay/sheets/${S}.css`, 'replay/events.json', 'replay/shared.json', 'run/artifact.json', 'summary.md'].sort())
  assert.equal(one.get(`replay/sheets/${S}.css`).toString(), '.a{color:red}')
  assert.ok(![...one.keys()].some((k) => k.startsWith('replay/fonts/')), 'no font for test 1 (Review Focus 2)')
  const two = testFiles(files, 'tests/02-add-todo-work-tab/')
  assert.equal(two.get(`replay/fonts/${F}.woff2`).toString(), 'wOF2')
  assert.throws(() => testFiles(files, '../x/'), /a test folder is tests\/<name>\//)
  assert.throws(() => testFiles(files, 'tests/a/b/'), /a test folder is tests\/<name>\//)
  const missing = new Map(files)
  missing.delete(`shared/replay/sheets/${S}.css`)
  assert.ok(!testFiles(missing, 'tests/01-overview-loads/').has(`replay/sheets/${S}.css`), 'a listed name missing from shared/ is left out')
})

test('buildFolderRunZip: a not-run test has no folder and partsOf is not called for it', async () => {
  const { files, calls } = await built({ notRun: true })
  assert.deepEqual(calls, [1, 2, 3])
  assert.ok(![...files.keys()].some((n) => n.startsWith('tests/04-')))
})

test('buildFolderRunZip: credentials are scrubbed in root files and in each test\'s text entries', async () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc'
  const m = manifestOf()
  m.title = `Add todo regression #id_token=${JWT}`
  const out = await buildFolderRunZip({
    manifest: m,
    partsOf: async (t) => ({ entries: [...(await partsFor(t)).entries, { name: 'run/leak.json', data: JSON.stringify({ url: `https://a.test/#id_token=${JWT}` }) }] })
  })
  const files = readZip(out.buffer, { maxEntries: MAX_FOLDER_RUN_ENTRIES, maxBytes: 1e9 })
  for (const [name, data] of files) {
    if (/\.(css|woff2)$/.test(name)) continue
    assert.ok(!data.toString().includes(JWT), name)
  }
  assert.ok(files.get('tests/01-overview-loads/run/leak.json').toString().includes('#id_token=[dropped]'))
})

test('readFolderRunManifest: the manifest for a folder-run zip, null for a run zip', async () => {
  const { m, out } = await built()
  assert.deepEqual(readFolderRunManifest(out.buffer), m)
  const { buildZip } = require('./zip')
  assert.equal(readFolderRunManifest(buildZip([{ name: 'manifest.json', data: '{"format":1,"kind":"run"}' }])), null)
})

test('buildFolderRunZip: a writer past its limits rejects with ZIP_TOO_LARGE', async () => {
  await assert.rejects(
    buildFolderRunZip({ manifest: manifestOf(), partsOf: partsFor, writerLimits: { maxEntries: 3 } }),
    (err) => err.code === 'ZIP_TOO_LARGE'
  )
})
