// plugins/sidekick/cli/launch/browser.engine.test.js
// Auth-header scoping in a real engine. The stub test in browser.test.js only checks the predicate; what
// a redirect does with the headers is the engine's business, and it changed: from some Playwright after
// 1.37, route.continue({ headers }) applies the headers to every redirect the request initiates — an
// auth origin that 302s to an identity provider or a third party would hand it the tokens.
// Runs on Sidekick's pinned Playwright; SIDEKICK_PLAYWRIGHT=<dir of a playwright-core> runs it on another.
'use strict'
const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const { installAuthRoute } = require('./browser')

const { chromium } = require('./playwright').getChromium()

// Two origins (two ports on 127.0.0.1). Each records the headers it saw; the auth origin redirects.
function server(handle) {
  const seen = []
  const srv = http.createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); handle(req, res) })
  return { srv, seen, listen: () => new Promise((r) => srv.listen(0, '127.0.0.1', r)), origin: () => `http://127.0.0.1:${srv.address().port}` }
}

describe('auth headers in a real engine', () => {
  let browser
  let context
  let page
  const other = server((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>other</p>') })
  const app = server((req, res) => {
    if (req.url === '/sso') { res.writeHead(302, { location: `${other.origin()}/login` }); res.end(); return }
    if (req.url === '/set') { res.writeHead(200, { 'set-cookie': 'sid=abc; Path=/', 'content-type': 'text/html' }); res.end('<p>set</p>'); return }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<p>app</p>')
  })

  before(async () => {
    await app.listen()
    await other.listen()
    browser = await chromium.launch({ headless: true })
    context = await browser.newContext()
    await installAuthRoute(context, { headers: { authorization: 'Bearer SECRET' }, authOrigins: [app.origin()] })
    page = await context.newPage()
  })
  after(async () => {
    if (browser) await browser.close()
    app.srv.close()
    other.srv.close()
  })

  test('the auth origin gets the headers', async () => {
    await page.goto(`${app.origin()}/home`)
    assert.equal(app.seen.at(-1).headers.authorization, 'Bearer SECRET')
  })

  test('a redirect away from the auth origin is followed, without the headers', async () => {
    await page.goto(`${app.origin()}/sso`)
    assert.equal(page.url(), `${other.origin()}/login`, 'the browser still follows the redirect')
    const login = other.seen.find((r) => r.url === '/login')
    assert.ok(login, 'the other origin was reached')
    assert.equal(login.headers.authorization, undefined, 'the token must not follow the redirect')
  })

  test('cookies the auth origin sets still come back to it', async () => {
    await page.goto(`${app.origin()}/set`)
    await page.goto(`${app.origin()}/again`)
    assert.match(app.seen.at(-1).headers.cookie || '', /sid=abc/)
  })
})

// Chromium's Local Network Access (found moving to 1.64.1 / Chromium 156): a document the auth route fulfils
// has no IP address space, so a request from it to a loopback address waits on a permission prompt nobody sees.
// A dev server's HMR socket, or an asset server on localhost:3001, would hang. Sidekick grants the permission.
describe('a document the auth route fulfils can still reach loopback', () => {
  const crypto = require('crypto')
  let browser
  let page
  const assets = server((req, res) => { res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'text/plain' }); res.end('pong') })
  // The smallest WebSocket server: the handshake is all the page needs to see `open`.
  assets.srv.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  })
  const app = server((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>app</p>') })

  before(async () => {
    await app.listen()
    await assets.listen()
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext()
    await installAuthRoute(context, { headers: { authorization: 'Bearer SECRET' }, authOrigins: [app.origin()] })
    page = await context.newPage()
    await page.goto(`${app.origin()}/home`)
  })
  after(async () => {
    if (browser) await browser.close()
    app.srv.close()
    assets.srv.close()
  })

  const within = (ms, body) => page.evaluate(([ms, body]) => Promise.race([
    new Function(`return (${body})()`)(), new Promise((r) => setTimeout(() => r('timed out'), ms))
  ]), [ms, body])

  test('a WebSocket to loopback opens', async () => {
    const url = assets.origin().replace('http:', 'ws:')
    assert.equal(await within(3000, `() => new Promise((r) => { const ws = new WebSocket(${JSON.stringify(url)}); ws.onopen = () => r('open'); ws.onerror = () => r('error') })`), 'open')
  })

  // Playwright's grant denies every permission it doesn't list, so it must stay on the auth origins.
  test("another origin's permissions are left alone: geolocation still prompts", async () => {
    const other = await page.context().newPage()
    await other.goto(`${assets.origin()}/`)
    assert.equal(await other.evaluate(() => navigator.permissions.query({ name: 'geolocation' }).then((s) => s.state)), 'prompt')
    await other.close()
  })

  test('a fetch to another loopback origin answers', async () => {
    assert.equal(await within(3000, `() => fetch(${JSON.stringify(`${assets.origin()}/ping`)}).then((r) => r.text(), (e) => 'failed: ' + e.message)`), 'pong')
  })
})

// openBrowser's --disable-features replaces Playwright's own (Chromium keeps only the last one), so it carries a
// copy of Playwright's list. Read the list out of the playwright-core this suite runs on: a bump that changes it
// fails here rather than silently re-enabling HttpsUpgrades and the rest in every Sidekick browser.
test("the launch's --disable-features still carries every feature the pinned Playwright disables", () => {
  const fs = require('fs')
  const path = require('path')
  const { createRequire } = require('module')
  const { env } = require('../../bridge/env')
  const { RUNTIME_DIR, PLAYWRIGHT_CORE_VERSION } = require('./playwright')
  const { PLAYWRIGHT_DISABLED_FEATURES } = require('./browser')
  const dir = env('PLAYWRIGHT') || path.dirname(createRequire(path.join(RUNTIME_DIR, 'package.json')).resolve('playwright-core'))
  const bundle = ['lib/coreBundle.js', 'lib/server/chromium/chromiumSwitches.js']
    .map((f) => path.join(dir, f)).find((f) => fs.existsSync(f))
  assert.ok(bundle, `no chromiumSwitches source under ${dir}`)
  const block = fs.readFileSync(bundle, 'utf8').match(/disabledFeatures = \[([\s\S]*?)\]/)
  assert.ok(block, `no disabledFeatures list in ${bundle}`)
  const theirs = block[1].replace(/\/\/.*$/gm, '').match(/["'][A-Za-z0-9]+["']/g).map((s) => s.slice(1, -1))
  assert.deepEqual([...PLAYWRIGHT_DISABLED_FEATURES].sort(), [...theirs].sort(),
    `PLAYWRIGHT_DISABLED_FEATURES in browser.js no longer matches playwright-core ${env('PLAYWRIGHT') ? '(override)' : PLAYWRIGHT_CORE_VERSION}`)
})
