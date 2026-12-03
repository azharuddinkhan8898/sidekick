// plugins/sidekick/cli/investigate/command.js
// `sidekick investigate <zip>` (HANDOFF decision 34): an export read where it sits, in memory, a little at a
// time — the index first, then one problem, call or stretch of console per call. A zip needs no bridge, so
// one a colleague sent can be read with nothing running; `--run <id>` asks the bridge for a local run. The
// only file this writes is a failed step's screenshot that is only in the zip, extracted into
// ~/.claude-sidekick/shots/ so the agent can Read it. Plan 21: a folder run (its zip, or `--run batch_…`)
// starts with its own index, failed tests first; `--test <k>` then reads one test as a run.
'use strict'
const fs = require('fs')
const path = require('path')
const { STATE_DIR } = require('../../bridge/state')
const { readExport, render, folderIndex, testOf, shellArg, InvestigateError } = require('../../bridge/investigate')

const SHOTS_DIR = path.join(STATE_DIR, 'shots')

// Flags → a render query. `--console k12` is one line in full; `--console` alone lists lines.
function queryOf(flags) {
  const str = (v) => (typeof v === 'string' ? v : undefined)
  const common = { full: flags.full === true, ...(flags.test !== undefined ? { test: str(flags.test) } : {}) }
  if (flags.problem !== undefined) return { ...common, view: 'problem', id: str(flags.problem) }
  if (flags.call !== undefined) return { ...common, view: 'call', id: str(flags.call) }
  if (flags.console !== undefined) return { ...common, view: 'console', id: str(flags.console), around: str(flags.around), level: str(flags.level) }
  if (flags.timeline !== undefined) return { ...common, view: 'timeline', from: str(flags.from), to: str(flags.to) }
  if (flags.problems !== undefined) return { ...common, view: 'problems' }
  if (flags.warnings !== undefined) return { ...common, view: 'warnings' }
  return { ...common, view: 'index' }
}

const NEEDS_VALUE = { test: 'a test number (2)', problem: 'a problem id (p3)', call: 'a call id from --problem (c12)', around: 'a time', level: 'a level (error)', from: 'a time', to: 'a time' }

function readZipFile(file) {
  let stat
  try { stat = fs.statSync(file) } catch { throw new InvestigateError(`no file at ${file}`) }
  if (stat.isDirectory()) throw new InvestigateError(`${file} is a folder — investigate reads a Sidekick export (.zip)`)
  return readExport(fs.readFileSync(file), path.basename(file))
}

// `--run <id>`: the bridge builds the run's export in memory without its replay (ruling 7) and keeps the
// last two, so each follow-up call is quick. This is the one path that needs the bridge.
async function runFromBridge(runId, io, err) {
  const ensure = io.ensureBridge || ((opts) => require('../sidekick').ensureBridge(opts))
  const request = io.request || require('../../bridge/drive-client').request
  await ensure({ log: err })
  const { status, body } = await request(`/api/run/download?runId=${encodeURIComponent(runId)}&replay=0`, { timeoutMs: 120000 })
  if (status !== 200 || !body || body.ok === false || typeof body.base64 !== 'string') {
    throw new InvestigateError((body && body.reason) || `the bridge answered ${status}`)
  }
  return readExport(Buffer.from(body.base64, 'base64'), body.filename || `${runId}.zip`)
}

// `--run batch_…`: the folder run's manifest, as its zip's root would carry it (Plan 21 ruling 6).
async function folderRunFromBridge(batchId, io, err) {
  const ensure = io.ensureBridge || ((opts) => require('../sidekick').ensureBridge(opts))
  const request = io.request || require('../../bridge/drive-client').request
  await ensure({ log: err })
  const { status, body } = await request(`/api/folder-run?batchId=${encodeURIComponent(batchId)}`, { timeoutMs: 120000 })
  if (status !== 200 || !body || body.ok === false || !body.manifest) {
    throw new InvestigateError((body && body.reason) || `the bridge answered ${status}`)
  }
  return body.manifest
}

function shotWriter(stem, bundle, shotsDir) {
  return (shot) => {
    if (shot.path) return `${shot.path} — Read it, it is a PNG`
    if (!shot.file) return null
    fs.mkdirSync(shotsDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(shotsDir, 0o700)
    const file = path.join(shotsDir, `${stem.replace(/[^\w.-]/g, '_')}-${path.basename(shot.file)}`)
    fs.writeFileSync(file, bundle.files.get(shot.file), { mode: 0o600 })
    fs.chmodSync(file, 0o600)
    return `${file} — Read it, it is a PNG`
  }
}

async function investigateCommand(flags, positional, io = {}) {
  const out = io.out || ((m) => process.stdout.write(`${m}\n`))
  const err = io.err || ((m) => process.stderr.write(`${m}\n`))
  const shotsDir = io.shotsDir || SHOTS_DIR
  try {
    for (const [flag, what] of Object.entries(NEEDS_VALUE)) {
      if (flags[flag] === true) throw new InvestigateError(`--${flag} takes ${what}`)
    }
    const query = queryOf(flags)
    let bundle
    let source
    let stem
    let label
    // A folder run: { manifest, test(k) → bundle } (Plan 21 ruling 7).
    let folderRun = null
    if (flags.run !== undefined) {
      if (typeof flags.run !== 'string') throw new InvestigateError('--run takes a run id (run_…)')
      source = `--run ${shellArg(flags.run)}`
      stem = flags.run
      label = `run ${flags.run}`
      if (/^batch_/.test(flags.run)) {
        const manifest = await folderRunFromBridge(flags.run, io, err)
        folderRun = { manifest, test: (k) => runFromBridge(testOf(manifest, k).runId, io, err) }
      } else {
        bundle = await runFromBridge(flags.run, io, err)
      }
    } else {
      const zip = positional[0]
      if (!zip) throw new InvestigateError('investigate takes a zip path or --run <id>')
      const file = path.resolve(zip)
      const read = readZipFile(file)
      if (read.folderRun) folderRun = read
      else bundle = read
      source = shellArg(file)
      stem = path.basename(file).replace(/(\.recording)?\.zip$/i, '')
      label = path.basename(file)
    }
    if (!folderRun && query.test !== undefined) throw new InvestigateError('--test reads a folder run: a folder-run zip or --run batch_…')
    if (folderRun) {
      if (query.test === undefined) {
        if (query.view !== 'index') throw new InvestigateError('--test reads one test of a folder run: add --test <k>')
        out(folderIndex(folderRun.manifest, source).trimEnd())
        return 0
      }
      const k = testOf(folderRun.manifest, query.test).n
      bundle = await folderRun.test(k)
      source = `${source} --test ${k}`
      stem = `${stem}-test-${k}`
      label = `test ${k} of ${label}`
    }
    let text
    try {
      text = render(bundle, query, { source, shotOf: shotWriter(stem, bundle, shotsDir), trustPaths: flags.run !== undefined })
    } catch (e) {
      // Final review I1: an export whose files are malformed is one line too, never a stack.
      if (e instanceof InvestigateError) throw e
      throw new InvestigateError(`${label} could not be read: ${e && e.message}`)
    }
    out(text.trimEnd())
    return 0
  } catch (e) {
    if (!(e instanceof InvestigateError)) throw e
    err(`[sidekick] ${e.message}`)
    return 1
  }
}

module.exports = { investigateCommand, queryOf }
