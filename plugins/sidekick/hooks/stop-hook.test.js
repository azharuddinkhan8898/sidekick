// Unit tests for the PreToolUse stop hook.
//
// This hook runs before every tool call in every Claude Code session in this repo, and it is the
// only thing capable of turning a "stop" click in the dev-chat panel into something that actually
// blocks the agent. That makes its failure direction the opposite of activity-hook.js's: this one
// must fail OPEN (exit 0, allow) on anything short of a clean "yes, stop" from the bridge — a missing
// bridge, a timeout, a malformed body, a non-200 status. Only exit code 2 ever blocks a tool call, and
// only a well-formed `{ stop: true }` produces it.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const http = require('http')
const { execFile } = require('child_process')

const HOOK = path.join(__dirname, 'stop-hook.js')
const ALLOW = 0
const BLOCK = 2

const run = (port, { payload = '{"tool_name":"Bash","tool_input":{"command":"echo hi"}}', keepStdinOpen = false } = {}) => new Promise((resolve) => {
  const child = execFile(process.execPath, [HOOK],
    { env: { ...process.env, SIDEKICK_PORT: String(port) }, timeout: 10000 },
    (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, stdout, stderr }))
  if (keepStdinOpen) child.stdin.write(payload)
  else child.stdin.end(payload)
})

// A tiny stand-in for the bridge, so each test controls exactly what `/api/turn/stop-check` answers
// without needing a real session or state file.
function fakeBridge(handler) {
  const server = http.createServer(handler)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => new Promise((r) => server.close(r))
    }))
  })
}

const json = (res, status, body) => {
  const s = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) })
  res.end(s)
}

test('blocks — exit 2 — when the bridge says stop, with a reason on stderr', async () => {
  const bridge = await fakeBridge((req, res) => json(res, 200, { stop: true }))
  try {
    const { code, stderr, stdout } = await run(bridge.port)
    assert.equal(code, BLOCK)
    assert.match(stderr, /[Ss]top requested/)
    assert.equal(stdout, '', 'stdout is reserved for hook control output, not this message')
  } finally {
    await bridge.close()
  }
})

test('allows — exit 0 — when the bridge says no', async () => {
  const bridge = await fakeBridge((req, res) => json(res, 200, { stop: false }))
  try {
    assert.equal((await run(bridge.port)).code, ALLOW)
  } finally {
    await bridge.close()
  }
})

test('allows when nothing is listening — a missing bridge is the normal case, not a reason to block', async () => {
  assert.equal((await run(4999)).code, ALLOW) // nothing listens on 4999 in this suite
})

test('allows on malformed JSON from the bridge', async () => {
  const bridge = await fakeBridge((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('not json')
  })
  try {
    assert.equal((await run(bridge.port)).code, ALLOW)
  } finally {
    await bridge.close()
  }
})

test('allows on a non-200 status even if the body claims stop:true', async () => {
  const bridge = await fakeBridge((req, res) => json(res, 500, { stop: true }))
  try {
    assert.equal((await run(bridge.port)).code, ALLOW)
  } finally {
    await bridge.close()
  }
})

test('allows when the response never arrives — the hook has its own timeout, not the harness\'s', async () => {
  const bridge = await fakeBridge(() => {}) // never responds
  try {
    assert.equal((await run(bridge.port)).code, ALLOW)
  } finally {
    await bridge.close()
  }
})

test('requests GET /api/turn/stop-check specifically', async () => {
  let seen = null
  const bridge = await fakeBridge((req, res) => { seen = { method: req.method, url: req.url }; json(res, 200, { stop: false }) })
  try {
    await run(bridge.port)
    assert.deepEqual(seen, { method: 'GET', url: '/api/turn/stop-check' })
  } finally {
    await bridge.close()
  }
})

// Spec §4.5: the hook runs in every project where the plugin is enabled, so it tells the bridge which
// project the tool call is in. The bridge decides; the hook just forwards.
test('sends the payload cwd to the stop check', async () => {
  let seen = null
  const bridge = await fakeBridge((req, res) => { seen = req.url; json(res, 200, { stop: false }) })
  try {
    await run(bridge.port, { payload: JSON.stringify({ tool_name: 'Bash', cwd: '/work/a b' }) })
    assert.equal(seen, '/api/turn/stop-check?cwd=%2Fwork%2Fa%20b')
  } finally {
    await bridge.close()
  }
})

test('a stdin that never closes costs at most the wait, then checks without a cwd', async () => {
  let seen = null
  const bridge = await fakeBridge((req, res) => { seen = req.url; json(res, 200, { stop: true }) })
  try {
    const started = Date.now()
    const { code } = await run(bridge.port, { payload: '{"tool_name":"Bash"', keepStdinOpen: true })
    assert.equal(code, BLOCK)
    assert.equal(seen, '/api/turn/stop-check')
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`)
  } finally {
    await bridge.close()
  }
})

test('the hook requires nothing from the rest of the plugin', () => {
  const src = require('fs').readFileSync(HOOK, 'utf8')
  const requires = [...src.matchAll(/require\((['"])(.+?)\1\)/g)].map((m) => m[2])
  assert.deepEqual(requires.filter((r) => r.startsWith('.')), [])
})
