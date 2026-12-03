// plugins/sidekick/bridge/runs.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createRuns, MAX_RUNS } = require('./runs')

const tmpStore = (over = {}) => createRuns({
  dir: fs.mkdtempSync(path.join(os.tmpdir(), 'devchat-runs-')),
  ...over
})

describe('runs store', () => {
  test('create writes a running artifact with an id and a start time', () => {
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'todos' })
    assert.match(artifact.runId, /^run_/)
    assert.equal(artifact.outcome, 'running')
    assert.equal(artifact.finishedAt, null)
    assert.deepEqual(artifact.steps, [])
    assert.ok(artifact.startedAt)
    assert.deepEqual(store.get(artifact.runId), artifact)
  })

  test('an artifact is written 0600 — it carries observed page text', () => {
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'todos' })
    const file = path.join(store.dir, artifact.runId, 'artifact.json')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  })

  test('save round-trips the whole artifact', () => {
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'todos' })
    artifact.outcome = 'failed'
    artifact.finishedAt = '2026-08-13T14:40:00.000Z'
    artifact.steps = [{ n: 1, verb: 'click', status: 'ok', ms: 142 }]
    store.save(artifact)
    assert.deepEqual(store.get(artifact.runId), artifact)
  })

  test('get returns null for an unknown run rather than throwing', () => {
    assert.equal(tmpStore().get('run_nope'), null)
  })

  test('ids are chronological, so latest is the newest run', () => {
    // run ids are time-prefixed for exactly this reason: a bare random hex would sort arbitrarily and
    // `latest()` would return whichever run happened to have a low first byte.
    const store = tmpStore()
    const first = store.create({ recordingId: 'r_1', name: 'a' })
    const second = store.create({ recordingId: 'r_1', name: 'b' })
    const ids = store.ids()
    assert.deepEqual(ids, [first.runId, second.runId].sort())
    assert.equal(store.latest().runId, second.runId)
  })

  test('latest is null when nothing has run', () => {
    assert.equal(tmpStore().latest(), null)
  })

  test('rapid creates in same millisecond maintain creation order without sort', () => {
    // This test ensures that ids created in a tight loop (likely same millisecond)
    // maintain creation order via monotonic counter, not relying on sort() correctness
    const store = tmpStore()
    const created = []
    for (let i = 0; i < 10; i += 1) {
      created.push(store.create({ recordingId: 'r_1', name: `run${i}` }))
    }
    const ids = store.ids()
    // Assert ids are in creation order, not just any sorted order
    const createdIds = created.map((a) => a.runId)
    assert.deepEqual(ids, createdIds)
  })

  test('shotPath is zero-padded per step and its directory exists', () => {
    const store = tmpStore()
    const { runId } = store.create({ recordingId: 'r_1', name: 'a' })
    const shot = store.shotPath(runId, 7)
    assert.equal(path.basename(shot), '07.png')
    assert.ok(fs.existsSync(path.dirname(shot)))
  })

  test('applyReview merges the agent verdicts onto the matching steps only', () => {
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'a' })
    artifact.steps = [
      { n: 4, verb: 'checkpoint', review: 'pending' },
      { n: 6, verb: 'checkpoint', review: 'pending' }
    ]
    store.save(artifact)

    const updated = store.applyReview(artifact.runId, [
      { n: 4, review: 'passed' },
      { n: 6, review: 'inconclusive', comment: 'no screenshot of the total' },
      { n: 99, review: 'passed' } // a step that does not exist must be ignored, not created
    ])
    assert.equal(updated.steps.find((s) => s.n === 4).review, 'passed')
    assert.equal(updated.steps.find((s) => s.n === 6).review, 'inconclusive')
    assert.equal(updated.steps.find((s) => s.n === 6).reviewComment, 'no screenshot of the total')
    assert.equal(updated.steps.length, 2)
  })

  test('applyReview persists, and returns null for an unknown run', () => {
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'a' })
    artifact.steps = [{ n: 1, verb: 'checkpoint', review: 'pending' }]
    store.save(artifact)
    store.applyReview(artifact.runId, [{ n: 1, review: 'failed' }])
    assert.equal(store.get(artifact.runId).steps[0].review, 'failed')
    assert.equal(store.applyReview('run_nope', []), null)
  })

  test('a missing review verdict defaults to inconclusive rather than passed', () => {
    // The safe direction: an unjudged note must never read as a pass.
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'a' })
    artifact.steps = [{ n: 1, verb: 'checkpoint', review: 'pending' }]
    store.save(artifact)
    const updated = store.applyReview(artifact.runId, [{ n: 1 }])
    assert.equal(updated.steps[0].review, 'inconclusive')
  })

  test('applyAnalysis persists a free-form write-up with a timestamp', () => {
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'a' })
    const updated = store.applyAnalysis(artifact.runId, 'the click hit a stale node after the SPA route changed')
    assert.equal(updated.analysis.text, 'the click hit a stale node after the SPA route changed')
    assert.ok(updated.analysis.at, 'the analysis needs its own timestamp, separate from the run\'s')
    assert.equal(store.get(artifact.runId).analysis.text, updated.analysis.text)
  })

  test('applyAnalysis overwrites a previous analysis rather than appending', () => {
    // Re-analyzing after a fix should read as one current answer, not a growing log.
    const store = tmpStore()
    const artifact = store.create({ recordingId: 'r_1', name: 'a' })
    store.applyAnalysis(artifact.runId, 'first guess')
    const updated = store.applyAnalysis(artifact.runId, 'confirmed cause')
    assert.equal(updated.analysis.text, 'confirmed cause')
  })

  test('applyAnalysis returns null for an unknown run', () => {
    const store = tmpStore()
    assert.equal(store.applyAnalysis('run_nope', 'x'), null)
  })

  test('runs are pruned to the cap, oldest first, screenshots and all', () => {
    const store = tmpStore({ max: 3 })
    const created = []
    for (let i = 0; i < 5; i += 1) created.push(store.create({ recordingId: 'r_1', name: `a${i}` }))
    assert.equal(store.ids().length, 3)
    assert.equal(store.get(created[0].runId), null)
    assert.equal(store.get(created[4].runId).name, 'a4')
    assert.ok(!fs.existsSync(path.join(store.dir, created[0].runId)))
  })

  test('the default cap is 20 — these are disposable, unlike recordings', () => {
    assert.equal(MAX_RUNS, 20)
  })

  describe('forRecording', () => {
    test('returns only that recording\'s runs, newest first', () => {
      const store = tmpStore()
      const a1 = store.create({ recordingId: 'r_a', name: 'a' })
      store.create({ recordingId: 'r_b', name: 'b' }) // a different recording — must not appear
      const a2 = store.create({ recordingId: 'r_a', name: 'a' })
      const history = store.forRecording('r_a')
      assert.deepEqual(history.map((r) => r.runId), [a2.runId, a1.runId])
    })

    test('a recording with no runs yet gets an empty list, not an error', () => {
      const store = tmpStore()
      store.create({ recordingId: 'r_other', name: 'x' })
      assert.deepEqual(store.forRecording('r_never_run'), [])
    })

    test('pruning drops a recording\'s older runs from its own history too', () => {
      const store = tmpStore({ max: 2 })
      const first = store.create({ recordingId: 'r_a', name: 'a' })
      const second = store.create({ recordingId: 'r_a', name: 'a' })
      const third = store.create({ recordingId: 'r_a', name: 'a' })
      const history = store.forRecording('r_a')
      assert.deepEqual(history.map((r) => r.runId), [third.runId, second.runId])
      assert.ok(!history.some((r) => r.runId === first.runId))
    })
  })

  test("latest({ projectRoot }) skips other projects' runs; unstamped runs count everywhere", () => {
    const store = tmpStore()
    const a = store.create({ recordingId: 'r1', name: 'a', projectRoot: '/a' })
    const b = store.create({ recordingId: 'r2', name: 'b', projectRoot: '/b' })
    assert.equal(a.projectRoot, '/a')
    assert.equal(store.latest({ projectRoot: '/a' }).runId, a.runId)
    assert.equal(store.latest({ projectRoot: '/b' }).runId, b.runId)
    assert.equal(store.latest().runId, b.runId)
    const legacy = store.save({ ...store.get(a.runId), runId: `${b.runId}z`, projectRoot: undefined })
    assert.equal(store.latest({ projectRoot: '/a' }).runId, legacy.runId)
  })
})

// Plan 16a Task 8 (ruling 15): runs/ has a size limit on top of the 20-run limit; a linked file counts once.
describe('runs store: the size limit', () => {
  const MB = 1024 * 1024
  const withFile = (store, name, bytes) => {
    const artifact = store.create({ recordingId: 'r_1', name })
    fs.writeFileSync(path.join(store.dir, artifact.runId, 'big.bin'), Buffer.alloc(bytes))
    return artifact
  }

  test('prune: over maxBytes removes the oldest runs first, never the newest', () => {
    const store = tmpStore({ maxBytes: 9 * MB })
    const runs = [withFile(store, 'a', 4 * MB), withFile(store, 'b', 4 * MB), withFile(store, 'c', 4 * MB)]
    store.prune()
    assert.deepEqual(store.ids(), [runs[1].runId, runs[2].runId])
    const single = tmpStore({ maxBytes: 1 * MB })
    const only = withFile(single, 'big', 4 * MB)
    single.prune()
    assert.deepEqual(single.ids(), [only.runId])
  })

  test('prune: a linked file counts once', () => {
    const store = tmpStore({ maxBytes: 7 * MB })
    const a = withFile(store, 'a', 1 * MB)
    const b = withFile(store, 'b', 1 * MB)
    const shared = path.join(store.dir, a.runId, 'shared.bin')
    fs.writeFileSync(shared, Buffer.alloc(4 * MB))
    fs.linkSync(shared, path.join(store.dir, b.runId, 'shared.bin'))
    store.prune()
    assert.deepEqual(store.ids(), [a.runId, b.runId])
  })

  test('the default limit is 200 MB', () => {
    assert.equal(require('./runs').MAX_RUNS_BYTES, 200 * MB)
  })
})

// Plan 19 (ruling 12): a batch's runs carry `batch` and a marker file, and are pruned whole (spec §7.3).
describe('runs store: batches', () => {
  const MB = 1024 * 1024
  const single = (store) => store.create({ recordingId: 'r_1', name: 'one' })
  const row = (store, id, n, of) => store.create({ recordingId: 'r_1', name: 'todos', batch: { id, row: n, of } })
  const batchOf = (store, ids) => ids.map((runId) => store.get(runId) && store.get(runId).batch && store.get(runId).batch.id)

  test('create with a batch tags the artifact and writes the batch file; a plain run has neither', () => {
    const store = tmpStore()
    const tagged = row(store, 'batch_x', 1, 3)
    assert.deepEqual(store.get(tagged.runId).batch, { id: 'batch_x', row: 1, of: 3 })
    assert.equal(fs.readFileSync(path.join(store.dir, tagged.runId, 'batch'), 'utf8').trim(), 'batch_x')
    const plain = single(store)
    assert.equal('batch' in store.get(plain.runId), false)
    assert.equal(fs.existsSync(path.join(store.dir, plain.runId, 'batch')), false)
    assert.equal(require('./runs').BATCH_FILE, 'batch')
  })

  test('create keeps a folder run\'s wider batch tag; a Plan 19 batch stores exactly id, row, of (Plan 20)', () => {
    const store = tmpStore()
    const batch = { id: 'batch_f', row: 2, of: 5, folder: { id: 'f_1', name: 'F' }, recordingRow: 1, recordingRows: 2 }
    const tagged = store.create({ recordingId: 'r_1', name: 'todos', batch })
    assert.deepEqual(store.get(tagged.runId).batch, batch)
    const plain = store.create({ recordingId: 'r_1', name: 'todos', batch: { id: 'batch_x', row: 1, of: 3, extra: 'no' } })
    assert.deepEqual(store.get(plain.runId).batch, { id: 'batch_x', row: 1, of: 3 })
  })

  test('forBatch: that batch\'s runs in row order, nothing from another', () => {
    const store = tmpStore()
    const runs = [row(store, 'batch_x', 1, 3), row(store, 'batch_x', 2, 3), row(store, 'batch_x', 3, 3)]
    row(store, 'batch_y', 1, 2)
    single(store)
    assert.deepEqual(store.forBatch('batch_x').map((a) => a.runId), runs.map((a) => a.runId))
    assert.deepEqual(store.forBatch('batch_x').map((a) => a.batch.row), [1, 2, 3])
    assert.deepEqual(store.forBatch('batch_none'), [])
  })

  // Plan 21 (§6.6): a folder's past runs, newest first.
  test('forFolder: that folder\'s runs, newest first, each with its tests in row order', () => {
    const store = tmpStore()
    const tagged = (id, folderId, n, of) => store.create({
      recordingId: 'r_1', name: `t${n}`, batch: { id, row: n, of, folder: { id: folderId, name: folderId }, recordingRow: 1, recordingRows: 1 }
    })
    const first = [tagged('batch_a', 'f_1', 1, 2), tagged('batch_a', 'f_1', 2, 2)]
    single(store)
    tagged('batch_b', 'f_2', 1, 1)
    row(store, 'batch_c', 1, 1)
    const second = [tagged('batch_d', 'f_1', 1, 2), tagged('batch_d', 'f_1', 2, 2)]
    const runs = store.forFolder('f_1')
    assert.deepEqual(runs.map((r) => r.batchId), ['batch_d', 'batch_a'])
    assert.deepEqual(runs[0].artifacts.map((a) => a.runId), second.map((a) => a.runId))
    assert.deepEqual(runs[1].artifacts.map((a) => a.runId), first.map((a) => a.runId))
    assert.deepEqual(store.forFolder('f_x'), [])
  })

  test('newBatchId: batch_<time><4 hex>, never the same twice', () => {
    const store = tmpStore()
    const a = store.newBatchId()
    assert.match(a, /^batch_[0-9a-z]+[0-9a-f]{4}$/)
    assert.notEqual(a, store.newBatchId())
  })

  test('by count, an older batch goes all at once', () => {
    const store = tmpStore({ max: 5 })
    const singles = [single(store), single(store)]
    const a = [row(store, 'batch_a', 1, 3), row(store, 'batch_a', 2, 3), row(store, 'batch_a', 3, 3)]
    const b1 = row(store, 'batch_b', 1, 3)
    assert.deepEqual(store.ids(), [singles[1].runId, ...a.map((r) => r.runId), b1.runId])
    const b2 = row(store, 'batch_b', 2, 3)
    assert.deepEqual(store.ids(), [...a.map((r) => r.runId), b1.runId, b2.runId])
    const b3 = row(store, 'batch_b', 3, 3)
    assert.deepEqual(store.ids(), [b1.runId, b2.runId, b3.runId])
  })

  test('a 20-row batch over 18 singles and an older batch: the older batch is whole or gone (Review Focus 3)', () => {
    const store = tmpStore({ max: 20 })
    for (let i = 0; i < 18; i += 1) single(store)
    const a = [1, 2, 3].map((n) => row(store, 'batch_a', n, 3).runId)
    const b = []
    for (let n = 1; n <= 20; n += 1) {
      b.push(row(store, 'batch_b', n, 20).runId)
      const left = a.filter((id) => store.ids().includes(id)).length
      assert.ok(left === 0 || left === 3, `after row ${n} of B, ${left} of A's 3 runs are left`)
      assert.ok(b.every((id) => store.ids().includes(id)), 'the running batch lost a run')
    }
    assert.deepEqual(store.ids(), b)
    assert.deepEqual(batchOf(store, store.ids()), b.map(() => 'batch_b'))
  })

  test('by size, the newest unit stays whole even when it alone is over the limit', () => {
    const store = tmpStore({ maxBytes: 3 * MB })
    const old = single(store)
    fs.writeFileSync(path.join(store.dir, old.runId, 'big.bin'), Buffer.alloc(2 * MB))
    const b = []
    for (let n = 1; n <= 3; n += 1) {
      const r = row(store, 'batch_b', n, 3)
      fs.writeFileSync(path.join(store.dir, r.runId, 'big.bin'), Buffer.alloc(2 * MB))
      b.push(r.runId)
    }
    store.prune()
    assert.deepEqual(store.ids(), b)
  })
})
