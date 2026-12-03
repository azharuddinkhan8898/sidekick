// plugins/sidekick/bridge/list-exec.test.js
// A "for each" check replayed against a fake card list: what the executor does with what the page and
// the response say. The real-browser cases (order, hidden cards, a stray card) are list.engine.test.js.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const listExec = require('./list-exec')
require('./session-origins').configure({ origins: ['http://sk.test'], assetOrigins: [] })

// `lists` maps a list css to its cards. A card has `text`, `visible` (default true) and `has`: in-card
// lookups keyed `text:<t>`, `role:<r>:<name>` or a css, each with a count. A count > 0 is visible.
function fakePage({ lists = {}, later = null } = {}) {
  const calls = []
  let current = lists
  const inner = (card, key) => {
    const count = (card.has || {})[key] || 0
    return {
      key,
      count: async () => count,
      isVisible: async () => count > 0,
      isEnabled: async () => true,
      innerText: async () => ((card.texts || {})[key] || ''),
      waitFor: async () => {},
      screenshot: async () => Buffer.from('png')
    }
  }
  const cardLocator = (card, key) => ({
    key,
    count: async () => 1,
    isVisible: async () => card.visible !== false,
    isEnabled: async () => true,
    innerText: async () => (card.visible === false ? '' : card.text),
    getAttribute: async (name) => ((card.attrs || {})[name] ?? null),
    getByText: (text) => inner(card, `text:${text}`),
    getByRole: (role, opts) => inner(card, `role:${role}:${(opts || {}).name}`),
    locator: (css) => (css === 'xpath=..' ? { key: 'container', screenshot: async (o) => { calls.push({ op: 'screenshot', key: 'container', o }); return Buffer.from('png') } } : inner(card, css)),
    screenshot: async () => Buffer.from('png')
  })
  return {
    calls,
    locator: (css) => {
      calls.push({ op: 'locator', css })
      const cards = () => current[css] || []
      return {
        key: css,
        count: async () => cards().length,
        filter: ({ visible }) => ({ count: async () => cards().filter((c) => !visible || c.visible !== false).length }),
        nth: (i) => cardLocator(cards()[i], `${css}#${i}`),
        first: () => cardLocator(cards()[0], `${css}#0`)
      }
    },
    screenshot: async () => Buffer.from('png'),
    // `later` replaces the lists once the executor has polled once (cards arriving after load).
    tick: () => { if (later) current = later }
  }
}

const idleTracker = (idle = true) => ({ isIdle: () => idle, describe: () => ({ open: [], lastUrl: '' }) })
const clock = (page) => {
  let t = 0
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; if (page) page.tick() }
  }
}

const TESTID = { kind: 'testid', css: '[data-testid="board-card"]' }
const PATH = { kind: 'path', css: 'main > div' }
const LIST = { candidates: [TESTID, PATH], count: 3 }
const badge = { kind: 'element', target: { candidates: [{ kind: 'text', text: 'Starred' }] } }
const rule = (extra = {}) => ({
  n: 3, verb: 'checkpoint', rule: true, label: 'starred', note: '', screenshot: 'none', severity: 'blocking',
  forEach: { list: LIST, array: 'boards', pairBy: { field: 'name' } },
  when: { mode: 'all', entries: [{ var: 'item.starred', op: 'isTrue' }] },
  then: [{ subject: badge, kind: 'visible' }, { subject: { kind: 'card' }, kind: 'containsText', ref: 'item.price' }],
  otherwise: [{ subject: badge, kind: 'notPresent' }],
  ...extra
})
const vars = (boards) => new Map([['boards', { status: 'ok', value: boards }]])
const BOARDS = [{ name: 'Weekly shop', price: 12, starred: true }, { name: 'Bread', price: 4 }, { name: 'Pens & Paper', price: 6 }]
const WEEKLY = { text: 'Weekly shop $12 Pinned', has: { 'text:Starred': 1 } }
const BREAD = { text: 'Bread $4', has: {} }

async function run(page, step, v = vars(BOARDS), extra = {}) {
  const c = clock(page)
  return listExec.runListCheckpoint({
    page, step, vars: v, shotPath: (n) => `/runs/${n}.png`, writeFile: () => {}, tracker: idleTracker(),
    timeoutMs: 5000, sleep: c.sleep, now: c.now, ...extra
  })
}

test('each card is checked against its own item; an item with no card is ignored (V8)', async () => {
  const r = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY, BREAD] } }), rule())
  assert.equal(r.status, 'ok', JSON.stringify(r))
  assert.deepEqual(r.cards.map((c) => [c.status, c.branch, c.key]), [['ok', 'then', 'weekly shop'], ['ok', 'otherwise', 'bread']])
  assert.deepEqual(r.ignored, { count: 1, keys: ['pens & paper'] })
  assert.equal(r.hidden, 0)
  assert.match(r.trace[0], /^2 cards \(0 hidden, skipped\), 3 items in boards, paired by name/)
  assert.deepEqual(r.cards[0].checks.map((c) => c.status), ['ok', 'ok'])
  assert.match(r.cards[1].trace.join('\n'), /item\.starred missing/)
  assert.deepEqual(r.usedCandidates.list, TESTID)
})

test('a card with no item fails the checkpoint, naming the card (V9)', async () => {
  const stray = { text: 'Gift card $10', has: {} }
  const r = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY, BREAD, stray] } }), rule())
  assert.equal(r.status, 'failed')
  assert.equal(r.cards[2].status, 'failed')
  assert.match(r.cards[2].reason, /no item in boards matches this card \(by name\)/)
  assert.equal(r.cards[2].key, '')
  assert.equal(r.cards[0].status, 'ok')
})

test('ambiguous and duplicate cards fail with their own reasons', async () => {
  const items = [{ name: 'Apple' }, { name: 'Pear' }]
  const r = await run(fakePage({ lists: { [TESTID.css]: [{ text: 'Apple or Pear' }, { text: 'Apple a' }, { text: 'Apple b' }] } }),
    rule({ when: undefined, then: [], otherwise: undefined }), vars(items))
  assert.match(r.cards[0].reason, /matches items 0, 1 by name/)
  assert.match(r.cards[1].reason, /pairs with the same item as card 2/)
  assert.match(r.cards[2].reason, /pairs with the same item as card 1/)
})

test('a badge on a card whose item is not starred fails that card only', async () => {
  const basicWithBadge = { text: 'Bread $4 Starred', has: { 'text:Starred': 1 } }
  const r = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY, basicWithBadge] } }), rule())
  assert.equal(r.status, 'failed')
  assert.equal(r.cards[0].status, 'ok')
  assert.equal(r.cards[1].status, 'failed')
  assert.match(r.cards[1].checks[0].reason, /1 element\(s\) still present/)
})

test('hidden cards are skipped and counted, never failed (ruling 8, Review Focus 3)', async () => {
  const hidden = { text: 'Gift card', visible: false }
  const r = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY, BREAD, hidden] } }), rule())
  assert.equal(r.status, 'ok')
  assert.equal(r.hidden, 1)
  assert.equal(r.cards.length, 2)
  assert.match(r.trace[0], /1 hidden, skipped/)
})

test('no visible cards fails — a list check never passes vacuously (Review Focus 5)', async () => {
  const none = await run(fakePage({ lists: {} }), rule())
  assert.equal(none.status, 'failed')
  assert.match(none.reason, /no cards found/)
  const allHidden = await run(fakePage({ lists: { [TESTID.css]: [{ text: 'x', visible: false }] } }), rule())
  assert.equal(allHidden.status, 'failed')
  assert.match(allHidden.reason, /no cards found — .* matched nothing visible/)
})

test('cards that arrive after load are waited for', async () => {
  const page = fakePage({ lists: {}, later: { [TESTID.css]: [WEEKLY, BREAD] } })
  const r = await run(page, rule())
  assert.equal(r.status, 'ok')
  assert.equal(r.cards.length, 2)
})

test('a list that only a path selector finds still works', async () => {
  const r = await run(fakePage({ lists: { [PATH.css]: [WEEKLY, BREAD] } }), rule())
  assert.equal(r.status, 'ok')
  assert.deepEqual(r.usedCandidates.list, PATH)
})

// The broad path matched while the page was still loading, won before the cards
// rendered, and the check read 11 unrelated divs.
test('a path that matches while the page loads doesn\'t beat the recorded list once the page settles', async () => {
  const loading = { text: 'Loading…' }
  const page = fakePage({
    lists: { [PATH.css]: [loading] },
    later: { [TESTID.css]: [WEEKLY, BREAD], [PATH.css]: [{ text: 'CURRENT LIST' }, { text: 'All Work Home' }, WEEKLY, BREAD, { text: 'ribbon' }] }
  })
  const r = await run(page, rule())
  assert.deepEqual(r.usedCandidates.list, TESTID)
  assert.equal(r.cards.length, 2)
  assert.equal(r.status, 'ok', JSON.stringify(r))
})

test('the last run\'s path doesn\'t stick: a selector that isn\'t a path wins over a preferred path', async () => {
  const page = fakePage({ lists: { [TESTID.css]: [WEEKLY, BREAD], [PATH.css]: [WEEKLY, BREAD, { text: 'ribbon' }] } })
  const preferred = rule({ forEach: { list: { ...LIST, preferred: PATH }, array: 'boards', pairBy: { field: 'name' } } })
  const r = await run(page, preferred)
  assert.deepEqual(r.usedCandidates.list, TESTID)
  assert.equal(r.cards.length, 2)
  assert.equal(page.calls.find((c) => c.op === 'locator').css, PATH.css, 'the preferred one is still polled first')
})

// Plan 11's deferred minor: two network tabs, every candidate anchored to the tab that isn't showing.
test('a selector whose matches are all hidden gives way to the next one', async () => {
  const CSS = { kind: 'css', css: '.board-card' }
  const list = { candidates: [TESTID, CSS, PATH], count: 2 }
  const page = fakePage({ lists: { [TESTID.css]: [{ text: 'x', visible: false }, { text: 'y', visible: false }], [CSS.css]: [WEEKLY, BREAD] } })
  const r = await run(page, rule({ forEach: { list, array: 'boards', pairBy: { field: 'name' } } }))
  assert.equal(r.status, 'ok', JSON.stringify(r))
  assert.deepEqual(r.usedCandidates.list, CSS)
})

test('the selector closest to the recorded count wins; the order breaks a tie', async () => {
  const WIDE = { kind: 'css', css: '.board-card, .ribbon' }
  const list = (count) => ({ candidates: [WIDE, TESTID, PATH], count })
  const lists = { [WIDE.css]: [WEEKLY, BREAD, { text: 'ribbon' }, { text: 'ribbon' }], [TESTID.css]: [WEEKLY, BREAD] }
  const closest = await run(fakePage({ lists }), rule({ forEach: { list: list(2), array: 'boards', pairBy: { field: 'name' } } }))
  assert.deepEqual(closest.usedCandidates.list, TESTID)
  const tie = await run(fakePage({ lists }), rule({ forEach: { list: list(3), array: 'boards', pairBy: { field: 'name' } } }))
  assert.deepEqual(tie.usedCandidates.list, WIDE)
  const unknown = await run(fakePage({ lists }), rule({ forEach: { list: list(0), array: 'boards', pairBy: { field: 'name' } } }))
  assert.deepEqual(unknown.usedCandidates.list, WIDE, 'no recorded count: the order decides')
})

test('every card na → checkpoint na; one ok and one na → ok (ruling 10)', async () => {
  const noOtherwise = rule({ otherwise: undefined })
  const na = await run(fakePage({ lists: { [TESTID.css]: [BREAD] } }), noOtherwise)
  assert.equal(na.status, 'na')
  assert.deepEqual(na.cards.map((c) => [c.status, c.branch]), [['na', 'na']])
  const mixed = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY, BREAD] } }), noOtherwise)
  assert.equal(mixed.status, 'ok')
})

test('a missing array reads as empty, so every card is unmatched; an unread array fails like any variable (V11)', async () => {
  const missing = await run(fakePage({ lists: { [TESTID.css]: [BREAD] } }), rule(), new Map([['boards', { status: 'ok', value: undefined, missing: true }]]))
  assert.equal(missing.status, 'failed')
  assert.match(missing.cards[0].reason, /no item in boards matches/)
  const unread = await run(fakePage({ lists: { [TESTID.css]: [BREAD] } }), rule(), new Map([['boards', { status: 'unread', reason: 'no GET /api/boards response within 90s' }]]))
  assert.equal(unread.status, 'failed')
  assert.match(unread.reason, /boards couldn't be read: no GET \/api\/boards response/)
  const notArray = await run(fakePage({ lists: { [TESTID.css]: [BREAD] } }), rule(), vars(5))
  assert.match(notArray.reason, /boards is not a list/)
})

test('an item field missing in a check fails that card with "item.price is missing" (ruling 3)', async () => {
  const r = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY] } }), rule(), vars([{ name: 'Weekly shop', starred: true }]))
  assert.equal(r.cards[0].status, 'failed')
  assert.match(r.cards[0].checks[1].reason, /item\.price is missing/)
})

test('network not idle after the cards appear fails with "wait failed"', async () => {
  const r = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY] } }), rule(), vars(BOARDS), { tracker: idleTracker(false) })
  assert.equal(r.status, 'failed')
  assert.match(r.reason, /wait failed: network to http:\/\/sk\.test did not go idle/)
})

test('pairing by position, and a recording variable on the right of a card check', async () => {
  const v = new Map([['boards', { status: 'ok', value: BOARDS }], ['currency', { status: 'ok', value: '$' }]])
  const step = rule({ forEach: { list: LIST, array: 'boards', pairBy: { position: true } }, when: undefined, otherwise: undefined,
    then: [{ subject: { kind: 'card' }, kind: 'containsText', ref: 'currency' }] })
  const r = await run(fakePage({ lists: { [TESTID.css]: [WEEKLY, BREAD] } }), step, v)
  assert.equal(r.status, 'ok')
  assert.deepEqual(r.cards.map((c) => c.key), ['item 0', 'item 1'])
  assert.match(r.trace[0], /paired by position/)
})

test('an element screenshot is of the cards\' container; a note is pending unless na', async () => {
  const page = fakePage({ lists: { [TESTID.css]: [WEEKLY, BREAD] } })
  const written = []
  const r = await run(page, rule({ screenshot: 'element', note: 'badge looks right' }), vars(BOARDS), { writeFile: (f) => written.push(f) })
  assert.equal(r.screenshot, '/runs/3.png')
  assert.ok(page.calls.some((c) => c.op === 'screenshot' && c.key === 'container'))
  assert.equal(r.review, 'pending')
  const na = await run(fakePage({ lists: { [TESTID.css]: [BREAD] } }), rule({ otherwise: undefined, note: 'x' }))
  assert.equal(na.review, undefined)
})

test('pairing values are redacted by their field name in card keys and ignored keys (final review, V13)', async () => {
  const items = [{ email: 'jane@example.com' }, { email: 'bob@example.com' }]
  const step = rule({ forEach: { list: LIST, array: 'boards', pairBy: { field: 'email' } }, when: undefined, then: [], otherwise: undefined })
  const r = await run(fakePage({ lists: { [TESTID.css]: [{ text: 'Line for jane@example.com' }] } }), step, vars(items))
  assert.equal(r.cards[0].status, 'ok')
  assert.ok(!r.cards[0].key.includes('jane@example.com'), r.cards[0].key)
  assert.ok(!JSON.stringify(r.ignored).includes('bob@example.com'), JSON.stringify(r.ignored))
  assert.equal(r.ignored.count, 1)
})

// Plan 12: pairing by a card attribute.
test('pairing by a card attribute: the trace and the unmatched reason name it (Review Focus 3)', async () => {
  const boards = [{ id: 'TASK-1', name: 'Weekly shop', price: 12, starred: true }, { id: 'TASK-2', name: 'Bread', price: 4 }]
  const page = fakePage({ lists: { [TESTID.css]: [
    { ...WEEKLY, attrs: { 'data-testid': 'todo-card-TASK-1' } },
    { ...BREAD, attrs: { 'data-testid': 'todo-card-TASK-2' } },
    { text: 'Reminder tile', has: {} }
  ] } })
  const r = await run(page, rule({ forEach: { list: LIST, array: 'boards', pairBy: { field: 'id', attr: 'data-testid' } } }), vars(boards))
  assert.ok(r.trace.some((line) => /3 cards \(0 hidden, skipped\), 2 items in boards, paired by id ↔ card data-testid/.test(line)), r.trace.join('\n'))
  assert.deepEqual(r.cards.map((c) => c.status), ['ok', 'ok', 'failed'])
  assert.equal(r.cards[2].reason, 'no item in boards matches this card (by id ↔ card data-testid)')
  assert.equal(r.cards[0].text, 'Weekly shop $12 Pinned', 'the row still shows the card text')
  assert.equal(r.cards[0].key, 'task-1')
  assert.doesNotMatch(JSON.stringify(r), /todo-card-TASK-/, 'attribute values never reach the artifact')
})
