// player/fixtures/make.cjs
// Export zips for the player's tests, built by the bridge's own bundle.js so they're the real format
// (Plan 15 ruling 20). Nothing is committed: writeFixtures() builds run.zip, recording.zip, no-replay.zip,
// folder-run.zip and session.zip into fixtures/.generated/ before the tests run, and the long and privacy
// exports are built by the tests that need them.
'use strict'
const zlib = require('zlib')
const BRIDGE = '../../plugins/sidekick/bridge'
const { buildBundle, bundleParts } = require(`${BRIDGE}/bundle`)
const { buildBatchReport } = require(`${BRIDGE}/replay`)
const { folderRunManifest, buildFolderRunZip } = require(`${BRIDGE}/folder-run-zip`)
const har = require(`${BRIDGE}/har`)
const { hashOfSheet } = require(`${BRIDGE}/replay-store`)
const recordingFile = require(`${BRIDGE}/recording-file`)
const { sessionZip } = require(`${BRIDGE}/fixtures/session`)

const T = 1792490400000
const VERSION = '0.34.0'
const ORIGIN = 'http://local.test:3000'
const APP = { branch: 'feature/x', commit: 'abc1234', dirty: false }
const json = (value) => `${JSON.stringify(value, null, 2)}\n`

const MAIN_CSS = Array.from({ length: 400 }, (_, i) => `.tw-m-${i}{margin:${i}px}`).join('\n') + '\nh1{font-size:24px}'
const HOT_CSS = '.hot{color:green}'
const ADOPTED_CSS = '.a{color:red}\n@media (min-width: 1px) {\n  .b{color:blue}\n}'
const sheetsOf = (...texts) => new Map(texts.map((text) => [hashOfSheet(text), zlib.gzipSync(text)]))
const ref = (text) => `@sheet:${hashOfSheet(text)}`

const meta = (ts, href = `${ORIGIN}/en/app/overview`) => ({ type: 4, timestamp: ts, data: { href, width: 1280, height: 720 } })
const el = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, tagName, attributes, id, childNodes })
const text = (id, textContent, extra = {}) => ({ type: 3, textContent, id, ...extra })
function snapshot(ts, base, head, body) {
  return {
    type: 2, timestamp: ts,
    data: {
      node: { type: 0, id: base, childNodes: [
        { type: 1, name: 'html', publicId: '', systemId: '', id: base + 1 },
        el(base + 2, 'html', { lang: 'en' }, [el(base + 3, 'head', {}, head), el(base + 4, 'body', {}, body)])
      ] },
      initialOffset: { left: 0, top: 0 }
    }
  }
}

// A run whose checkpoint failed: a leading gap, two documents, all five @sheet places, a blocked frame, a
// 0 × 0 blocked panel host, a cross-origin frame and a masked input.
function runEvents() {
  const doc1 = snapshot(T + 1001, 1, [
    el(5, 'style', { _cssText: ref(MAIN_CSS) }),
    el(20, 'style', {}, [text(21, '.x{}', { isStyle: true })])
  ], [
    el(6, 'h1', {}, [text(7, 'Overview')]),
    el(8, 'input', { type: 'text', value: '*****' }),
    el(9, 'iframe', { class: 'payment-frame', rr_width: '300px', rr_height: '40px' }),
    el(10, 'div', { rr_width: '0px', rr_height: '0px' }),
    el(11, 'iframe', { rr_src: 'https://chat.example.test/' }),
    el(12, 'p', { class: 'b' }, [text(13, 'blue text')])
  ])
  return [
    meta(T + 1000), doc1,
    { type: 3, timestamp: T + 2500, data: {
      source: 0,
      adds: [
        { parentId: 4, nextId: null, node: el(30, 'style', { _cssText: ref(HOT_CSS) }) },
        { parentId: 20, nextId: null, node: text(31, ref(HOT_CSS), { isStyle: true }) }
      ],
      removes: [],
      attributes: [{ id: 5, attributes: { _cssText: ref(MAIN_CSS) } }],
      texts: [{ id: 21, value: ref(HOT_CSS) }]
    } },
    { type: 3, timestamp: T + 2600, data: { source: 15, id: 1, styleIds: [1], styles: [{ styleId: 1, rules: [], _sheet: hashOfSheet(ADOPTED_CSS) }] } },
    { type: 3, timestamp: T + 2900, data: { source: 2, type: 2, id: 6, x: 100, y: 80 } },
    meta(T + 6000, `${ORIGIN}/en/app/todos/1/edit`),
    snapshot(T + 6001, 100, [el(105, 'style', { _cssText: ref(MAIN_CSS) })], [el(106, 'h1', {}, [text(107, 'Something went wrong')])]),
    { type: 3, timestamp: T + 6500, data: { source: 3, id: 100, x: 0, y: 40 } }
  ]
}

const RUN_STEPS = [
  { n: 1, verb: 'navigate', label: '/en/app/overview', status: 'ok', startedAt: T + 1100, endedAt: T + 1150 },
  { n: 2, verb: 'click', label: 'Add todo', status: 'ok', startedAt: T + 2000, actedAt: T + 2900, endedAt: T + 3400 },
  { n: 3, verb: 'fill', label: 'New todo', status: 'ok', startedAt: T + 3400, actedAt: T + 3500, endedAt: T + 3900 },
  { n: 4, verb: 'checkpoint', label: 'Todo added', status: 'failed', reason: 'expected "Todo added" but the page shows "Something went wrong"', startedAt: T + 6200, actedAt: T + 6200, endedAt: T + 6800 },
  { n: 5, verb: 'click', label: 'Done', status: 'skipped' }
]
const RUN_CALLS = [
  { id: 'c1', requestTs: T + 1200, method: 'GET', url: `${ORIGIN}/api/boards`, status: 200, body: '{"boards":[{"id":"TODO-1001"}]}', responseHeaders: { 'content-type': 'application/json' }, timing: { startTime: T + 1200, requestStart: 1, responseStart: 40, responseEnd: 45 } },
  { id: 'c2', requestTs: T + 3100, method: 'POST', url: `${ORIGIN}/api/todos/create`, status: 500, requestHeaders: { 'content-type': 'application/json' }, postData: '{"boardId":"TODO-1001","cardNumber":"[dropped]"}', body: '{"error":"todo service unavailable"}', responseHeaders: { 'content-type': 'application/json' }, timing: { startTime: T + 3100, requestStart: 2, responseStart: 300, responseEnd: 305 } }
]
const RUN_CONSOLE = [
  { id: 'k1', at: T + 1300, level: 'log', text: 'boards loaded' },
  { id: 'k2', at: T + 3600, level: 'exception', text: "Cannot read properties of undefined (reading 'id')", stack: "TypeError: Cannot read properties of undefined (reading 'id')\n    at onSubmit (src/todos/AddTodo.js:42:7)" }
]
const CONTEXT = { takenAt: T + 7000, page: { url: `${ORIGIN}/en/app/todos/1/edit`, title: 'Edit Todo', viewport: { width: 1280, height: 720 } } }
const RECORDING = { format: recordingFile.FORMAT, version: recordingFile.VERSION, name: 'Add todo', steps: [{ n: 1, verb: 'navigate', url: `${ORIGIN}/en/app/overview` }] }

function runInputs() {
  const artifact = { runId: 'run_fixture_0001', recordingId: 'rec_fixture', name: 'Add todo', startedAt: new Date(T).toISOString(), finishedAt: new Date(T + 7000).toISOString(), outcome: 'failed', steps: RUN_STEPS, evidence: {} }
  return {
    kind: 'run', name: artifact.runId, title: 'Add todo', env: 'local', origin: ORIGIN, user: 'test.user@example.com',
    startedAt: T, endedAt: T + 7000, version: VERSION, app: APP,
    har: har.toHar(RUN_CALLS, { version: VERSION, title: 'Add todo', actions: har.actionsFromRun(RUN_STEPS) }),
    steps: RUN_STEPS, console: { entries: RUN_CONSOLE }, context: CONTEXT,
    replay: { events: runEvents(), sheets: sheetsOf(MAIN_CSS, HOT_CSS, ADOPTED_CSS), gaps: [{ from: T, to: T + 1000, reason: 'before the recording' }], startedAt: T + 1000 },
    extra: [{ name: 'run/artifact.json', data: json(artifact) }, { name: 'recording/recording.json', data: json(RECORDING) }]
  }
}

const runExport = () => buildBundle(runInputs())
const noReplayExport = () => buildBundle({ ...runInputs(), replay: null, replayReason: 'saved before screen recording' })

// A recording export (before Plan 20, which dropped them): its actions, as har.actionsFromRecording made them.
const actionsFromRecording = (steps) => steps
  .filter((step) => step && Number.isFinite(step.t))
  .map((step) => ({ n: step.n, verb: step.verb, label: har.actionLabel(step), startedAt: step.t, actedAt: step.t, source: 'recording' }))

function recordingExport() {
  const steps = [
    { n: 1, verb: 'navigate', url: `${ORIGIN}/en/app/overview`, t: T + 500 },
    { n: 2, verb: 'click', target: { text: 'Todos' }, t: T + 2000 },
    { n: 3, verb: 'click', target: { text: 'All Todos' }, t: T + 4000 }
  ]
  const calls = [{ id: 'c1', requestTs: T + 600, method: 'GET', url: `${ORIGIN}/api/todos`, status: 200, body: '[]', responseHeaders: { 'content-type': 'application/json' }, timing: { startTime: T + 600, requestStart: 1, responseStart: 20, responseEnd: 22 } }]
  return buildBundle({
    kind: 'recording', name: 'all-todos', title: 'All todos', env: 'local', origin: ORIGIN, user: 'test.user@example.com',
    startedAt: T, endedAt: T + 5000, version: VERSION, app: APP,
    har: har.toHar(calls, { version: VERSION, title: 'All todos', actions: actionsFromRecording(steps) }),
    console: { entries: [] }, context: CONTEXT,
    replay: { events: [meta(T), snapshot(T + 1, 1, [el(5, 'style', { _cssText: ref(MAIN_CSS) })], [el(6, 'h1', {}, [text(7, 'Todos')])])], sheets: sheetsOf(MAIN_CSS), gaps: [], startedAt: T },
    extra: [{ name: 'recording/recording.json', data: json(RECORDING) }]
  })
}

// A 20-minute session: a full copy each minute ("minute N"), one big shared sheet, a move and a click each
// second, and many console lines and calls (Review Focus 1 and 5).
function longExport({ minutes = 20, sheetBytes = 8 * 1024 * 1024, consoleEntries = 5000, calls = 1000 } = {}) {
  const rules = []
  let size = 0
  for (let i = 0; size < sheetBytes; i++) { const r = `.c${i}{padding:${i % 40}px}`; rules.push(r); size += r.length + 1 }
  const css = rules.join('\n')
  const span = minutes * 60000
  const events = []
  for (let m = 0; m < minutes; m++) {
    const at = T + m * 60000
    const base = (m + 1) * 1000
    events.push(meta(at), snapshot(at + 1, base, [el(base + 5, 'style', { _cssText: ref(css) })], [el(base + 6, 'h1', {}, [text(base + 7, `minute ${m}`)])]))
    for (let s = 1; s < 60; s++) {
      events.push({ type: 3, timestamp: at + s * 1000, data: { source: 1, positions: [{ x: s * 10, y: 80, id: base + 6, timeOffset: 0 }] } })
      events.push({ type: 3, timestamp: at + s * 1000 + 500, data: { source: 2, type: 2, id: base + 6, x: s * 10, y: 80 } })
    }
  }
  const ring = Array.from({ length: Math.floor(span / 10000) }, (_, i) => ({ verb: 'click', label: `button ${i + 1}`, target: { text: `button ${i + 1}` }, at: T + i * 10000 + 500 }))
  const entries = Array.from({ length: calls }, (_, i) => {
    const at = T + Math.floor((i * span) / calls)
    return { id: `c${i + 1}`, requestTs: at, method: 'GET', url: `${ORIGIN}/api/item/${i + 1}`, status: i % 10 === 9 ? 404 : 200, body: '{}', responseHeaders: { 'content-type': 'application/json' }, timing: { startTime: at, requestStart: 1, responseStart: 20, responseEnd: 25 } }
  })
  const consoleList = Array.from({ length: consoleEntries }, (_, i) => ({ id: `k${i + 1}`, at: T + Math.floor((i * span) / consoleEntries), level: i % 50 === 49 ? 'error' : 'log', text: `line ${i + 1}` }))
  return buildBundle({
    kind: 'session', title: 'Sidekick session', env: 'local', origin: ORIGIN, user: 'test.user@example.com',
    startedAt: T, endedAt: T + span, version: VERSION, app: APP,
    har: har.toHar(entries, { version: VERSION, title: 'Sidekick session', actions: har.actionsFromSession(ring) }),
    console: { entries: consoleList }, context: CONTEXT,
    replay: { events, sheets: sheetsOf(css), gaps: [], startedAt: T }
  })
}

// One page whose image, linked stylesheet and font all point at `origin`: the player must fetch none.
function privacyExport(origin) {
  const fontCss = `@font-face { font-family: p; src: url(${origin}/probe.woff2) } body { font-family: p }`
  const events = [
    meta(T),
    snapshot(T + 1, 1, [
      el(5, 'link', { rel: 'stylesheet', href: `${origin}/probe.css` }),
      el(6, 'style', { _cssText: fontCss })
    ], [
      el(7, 'h1', {}, [text(8, 'Privacy probe')]),
      el(9, 'img', { src: `${origin}/probe.png`, width: '20', height: '20' })
    ]),
    { type: 3, timestamp: T + 3000, data: { source: 3, id: 1, x: 0, y: 10 } }
  ]
  return buildBundle({
    kind: 'session', title: 'Sidekick session', env: 'local', origin: ORIGIN, user: '',
    startedAt: T, endedAt: T + 4000, version: VERSION, app: null,
    har: har.toHar([], { version: VERSION, title: 'Sidekick session' }), console: { entries: [] },
    replay: { events, sheets: new Map(), gaps: [], startedAt: T }
  })
}

// Plan 15b: one page whose heading uses a font the export carries (replay.fonts), at a URL nothing serves.
const FONT_URL = `${ORIGIN}/static/media/sk.ttf`
function fontExport(fontBytes) {
  const fontCss = `@font-face { font-family: SkFont; src: url("${FONT_URL}") format("truetype") } h1 { font-family: SkFont, serif }`
  const events = [
    meta(T),
    snapshot(T + 1, 1, [el(5, 'style', { _cssText: fontCss })], [el(7, 'h1', {}, [text(8, 'Font probe')])]),
    { type: 3, timestamp: T + 3000, data: { source: 3, id: 1, x: 0, y: 10 } }
  ]
  const { createHash } = require('crypto')
  const hash = createHash('sha256').update(fontBytes).digest('hex').slice(0, 32)
  return buildBundle({
    kind: 'session', title: 'Sidekick session', env: 'local', origin: ORIGIN, user: '',
    startedAt: T, endedAt: T + 4000, version: VERSION, app: null,
    har: har.toHar([], { version: VERSION, title: 'Sidekick session' }), console: { entries: [] },
    replay: { events, sheets: new Map(), gaps: [], startedAt: T, fonts: [{ url: FONT_URL, hash, contentType: 'font/ttf', data: fontBytes }] }
  })
}

// Final review I1: an F5 as rrweb records it — the second document's ids restart, so id 7 names the old page's
// h1 first and the new page's paragraph after.
function reloadExport() {
  const events = [
    meta(T),
    snapshot(T + 1, 1, [], [el(6, 'main', {}, [el(7, 'h1', {}, [text(8, 'Before reload')])])]),
    meta(T + 5000),
    snapshot(T + 5001, 1, [], [el(6, 'div', {}, [el(7, 'p', {}, [text(8, 'After reload')])])]),
    { type: 3, timestamp: T + 8000, data: { source: 3, id: 1, x: 0, y: 10 } }
  ]
  return buildBundle({
    kind: 'session', title: 'Sidekick session', env: 'local', origin: ORIGIN, user: '',
    startedAt: T, endedAt: T + 9000, version: VERSION, app: null,
    har: har.toHar([], { version: VERSION, title: 'Sidekick session' }), console: { entries: [] },
    replay: { events, sheets: new Map(), gaps: [], startedAt: T }
  })
}

// Plan 21: a folder run of three tests, by the bridge's own folder-run-zip.js — run.zip's parts (passed, with
// a replay), the no-replay export's parts (failed), and a third test stopped before it ran.
const FOLDER = { id: 'f_fixture', name: 'Add todo regression' }
function folderRunArtifacts() {
  const at = (ms) => new Date(T + ms).toISOString()
  const tag = (row) => ({ id: 'batch_fixture', row, of: 3, folder: FOLDER, recordingRow: 1, recordingRows: 1 })
  return [
    { runId: 'run_fixture_0001', recordingId: 'rec_fixture', name: 'Add todo', startedAt: at(0), finishedAt: at(7000), outcome: 'passed', inputs: {}, steps: [{ n: 1, verb: 'navigate', label: 'Overview', status: 'ok' }], batch: tag(1) },
    { runId: 'run_fixture_0002', recordingId: 'rec_overview', name: 'Overview loads', startedAt: at(8000), finishedAt: at(15000), outcome: 'failed', inputs: {}, steps: [{ n: 2, verb: 'click', label: '"Continue"', status: 'failed', reason: 'not found' }], batch: { ...tag(2), notRun: 'stopped' } }
  ]
}
async function folderRunExport() {
  const artifacts = folderRunArtifacts()
  const report = buildBatchReport({ batchId: 'batch_fixture', name: FOLDER.name, of: 3, artifacts })
  const manifest = folderRunManifest({ report, artifacts, env: 'local', origin: ORIGIN, user: 'test.user@example.com', version: VERSION, app: APP })
  const parts = { run_fixture_0001: () => bundleParts(runInputs()), run_fixture_0002: () => bundleParts({ ...runInputs(), replay: null, replayReason: 'saved before screen recording' }) }
  return buildFolderRunZip({ manifest, partsOf: async (test) => parts[test.runId]() })
}

// Every committed-shape fixture the tests read by name, written into `dir` (fixtures/.generated/ by default).
const GENERATED = require('path').join(__dirname, '.generated')
async function writeFixtures(dir = GENERATED) {
  const fs = require('fs')
  const path = require('path')
  fs.mkdirSync(dir, { recursive: true })
  const zips = {
    'run.zip': runExport().buffer,
    'recording.zip': recordingExport().buffer,
    'no-replay.zip': noReplayExport().buffer,
    'folder-run.zip': (await folderRunExport()).buffer,
    'session.zip': sessionZip()
  }
  for (const [name, buffer] of Object.entries(zips)) fs.writeFileSync(path.join(dir, name), buffer)
  return dir
}

module.exports = { T, GENERATED, writeFixtures, runExport, folderRunExport, recordingExport, noReplayExport, longExport, privacyExport, fontExport, reloadExport, MAIN_CSS, HOT_CSS, ADOPTED_CSS }
