// plugins/sidekick/bridge/runs.js
// What happened when a recording was replayed. One directory per run under the state folder's runs/,
// holding artifact.json plus one PNG per checkpoint that asked for a screenshot.
//
// The opposite retention policy to recordings.js next door, on purpose: a recording is an asset and is
// never pruned, while a run is a result and the last 20 are more than anyone reads. Same 0600 though —
// an artifact records the text a checkpoint actually observed, which is page content.
//
// A run id is time-prefixed rather than purely random so that a lexicographic sort is chronological.
// `latest()` depends on it, and a bare random hex would make "the last run" mean "whichever id sorted
// highest" — wrong most of the time and never obviously so.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { STATE_DIR } = require('./state')

const MAX_RUNS = 20
// Plan 16a ruling 15: a size limit on top of the count. A run with a replay can hold MBs of stylesheets and
// fonts; those are hard links to one shared blob now (replay-store.js), so a file counts size / nlink.
const MAX_RUNS_BYTES = 200 * 1024 * 1024
// Plan 19: the one-line file in a batch run's folder that names its batch.
const BATCH_FILE = 'batch'

function sizeOf(folder) {
  let total = 0
  let entries = []
  try { entries = fs.readdirSync(folder, { withFileTypes: true }) } catch { return 0 }
  for (const entry of entries) {
    const file = path.join(folder, entry.name)
    if (entry.isDirectory()) total += sizeOf(file)
    else if (entry.isFile()) {
      try { const st = fs.statSync(file); total += st.size / Math.max(1, st.nlink) } catch { /* gone */ }
    }
  }
  return total
}

function createRuns({ dir = path.join(STATE_DIR, 'runs'), max = MAX_RUNS, maxBytes = MAX_RUNS_BYTES } = {}) {
  let counter = 0 // Per-instance monotonic counter for same-millisecond deduplication
  const ensure = () => {
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }
  const runDir = (runId) => path.join(dir, runId)
  const artifactFile = (runId) => path.join(runDir(runId), 'artifact.json')

  function ids() {
    ensure()
    return fs.readdirSync(dir).filter((entry) => entry.startsWith('run_')).sort()
  }

  // Plan 19 (ruling 12): the run's batch id, from its one-line marker file, so pruning can group runs
  // without parsing every artifact. A run with no file is no batch's.
  function batchIdOf(runId) {
    try {
      return fs.readFileSync(path.join(runDir(runId), BATCH_FILE), 'utf8').trim() || null
    } catch {
      return null
    }
  }

  // Consecutive runs of one batch are one unit; every other run is its own. A batch's runs are
  // consecutive because the bridge runs one thing at a time.
  function unitsOf(all) {
    const units = []
    let lastBatch = null
    for (const runId of all) {
      const batchId = batchIdOf(runId)
      if (batchId && batchId === lastBatch) units[units.length - 1].push(runId)
      else units.push([runId])
      lastBatch = batchId
    }
    return units
  }

  // The oldest go first, by count and then by size, a batch's runs all together (spec §7.3); the newest
  // unit always stays, whole.
  function prune() {
    const units = unitsOf(ids())
    const drop = (unit) => { for (const runId of unit) fs.rmSync(runDir(runId), { recursive: true, force: true }) }
    let count = units.reduce((sum, unit) => sum + unit.length, 0)
    while (units.length > 1 && count > max) {
      const unit = units.shift()
      drop(unit)
      count -= unit.length
    }
    const sizes = units.map((unit) => unit.reduce((sum, runId) => sum + sizeOf(runDir(runId)), 0))
    let total = sizes.reduce((sum, n) => sum + n, 0)
    for (let i = 0; i < units.length - 1 && total > maxBytes; i += 1) {
      drop(units[i])
      total -= sizes[i]
    }
  }

  function save(artifact) {
    ensure()
    fs.mkdirSync(runDir(artifact.runId), { recursive: true })
    fs.writeFileSync(artifactFile(artifact.runId), `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 })
    prune()
    return artifact
  }

  // `inputs` (Plan 18): the run's input values, a secret one already masked; only when the recording has some.
  // `batch` (Plan 19): `{ id, row, of }` for one row of a batch; the marker file goes in first, so the
  // prune inside save() already sees this run as part of its batch.
  // Plan 19's tag, and Plan 20's folder run adds its folder and which row of its recording this test is.
  const batchTag = (batch) => ({
    id: String(batch.id), row: Number(batch.row), of: Number(batch.of),
    ...(batch.folder ? {
      folder: { id: String(batch.folder.id), name: String(batch.folder.name) },
      recordingRow: Number(batch.recordingRow), recordingRows: Number(batch.recordingRows)
    } : {})
  })

  function create({ recordingId, name, projectRoot, inputs, batch }) {
    ensure()
    const timestamp = Date.now().toString(36)
    const seq = counter.toString(36).padStart(4, '0')
    counter += 1
    const runId = `run_${timestamp}_${seq}${crypto.randomBytes(2).toString('hex')}`
    if (batch) {
      fs.mkdirSync(runDir(runId), { recursive: true })
      fs.writeFileSync(path.join(runDir(runId), BATCH_FILE), `${batch.id}\n`, { mode: 0o600 })
    }
    return save({
      runId,
      recordingId: String(recordingId || ''),
      name: String(name || ''),
      projectRoot: String(projectRoot || ''),
      startedAt: new Date().toISOString(),
      finishedAt: null,
      outcome: 'running', // running | passed | failed | aborted | inconclusive (every checkpoint not applicable, Plan 10)
      ...(inputs && Object.keys(inputs).length ? { inputs } : {}),
      ...(batch ? { batch: batchTag(batch) } : {}),
      steps: [],
      evidence: {}
    })
  }

  function get(runId) {
    try {
      return JSON.parse(fs.readFileSync(artifactFile(runId), 'utf8'))
    } catch {
      return null
    }
  }

  // Newest first, this project's or unstamped (legacy) — runs are pruned globally (MAX_RUNS) but listed
  // per project, like recordings (spec §7.8).
  function latest({ projectRoot } = {}) {
    const all = ids()
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const artifact = get(all[i])
      if (artifact && (!projectRoot || !artifact.projectRoot || artifact.projectRoot === projectRoot)) return artifact
    }
    return null
  }

  // The recordings list's history dropdown: every run of ONE recording still on disk, newest first.
  // `ids()` is already time-sorted ascending (see the module comment on why the id is time-prefixed),
  // so this is a filter-and-reverse rather than a sort of its own. Runs are pruned to the last 20
  // GLOBALLY (see MAX_RUNS above), not per-recording, so a recording run long ago can fall out of
  // this list even though it is still remembered as `lastRun` on the recording itself — that summary
  // is written once and kept regardless of pruning, while this reads back only what survives on disk.
  function forRecording(recordingId) {
    const all = ids()
    const out = []
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const artifact = get(all[i])
      if (artifact && artifact.recordingId === recordingId) out.push(artifact)
    }
    return out
  }

  // Plan 19: one batch's runs still on disk, in row order.
  function forBatch(batchId) {
    const out = []
    for (const runId of ids()) {
      if (batchIdOf(runId) !== batchId) continue
      const artifact = get(runId)
      if (artifact && artifact.batch && artifact.batch.id === batchId) out.push(artifact)
    }
    return out.sort((a, b) => a.batch.row - b.batch.row)
  }

  // Plan 21 (§6.6): a folder's runs still on disk, newest first, each { batchId, artifacts } in row order.
  function forFolder(folderId) {
    const batches = new Map()
    for (const runId of ids().reverse()) {
      const batchId = batchIdOf(runId)
      if (!batchId) continue
      const artifact = get(runId)
      if (!artifact || !artifact.batch || !artifact.batch.folder || artifact.batch.folder.id !== folderId) continue
      if (!batches.has(batchId)) batches.set(batchId, [])
      batches.get(batchId).push(artifact)
    }
    return [...batches].map(([batchId, artifacts]) => ({ batchId, artifacts: artifacts.sort((a, b) => a.batch.row - b.batch.row) }))
  }

  const newBatchId = () => `batch_${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`

  function shotPath(runId, n) {
    fs.mkdirSync(runDir(runId), { recursive: true })
    return path.join(runDir(runId), `${String(n).padStart(2, '0')}.png`)
  }

  // The agent's half of the report. `inconclusive` is the default for a verdict that arrives without
  // one, because the one thing this must never do is let an unjudged English note read as a pass.
  function applyReview(runId, verdicts) {
    const artifact = get(runId)
    if (!artifact) return null
    for (const verdict of verdicts || []) {
      const step = (artifact.steps || []).find((s) => s.n === Number(verdict.n))
      if (!step) continue
      step.review = String(verdict.review || 'inconclusive')
      if (verdict.comment) step.reviewComment = String(verdict.comment)
    }
    return save(artifact)
  }

  // The agent's write-up from an on-demand "why did it fail" investigation — separate from
  // applyReview's per-checkpoint verdicts, because this is a free-form finding about the whole run
  // (which step actually broke, what the console/network showed), not a pass/fail judgment on a note.
  function applyAnalysis(runId, text) {
    const artifact = get(runId)
    if (!artifact) return null
    artifact.analysis = { text: String(text || ''), at: new Date().toISOString() }
    return save(artifact)
  }

  return { create, save, get, latest, ids, shotPath, applyReview, applyAnalysis, prune, dir, forRecording, forBatch, forFolder, newBatchId }
}

module.exports = { createRuns, MAX_RUNS, MAX_RUNS_BYTES, BATCH_FILE }
