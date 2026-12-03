// plugins/sidekick/bridge/rules.engine.test.js
// Plan 10 against a real engine: a recording with an API variable and a when / then / otherwise
// checkpoint, replayed on a page whose data takes one branch or the other. What only a real page can
// settle: that the response log sees the page's own fetches, that a capture after a refetch waits for
// the fresh response, and that "is not present" is checked once the page has settled.
// Needs Sidekick's Playwright (`sidekick setup-browser`, or SIDEKICK_PLAYWRIGHT) — no server, no auth, no extension.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('vm')
const { chromium } = require('../cli/launch/playwright').getChromium()
const fs = require('fs')
const path = require('path')
const replay = require('./replay')
const replayExec = require('./replay-exec')
const exporter = require('./export')
require('./session-origins').configure({ origins: ['http://sk.test'], assetOrigins: [] })

const ORIGIN = 'http://sk.test'
// The page fetches /api/stats on load and again (with ?r=2) on a click, and shows the fee only when a
// list is shared and not archived — the rule without the flag and the locked branch.
const PAGE = (always) => `<!doctype html><html><body>
  <div id="app"></div><button id="refresh">Refresh</button>
  <script>
    window.__always = ${always ? 'true' : 'false'}
    async function load(query) {
      const res = await fetch('/api/stats' + query)
      const body = await res.json()
      const show = window.__always || (body.sharedLists || []).some((b) => b.isShared && !b.isArchived)
      document.getElementById('app').innerHTML = show ? '<div id="fee">Overdue badge <span id="price">$5.00</span></div>' : ''
    }
    load('')
    document.getElementById('refresh').onclick = () => load('?r=2')
  </script>
</body></html>`

const QUALIFIES = { sharedLists: [{ isShared: true, isArchived: true }, { isShared: true, isArchived: false }] }
const DOES_NOT = { sharedLists: [{ isShared: true, isArchived: true }] }

const fee = { kind: 'element', target: { candidates: [{ kind: 'id', css: '#fee' }] } }
const captureReminders = (n, after) => ({
  n, verb: 'capture', name: 'reminders', after,
  source: { kind: 'api', match: { method: 'GET', path: '/api/stats', operation: null, params: [] }, field: 'sharedLists' }
})
const feeRule = (n, extra = {}) => ({
  n, verb: 'checkpoint', label: 'Overdue badge', note: '', screenshot: 'none', severity: 'blocking',
  when: { mode: 'all', entries: [{ var: 'reminders', quantifier: 'any', where: [{ field: 'isShared', op: 'isTrue' }, { field: 'isArchived', op: 'isFalse' }] }] },
  then: [{ subject: fee, kind: 'visible' }],
  otherwise: [{ subject: fee, kind: 'notPresent' }],
  ...extra
})
const recording = (steps) => ({ id: 'r_engine', name: 'engine', startUrl: '/en/app/overview', startOrigin: 0, steps, lastRun: null })

let browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { if (browser) await browser.close() })

// One page per run: the executor attaches its listeners to the page it is given.
async function run(steps, { first, second = first, always = false, html } = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.route(`${ORIGIN}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/stats') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(url.searchParams.get('r') === '2' ? second : first) })
    }
    return route.fulfill({ contentType: 'text/html', body: html || PAGE(always) })
  })
  try {
    return await replayExec.runProgram({
      page, program: replay.buildProgram(recording(steps)), timeoutMs: 8000,
      shotPath: () => '/dev/null', writeFile: () => {}
    })
  } finally {
    await page.close()
  }
}

describe('rule checkpoints against a real page', () => {
  test('one recording takes then on a qualifying account, otherwise on another, and fails when the page is wrong', async () => {
    const yes = await run([captureReminders(1, 0), feeRule(2)], { first: QUALIFIES })
    assert.equal(yes.outcome, 'passed', JSON.stringify(yes.steps))
    assert.deepEqual([yes.steps[1].status, yes.steps[1].branch], ['ok', 'then'])

    const no = await run([captureReminders(1, 0), feeRule(2)], { first: DOES_NOT })
    assert.equal(no.outcome, 'passed', JSON.stringify(no.steps))
    assert.deepEqual([no.steps[1].status, no.steps[1].branch], ['ok', 'otherwise'])

    const wrong = await run([captureReminders(1, 0), feeRule(2)], { first: DOES_NOT, always: true })
    assert.equal(wrong.outcome, 'failed')
    assert.deepEqual([wrong.steps[1].status, wrong.steps[1].branch], ['failed', 'otherwise'])
    assert.match(wrong.steps[1].checks[0].reason, /1 element\(s\) still present/)
  })

  test('a fee row recorded with the real candidatesFor, among siblings, is "not present" on the other branch', async () => {
    // What the recorder really stores for a row with no testid or id: its text and a positional path.
    // With the fee gone, the path points at the next row (Total); absence must not count it.
    const LIST = (fee) => `<!doctype html><html><body><main><section>
      <div>Board $34.00</div>${fee ? '<div>overdue badge $5.00</div>' : ''}<div>Total $39.00</div>
    </section></main><script>fetch('/api/stats')</script></body></html>`
    const page = await browser.newPage()
    await page.setContent(LIST(true))
    await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, '..', 'extension', 'selectors.js'), 'utf8') })
    const candidates = await page.evaluate(() => {
      const el = [...document.querySelectorAll('div')].find((d) => d.textContent.includes('overdue badge'))
      return window.DEV_CHAT_SELECTORS.candidatesFor(el, document)
    })
    await page.close()
    assert.ok(candidates.some((c) => c.kind === 'path'), JSON.stringify(candidates))
    const recorded = { kind: 'element', target: { candidates } }
    const result = await run([captureReminders(1, 0), feeRule(2, {
      then: [{ subject: recorded, kind: 'visible' }], otherwise: [{ subject: recorded, kind: 'notPresent' }]
    })], { first: DOES_NOT, html: LIST(false) })
    assert.deepEqual([result.steps[1].status, result.steps[1].branch], ['ok', 'otherwise'], JSON.stringify(result.steps[1]))
  })

  test('a capture placed after the refetching click reads the second response, not the first', async () => {
    const result = await run([
      { n: 1, verb: 'click', target: { candidates: [{ kind: 'id', css: '#refresh' }] } },
      captureReminders(2, 1)
    ], { first: QUALIFIES, second: DOES_NOT })
    assert.equal(result.steps[1].status, 'ok', JSON.stringify(result.steps))
    assert.deepEqual(result.steps[1].value, DOES_NOT.sharedLists)
  })

  test('with no otherwise checks, a non-qualifying account is not applicable and the run inconclusive', async () => {
    const result = await run([captureReminders(1, 0), feeRule(2, { otherwise: undefined })], { first: DOES_NOT })
    assert.equal(result.steps[1].status, 'na')
    assert.equal(result.outcome, 'inconclusive')
  })

  test('the fee price read from the page as a number is what the exported spec\'s skNumber reads', async () => {
    const result = await run([
      { n: 1, verb: 'capture', name: 'price', source: { kind: 'page', target: { candidates: [{ kind: 'id', css: '#price' }] }, asNumber: true } }
    ], { first: QUALIFIES })
    assert.equal(result.steps[0].value, 5)
    const ctx = vm.createContext({})
    vm.runInContext(exporter.valueHelpers(), ctx)
    assert.equal(vm.runInContext("skNumber('$5.00')", ctx), result.steps[0].value)
  })
})
