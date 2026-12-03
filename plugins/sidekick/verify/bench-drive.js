#!/usr/bin/env node
// plugins/sidekick/verify/bench-drive.js
// Times each layer of the drive path against an isolated bridge (port 4699, temp state dir) and headless
// Chromium. Run before and after a change to the drive path; the agent's turns dominate real latency,
// so these numbers should stay small and a blocked click should stay under 2s.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

// Sidekick's own Playwright is the caller's (`sidekick setup-browser`), read before the state dir is ours.
const CALLER_RUNTIME = require('./caller-runtime').callerRuntimeDir()
process.env.SIDEKICK_PORT = '4699' // fixed and isolated: a caller's SIDEKICK_PORT may be their live bridge
process.env.SIDEKICK_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-bench-')) // always fresh, never a caller's
const PORT = Number(process.env.SIDEKICK_PORT)

const { chromium } = require('../cli/launch/playwright').getChromium({ runtimeDir: CALLER_RUNTIME })
const { listen } = require('../bridge/server')
const { attach } = require('../bridge/control-client')
const { EXTENSION_ORIGIN } = require('../bridge/constants')

function post(p, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: p, method: 'POST',
      headers: { 'content-type': 'application/json', origin: EXTENSION_ORIGIN, 'content-length': Buffer.byteLength(data) }
    }, (res) => {
      let s = ''
      res.on('data', (c) => { s += c })
      res.on('end', () => resolve(s ? JSON.parse(s) : {}))
    })
    req.on('error', reject)
    req.end(data)
  })
}

async function time(label, n, fn) {
  const ts = []
  for (let i = 0; i < n; i += 1) {
    const t = process.hrtime.bigint()
    await fn()
    ts.push(Number(process.hrtime.bigint() - t) / 1e6)
  }
  ts.sort((a, b) => a - b)
  console.log(`${label.padEnd(48)} median ${ts[Math.floor(n / 2)].toFixed(1)}ms  (min ${ts[0].toFixed(1)}, max ${ts[n - 1].toFixed(1)})`)
}

;(async () => {
  const bridge = await listen({ port: PORT })
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  await page.setContent(`<button id="b">go</button>
    <div style="position:relative;margin-top:40px"><button id="covered">covered</button>
    <div style="position:absolute;inset:0"></div></div>`)
  const ctl = attach({ page })
  await new Promise((r) => setTimeout(r, 300))

  await time('raw page.evaluate', 20, () => page.evaluate('1+1'))
  await time('bridge eval', 20, () => post('/api/drive', { action: 'eval', expression: '1+1' }))
  await time('bridge snapshot', 10, () => post('/api/drive', { action: 'snapshot' }))

  const grant = post('/api/control-session', { why: 'bench' })
  await new Promise((r) => setTimeout(r, 100))
  const card = bridge.session.messages.filter((m) => m.role === 'consent').pop()
  await post('/api/drive/consent', { driveId: card.driveId, allowed: true })
  await grant

  const snap = await post('/api/drive', { action: 'snapshot' })
  const ref = snap.value.snapshot.entries.find((e) => e.name === 'go').ref
  await time('click by ref, no state', 10, () => post('/api/drive', { action: 'click', target: ref, description: 'x', state: false }))
  await time('click by ref + state', 10, () => post('/api/drive', { action: 'click', target: ref, description: 'x' }))
  const t = Date.now()
  const blocked = await post('/api/drive', { action: 'click', target: '#covered', description: 'x', state: false })
  console.log(`${'blocked click'.padEnd(48)} ${Date.now() - t}ms  → ${blocked.reason}`)

  ctl.stop()
  await browser.close()
  bridge.server.close()
  process.exit(0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
