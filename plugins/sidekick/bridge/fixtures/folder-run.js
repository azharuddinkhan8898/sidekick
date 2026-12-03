// plugins/sidekick/bridge/fixtures/folder-run.js
// A real folder-run zip for tests (Plan 21): the folder "Add todo regression" of four tests, each a run
// export built by bundle.js bundleParts, zipped by folder-run-zip.js. Test 2 failed at step 4 with a
// console exception (its p1); test 4 can be left not run (stopped).
'use strict'
const har = require('../har')
const { bundleParts, buildBundle } = require('../bundle')
const { buildBatchReport } = require('../replay')
const { folderRunManifest, buildFolderRunZip } = require('../folder-run-zip')

const T = Date.UTC(2026, 9, 26, 10, 0, 0)
const FOLDER = { id: 'f_1', name: 'Add todo regression' }
const iso = (ms) => new Date(ms).toISOString()

function artifactOf(n, { name, outcome, steps, inputs = {}, recordingRow = 1, recordingRows = 1 }) {
  return {
    runId: `run_${n}`, recordingId: `rec_${n}`, name, outcome, inputs,
    startedAt: iso(T + n * 10000), finishedAt: iso(T + n * 10000 + 4000), steps,
    batch: { id: 'batch_1', row: n, of: 4, folder: FOLDER, recordingRow, recordingRows }
  }
}

function artifacts({ allPassed = false } = {}) {
  const ok = (n) => [{ n: 1, verb: 'click', target: { text: 'Go' }, label: 'Go', status: 'ok', startedAt: T + n * 10000 + 100, actedAt: T + n * 10000 + 200, endedAt: T + n * 10000 + 300 }]
  const failedSteps = [
    { n: 1, verb: 'click', target: { text: 'Add todo' }, label: 'Add todo', status: 'ok', startedAt: T + 20100, actedAt: T + 20200, endedAt: T + 20300 },
    { n: 4, verb: 'click', target: { text: 'Continue' }, label: '"Continue"', status: 'failed', reason: 'not found', startedAt: T + 21000, actedAt: T + 21100, endedAt: T + 21500 }
  ]
  return [
    artifactOf(1, { name: 'Overview loads', outcome: 'passed', steps: ok(1) }),
    artifactOf(2, { name: 'Add todo · Work tab', outcome: allPassed ? 'passed' : 'failed', steps: allPassed ? ok(2) : failedSteps }),
    artifactOf(3, { name: 'Todos (inputs)', outcome: 'passed', inputs: { todo_tab: 'Active' }, recordingRow: 1, recordingRows: 2, steps: ok(3) }),
    artifactOf(4, { name: 'Todos (inputs)', outcome: 'passed', inputs: { todo_tab: 'Done' }, recordingRow: 2, recordingRows: 2, steps: ok(4) })
  ]
}

// One test's run export, as GET /api/run/download would build it (no replay).
function runOpts(artifact) {
  const failed = artifact.outcome === 'failed'
  return {
    kind: 'run', name: artifact.runId, title: artifact.name, env: 'local', origin: 'http://local.test:3000', user: 'test.user@example.com',
    startedAt: Date.parse(artifact.startedAt), endedAt: Date.parse(artifact.finishedAt), version: '0.41.0',
    har: har.toHar([], { version: '0.41.0', actions: har.actionsFromRun(artifact.steps) }), steps: artifact.steps,
    console: { entries: failed ? [{ id: 'k1', at: Date.parse(artifact.startedAt) + 1150, level: 'exception', text: 'crypto.randomUUID is not a function' }] : [] },
    replayReason: 'replay.enabled is false',
    extra: [{ name: 'run/artifact.json', data: `${JSON.stringify(artifact, null, 2)}\n` }]
  }
}

async function folderRunZip({ allPassed = false, notRun = false } = {}) {
  const all = artifacts({ allPassed })
  const ran = notRun ? all.slice(0, 3) : all
  if (notRun) ran[2] = { ...ran[2], batch: { ...ran[2].batch, notRun: 'stopped' } }
  const report = buildBatchReport({ batchId: 'batch_1', name: FOLDER.name, of: 4, artifacts: ran })
  const manifest = folderRunManifest({ report, artifacts: ran, env: 'local', origin: 'http://local.test:3000', user: 'test.user@example.com', version: '0.41.0', app: null })
  const byRun = new Map(ran.map((a) => [a.runId, a]))
  const { buffer } = await buildFolderRunZip({ manifest, partsOf: async (t) => bundleParts(runOpts(byRun.get(t.runId))) })
  return { buffer, manifest, runZip: (runId) => buildBundle(runOpts(byRun.get(runId))).buffer }
}

module.exports = { folderRunZip, FOLDER, T }
