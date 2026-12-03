// plugins/sidekick/extension/panel-rows.test.js
// Plan 19's panel flows, run for real like panel-inputs.test.js: the content scripts in manifest order in a
// headless page, a fake `chrome.runtime` answering bridgeCall from a table. The Run table (§7.1) opens for
// a recording with inputs, asks the bridge for the gate as it changes, and sends its rows on Run.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { chromium } = require('../cli/launch/playwright').getChromium()
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))
const ISOLATED = MANIFEST.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js

const FAKE_CHROME = () => {
  window.__sent = []
  window.__reply = {}
  const listeners = []
  window.__portEmit = (msg) => listeners.forEach((fn) => fn(msg))
  const port = {
    onMessage: { addListener: (fn) => listeners.push(fn), removeListener: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      window.__sent.push(JSON.parse(JSON.stringify(msg)))
      const answer = window.__reply[msg.type]
      if (!answer) return
      const res = typeof answer === 'function' ? answer(msg.body) : answer
      setTimeout(() => window.__portEmit({ type: `${msg.type}-result`, reqId: msg.reqId, ok: res.ok !== false, status: res.status || 200, body: res.body || {} }), 0)
    }
  }
  window.chrome = {
    runtime: { connect: () => port, onMessage: { addListener: () => {} }, sendMessage: () => {} },
    storage: { local: { get: (keys, cb) => cb({}), set: () => {} }, session: { get: (keys, cb) => cb && cb({}), set: () => {} } },
    downloads: { download: () => {} }
  }
}

const INPUTS = {
  body: {
    ok: true, name: 'todos', steps: 5,
    inputs: [{ name: 'todo', default: 'Get milk' }, { name: 'qty', default: '1' }],
    secrets: [],
    rows: [{ todo: 'Travel' }, { todo: 'Auto-Pay subscription' }]
  }
}

describe('the panel\'s Run table (Plan 19)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })

  async function boot({ inputs = 2 } = {}) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME)
    await page.evaluate((n) => {
      window.__reply['recordings-list'] = { body: { recordings: [{ id: 'r_1', name: 'todos', steps: 5, checks: 0, ...(n ? { inputs: n } : {}) }], launcher: true, inFlight: [] } }
    }, inputs)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate(() => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [], recording: { active: false } }))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t).map((m) => m.body), type)
  // A function answer travels as its source and is rebuilt in the page (Playwright can't serialise it).
  const reply = (type, value) => (typeof value === 'function'
    ? page.evaluate(([t, src]) => { window.__reply[t] = (0, eval)(`(${src})`) }, [type, value.toString()])
    : page.evaluate(([t, v]) => { window.__reply[t] = v }, [type, value]))
  const text = () => page.evaluate(() => document.getElementById('dev-chat-host').shadowRoot.textContent)
  async function openTable() {
    await reply('recording-inputs', INPUTS)
    await reply('recording-run', (body) => (body.dryRun
      ? { body: { ok: true, dryRun: true, rows: body.rows.length, changing: body.rows.length, kind: 'payment', reasons: [] } }
      : { body: { ok: true, runId: 'run_1', total: 5 } }))
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.click(shadow('[data-run="r_1"]'))
    await page.waitForSelector(shadow('[data-rt-run]'))
  }
  const runLabel = () => page.textContent(shadow('[data-rt-run]'))

  test('Run on a recording with inputs opens the table with the saved rows and asks for the gate', async () => {
    await boot()
    await openTable()
    assert.deepEqual(await sent('recording-inputs'), [{ id: 'r_1' }])
    assert.equal(await page.inputValue(shadow('[data-rt-cell="0:todo"]')), 'Travel')
    assert.equal(await page.inputValue(shadow('[data-rt-cell="1:todo"]')), 'Auto-Pay subscription')
    await page.waitForFunction(() => /2 real purchases/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-rt-run]').textContent))
    assert.equal(await runLabel(), '▶ Run 2 rows · 2 real purchases')
    const dry = (await sent('recording-run')).filter((b) => b.dryRun)
    assert.ok(dry.length >= 1)
    assert.deepEqual(dry[0].rows, INPUTS.body.rows)
  })

  test('＋ Row, a typed cell, then Run sends the rows to save', async () => {
    await boot()
    await openTable()
    await page.click(shadow('[data-rt-add]'))
    await page.fill(shadow('[data-rt-cell="2:todo"]'), 'Get milk')
    await page.click(shadow('[data-rt-run]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'recording-run' && !m.body.dryRun))
    const real = (await sent('recording-run')).filter((b) => !b.dryRun)
    assert.deepEqual(real, [{ id: 'r_1', rows: [{ todo: 'Travel' }, { todo: 'Auto-Pay subscription' }, { todo: 'Get milk' }], saveRows: true }])
  })

  test('Paste rows replaces the table; a name that is no input is refused under the box', async () => {
    await boot()
    await openTable()
    await page.click(shadow('[data-rt-paste]'))
    await page.fill(shadow('[data-rt-paste-text]'), 'tdo\nA')
    await page.click(shadow('[data-rt-paste-use]'))
    await page.waitForFunction(() => /no input called "tdo"/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
    assert.match(await text(), /row 1: no input called "tdo" — this recording has: todo, qty/)
    assert.equal(await page.inputValue(shadow('[data-rt-cell="0:todo"]')), 'Travel', 'the table is left as it was')
    await page.fill(shadow('[data-rt-paste-text]'), 'todo\tqty\nA\t1\nB\t\n')
    await page.click(shadow('[data-rt-paste-use]'))
    await page.waitForSelector(shadow('[data-rt-cell="1:qty"]'))
    assert.equal(await page.inputValue(shadow('[data-rt-cell="0:todo"]')), 'A')
    assert.equal(await page.inputValue(shadow('[data-rt-cell="1:todo"]')), 'B')
    assert.equal(await page.locator(shadow('[data-rt-cell="2:todo"]')).count(), 0)
    assert.equal(await page.locator(shadow('[data-rt-paste-text]')).count(), 0)
  })

  test('Reset to default is one blank row', async () => {
    await boot()
    await openTable()
    await page.click(shadow('[data-rt-reset]'))
    assert.equal(await page.locator(shadow('[data-rt-cell$=":todo"]')).count(), 1)
    assert.equal(await page.inputValue(shadow('[data-rt-cell="0:todo"]')), '')
  })

  test('a batch confirmation counts the rows; confirming resends the same rows', async () => {
    await boot()
    await openTable()
    await reply('recording-run', (body) => (body.dryRun
      ? { body: { ok: true, dryRun: true, rows: body.rows.length, changing: 1, kind: 'payment', reasons: [] } }
      : body.confirmed
        ? { body: { ok: true, runId: 'run_1', total: 5, batch: { id: 'batch_1', of: 3 } } }
        : { ok: false, status: 409, body: { ok: false, needsConfirmation: true, steps: 5, rows: 3, changing: 1, reasons: ['input todo = "Auto-Pay subscription" (payment word)'] } }))
    await page.click(shadow('[data-rt-add]'))
    await page.click(shadow('[data-rt-run]'))
    await page.waitForSelector(shadow('[data-confirm-ok]'))
    assert.match(await text(), /3 rows of 5 steps, including what looks like a payment or an account change:/)
    await page.click(shadow('[data-confirm-ok]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'recording-run' && m.body.confirmed))
    const confirmed = (await sent('recording-run')).find((b) => b.confirmed)
    assert.deepEqual(confirmed.rows, [{ todo: 'Travel' }, { todo: 'Auto-Pay subscription' }, {}])
  })

  test('the table\'s buttons and headers are styled for its white card, not the dark panel', async () => {
    await boot()
    await openTable()
    const look = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const css = (sel, prop) => getComputedStyle(root.querySelector(sel))[prop]
      return {
        add: css('[data-rt-add]', 'backgroundColor'), remove: css('[data-rt-remove]', 'backgroundColor'),
        cancel: css('[data-rt-cancel]', 'color'), th: css('.rt-table th', 'color')
      }
    })
    assert.equal(look.add, 'rgb(255, 255, 255)')
    assert.equal(look.remove, 'rgb(255, 255, 255)')
    assert.equal(look.cancel, 'rgb(23, 32, 42)')
    assert.equal(look.th, 'rgb(23, 32, 42)')
  })

  test('a recording without inputs runs as before', async () => {
    await boot({ inputs: 0 })
    await reply('recording-run', { body: { ok: true, runId: 'run_1', total: 5 } })
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.click(shadow('[data-run="r_1"]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'recording-run'))
    assert.deepEqual(await sent('recording-run'), [{ id: 'r_1' }])
    assert.deepEqual(await sent('recording-inputs'), [])
  })

  test('the banner counts rows during a batch', async () => {
    await boot()
    await page.evaluate(() => window.__portEmit({
      type: 'events', status: 'idle', events: [],
      control: { active: true, why: 'Replaying "todos" — 3 rows', id: 'g1' },
      run: { active: true, runId: 'run_2', name: 'todos', n: 4, total: 12, batch: { id: 'batch_1', row: 2, of: 3 } }
    }))
    await page.waitForFunction(() => /row 2 of 3 · step 4 of 12/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
  })
})

describe('the panel\'s batch card (Plan 19)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })
  const ROW = (row, outcome, summary = {}) => ({
    row, runId: `run_${row}`, outcome, inputs: [{ name: 'todo', value: `item ${row}` }],
    summary: { passed: 1, failed: 0, review: 0, ...summary }, ms: 1000, failure: null, abortReason: null
  })
  const notice = (rows, extra = {}) => ({
    id: '1-a', seq: 1, role: 'run-notice', text: 'Run of "todos" finished.', ts: '2026-10-24T10:00:00.000Z',
    batch: { batchId: 'batch_1', name: 'todos', of: rows.length, ran: rows.length,
      passed: rows.filter((r) => r.outcome === 'passed').length,
      failed: rows.filter((r) => r.outcome === 'failed').length, ms: 3000, rows, notRun: null },
    ...extra
  })
  async function show(message) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate((m) => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [m], recording: { active: false } }), message)
    await page.click(shadow('.wrap.collapsed'))
    await page.waitForSelector(shadow('.msg.notice'))
    return page.getAttribute(shadow('.msg.notice'), 'class')
  }

  test('a batch notice renders its card, failed when a row failed', async () => {
    const cls = await show(notice([ROW(1, 'passed'), ROW(2, 'failed')]))
    assert.match(cls, /status-failed/)
    assert.match(await page.textContent(shadow('.msg.notice')), /▶ todos · 2 rows · 1 of 2 passed/)
  })

  test('pending when a row has a note to review; passed when all passed', async () => {
    assert.match(await show(notice([ROW(1, 'passed', { review: 1 }), ROW(2, 'failed')])), /status-pending/)
    assert.match(await show(notice([ROW(1, 'passed'), ROW(2, 'passed')])), /status-passed/)
  })

  test('a single run\'s notice renders as before', async () => {
    const cls = await show({
      id: '1-a', seq: 1, role: 'run-notice', text: 'Run of recording "todos" finished — passed.', ts: '2026-10-24T10:00:00.000Z',
      report: { name: 'todos', runId: 'run_1', ms: 1000, summary: { passed: 1, failed: 0, review: 0, outcome: 'passed' }, rows: [], inputs: [] }
    })
    assert.match(cls, /status-passed/)
    assert.equal(await page.locator(shadow('[data-run-expand="run_1"]')).count(), 1)
  })
})

test('a review posted after a batch notice rendered updates that row on the card', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const shadow = (sel) => `#dev-chat-host >> ${sel}`
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    const row = (n, review) => ({ row: n, runId: `run_${n}`, outcome: 'passed', inputs: [], summary: { passed: 1, failed: 0, review }, ms: 1000, failure: null, abortReason: null })
    const message = {
      id: '1-a', seq: 1, role: 'run-notice', text: 'Run of "todos" finished.', ts: '2026-10-24T10:00:00.000Z',
      batch: { batchId: 'batch_1', name: 'todos', of: 2, ran: 2, passed: 2, failed: 0, ms: 2000, rows: [row(1, 1), row(2, 0)], notRun: null }
    }
    await page.evaluate((m) => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [m], recording: { active: false } }), message)
    await page.click(shadow('.wrap.collapsed'))
    assert.match(await page.getAttribute(shadow('.msg.notice'), 'class'), /status-pending/)
    await page.evaluate(() => window.__portEmit({
      type: 'events', status: 'idle', events: [],
      run: { active: false, runId: '', name: '', n: 0, total: 0, batch: null, report: { runId: 'run_1', name: 'todos', summary: { passed: 1, failed: 0, review: 0, outcome: 'passed' }, rows: [] } }
    }))
    await page.waitForFunction(() => /status-passed/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.msg.notice').className))
  } finally {
    await browser.close()
  }
})
