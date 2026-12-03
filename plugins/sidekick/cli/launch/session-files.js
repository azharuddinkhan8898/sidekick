// plugins/sidekick/cli/launch/session-files.js
// Two small files in the state folder that `sidekick kill` relies on (spec 2026-10-17 §6.1, §6.5):
//   launcher.json  the running launcher's pid, so kill can stop one still waiting on a build or auth;
//   killed.json    the tombstone: after a kill, poll/reply/status end instead of restarting the bridge.
'use strict'
const fs = require('fs')
const path = require('path')
const { STATE_DIR } = require('../../bridge/state')

const LAUNCHER_FILE = path.join(STATE_DIR, 'launcher.json')
const KILLED_FILE = path.join(STATE_DIR, 'killed.json')

function writeJson(file, value, fsImpl) {
  fsImpl.mkdirSync(path.dirname(file), { recursive: true })
  fsImpl.writeFileSync(file, `${JSON.stringify(value)}\n`)
}

function writeLauncher({ file = LAUNCHER_FILE, pid, projectRoot, now = () => new Date(), fsImpl = fs }) {
  writeJson(file, { pid, projectRoot, startedAt: now().toISOString() }, fsImpl)
}

function readLauncher({ file = LAUNCHER_FILE, fsImpl = fs } = {}) {
  try {
    const value = JSON.parse(fsImpl.readFileSync(file, 'utf8'))
    return value && Number.isInteger(value.pid) && value.pid > 0 ? value : null
  } catch {
    return null
  }
}

// Only while the file still names this pid: a second launch replaces the file, and the first launcher's
// exit (its browser was closed by the second) must not delete it.
function removeLauncher({ file = LAUNCHER_FILE, pid, fsImpl = fs }) {
  const current = readLauncher({ file, fsImpl })
  if (!current || current.pid !== pid) return false
  try { fsImpl.unlinkSync(file) } catch { return false }
  return true
}

function writeKilled({ file = KILLED_FILE, now = () => new Date(), fsImpl = fs } = {}) {
  writeJson(file, { at: now().toISOString() }, fsImpl)
}

function isKilled({ file = KILLED_FILE, fsImpl = fs } = {}) {
  return fsImpl.existsSync(file)
}

function clearKilled({ file = KILLED_FILE, fsImpl = fs } = {}) {
  try { fsImpl.unlinkSync(file) } catch { /* already absent */ }
}

module.exports = { LAUNCHER_FILE, KILLED_FILE, writeLauncher, readLauncher, removeLauncher, writeKilled, isKilled, clearKilled }
