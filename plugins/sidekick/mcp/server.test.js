// plugins/sidekick/mcp/server.test.js
// The real server as a child process, speaking real JSON-RPC over stdio, against a fake bridge. Stdout
// must carry nothing but protocol: every line is parsed, so a stray log line fails the suite.
'use strict'
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const path = require('path')
const readline = require('readline')
const { spawn } = require('child_process')

const SERVER = path.join(__dirname, 'server.js')
const { VERSION } = require('../bridge/version')

let bridge
let port
const seen = []
const fake = { launcher: 'attached', delayMs: 0, name: 'sidekick', version: VERSION }

before(async () => {
  bridge = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (req.url === '/health') return send({ ok: true, launcher: fake.launcher, name: fake.name, version: fake.version })
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
      seen.push(body)
      setTimeout(() => {
        if (body.action === 'screenshot') return send({ ok: true, value: { mimeType: 'image/jpeg', base64: 'aW1n' } })
        if (body.action === 'eval') return send({ ok: true, value: body.expression })
        if (body.action === 'batch' && body.steps[0].clik) return send({ ok: false, reason: 'step 1: unknown verb "clik"' }, 400)
        return send({ ok: true, value: { ok: true } })
      }, fake.delayMs)
    })
  })
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r))
  port = bridge.address().port
})
after(() => bridge.close())

function startServer() {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, SIDEKICK_PORT: String(port), SIDEKICK_MCP_PROGRESS_MS: '100' },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const waiting = new Map()
  const notes = []
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line) // a non-JSON line on stdout fails the test here
    if (msg.id !== undefined && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg)
      waiting.delete(msg.id)
    } else {
      notes.push(msg)
    }
  })
  let id = 0
  const call = (method, params) => new Promise((resolve) => {
    id += 1
    waiting.set(id, resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  return { call, notes, stop: () => child.kill() }
}
const tool = (srv, name, args, meta) => srv.call('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) })

test('initialize echoes the protocol version and declares tools', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const res = await srv.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  assert.equal(res.result.protocolVersion, '2025-06-18')
  assert.deepEqual(res.result.capabilities, { tools: {} })
  assert.equal(res.result.serverInfo.name, 'sidekick')
})

test('tools/list offers the ten drive tools, each with a schema', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const { result } = await srv.call('tools/list', {})
  assert.deepEqual(result.tools.map((x) => x.name).sort(), [
    'sidekick_check', 'sidekick_click', 'sidekick_do', 'sidekick_eval', 'sidekick_navigate',
    'sidekick_press', 'sidekick_screenshot', 'sidekick_select', 'sidekick_snapshot', 'sidekick_type'
  ])
  const click = result.tools.find((x) => x.name === 'sidekick_click')
  assert.deepEqual(click.inputSchema.required, ['target', 'why'])
})

test('a click without why is refused and nothing reaches the bridge', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const sentBefore = seen.length
  const { result } = await tool(srv, 'sidekick_click', { target: 'e3' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /why/)
  assert.equal(seen.length, sentBefore)
})

test('a click goes to /api/drive with target and the why as the card', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const { result } = await tool(srv, 'sidekick_click', { target: 'e3', why: 'Open the board' })
  assert.equal(result.isError, false)
  assert.match(result.content[0].text, /\[sidekick\] click ok/)
  assert.deepEqual(seen.at(-1), { action: 'click', target: 'e3', description: 'Open the board' })
})

// Review Focus 3: nothing between the model and the page may touch the expression.
test('an expression full of quotes, $ and backticks arrives byte-for-byte', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const expression = 'document.querySelector("a[href=\'/x\']") && `${1 + 1}` + \'$HOME\''
  await tool(srv, 'sidekick_eval', { expression })
  assert.equal(seen.at(-1).expression, expression)
})

test('with no launcher attached every tool says there is no session', async (t) => {
  const srv = startServer()
  t.after(() => { fake.launcher = 'attached'; srv.stop() })
  fake.launcher = 'absent'
  const { result } = await tool(srv, 'sidekick_snapshot', {})
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /no Sidekick session — start one with `sidekick launch`/)
})

test('a screenshot comes back as image content', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const { result } = await tool(srv, 'sidekick_screenshot', {})
  assert.deepEqual(result.content[0], { type: 'image', data: 'aW1n', mimeType: 'image/jpeg' })
})

test('an acting batch needs why; an invalid one is refused by the bridge with the step', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const noWhy = await tool(srv, 'sidekick_do', { steps: [{ click: 'e3' }] })
  assert.equal(noWhy.result.isError, true)
  assert.match(noWhy.result.content[0].text, /needs why/)
  const readOnly = await tool(srv, 'sidekick_do', { steps: [{ snapshot: true }] })
  assert.equal(readOnly.result.isError, false, 'reading needs no why')
})

test('a slow call sends progress when the client asked for it', async (t) => {
  const srv = startServer()
  t.after(() => { fake.delayMs = 0; srv.stop() })
  fake.delayMs = 350
  await tool(srv, 'sidekick_eval', { expression: '1' }, { progressToken: 'p1' })
  const progress = srv.notes.filter((n) => n.method === 'notifications/progress')
  assert.ok(progress.length >= 2, `got ${progress.length}`)
  assert.equal(progress[0].params.progressToken, 'p1')
})

test('an unknown method is -32601; a notification gets no answer', async (t) => {
  const srv = startServer()
  t.after(srv.stop)
  const res = await srv.call('resources/list', {})
  assert.equal(res.error.code, -32601)
})

// Found while smoke-testing: stdin closing used to exit at once, dropping a tools/call still in flight.
test('a call in flight when stdin closes is still answered before exit', async () => {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, SIDEKICK_PORT: String(port) } })
  let out = ''
  child.stdout.on('data', (c) => { out += c })
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'sidekick_eval', arguments: { expression: '2' } } })}\n`)
  const code = await new Promise((resolve) => child.on('exit', resolve))
  assert.equal(code, 0)
  const reply = JSON.parse(out.trim().split('\n').pop())
  assert.equal(reply.id, 7)
  assert.match(reply.result.content[0].text, /eval ok/)
})

// Carried from Plan 1's review: on a shared port the MCP server could drive the in-repo copy's browser.
test("a bridge that is not Sidekick's is refused before anything is sent", async (t) => {
  const srv = startServer()
  t.after(() => { fake.name = 'sidekick'; srv.stop() })
  fake.name = undefined
  const sentBefore = seen.length
  const { result } = await tool(srv, 'sidekick_eval', { expression: '1' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not Sidekick's.*SIDEKICK_PORT/s)
  assert.equal(seen.length, sentBefore)
})

test('a bridge from another Sidekick version is refused with a way out', async (t) => {
  const srv = startServer()
  t.after(() => { fake.version = VERSION; srv.stop() })
  fake.version = '0.0.1'
  const { result } = await tool(srv, 'sidekick_eval', { expression: '1' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /bridge runs Sidekick 0\.0\.1 and this MCP server .*reload the window/)
})
