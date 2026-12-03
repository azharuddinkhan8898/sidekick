#!/usr/bin/env node
// plugins/sidekick/verify/replay-cost.js
// Probe for the session-replay spec §11 "Cost" (Plan 14 Task 14, ruling 17): does the screen recorder
// slow the page? The same 10-step program runs 5 times with replay.enabled true and 5 times with it false
// (alternating, a fresh browser each time), through the real executor (replay-exec.runProgram) on a page
// the generated extension records. It prints the median step time for each and the difference; the
// spec's bar is within 5%.
//
// Headed, because it loads the MV3 extension. No bridge runs: the recorder still records, hashes and
// batches (holding them for a panel that never connects), which is all of its cost inside the page.
// Run once: `node verify/replay-cost.js`.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

// Resolved before the state dir is pointed at this run's folder, which has no runtime in it.
const CALLER_RUNTIME = require('./caller-runtime').callerRuntimeDir()
const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-replay-cost-'))
process.env.SIDEKICK_PORT = String(4700 + (process.pid % 90)) // nothing listens there: the panel stays offline
process.env.SIDEKICK_STATE_DIR = path.join(RUN_DIR, 'state')
const { generateExtension } = require('../cli/launch/extension')
const { LAUNCHER_MARK } = require('../cli/launch/browser')
const { runProgram } = require('../bridge/replay-exec')
const sessionOrigins = require('../bridge/session-origins')

const RUNS = 5
const STEPS = 10
// A page that does real work per click: each button adds 60 styled rows, the way a list view loads.
const CSS = Array.from({ length: 400 }, (_, i) => `.r${i}{padding:${i % 7}px;color:#${(i * 2654435761 % 0xffffff).toString(16).padStart(6, '0')}}`).join('\n')
const PAGE = `<!doctype html><html><head><title>replay cost</title><style>${CSS}</style></head><body>
<main id="app">${Array.from({ length: STEPS }, (_, i) => `<button data-testid="b${i + 1}">load ${i + 1}</button>`).join('')}
<input data-testid="q" placeholder="filter"><ul id="list"></ul></main>
<script>
document.getElementById('app').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return
  const list = document.getElementById('list')
  for (let i = 0; i < 60; i++) { const li = document.createElement('li'); li.className = 'r' + ((i * 7) % 400); li.textContent = b.textContent + ' · row ' + i; list.appendChild(li) }
  const sheet = document.styleSheets[0]; sheet.insertRule('.added' + list.children.length + '{margin:1px}', sheet.cssRules.length)
})
</script></body></html>`

const median = (xs) => { const s = xs.slice().sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

function serve() {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE) })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function once(chromium, origin, enabled, i) {
  const outDir = path.join(RUN_DIR, `ext-${enabled ? 'on' : 'off'}-${i}`)
  generateExtension({ origins: [origin], port: Number(process.env.SIDEKICK_PORT), name: 'replay-cost', outDir,
    replay: { enabled, mask: [], block: [], recId: 'rec_cost_0000' } })
  const context = await chromium.launchPersistentContext(path.join(RUN_DIR, `profile-${enabled ? 'on' : 'off'}-${i}`), {
    headless: false, viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${outDir}`, `--load-extension=${outDir}`]
  })
  try {
    const page = context.pages()[0] || (await context.newPage())
    await page.addInitScript(LAUNCHER_MARK)
    const program = {
      startUrl: `${origin}/`,
      steps: Array.from({ length: STEPS }, (_, k) => ({ n: k + 1, verb: 'click', label: `load ${k + 1}`, candidates: [{ kind: 'testid', css: `[data-testid="b${k + 1}"]`, unique: true }] }))
    }
    const result = await runProgram({ page, program, pageContextImpl: async () => null })
    const recording = await page.evaluate(() => Boolean(window.rrwebRecord) && window.__SIDEKICK_REPLAY_STARTED__ === true)
    if (result.outcome !== 'passed') throw new Error(`run ${enabled ? 'on' : 'off'} #${i}: ${result.outcome} ${JSON.stringify(result.steps.find((s) => s.status !== 'ok'))}`)
    return { ms: result.steps.map((s) => s.ms), recording }
  } finally {
    await context.close()
  }
}

async function main() {
  const { chromium } = require('../cli/launch/playwright').getChromium({ runtimeDir: CALLER_RUNTIME })
  const server = await serve()
  const origin = `http://127.0.0.1:${server.address().port}`
  sessionOrigins.configure({ origins: [origin] })
  const on = []
  const off = []
  let recorderSeen = true
  try {
    for (let i = 0; i < RUNS; i++) {
      const a = await once(chromium, origin, true, i)
      recorderSeen = recorderSeen && a.recording
      on.push(...a.ms)
      off.push(...(await once(chromium, origin, false, i)).ms)
      process.stderr.write(`[cost] run ${i + 1}/${RUNS} done\n`)
    }
  } finally {
    server.close()
    fs.rmSync(RUN_DIR, { recursive: true, force: true })
  }
  const mOn = median(on)
  const mOff = median(off)
  console.log(JSON.stringify({
    steps: on.length, recorderStarted: recorderSeen, cssBytes: CSS.length,
    medianStepMs: { replayOn: mOn, replayOff: mOff },
    differencePct: mOff ? Math.round(((mOn - mOff) / mOff) * 1000) / 10 : null
  }, null, 2))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
