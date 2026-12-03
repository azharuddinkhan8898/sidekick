// plugins/sidekick/bridge/constants.js
// The handful of values the bridge, the CLI, and the extension all have to agree on.
'use strict'
const path = require('path')

// Derived from the RSA public key pinned as `key` in extension/manifest.json. Because that key is
// fixed, the unpacked extension always loads under the same id — which is what lets the bridge
// reject requests from any other extension instead of trusting whatever origin shows up.
const EXTENSION_ID = 'gfinbmpclfbggnbcnhnfkdmbnbingeod'
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`

const PORT = Number(require('./env').env('PORT') || 4599) // clear of the usual dev-server ports (3000/3001)
const HOST = '127.0.0.1' // never bind wider: this endpoint makes an agent edit your codebase

// The user's project, not this plugin's location — see project-root.js. Named REPO_ROOT until the
// session config lands (Plan 2), because state.js, server.js and /health already use the name.
const REPO_ROOT = require('./project-root').resolveProjectRoot()
const EXTENSION_DIR = path.resolve(__dirname, '../extension')

const AGENT_POLL_TIMEOUT_MS = 600000 // 10 min, then 204 so the CLI exits and the skill re-polls
const EVENT_POLL_TIMEOUT_MS = 25000 // under the MV3 30s idle kill; the worker re-issues immediately

// The drive actions that change the page. One list, because the bridge (consent), the launcher (state
// after acting) and the batch validator all have to agree on what "acting" means.
const ACTING_VERBS = ['click', 'type', 'select', 'check', 'press', 'navigate']

// The largest result the launcher may post to /api/control/result (HAR spec §5.0): a session HAR's 32 MB of
// bodies, plus headers and JSON escaping, with room. Here rather than in server.js because the launcher
// trims to it too, and the launcher has no business loading the bridge.
const MAX_RESULT_BYTES = 64 * 1024 * 1024

module.exports = {
  EXTENSION_ID, EXTENSION_ORIGIN, PORT, HOST, REPO_ROOT, EXTENSION_DIR,
  AGENT_POLL_TIMEOUT_MS, EVENT_POLL_TIMEOUT_MS, ACTING_VERBS, MAX_RESULT_BYTES
}
