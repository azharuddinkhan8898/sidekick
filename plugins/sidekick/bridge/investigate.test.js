// plugins/sidekick/bridge/investigate.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const har = require('./har')
const { buildBundle, readBundle } = require('./bundle')
const investigate = require('./investigate')

const T = Date.UTC(2026, 9, 21, 9, 0, 0)
const SOURCE = '/tmp/x/run_x.zip'

const call = (id, at, { method = 'GET', url = 'http://local.test:3000/api/stats', status = 200, ...rest } = {}) => ({
  id, requestTs: T + at, method, url, status, timing: { startTime: T + at, requestStart: 1, responseStart: 5, responseEnd: 9 }, ...rest
})
const steps = () => [
  { n: 1, verb: 'click', target: { text: 'Add todo' }, status: 'ok', startedAt: T + 1000, actedAt: T + 1100, endedAt: T + 1500 },
  { n: 2, verb: 'click', target: { text: 'Save' }, status: 'ok', startedAt: T + 2000, actedAt: T + 2100, endedAt: T + 2500 }
]

// A run bundle, built and read back the way `investigate` gets one.
function bundleOf({ consoleEntries = [], calls = [], runSteps = steps(), harComment = '', manifestExtra = {}, extra = [] } = {}) {
  const actions = har.actionsFromRun(runSteps)
  const built = har.toHar(calls, { version: '0.36.0', actions, comment: harComment })
  const { buffer } = buildBundle({
    kind: 'run', name: 'run_x', title: 'Add todo', env: 'local', origin: 'http://local.test:3000', user: 'test.user',
    startedAt: T, endedAt: T + 10000, version: '0.36.0', app: { branch: 'b', commit: 'abc1234', dirty: false },
    har: built, steps: runSteps, console: { entries: consoleEntries }, extra
  })
  const bundle = readBundle(buffer)
  if (Object.keys(manifestExtra).length) Object.assign(bundle.manifest, manifestExtra)
  return bundle
}

const warn = (id, at, text) => ({ id, at: T + at, level: 'error', text, stack: 'at Warn (react-dom.development.js:1)' })
const mixed = () => bundleOf({
  consoleEntries: [
    warn('k1', 1200, 'Warning: Each child in a list should have a unique "key" prop.%s'),
    { id: 'k2', at: T + 2200, level: 'exception', text: 'crypto.randomUUID is not a function', stack: 'TypeError: crypto.randomUUID is not a function\n    at id (src/a.js:1:1)' },
    warn('k3', 2300, 'Warning: Each child in a list should have a unique "key" prop.%s'),
    warn('k4', 2400, 'Warning: Cannot update a component while rendering a different component')
  ],
  calls: [call('c1', 1150, { method: 'POST', url: 'http://local.test:3000/api/board', status: 500, body: '{"error":"x"}' })]
})

test('index: header, real problems first, warnings folded, a next hint', () => {
  const out = investigate.render(mixed(), { view: 'index' }, { source: SOURCE })
  const lines = out.trimEnd().split('\n')
  assert.ok(lines[0].startsWith('Run: Add todo · local · test.user'), lines[0])
  assert.match(out, /abc1234/)
  const exception = out.indexOf('crypto.randomUUID is not a function')
  const callAt = out.indexOf('POST /api/board → 500')
  assert.ok(exception > 0 && callAt > exception, out)
  assert.match(out, /3 dev warnings in 2 kinds — `--warnings` to list/)
  assert.doesNotMatch(out, /Warning: /)
  assert.ok(lines[lines.length - 1].startsWith(`Next: sidekick investigate ${SOURCE} --problem p`), lines[lines.length - 1])
  assert.match(out, /after 2 · click "Save"/, 'the action before the exception')
})

test('index: no problems', () => {
  const out = investigate.render(bundleOf(), { view: 'index' }, { source: SOURCE })
  assert.match(out, /No problems\./)
  assert.match(out.trimEnd().split('\n').pop(), /--timeline/)
})

test('index: at most 20 real groups, then a count', () => {
  const consoleEntries = Array.from({ length: 25 }, (_, i) => ({ id: `k${i + 1}`, at: T + 100 + i, level: 'exception', text: `boom ${i + 1}` }))
  const out = investigate.render(bundleOf({ consoleEntries }), { view: 'index' }, { source: SOURCE })
  assert.equal(out.split('\n').filter((l) => / · exception · /.test(l)).length, 20)
  assert.match(out, /5 more — `--problems` lists them all/)
})

test('index: the HAR comment and a page console are said', () => {
  const comment = 'saved before HAR capture: no headers, timing or failed requests'
  const out = investigate.render(bundleOf({ harComment: comment, manifestExtra: { consoleSource: 'page' } }), { view: 'index' }, { source: SOURCE })
  assert.ok(out.includes(comment), out)
  assert.match(out, /console: the page's last lines at the failure, not the whole run/)
})

test('--problems lists every real group; --warnings every dev-warning group with its ids', () => {
  const consoleEntries = [
    ...Array.from({ length: 25 }, (_, i) => ({ id: `k${i + 1}`, at: T + 100 + i, level: 'exception', text: `boom ${i + 1}` })),
    ...Array.from({ length: 5 }, (_, i) => warn(`k${30 + i}`, 3000 + i, 'Warning: same one')),
    warn('k40', 4000, 'Warning: other one')
  ]
  const bundle = bundleOf({ consoleEntries })
  const all = investigate.render(bundle, { view: 'problems' }, { source: SOURCE })
  assert.equal(all.split('\n').filter((l) => / · exception · /.test(l)).length, 25)
  assert.doesNotMatch(all, /Warning: /)
  const warnings = investigate.render(bundle, { view: 'warnings' }, { source: SOURCE })
  assert.match(warnings, /p26, p27, p28, p29, p30 ×5 · .*Warning: same one/)
  assert.match(warnings, /p31 · .*Warning: other one/)
  assert.doesNotMatch(warnings, /boom/)
  assert.match(warnings.trimEnd().split('\n').pop(), /^Next: sidekick investigate .* --problem p26$/)
})

// Task 3: the detail views.
const { clock } = require('./bundle-summary')
// A whole JWT: the redactor drops tokens by their shape, and the fixture's `eyJhbGciOi.x.y` is too short to be one.
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlLXNpZw'

// A run whose step 5 failed (its screenshot only in the zip), an exception with a token in its stack, a call
// that failed with a 20,000-character body, and twelve console lines in all.
// 20,000 characters of prose (a run of one letter reads as base64 and is dropped whole).
const BODY = 'todo not found. '.repeat(1250)
function detailed() {
  const runSteps = [
    ...steps(),
    { n: 5, verb: 'click', target: { text: 'Go' }, status: 'failed', reason: 'no element matched "Go"', observed: 'nothing', screenshot: '/nowhere/run_x/05.png', startedAt: T + 3000, actedAt: T + 3100, endedAt: T + 3500 }
  ]
  const consoleEntries = Array.from({ length: 12 }, (_, i) => ({ id: `k${i + 1}`, at: T + 500 + i * 400, level: i % 3 === 0 ? 'warning' : 'log', text: `line ${i + 1}` }))
  consoleEntries[1] = { id: 'k2', at: T + 900, level: 'exception', text: 'boom', stack: `Error: boom ${JWT}\n    at go (src/go.js:1:1)` }
  consoleEntries[6] = { id: 'k7', at: T + 2900, level: 'error', text: 'seven\nsecond line', stack: 'at seven (src/seven.js:7:7)' }
  const calls = [call('c1', 2150, {
    method: 'POST', url: 'http://local.test:3000/api/board', status: 500,
    requestHeaders: { authorization: 'Bearer abcdef', 'content-type': 'text/plain' }, postData: 'board=1',
    responseHeaders: { 'content-type': 'text/plain' }, body: BODY
  })]
  const artifact = { runId: 'run_x', steps: runSteps }
  return bundleOf({
    runSteps, consoleEntries, calls,
    extra: [{ name: 'run/artifact.json', data: JSON.stringify(artifact) }, { name: 'run/05.png', data: Buffer.from('png') }]
  })
}
const idOf = (bundle, kind) => bundle.manifest.problems.find((p) => p.kind === kind).id
const view = (bundle, query) => investigate.render(bundle, query, { source: SOURCE })

test('--problem: a failed step shows expected vs observed and its screenshot', () => {
  const bundle = detailed()
  const out = view(bundle, { view: 'problem', id: idOf(bundle, 'step') })
  assert.match(out, /no element matched "Go"/)
  assert.match(out, /observed: nothing/)
  assert.match(out, /screenshot: run\/05\.png/)
  assert.deepEqual(investigate.stepShot(bundle, 5), { file: 'run/05.png' })
})

test('--problem: an exception shows its whole stack, redacted', () => {
  const bundle = detailed()
  const out = view(bundle, { view: 'problem', id: idOf(bundle, 'exception') })
  assert.match(out, /at go \(src\/go\.js:1:1\)/)
  assert.doesNotMatch(out, /eyJhbGciOi/)
  assert.match(out, /dropped\]/)
})

test('--problem: a call problem prints the call view', () => {
  const bundle = detailed()
  const problem = bundle.manifest.problems.find((p) => p.kind === 'call')
  assert.equal(view(bundle, { view: 'problem', id: problem.id }), view(bundle, { view: 'call', id: problem.ref.id }))
})

test('--call: method, URL, status, headers and bodies, cut at 8 KB unless --full', () => {
  const bundle = detailed()
  const out = view(bundle, { view: 'call', id: 'c1' })
  assert.match(out, /POST http:\/\/local\.test:3000\/api\/board → 500/)
  assert.match(out, /authorization: \[dropped\]/)
  assert.doesNotMatch(out, /abcdef/)
  assert.match(out, /board=1/)
  assert.ok(out.includes(`${BODY.slice(0, 8192)}\n… 11808 more characters — --full`), 'cut at 8 KB')
  assert.ok(!out.includes(BODY.slice(0, 8193)))
  const full = view(bundle, { view: 'call', id: 'c1', full: true })
  assert.ok(full.includes(BODY))
  assert.doesNotMatch(full, /more characters/)
})

test('--console: lists 40 lines, then a count', () => {
  const consoleEntries = Array.from({ length: 50 }, (_, i) => ({ id: `k${i + 1}`, at: T + i * 10, level: 'log', text: `line ${i + 1}` }))
  const out = view(bundleOf({ consoleEntries }), { view: 'console' })
  const lines = out.split('\n').filter((l) => /^k\d+ · /.test(l))
  assert.equal(lines.length, 40)
  assert.match(lines[0], /^k1 · \+0\.0s · \d\d:\d\d:\d\d\.\d{3} · log · line 1$/)
  assert.match(out, /10 more/)
})

test('--console --level error keeps error and exception only', () => {
  const out = view(detailed(), { view: 'console', level: 'error' })
  const ids = out.split('\n').filter((l) => /^k\d+ · /.test(l)).map((l) => l.split(' ')[0])
  assert.deepEqual(ids, ['k2', 'k7'])
})

test('--console --around p2 keeps lines within ±5 s of p2\'s time', () => {
  const consoleEntries = [
    { id: 'k1', at: T, level: 'log', text: 'far before' },
    { id: 'k2', at: T + 10000, level: 'exception', text: 'the one' },
    { id: 'k3', at: T + 14000, level: 'log', text: 'near' },
    { id: 'k4', at: T + 16000, level: 'log', text: 'far after' }
  ]
  const bundle = bundleOf({ consoleEntries })
  const p = bundle.manifest.problems[0].id
  const ids = view(bundle, { view: 'console', around: p }).split('\n').filter((l) => /^k\d+ · /.test(l)).map((l) => l.split(' ')[0])
  assert.deepEqual(ids, ['k2', 'k3'])
})

test('--console k7 prints k7\'s whole text and stack', () => {
  const out = view(detailed(), { view: 'console', id: 'k7' })
  assert.match(out, /seven\nsecond line/)
  assert.match(out, /at seven \(src\/seven\.js:7:7\)/)
})

test('--timeline --from 2s --to 4s keeps the lines of the actions that acted then', () => {
  const out = view(detailed(), { view: 'timeline', from: '2s', to: '4s' })
  assert.match(out, / 2 · click "Save"/)
  assert.match(out, / 5 · click "Go"/)
  assert.doesNotMatch(out, / 1 · click "Add todo"/)
})

test('--timeline: at most 80 lines', () => {
  const runSteps = Array.from({ length: 100 }, (_, i) => ({ n: i + 1, verb: 'click', target: { text: `b${i + 1}` }, status: 'ok', startedAt: T + i * 10, actedAt: T + i * 10 + 1, endedAt: T + i * 10 + 5 }))
  const out = view(bundleOf({ runSteps }), { view: 'timeline' })
  assert.equal(out.split('\n').filter((l) => /^ *- /.test(l)).length, 80)
  assert.match(out, /20 more lines/)
})

test('Review Focus 2: an id or a time that isn\'t in the export says what is there', () => {
  const bundle = detailed()
  const n = bundle.manifest.problems.length
  assert.throws(() => view(bundle, { view: 'problem', id: 'p99' }), { name: 'InvestigateError', message: `no problem p99 — this export has p1–p${n}` })
  assert.throws(() => view(bundle, { view: 'call', id: 'c999' }), { message: 'no call c999 — `--problems` lists the failed ones; every call is in network.har' })
  assert.throws(() => view(bundle, { view: 'console', id: 'k999' }), { message: 'no console line k999 — this export has k1–k12' })
  const out = view(bundle, { view: 'console', around: '23:59:59' })
  assert.ok(out.includes(`no console lines between ${clock(new Date(new Date(T).setHours(23, 59, 54, 0)).getTime())} and `), out)
  assert.ok(out.includes(`— the export covers ${clock(T)}–${clock(T + 10000)}`), out)
  assert.throws(() => view(bundle, { view: 'console', around: 'tomorrow' }), (err) => err instanceof investigate.InvestigateError && /p3/.test(err.message) && /12s/.test(err.message) && /14:38:01/.test(err.message))
})

test('parseTime: a problem id, seconds from the start, or a clock time on the start\'s date', () => {
  const bundle = detailed()
  const p = bundle.manifest.problems[0]
  assert.equal(investigate.parseTime(p.id, bundle), p.at)
  assert.equal(investigate.parseTime('12s', bundle), T + 12000)
  assert.equal(investigate.parseTime('12.5s', bundle), T + 12500)
  const d = new Date(T)
  d.setHours(14, 38, 1, 120)
  assert.equal(investigate.parseTime('14:38:01.120', bundle), d.getTime())
})

test('final M3: a time past the clock is refused with what the export covers', () => {
  const bundle = detailed()
  assert.throws(() => view(bundle, { view: 'console', around: '99:00:00' }), (err) => err.name === 'InvestigateError' && err.message.includes(`the export covers ${clock(T)}–${clock(T + 10000)}`) && /12s/.test(err.message))
})

// Plan 20 (spec §5.5, ruling 19): a recording file or a folder zip says what it is, as the player does.
test('readExport: a lean recording zip and a folder zip each get their one sentence', () => {
  const { buildZip } = require('./zip')
  const recording = buildZip([
    { name: 'recording.json', data: '{"format":"sidekick-recording","version":1,"name":"x","steps":[]}' },
    { name: 'images/1.png', data: Buffer.from([0x89, 0x50]) }
  ])
  assert.throws(() => investigate.readExport(recording, 'pay.recording.zip'), {
    name: 'InvestigateError', message: "pay.recording.zip: This is a recording, not an export: run it in Sidekick and open the run's zip."
  })
  const folder = buildZip([
    { name: 'folder.json', data: '{"format":"sidekick-folder","version":1,"name":"F","recordings":[]}' },
    { name: 'recordings/01-a/recording.json', data: '{}' }
  ])
  assert.throws(() => investigate.readExport(folder, 'f.folder.zip'), {
    name: 'InvestigateError', message: 'f.folder.zip: This is a folder of recordings, not an export: import it in Sidekick.'
  })
  assert.throws(() => investigate.readExport(buildZip([{ name: 'x.txt', data: 'hi' }]), 'x.zip'), { message: 'x.zip is not a Sidekick export (no manifest.json)' })
  assert.throws(() => investigate.readExport(Buffer.from('{"format":"sidekick-recording","version":2,"name":"x","steps":[]}'), 'pay.recording.json'), {
    message: "pay.recording.json: This is a recording, not an export: run it in Sidekick and open the run's zip."
  })
  assert.throws(() => investigate.readExport(Buffer.from('{"steps":[]}'), 'r.json'), { message: 'r.json is not a zip file — investigate reads a Sidekick export (.zip)' })
})

// Plan 21 ruling 7: a folder run — its index, failed first, then one test at a time.
test.describe('a folder run (Plan 21)', () => {
  const { folderRunZip } = require('./fixtures/folder-run')
  const { buildZip } = require('./zip')

  test('folderIndex: the head, failed first, then run order by outcome, and the next --test', async () => {
    const { manifest } = await folderRunZip()
    const lines = investigate.folderIndex(manifest, 'x.zip').trimEnd().split('\n')
    assert.equal(lines[0], 'Folder run: Add todo regression · local · test.user@example.com')
    assert.match(lines[1], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d · 34 s · Sidekick 0\.41\.0$/)
    assert.equal(lines[2], '4 tests: 3 passed · 1 failed')
    const at = lines.indexOf('Failed first:')
    assert.ok(at > 0, lines.join('\n'))
    const listed = lines.slice(at + 1).filter((l) => l.startsWith('  '))
    assert.deepEqual(listed.map((l) => l.trim().split(' · ')[0]), ['2', '1', '3', '4'])
    assert.equal(listed[0], '  2 · failed · Add todo · Work tab · 4 s · step 4: "Continue" — not found · run_2')
    assert.equal(listed[2], '  3 · passed · Todos (inputs) · row 1 of 2 · 4 s · run_3')
    assert.equal(lines[lines.length - 1], 'Next: sidekick investigate x.zip --test 2')
  })

  test('folderIndex: nothing failed → Tests: and --test 1; a not-run test is last', async () => {
    const passed = await folderRunZip({ allPassed: true })
    const out = investigate.folderIndex(passed.manifest, 'x.zip')
    assert.match(out, /^Tests:$/m)
    assert.doesNotMatch(out, /Failed first:/)
    assert.match(out.trimEnd(), /Next: sidekick investigate x\.zip --test 1$/)
    const stopped = await folderRunZip({ notRun: true })
    const lines = investigate.folderIndex(stopped.manifest, 'x.zip').trimEnd().split('\n').filter((l) => l.startsWith('  '))
    assert.equal(lines[lines.length - 1], '  4 · not run (stopped)')
    assert.match(investigate.folderIndex(stopped.manifest, 'x.zip'), /^4 tests: 2 passed · 1 failed · 1 not run$/m)
  })

  test('readExport on a folder-run zip: the manifest, and test(k) reads that test without replay/ or shared/', async () => {
    const { buffer, manifest } = await folderRunZip()
    const exp = investigate.readExport(buffer, 'x.zip')
    assert.equal(exp.folderRun, true)
    assert.deepEqual(exp.manifest, manifest)
    const two = exp.test(2)
    assert.ok(![...two.files.keys()].some((n) => n.startsWith('replay/') || n.startsWith('shared/')))
    const lines = investigate.render(two, { view: 'index' }, { source: 'x.zip --test 2' }).trimEnd().split('\n')
    assert.ok(lines[0].startsWith('Run: Add todo · Work tab · '), lines[0])
    assert.equal(lines[lines.length - 1], 'Next: sidekick investigate x.zip --test 2 --problem p2')
  })

  test('testOf: a number from 1 to N; a not-run test says why', async () => {
    const { manifest } = await folderRunZip()
    assert.equal(investigate.testOf(manifest, '2').runId, 'run_2')
    assert.equal(investigate.testOf(manifest, 3).n, 3)
    for (const bad of [9, '0', 'x', '2.5', '']) {
      assert.throws(() => investigate.testOf(manifest, bad), (e) => e instanceof investigate.InvestigateError && e.message === '--test takes a test number (1–4)', String(bad))
    }
    const stopped = await folderRunZip({ notRun: true })
    assert.throws(() => investigate.testOf(stopped.manifest, 4), /^InvestigateError: test 4 was not run \(stopped\)$/)
  })

  test('a root manifest of a folder-run format this Sidekick can\'t read is refused in one line', () => {
    const zip = (m) => buildZip([{ name: 'manifest.json', data: JSON.stringify(m) }])
    assert.throws(() => investigate.readExport(zip({ format: 3, kind: 'folder-run', tests: [] }), 'y.zip'),
      (e) => e instanceof investigate.InvestigateError && e.message === 'y.zip is a folder run this Sidekick can\'t read (format 3) — update the plugin')
    assert.throws(() => investigate.readExport(zip({ format: 2, kind: 'run' }), 'y.zip'), /folder run this Sidekick can't read \(format 2\)/)
    assert.throws(() => investigate.readExport(zip({ format: 2, kind: 'folder-run' }), 'y.zip'), /folder run this Sidekick can't read \(format 2\)/)
  })
})
