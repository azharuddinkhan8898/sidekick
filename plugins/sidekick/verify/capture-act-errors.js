#!/usr/bin/env node
// plugins/sidekick/verify/capture-act-errors.js
// The error text act.js's classifier reads, captured from the pinned Playwright (or SIDEKICK_PLAYWRIGHT).
// Playwright rewords its errors between versions, so act.test.js reads what this writes. A pin bump is
// `node verify/capture-act-errors.js` and a test run, never strings typed from memory.
'use strict'
const fs = require('fs')
const path = require('path')
const { chromium, version, source } = require('../cli/launch/playwright').getChromium()

// The shapes act.js meets, each with act's own 1.5s action timeout. Styles live in <style>, so a blocking
// element's opening tag is just its class or id, as act.test.js expects.
const PAGE = `<!doctype html><html><head><style>
  .veil, #dev-chat-host { position: fixed; inset: 0; }
  #hid { display: none; }
  @keyframes sk-move { from { transform: translateX(0) } to { transform: translateX(200px) } }
  #mov { animation: sk-move 0.2s linear infinite; }
</style></head><body></body></html>`
const CASES = {
  intercept: { html: '<button id="cov">c</button><div class="veil"></div>', run: (p) => p.locator('#cov').click({ timeout: 1500 }) },
  panel: { html: '<button id="cov">c</button><div id="dev-chat-host"></div>', run: (p) => p.locator('#cov').click({ timeout: 1500 }) },
  hidden: { html: '<button id="hid">h</button>', run: (p) => p.locator('#hid').click({ timeout: 1500 }) },
  disabled: { html: '<button id="dis" disabled>d</button>', run: (p) => p.locator('#dis').click({ timeout: 1500 }) },
  strict: { html: '<button class="dup">x</button><button class="dup">y</button>', run: (p) => p.locator('.dup').click({ timeout: 1500 }) },
  detached: {
    html: '<button id="gone">g</button>',
    run: async (p) => {
      const handle = await p.$('#gone')
      await p.evaluate(() => document.getElementById('gone').remove())
      await handle.click({ timeout: 1500 })
    }
  },
  bareTimeout: { html: '', run: (p) => p.locator('#a').fill('x', { timeout: 1500 }) },
  // Retry loops that end in "waiting 500ms": the cause sits higher up the log.
  notEditable: { html: '<input id="ro" readonly>', run: (p) => p.locator('#ro').fill('x', { timeout: 1500 }) },
  unstable: { html: '<button id="mov">m</button>', run: (p) => p.locator('#mov').click({ timeout: 1500 }) },
  missingOption: { html: '<select id="sel"><option>a</option></select>', run: (p) => p.locator('#sel').selectOption('zzz', { timeout: 1500 }) }
}

;(async () => {
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const messages = {}
  try {
    for (const [name, { html, run }] of Object.entries(CASES)) {
      await page.setContent(PAGE.replace('<body></body>', `<body>${html}</body>`))
      try {
        await run(page)
        throw new Error(`${name}: the action succeeded, so there is no error to capture`)
      } catch (e) {
        if (/the action succeeded/.test(e.message)) throw e
        messages[name] = e.message
      }
    }
  } finally {
    await browser.close()
  }
  const out = path.join(__dirname, '..', 'bridge', 'fixtures', `act-errors-${version}.json`)
  fs.writeFileSync(out, JSON.stringify({ playwrightCore: version, capturedAt: new Date().toISOString().slice(0, 10), messages }, null, 2) + '\n')
  process.stdout.write(`captured ${Object.keys(messages).length} messages from ${source}\n→ ${out}\n`)
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1) })
