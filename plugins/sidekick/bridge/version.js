// plugins/sidekick/bridge/version.js
// One version for the whole plugin. plugin.json is what Claude Code installs by, so it is the only
// number that changes on an update — the bridge, the MCP server and (Plan 2) the generated extension
// all report it, and a bridge whose number differs from the CLI's is running code that is gone.
'use strict'
const fs = require('fs')
const path = require('path')

const PLUGIN_ROOT = path.resolve(__dirname, '..')

function readVersion(root = PLUGIN_ROOT) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const VERSION = readVersion()

module.exports = { VERSION, PLUGIN_ROOT, readVersion }
