// plugins/sidekick/bridge/app-git.js
// The app's git state for an export's manifest.app (replay spec §7.1, ruling 10): which branch and commit
// were running, and whether the tree had changes, so the developer can check out what was running. Only
// asked when the launch started a dev server from this repo. Any failure is null, never an error.
'use strict'
const childProcess = require('child_process')

const TIMEOUT_MS = 2000

function appGit(projectRoot, { execFileSync = childProcess.execFileSync } = {}) {
  if (!projectRoot) return null
  const git = (...args) => String(execFileSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }))
  try {
    return {
      branch: git('rev-parse', '--abbrev-ref', 'HEAD').trim(),
      commit: git('rev-parse', 'HEAD').trim(),
      dirty: git('status', '--porcelain').trim() !== ''
    }
  } catch {
    return null
  }
}

module.exports = { appGit }
