// live-check must never touch the caller's bridge, port, state or profile. `--plan` reports what it
// would use and exits before any network or browser work.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const path = require('path')
const { execFile } = require('child_process')

const SCRIPT = path.resolve(__dirname, '../verify/live-check.js')

test("live-check --plan ignores the caller's SIDEKICK_PORT and state, and touches nothing", async (t) => {
  const seen = []
  const bridge = http.createServer((req, res) => { seen.push(req.url); res.end('{}') })
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r))
  t.after(() => bridge.close())
  const callerPort = String(bridge.address().port)
  const res = await new Promise((resolve) => execFile(process.execPath, [SCRIPT, '--plan'],
    { env: { ...process.env, SIDEKICK_PORT: callerPort, SIDEKICK_STATE_DIR: '/tmp/caller-state' }, timeout: 20000 },
    (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })))
  assert.equal(res.code, 0, res.stderr)
  const board = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.notEqual(String(board.bridgePort), callerPort)
  assert.notEqual(board.stateDir, '/tmp/caller-state')
  assert.ok(board.profileDir.startsWith(board.stateDir) || board.profileDir.includes('sk-live-'))
  assert.deepEqual(seen, [], "the caller's bridge got no requests at all")
  assert.equal(require('fs').existsSync(path.dirname(board.stateDir)), false, '--plan leaves no sk-live-* dir behind')
})
