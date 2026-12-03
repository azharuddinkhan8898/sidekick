// plugins/sidekick/bridge/settings.js
// The panel's Settings view (Plan 17, HANDOFF decision 36): `<STATE_DIR>/settings.json`, machine-wide like
// the browser profile that lives beside it. One setting so far, `screenRecording` (default on).
//
// Forgiving on read: a missing, unreadable or malformed file is the defaults, and the next write replaces
// it (ruling 13). Keys this version doesn't know are kept on write, so a newer Sidekick's settings survive
// an older one's toggle. Written through a temp file and a rename, mode 0600, like the rest of STATE_DIR.
'use strict'
const fs = require('fs')
const path = require('path')
const { STATE_DIR } = require('./state')

const SETTINGS_FILE = path.join(STATE_DIR, 'settings.json')
const DEFAULTS = Object.freeze({ screenRecording: true })

function readRaw(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function read({ file = SETTINGS_FILE } = {}) {
  const raw = readRaw(file)
  return { screenRecording: typeof raw.screenRecording === 'boolean' ? raw.screenRecording : DEFAULTS.screenRecording }
}

// Only known keys with the right type are taken from `patch`.
function write(patch, { file = SETTINGS_FILE } = {}) {
  const next = { ...readRaw(file) }
  if (typeof (patch && patch.screenRecording) === 'boolean') next.screenRecording = patch.screenRecording
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
  return read({ file })
}

module.exports = { SETTINGS_FILE, DEFAULTS, read, write }
