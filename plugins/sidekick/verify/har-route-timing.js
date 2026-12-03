#!/usr/bin/env node
// plugins/sidekick/verify/har-route-timing.js
// Probe for HAR spec §3.3 (Plan 13 Task 2): what Playwright reports for a request that installAuthRoute
// fulfils — every local dev-server call goes that way. Does request.timing() keep a breakdown, what do sizes() and
// allHeaders() return, and does the header the route injects show up in allHeaders()?
//
// Headless, no app and no tokens: its own 127.0.0.1 fixture server on a free port. The same page is also
// loaded without the route, so the two can be compared. Run once: `node verify/har-route-timing.js`.
'use strict'
const http = require('http')
const { installAuthRoute } = require('../cli/launch/browser')
const CALLER_RUNTIME = require('./caller-runtime').callerRuntimeDir()

const PAGE = `<!doctype html><title>probe</title><script>
  window.done = fetch('/api/thing', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' })
    .then((r) => r.json())
</script>`

function startServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/thing') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', 'x-probe-response': 'yes' })
        res.end(JSON.stringify({ ok: true, sawAuth: req.headers['x-probe-auth'] || null, echoed: body }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(PAGE)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function probe(browser, origin, { route }) {
  const context = await browser.newContext()
  try {
    if (route) await installAuthRoute(context, { headers: { 'x-probe-auth': 'probe-secret' }, authOrigins: [origin] })
    const page = await context.newPage()
    const finished = new Promise((resolve) => {
      page.on('requestfinished', async (request) => {
        if (!request.url().endsWith('/api/thing')) return
        const response = await request.response()
        const requestHeaders = await request.allHeaders()
        resolve({
          timing: request.timing(),
          sizes: await request.sizes(),
          requestHeaders,
          responseHeaders: response ? await response.allHeaders() : null,
          httpVersion: response && typeof response.httpVersion === 'function' ? await response.httpVersion().catch(() => null) : 'n/a',
          statusText: response ? response.statusText() : null,
          sawInjectedHeader: Object.prototype.hasOwnProperty.call(requestHeaders, 'x-probe-auth')
        })
      })
    })
    await page.goto(origin + '/')
    const body = await page.evaluate(() => window.done)
    const result = await finished
    return { ...result, serverSawAuth: body.sawAuth }
  } finally {
    await context.close()
  }
}

async function main() {
  const { chromium } = require('../cli/launch/playwright').getChromium({ runtimeDir: CALLER_RUNTIME })
  const server = await startServer()
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ headless: true })
  try {
    const routed = await probe(browser, origin, { route: true })
    const direct = await probe(browser, origin, { route: false })
    console.log(JSON.stringify({ routed, direct }, null, 2))
  } finally {
    await browser.close()
    server.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
