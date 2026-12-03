#!/usr/bin/env node
// plugins/sidekick/verify/replay-main-world.js
// Probe for the session-replay spec §5.2 / §11 (Plan 14 Task 1): does rrweb have to run in the page's
// MAIN world? rrweb sees programmatic input values and insertRule by wrapping page prototypes, and a
// wrapper installed in a content script's isolated world is invisible to the page's own scripts.
// It also checks the two things Plan 14's recorder rests on: a MessagePort transferred from the isolated
// world arrives in MAIN (ruling 3's private channel), and maskInputFn gets (text, element) for every
// input type (the card-field masking rule).
//
// Headed, because it loads an MV3 extension. It writes a throwaway extension that loads the vendored
// rrweb twice, once in a MAIN-world content script and once in an isolated one, each recording into
// its own array, against its own 127.0.0.1 fixture page. Run once: `node verify/replay-main-world.js`.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const CALLER_RUNTIME = require('./caller-runtime').callerRuntimeDir()

const RRWEB = path.join(__dirname, '..', 'extension', 'vendor', 'rrweb-record.min.js')

const PAGE = `<!doctype html>
<html><head><title>replay probe</title>
<style id="s">body { font-family: sans-serif }</style>
</head><body>
<input id="react" name="firstName">
<input id="programmatic" name="nickname">
<input id="pw" type="password" name="password">
<input id="card" name="cardNumber">
<input id="csc" autocomplete="cc-csc" name="sec">
<input id="email" type="email" name="email">
</body></html>`

// Summaries are computed inside each world, so the isolated world's result fits in one DOM attribute.
const SUMMARY = `
function summarize(events) {
  const inputs = events.filter((e) => e.type === 3 && e.data && e.data.source === 5)
  const rules = events.filter((e) => e.type === 3 && e.data && e.data.source === 8)
  return {
    events: events.length,
    sawReactValue: inputs.some((e) => e.data.text === 'typed-react'),
    sawProgrammaticValue: inputs.some((e) => e.data.text === 'set-programmatic'),
    sawInsertRule: rules.some((e) => JSON.stringify(e.data).includes('probe-rule'))
  }
}`

const START = `
function startRecording(into, maskLog, onError) {
  const go = () => {
    try { globalThis.rrwebRecord.record({
      emit: (e) => into.push(e),
      maskInputOptions: { color: true, date: true, 'datetime-local': true, email: true, month: true, number: true,
        range: true, search: true, tel: true, text: true, time: true, url: true, week: true, textarea: true,
        select: true, password: true },
      maskInputFn: (text, el) => {
        if (maskLog) maskLog.push({ text, tag: el && el.tagName, name: el && el.getAttribute('name'),
          autocomplete: el && el.getAttribute('autocomplete'), type: el && el.getAttribute('type') })
        return text
      }
    }) } catch (err) { if (onError) onError(String(err && err.stack || err)) }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go)
  else go()
}`

const MAIN_JS = `${SUMMARY}
${START}
window.__probe = { events: [], maskFnArgs: [], portCrossedWorlds: false, helloSourceIsWindow: null }
startRecording(window.__probe.events, window.__probe.maskFnArgs)
window.addEventListener('message', (event) => {
  const data = event.data
  if (!data || data.channel !== 'probe' || data.type !== 'hello') return
  window.__probe.helloSourceIsWindow = event.source === window
  const port = event.ports && event.ports[0]
  if (!port) return
  window.__probe.portCrossedWorlds = true
  port.postMessage({ type: 'hello-back' })
})
window.__probeSummary = () => Object.assign(summarize(window.__probe.events), {
  maskFnArgs: window.__probe.maskFnArgs,
  portCrossedWorlds: window.__probe.portCrossedWorlds,
  helloSourceIsWindow: window.__probe.helloSourceIsWindow
})
`

const ISOLATED_JS = `${SUMMARY}
${START}
const isoEvents = []
let portAnswered = false
let isoError = null
startRecording(isoEvents, null, (e) => { isoError = e })
const channel = new MessageChannel()
channel.port1.onmessage = (event) => { if (event.data && event.data.type === 'hello-back') portAnswered = true }
const hello = () => window.postMessage({ channel: 'probe', type: 'hello' }, '*', [channel.port2])
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hello)
else hello()
document.addEventListener('probe-collect', () => {
  document.documentElement.setAttribute('data-iso', JSON.stringify(Object.assign(summarize(isoEvents), { portAnswered, error: isoError })))
})
`

function writeExtension(dir) {
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'replay-main-world probe',
    version: '0.0.1',
    content_scripts: [
      { matches: ['http://127.0.0.1/*'], run_at: 'document_start', world: 'MAIN', js: ['rrweb.js', 'main.js'] },
      { matches: ['http://127.0.0.1/*'], run_at: 'document_start', js: ['rrweb-isolated.js', 'isolated.js'] }
    ]
  }, null, 2))
  fs.copyFileSync(RRWEB, path.join(dir, 'rrweb.js'))
  fs.copyFileSync(RRWEB, path.join(dir, 'rrweb-isolated.js'))
  fs.writeFileSync(path.join(dir, 'main.js'), MAIN_JS)
  fs.writeFileSync(path.join(dir, 'isolated.js'), ISOLATED_JS)
}

function startServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(PAGE)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const { chromium } = require('../cli/launch/playwright').getChromium({ runtimeDir: CALLER_RUNTIME })
  const server = await startServer()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-replay-probe-'))
  const extDir = path.join(tmp, 'ext')
  fs.mkdirSync(extDir)
  writeExtension(extDir)
  const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    headless: false,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`]
  })
  let main, isolated
  try {
    const page = context.pages()[0] || (await context.newPage())
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    await page.waitForFunction(() => window.__probe && window.__probe.events.some((e) => e.type === 2))
    await pause(300)
    // The page's own scripts, as React would: the native setter plus an input event (a controlled
    // input's change), a plain programmatic set with no event (a re-render), and a rule added after load.
    await page.evaluate(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      const react = document.getElementById('react')
      setter.call(react, 'typed-react')
      react.dispatchEvent(new Event('input', { bubbles: true }))
      document.getElementById('programmatic').value = 'set-programmatic'
      document.getElementById('s').sheet.insertRule('.probe-rule { color: red }', 1)
    })
    await page.fill('#pw', 'hunter2')
    await page.fill('#card', '4111111111111111')
    await page.fill('#csc', '123')
    await page.fill('#email', 'a@b.c')
    await pause(500)
    main = await page.evaluate(() => window.__probeSummary())
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('probe-collect')))
    isolated = JSON.parse(await page.getAttribute('html', 'data-iso'))
  } finally {
    await context.close()
    server.close()
  }
  const seen = new Map()
  for (const arg of main.maskFnArgs) seen.set(arg.name, arg)
  console.log(JSON.stringify({
    mainSawValue: main.sawReactValue,
    mainSawProgrammaticValue: main.sawProgrammaticValue,
    isolatedSawValue: isolated.sawReactValue,
    isolatedSawProgrammaticValue: isolated.sawProgrammaticValue,
    mainSawInsertRule: main.sawInsertRule,
    isolatedSawInsertRule: isolated.sawInsertRule,
    portCrossedWorlds: main.portCrossedWorlds && isolated.portAnswered,
    helloSourceIsWindow: main.helloSourceIsWindow,
    maskFnArgs: [...seen.values()],
    events: { main: main.events, isolated: isolated.events },
    isolatedError: isolated.error
  }, null, 2))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
