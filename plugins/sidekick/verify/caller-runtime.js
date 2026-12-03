// plugins/sidekick/verify/caller-runtime.js
// Where the caller's Sidekick Playwright is installed. The verify scripts run on a fresh temp state dir, so
// they read this before pointing SIDEKICK_STATE_DIR at it. Same rule as bridge/state.js, which can't be
// required that early: it would cache the caller's state dir for the whole run.
'use strict'
const os = require('os')
const path = require('path')
const { env } = require('../bridge/env')

const callerRuntimeDir = (source = process.env) =>
  path.join(env('STATE_DIR', source) || path.join(os.homedir(), '.claude-sidekick'), 'runtime')

module.exports = { callerRuntimeDir }
