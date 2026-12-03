// plugins/sidekick/cli/migrate-state.js
// `sidekick migrate-state` (spec §4.0): the in-repo dev-chat copy's state folder becomes Sidekick's,
// once, at the cutover — transcript, recordings, runs, evidence and the browser profile with its logins.
// Plan 4 ruling 2: nothing is deleted. A target that already holds something is renamed aside, and
// Sidekick's own runtime/ (its Playwright) is moved into the new folder.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { STATE_DIR } = require('../bridge/state')
const { PORT } = require('../bridge/constants')
const { findProfileOwnerPids } = require('./launch/browser')

const DEFAULT_SOURCE = path.join(os.homedir(), '.claude-devchat')
const LEGACY_PORT = 4599 // the in-repo copy's port, whatever SIDEKICK_PORT says

// Any HTTP answer at all counts: a bridge of any version, ours or the in-repo copy's, would keep writing
// into the folder being moved.
const answers = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1000 }, (res) => { res.resume(); resolve(true) })
  req.on('timeout', () => { req.destroy(); resolve(false) })
  req.on('error', () => resolve(false))
})

const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) // 20261013-091500

async function migrateState({
  source = DEFAULT_SOURCE, target = STATE_DIR, ports = [PORT, LEGACY_PORT],
  answersImpl = answers, profileOwnersImpl = (dir) => findProfileOwnerPids(dir),
  fsImpl = fs, now = () => new Date(), log = () => {}
} = {}) {
  const done = (fields) => ({ source, target, setAside: null, recordingsLeft: [], ...fields })
  if (!fsImpl.existsSync(source)) return done({ moved: false, why: `[sidekick] nothing to migrate: ${source} does not exist.` })
  const real = (p) => { try { return fsImpl.realpathSync(p) } catch { return path.resolve(p) } }
  if (real(source) === real(target)) throw new Error(`[sidekick] ${source} and ${target} are the same folder`)

  for (const port of [...new Set(ports)]) {
    if (await answersImpl(port)) {
      throw new Error(`[sidekick] a bridge answers on 127.0.0.1:${port} — stop it first (\`SIDEKICK_PORT=${port} sidekick stop\`), then run migrate-state again`)
    }
  }
  for (const dir of [path.join(source, 'profile'), path.join(target, 'profile')]) {
    const pids = await profileOwnersImpl(dir)
    if (pids.length) throw new Error(`[sidekick] a Chromium (pid ${pids.join(', ')}) holds ${dir} — close that browser window first`)
  }

  let setAside = null
  if (fsImpl.existsSync(target)) {
    const entries = fsImpl.readdirSync(target).filter((name) => name !== '.DS_Store')
    if (entries.length === 0) {
      fsImpl.rmSync(target, { recursive: true, force: true })
    } else {
      setAside = `${target}.before-migrate-${stamp(now())}`
      fsImpl.renameSync(target, setAside)
      log(`[sidekick] ${target} already held ${entries.join(', ')} — kept as ${setAside}`)
    }
  }
  fsImpl.renameSync(source, target)
  if (setAside && fsImpl.existsSync(path.join(setAside, 'runtime')) && !fsImpl.existsSync(path.join(target, 'runtime'))) {
    fsImpl.renameSync(path.join(setAside, 'runtime'), path.join(target, 'runtime'))
  }
  const leftDir = setAside && path.join(setAside, 'recordings')
  const recordingsLeft = leftDir && fsImpl.existsSync(leftDir)
    ? fsImpl.readdirSync(leftDir).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(leftDir, f))
    : []
  return done({ moved: true, why: '', setAside, recordingsLeft })
}

module.exports = { migrateState, answers, DEFAULT_SOURCE, LEGACY_PORT }
