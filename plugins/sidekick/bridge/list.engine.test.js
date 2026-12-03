// plugins/sidekick/bridge/list.engine.test.js
// Plan 11 against a real engine: a "for each" check over board cards, replayed on a page whose boards come
// from a fetch. What only a real page can settle: that the detector's list selectors and card-relative
// selectors (`:scope > …`) work in Playwright, that hidden cards are skipped, that the page's own order
// doesn't matter when pairing by name, and that the exported helpers pair the cards replay paired.
// Needs Sidekick's Playwright (`sidekick setup-browser`, or SIDEKICK_PLAYWRIGHT) — no server, no auth.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('vm')
const fs = require('fs')
const path = require('path')
const { chromium } = require('../cli/launch/playwright').getChromium()
const replay = require('./replay')
const replayExec = require('./replay-exec')
const exporter = require('./export')
require('./session-origins').configure({ origins: ['http://sk.test'], assetOrigins: [] })

const ORIGIN = 'http://sk.test'
// Ordinary boards have no `starred` key at all, as a backend may send them (Review Focus 2).
const BOARDS = [
  { id: 'TASK-0', name: 'Bread', price: 4 },
  { id: 'TASK-1', name: 'Weekly shop', price: 12, starred: true },
  { id: 'TASK-2', name: 'Pens & Paper', price: 6 },
  { id: 'TASK-3', name: 'Data Max', price: 70 }
]

// Renders one card per board except `dropCard`, the starred one first (as a BoardSlider would), plus a
// hidden card from "another tab" and, optionally, a stray card no board names. With `attrs` (Plan 12), each
// card carries its board id as `id` and shows no name — the key is only in the attributes.
const PAGE = ({ badgeOn = 'starred', strayCard = false, dropCard = 'Data Max', attrs = false } = {}) => `<!doctype html><html><body>
  <main><h1>Add todo</h1><section data-testid="boards"></section></main>
  <script>
    fetch('/api/boards').then((r) => r.json()).then((body) => {
      const boards = body.boards.filter((p) => p.name !== ${JSON.stringify(dropCard)})
      boards.sort((a, b) => (b.starred ? 1 : 0) - (a.starred ? 1 : 0))
      const attrs = ${attrs ? 'true' : 'false'}
      const card = (p, extra = '') => '<div class="card" data-testid="board-card"' + (attrs && p.id ? ' id="' + p.id + '"' : '') + extra + '>' +
        (attrs ? '' : '<h3>' + p.name.replace('&', '&amp;') + '</h3>') +
        (${JSON.stringify(badgeOn)} === 'all' || p.starred ? '<span class="badge">Pinned</span>' : '') + '<b>$' + p.price + '</b></div>'
      document.querySelector('section').innerHTML = boards.map((p) => card(p)).join('') +
        card({ name: 'Old board', price: 9 }, ' style="display:none"') +
        (${strayCard ? 'true' : 'false'} ? card({ name: 'Gift card', price: 10 }) : '')
    })
  </script>
</body></html>`

let browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { if (browser) await browser.close() })

async function servePage(page, opts) {
  await page.route(`${ORIGIN}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/boards') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ boards: BOARDS }) })
    return route.fulfill({ contentType: 'text/html', body: PAGE(opts) })
  })
}

// What the panel would record: the detector's list from the starred card's badge, and the badge
// relative to its card.
async function detected() {
  const page = await browser.newPage()
  await servePage(page, {})
  await page.goto(`${ORIGIN}/en/app/board`)
  await page.waitForSelector('.badge')
  for (const file of ['selectors.js', 'list-detect.js']) {
    await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, '..', 'extension', file), 'utf8') })
  }
  const found = await page.evaluate(() => {
    const badge = document.querySelector('.badge')
    const level = window.DEV_CHAT_LIST.detect(badge, document).levels[0]
    const card = level.items.find((c) => c.contains(badge))
    return { list: { candidates: level.candidates, count: level.count, tag: level.tag }, badge: window.DEV_CHAT_LIST.candidatesWithin(badge, card) }
  })
  await page.close()
  return found
}

const steps = ({ list, badge }) => [
  { n: 1, verb: 'capture', name: 'boards', after: 0, itemFields: ['name', 'price'],
    source: { kind: 'api', match: { method: 'GET', path: '/api/boards', operation: null, params: [] }, field: 'boards' } },
  {
    n: 2, verb: 'checkpoint', label: 'starred boards', note: '', screenshot: 'none', severity: 'blocking',
    forEach: { list, array: 'boards', pairBy: { field: 'name' } },
    when: { mode: 'all', entries: [{ var: 'item.starred', op: 'isTrue' }] },
    then: [{ subject: { kind: 'element', target: { candidates: badge } }, kind: 'visible' }, { subject: { kind: 'card' }, kind: 'containsText', ref: 'item.price' }],
    otherwise: [{ subject: { kind: 'element', target: { candidates: badge } }, kind: 'notPresent' }, { subject: { kind: 'card' }, kind: 'containsText', ref: 'item.price' }]
  }
]

async function run(recordingSteps, opts = {}, { timeoutMs = 8000 } = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await servePage(page, opts)
  try {
    return await replayExec.runProgram({
      page, timeoutMs, shotPath: () => '/dev/null', writeFile: () => {},
      program: replay.buildProgram({ id: 'r_list', name: 'list', startUrl: '/en/app/board', startOrigin: 0, steps: recordingSteps, lastRun: null })
    })
  } finally {
    await page.close()
  }
}

describe('for-each checks against a real page', () => {
  let found
  before(async () => { found = await detected() })

  test('the detector found the visible cards and a card-relative badge', () => {
    assert.equal(found.list.count, 3)
    assert.deepEqual(found.list.candidates[0], { kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' })
    assert.ok(found.badge.some((c) => c.kind === 'path' && c.css.startsWith(':scope > ')), JSON.stringify(found.badge))
  })

  test('order differs from the API, one board has no card, one card is hidden: every card passes (Review Focus 2, 3, 4)', async () => {
    const result = await run(steps(found))
    const cp = result.steps[1]
    assert.equal(result.outcome, 'passed', JSON.stringify(cp))
    assert.deepEqual(cp.cards.map((c) => [c.key, c.status, c.branch]),
      [['weekly shop', 'ok', 'then'], ['bread', 'ok', 'otherwise'], ['pens & paper', 'ok', 'otherwise']])
    assert.deepEqual(cp.ignored, { count: 1, keys: ['data max'] })
    assert.equal(cp.hidden, 1)
  })

  test('a badge on every card fails only the non-starred cards', async () => {
    const cp = (await run(steps(found), { badgeOn: 'all' })).steps[1]
    assert.equal(cp.status, 'failed')
    assert.deepEqual(cp.cards.map((c) => c.status), ['ok', 'failed', 'failed'])
    for (const card of cp.cards.slice(1)) assert.match(card.checks[0].reason, /1 element\(s\) still present/)
  })

  test('a stray card no board names fails with its reason', async () => {
    const cp = (await run(steps(found), { strayCard: true })).steps[1]
    assert.equal(cp.status, 'failed')
    const stray = cp.cards.find((c) => /Gift card/.test(c.text))
    assert.equal(stray.status, 'failed')
    assert.match(stray.reason, /no item in boards matches this card \(by name\)/)
  })

  // Plan 11's deferred minor: a selector matching only another tab's hidden cards gives way to the next.
  test('a selector that matches only hidden cards gives way to the detector\'s list', async () => {
    const hiddenOnly = { kind: 'css', css: '[data-testid="board-card"][style*="display:none"]' }
    const list = { ...found.list, candidates: [hiddenOnly, ...found.list.candidates] }
    const result = await run(steps({ list, badge: found.badge }))
    const cp = result.steps[1]
    assert.equal(result.outcome, 'passed', JSON.stringify(cp))
    assert.equal(cp.cards.length, 3)
    assert.equal(cp.hidden, 1)
  })

  test('a list that is not on the page fails with "no cards found" (Review Focus 5)', async () => {
    const missing = steps({ list: { candidates: [{ kind: 'css', css: 'main > .nope' }], count: 3 }, badge: found.badge })
    const result = await run(missing, {}, { timeoutMs: 1500 })
    assert.equal(result.outcome, 'failed')
    assert.match(result.steps[1].reason, /no cards found/)
  })

  test('the exported helpers pair the page\'s cards as replay did', async () => {
    const cp = (await run(steps(found), { strayCard: true })).steps[1]
    const ctx = vm.createContext({})
    vm.runInContext(`${exporter.valueHelpers()}\n${exporter.listHelpers()}`, ctx)
    ctx.args = [cp.cards.map((c) => c.text), BOARDS, { field: 'name' }]
    const exported = vm.runInContext('skPair(...args)', ctx)
    // A card replay paired has no pairing reason; one it couldn't pair has one.
    assert.deepEqual(exported.cards.map((c) => c.status === 'paired'), cp.cards.map((c) => !c.reason))
    assert.deepEqual([...exported.ignored], [3])
    const spec = exporter.exportRecording({ id: 'r', name: 'list', slug: 'list', startUrl: '/en/app/board', steps: steps(found), lastRun: null }).content
    assert.match(spec, /skPair\(await skCards\(skList\), boards \|\| \[\], \{ field: 'name' \}\)/)
  })

  // Plan 12: the key is only in the card's id, so text can't pair it; the attribute can.
  test('pairing by a card attribute when the key isn\'t in the text', async () => {
    const byAttr = (pairBy) => steps(found).map((s) => (s.n === 2 ? { ...s, forEach: { ...s.forEach, pairBy } } : s))
    const result = await run(byAttr({ field: 'id', attr: 'id' }), { attrs: true })
    const cp = result.steps[1]
    assert.equal(result.outcome, 'passed', JSON.stringify(cp))
    assert.deepEqual(cp.cards.map((c) => [c.key, c.status, c.branch]), [['task-1', 'ok', 'then'], ['task-0', 'ok', 'otherwise'], ['task-2', 'ok', 'otherwise']])
    assert.deepEqual(cp.ignored, { count: 1, keys: ['task-3'] })
    assert.ok(cp.trace.some((line) => /paired by id ↔ card id/.test(line)), cp.trace.join('\n'))

    const page = await browser.newPage()
    await servePage(page, { attrs: true })
    await page.goto(`${ORIGIN}/en/app/board`)
    await page.waitForSelector('.badge')
    const ids = await page.$$eval('[data-testid="board-card"]', (els) => els.filter((el) => el.offsetParent !== null).map((el) => el.id))
    await page.close()
    const ctx = vm.createContext({})
    vm.runInContext(`${exporter.valueHelpers()}\n${exporter.listHelpers({ attr: true })}`, ctx)
    ctx.args = [ids, BOARDS, { field: 'id', attr: 'id' }]
    const exported = vm.runInContext('skPair(...args)', ctx)
    assert.deepEqual(exported.cards.map((c) => c.status === 'paired'), cp.cards.map((c) => !c.reason))
    assert.deepEqual([...exported.ignored], [3])

    const byName = await run(byAttr({ field: 'name' }), { attrs: true })
    assert.equal(byName.outcome, 'failed', 'with no names in the text, only the attribute pairs the cards')
  })
})
