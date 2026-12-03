// plugins/sidekick/extension/panel-rules.test.js
// Plan 10's panel flows, run for real: the isolated-world content scripts load in manifest order into a
// headless page, with a fake `chrome.runtime` whose port answers bridgeCall from a table the test sets.
// The flows are wiring (which click opens what, what survives a pick, what is posted), so they need the
// real panel.js, not its renderers.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { chromium } = require('../cli/launch/playwright').getChromium()
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))
const ISOLATED = MANIFEST.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js

// The fake extension: a port whose postMessage is answered from window.__reply[type] (an object, or a
// function of the body), recording everything sent in window.__sent.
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

const fee = { kind: 'testid', css: '[data-testid="fee"]', unique: true }
const LEGACY = { n: 3, verb: 'checkpoint', label: 'old', asserts: [{ kind: 'visible' }], target: { tag: 'div', text: 'Overdue badge $5.00', candidates: [fee] } }
const RULE = { n: 4, verb: 'checkpoint', label: 'rule', note: '', screenshot: 'element', severity: 'blocking',
  then: [{ subject: { kind: 'element', target: { tag: 'div', text: 'Overdue badge $5.00', candidates: [fee] } }, kind: 'visible' }] }
const IN_FLIGHT = [
  { n: 1, verb: 'click', target: { candidates: [{ kind: 'testid', css: '[data-testid="board"]' }] } },
  { n: 2, verb: 'capture', name: 'isArchived', source: { kind: 'api' }, sample: false },
  LEGACY, RULE
]
const CALLS = [
  { id: 'c1', label: 'POST /graphql · ListDetails', method: 'POST', path: '/graphql', operation: 'ListDetails', status: 200, ts: 5, requestTs: 4,
    params: [{ name: 'variables.listId', value: 'L1', on: true }, { name: 'variables.lang', value: 'en', on: false }] }
]

describe('the panel\'s Plan 10 flows', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`

  before(async () => {
    browser = await chromium.launch({ headless: true })
  })
  after(async () => { if (browser) await browser.close() })

  // A fresh page per test: the panel installs once per document.
  const FEE_HTML = '<main><button data-testid="board">Board</button><div data-testid="fee" style="width:200px">Overdue badge $5.00</div></main>'
  async function boot({ html = FEE_HTML, steps = IN_FLIGHT } = {}) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(html)
    await page.evaluate(FAKE_CHROME)
    await page.evaluate((list) => { window.__reply['recordings-list'] = { body: { inFlight: list, recordings: [] } } }, steps)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate(() => window.__portEmit({
      type: 'snapshot', status: 'idle', messages: [], recording: { active: true, steps: 4, checks: 2, variables: 1 }, recordingHere: true
    }))
    await page.waitForSelector(shadow('[data-record-checkpoint]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t), type)
  const reply = (type, value) => page.evaluate(([t, v]) => { window.__reply[t] = v }, [type, value])
  const altClickFee = () => page.click('[data-testid="fee"]', { modifiers: ['Alt'] })

  test('the bar shows the variable count; ✓ Checkpoint opens the rule modal with no element', async () => {
    await boot()
    assert.match(await page.textContent(shadow('.recbar')), /1 variable/)
    await page.click(shadow('[data-record-checkpoint]'))
    await page.waitForSelector(shadow('.rulemodal'))
    assert.equal(await page.locator(shadow('.rulemodal [data-pick^="then."]')).count(), 0, 'no check yet: nothing to pick for')
    // the variable captured before this check is offered
    await page.click(shadow('[data-add="condition"]'))
    assert.match(await page.innerHTML(shadow('[data-draft="when.entries.0.var"]')), /isArchived/)
  })

  test('a pick for a check sets its subject and brings the rest of the draft back', async () => {
    await boot()
    await page.click(shadow('[data-record-checkpoint]'))
    await page.fill(shadow('[data-draft="label"]'), 'typed before the pick')
    await page.click(shadow('[data-add="check-then"]'))
    await page.click(shadow('[data-pick="then.0"]'))
    assert.equal(await page.locator(shadow('.rulemodal')).count(), 0, 'the modal hides for the pick')
    await altClickFee()
    await page.waitForSelector(shadow('.rulemodal'))
    assert.equal(await page.inputValue(shadow('[data-draft="label"]')), 'typed before the pick')
    assert.match(await page.textContent(shadow('[data-draft="then.0.subject"] option[selected]')), /Overdue badge \$5\.00/)
  })

  test('Esc during a pick brings the modal back unchanged', async () => {
    await boot()
    await page.click(shadow('[data-record-checkpoint]'))
    await page.fill(shadow('[data-draft="label"]'), 'kept')
    await page.click(shadow('[data-add="check-then"]'))
    await page.click(shadow('[data-pick="then.0"]'))
    await page.keyboard.press('Escape')
    await page.waitForSelector(shadow('.rulemodal'))
    assert.equal(await page.inputValue(shadow('[data-draft="label"]')), 'kept')
  })

  test('a plain Alt+click → gear opens the rule modal with the element as then[0]\'s subject', async () => {
    await boot()
    await page.evaluate(() => { window.__reply['recordings-list'].body.inFlight = window.__reply['recordings-list'].body.inFlight.slice(0, 2) })
    await altClickFee()
    await page.click(shadow('.recgear'))
    await page.waitForSelector(shadow('.rulemodal'))
    assert.match(await page.textContent(shadow('[data-draft="then.0.subject"] option[selected]')), /Overdue badge \$5\.00/)
  })

  test('an edit chip opens the legacy modal on a legacy step, and the rule modal on a rule step', async () => {
    await boot()
    await altClickFee()
    await page.click(shadow('.recgear'))
    await page.waitForSelector(shadow('[data-cp-edit="3"]'))
    await page.click(shadow('[data-cp-edit="3"]'))
    await page.waitForSelector(shadow('[data-el="cp-label"]'))
    assert.equal(await page.inputValue(shadow('[data-el="cp-label"]')), 'old')
    await page.click(shadow('[data-cp-edit="4"]'))
    await page.waitForSelector(shadow('.rulemodal[data-rule-n="4"]'))
    assert.equal(await page.inputValue(shadow('[data-draft="label"]')), 'rule')
  })

  test('saving a rule posts the body, and a refusal is shown in the modal', async () => {
    await boot()
    await reply('record-checkpoint', { ok: false, status: 400, body: { ok: false, reason: 'nothing to check — add a check' } })
    await page.click(shadow('[data-record-checkpoint]'))
    await page.fill(shadow('[data-draft="label"]'), 'fee rule')
    await page.click(shadow('[data-rule-save]'))
    await page.waitForFunction(() => /nothing to check/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-rule-error]').textContent))
    const [posted] = await sent('record-checkpoint')
    assert.equal(posted.body.label, 'fee rule')
    assert.deepEqual(posted.body.then, [])
    await reply('record-checkpoint', { body: { ok: true, n: 5 } })
    await page.click(shadow('[data-rule-save]'))
    await page.waitForFunction(() => !document.getElementById('dev-chat-host').shadowRoot.querySelector('.rulemodal'))
  })

  test('a reference image chosen in the rule modal is sent with the check', async () => {
    await boot()
    await reply('record-checkpoint', { body: { ok: true, n: 5 } })
    await page.click(shadow('[data-record-checkpoint]'))
    await page.click(shadow('[data-add="check-then"]'))
    await page.fill(shadow('[data-draft="then.0.value"]'), 'Total')
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake')])
    await page.setInputFiles(shadow('[data-rule-image]'), { name: 'comp.png', mimeType: 'image/png', buffer: png })
    await page.click(shadow('[data-rule-save]'))
    await page.waitForFunction(() => !document.getElementById('dev-chat-host').shadowRoot.querySelector('.rulemodal'))
    const [posted] = await sent('record-checkpoint')
    assert.match(posted.body.referenceImage, /^data:image\/png;base64,/)
  })

  test('the API variable flow: call list → JSON tree → capture form → record-capture; a 400 stays in the form', async () => {
    await boot()
    await reply('record-calls', { body: { ok: true, calls: CALLS } })
    await reply('record-call', { body: { ok: true, text: '{"data":{"isArchived":false}}', truncated: false } })
    await reply('record-capture', { ok: false, status: 400, body: { ok: false, reason: '"isArchived" is taken' } })
    await page.click(shadow('[data-record-variable]'))
    await page.click(shadow('[data-var-source="api"]'))
    await page.click(shadow('[data-call-id="c1"]'))
    await page.click(shadow('[data-json-path="data.isArchived"]'))
    assert.equal(await page.inputValue(shadow('[data-capture-name]')), 'isArchived2', 'a taken name gets a number')
    await page.uncheck(shadow('[data-param="variables.listId"]'))
    await page.click(shadow('[data-capture-save]'))
    await page.waitForFunction(() => /is taken/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.vcap').textContent))
    const [posted] = await sent('record-capture')
    assert.deepEqual(posted.body, {
      name: 'isArchived2',
      source: { kind: 'api', match: { method: 'POST', path: '/graphql', operation: 'ListDetails',
        params: [{ name: 'variables.listId', value: 'L1', on: false }, { name: 'variables.lang', value: 'en', on: false }] }, field: 'data.isArchived' },
      requestTs: 4,
      sample: false
    })
  })

  test('a page variable: Alt+click an element, Read as number, saved as a page capture', async () => {
    await boot()
    await reply('record-capture', { body: { ok: true, n: 5 } })
    await page.click(shadow('[data-record-variable]'))
    await page.click(shadow('[data-var-source="page"]'))
    await altClickFee()
    await page.waitForSelector(shadow('.vcap'))
    await page.check(shadow('[data-capture-number]'))
    await page.click(shadow('[data-capture-save]'))
    await page.waitForFunction(() => !document.getElementById('dev-chat-host').shadowRoot.querySelector('.vcap'))
    const [posted] = await sent('record-capture')
    assert.equal(posted.body.source.kind, 'page')
    assert.equal(posted.body.source.asNumber, true)
    assert.equal(posted.body.source.target.candidates[0].css, '[data-testid="fee"]')
    assert.equal(posted.body.sample, 'Overdue badge $5.00')
  })

  test('a 409 or 503 from the call list is shown in the chooser', async () => {
    await boot()
    await reply('record-calls', { ok: false, status: 409, body: { ok: false, reason: 'a run is in progress — the call list is back when it ends' } })
    await page.click(shadow('[data-record-variable]'))
    await page.click(shadow('[data-var-source="api"]'))
    await page.waitForFunction(() => /a run is in progress/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.vpick').textContent))
  })

  // ---- Plan 11: For each --------------------------------------------------------------------------

  const BOARDS_HTML = `<main style="padding-top:80px"><h1 id="outside">Add todo</h1><section data-testid="boards">
    <div class="card" data-testid="board-card"><h3>Weekly shop</h3><span class="badge">Pinned</span><b>$12</b></div>
    <div class="card" data-testid="board-card"><h3>Bread</h3><b>$4</b></div>
    <div class="card" data-testid="board-card"><h3>Pens &amp; Paper</h3><b>$6</b></div>
  </section></main>`
  const TABS_HTML = `<main style="padding-top:80px"><div id="tabs">
    <section class="tab"><div class="card"><span class="badge">Pinned</span></div><div class="card"><span>Bread</span></div><div class="card"><span>Plus</span></div></section>
    <section class="tab"><div class="card"><span>A</span></div><div class="card"><span>B</span></div></section>
  </div></main>`
  const BOARDS_CAPTURE = { n: 2, verb: 'capture', name: 'boards', source: { kind: 'api', match: { method: 'GET', path: '/api/boards', operation: null, params: [] }, field: 'boards' },
    itemFields: ['name', 'price', 'starred'] }
  const LIST_FLIGHT = [{ n: 1, verb: 'click', target: { candidates: [{ kind: 'css', css: 'h1' }] } }, BOARDS_CAPTURE]
  const PAIRED = { body: { ok: true, itemCount: 3, best: { by: 'field', field: 'name', paired: 3, total: 3 }, fields: [{ field: 'name', paired: 3, ambiguous: 0 }, { field: 'price', paired: 3, ambiguous: 0 }] } }
  const outlines = () => page.locator(shadow('.listoutline')).count()

  async function pickList(selector = '.badge') {
    await page.click(shadow('[data-record-checkpoint]'))
    await page.fill(shadow('[data-draft="label"]'), 'starred boards')
    await page.click(shadow('[data-add="foreach"]'))
    assert.equal(await page.locator(shadow('.rulemodal')).count(), 0, 'the modal hides for the list pick')
    await page.click(selector, { modifiers: ['Alt'] })
    await page.waitForSelector(shadow('.rm-foreach'))
  }

  test('For each: an Alt+click on a card finds the list, outlines it, and keeps what was typed', async () => {
    await boot({ html: BOARDS_HTML, steps: LIST_FLIGHT })
    await pickList()
    assert.match(await page.textContent(shadow('.rm-foreach')), /3 cards/)
    assert.equal(await outlines(), 3)
    assert.equal(await page.inputValue(shadow('[data-draft="label"]')), 'starred boards')
    assert.equal(await page.locator(shadow('[data-list="wider"][disabled]')).count(), 1, 'no wider level on this page')
  })

  test('an Alt+click with no list around it says so in the modal', async () => {
    await boot({ html: BOARDS_HTML, steps: LIST_FLIGHT })
    await page.click(shadow('[data-record-checkpoint]'))
    await page.click(shadow('[data-add="foreach"]'))
    await page.click('#outside', { modifiers: ['Alt'] })
    await page.waitForFunction(() => /no repeated list around that element/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-rule-error]').textContent))
    assert.equal(await page.locator(shadow('[data-add="foreach"]')).count(), 1)
  })

  test('Wider and Narrower move between the repeated levels', async () => {
    await boot({ html: TABS_HTML, steps: LIST_FLIGHT })
    await pickList()
    assert.match(await page.textContent(shadow('.rm-count')), /3 cards/)
    await page.click(shadow('[data-list="wider"]'))
    await page.waitForFunction(() => /2 cards/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.rm-count').textContent))
    assert.equal(await outlines(), 2)
    assert.equal(await page.inputValue(shadow('[data-draft="label"]')), 'starred boards')
    await page.click(shadow('[data-list="narrower"]'))
    await page.waitForFunction(() => /3 cards/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.rm-count').textContent))
  })

  test('choosing the array asks the bridge how the cards pair, and selects the suggestion', async () => {
    await boot({ html: BOARDS_HTML, steps: LIST_FLIGHT })
    await reply('record-pairing', PAIRED)
    await pickList()
    await page.selectOption(shadow('[data-draft="forEach.array"]'), 'boards')
    await page.waitForFunction(() => /Matched by name: 3 of 3 cards/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.rm-foreach').textContent))
    const [asked] = await sent('record-pairing')
    assert.equal(asked.body.name, 'boards')
    assert.equal(asked.body.cardTexts.length, 3)
    assert.match(asked.body.cardTexts[0], /Weekly shop/)
    assert.equal(await page.inputValue(shadow('[data-draft="forEach.pairBy"]')), 'field:name')
  })

  test('the pairing request carries each card\'s attributes, and an attribute suggestion is selected (Plan 12)', async () => {
    const html = BOARDS_HTML.replace(/<div class="card" data-testid="board-card">/g, (() => { let i = 0; return () => `<div class="card" id="TASK-${++i}" data-testid="board-card">` })())
    await boot({ html, steps: LIST_FLIGHT })
    await reply('record-pairing', { body: { ok: true, itemCount: 3, best: { by: 'attr', field: 'id', attr: 'id', paired: 3, total: 3 }, fields: [{ field: 'id', attr: 'id', paired: 3, ambiguous: 0 }, { field: 'name', paired: 3, ambiguous: 0 }] } })
    await pickList()
    await page.selectOption(shadow('[data-draft="forEach.array"]'), 'boards')
    await page.waitForFunction(() => /Matched by id ↔ card id: 3 of 3 cards/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.rm-foreach').textContent))
    const [asked] = await sent('record-pairing')
    assert.equal(asked.body.cardAttrs.length, 3)
    assert.equal(asked.body.cardAttrs[0].id, 'TASK-1')
    assert.equal(asked.body.cardAttrs[0]['data-testid'], 'board-card')
    assert.equal(await page.inputValue(shadow('[data-draft="forEach.pairBy"]')), 'attr:id:id')
  })

  test('a refused pairing request shows its reason in the For each section', async () => {
    await boot({ html: BOARDS_HTML, steps: LIST_FLIGHT })
    await reply('record-pairing', { ok: false, status: 409, body: { ok: false, reason: 'a run is in progress — pairing is back when it ends' } })
    await pickList()
    await page.selectOption(shadow('[data-draft="forEach.array"]'), 'boards')
    await page.waitForFunction(() => /a run is in progress/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.rm-foreach .rm-error')?.textContent || ''))
  })

  test('New from API picks an array from a response and comes back with it chosen', async () => {
    await boot({ html: BOARDS_HTML, steps: LIST_FLIGHT })
    await reply('record-calls', { body: { ok: true, calls: [{ id: 'c1', label: 'GET /api/boards', method: 'GET', path: '/api/boards', operation: null, status: 200, ts: 5, requestTs: 4, params: [] }] } })
    await reply('record-call', { body: { ok: true, text: '{"boards":[{"name":"a"}],"total":3}', truncated: false } })
    await reply('record-capture', { body: { ok: true, n: 3 } })
    await reply('record-pairing', PAIRED)
    await pickList()
    await page.click(shadow('[data-add="foreach-array-new"]'))
    await page.click(shadow('[data-call-id="c1"]'))
    assert.equal(await page.locator(shadow('[data-json-path="total"]')).count(), 0, 'only lists can be picked here')
    await page.click(shadow('[data-json-path="boards"]'))
    assert.equal(await page.inputValue(shadow('[data-capture-name]')), 'boards2')
    await page.evaluate((capture) => { window.__reply['recordings-list'].body.inFlight.push(capture) },
      { n: 3, verb: 'capture', name: 'boards2', source: { kind: 'api' }, itemFields: ['name'] })
    await page.click(shadow('[data-capture-save]'))
    await page.waitForSelector(shadow('.rm-foreach'))
    await page.waitForFunction(() => document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-draft="forEach.array"]').value === 'boards2')
    assert.equal(await page.inputValue(shadow('[data-draft="label"]')), 'starred boards')
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'record-pairing' && m.body.name === 'boards2'))
  })

  test('a check\'s Pick inside a for-each takes the element relative to its card; outside every card it is refused', async () => {
    await boot({ html: BOARDS_HTML, steps: LIST_FLIGHT })
    await pickList()
    await page.click(shadow('[data-add="check-then"]'))
    await page.click(shadow('[data-pick="then.0"]'))
    await page.click('#outside', { modifiers: ['Alt'] })
    await page.waitForFunction(() => /pick an element inside one of the cards/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-rule-error]').textContent))
    await page.click(shadow('[data-pick="then.0"]'))
    await page.click('[data-testid="board-card"]:nth-of-type(2) b', { modifiers: ['Alt'] })
    await page.waitForSelector(shadow('.rulemodal'))
    assert.match(await page.textContent(shadow('[data-draft="then.0.subject"] option[selected]')), /\$4/)
  })

  test('saving posts the forEach and clears the outlines; ✕ goes back to plain checks', async () => {
    await boot({ html: BOARDS_HTML, steps: LIST_FLIGHT })
    await reply('record-pairing', PAIRED)
    await reply('record-checkpoint', { body: { ok: true, n: 3 } })
    await pickList()
    await page.selectOption(shadow('[data-draft="forEach.array"]'), 'boards')
    await page.waitForFunction(() => /Matched by name/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.rm-foreach').textContent))
    await page.click(shadow('[data-add="check-then"]'))
    await page.click(shadow('[data-pick="then.0"]'))
    await page.click('.badge', { modifiers: ['Alt'] })
    await page.waitForSelector(shadow('.rulemodal'))
    await page.click(shadow('[data-rule-save]'))
    await page.waitForFunction(() => !document.getElementById('dev-chat-host').shadowRoot.querySelector('.rulemodal'))
    const [posted] = await sent('record-checkpoint')
    assert.deepEqual(posted.body.forEach.list.candidates[0], { kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' })
    assert.equal(posted.body.forEach.list.count, 3)
    assert.equal(posted.body.forEach.array, 'boards')
    assert.deepEqual(posted.body.forEach.pairBy, { field: 'name' })
    assert.ok(posted.body.then[0].subject.target.candidates.some((c) => c.css === ':scope > span'), JSON.stringify(posted.body.then[0]))
    assert.equal(await outlines(), 0)

    await pickList()
    await page.click(shadow('[data-remove-foreach]'))
    await page.waitForSelector(shadow('[data-add="foreach"]'))
    assert.equal(await outlines(), 0)
  })

  test('editing: a list check\'s chip shows when Alt+clicking inside a card, and its modal has no New from API', async () => {
    const saved = { n: 3, verb: 'checkpoint', label: 'saved list', note: '', screenshot: 'element', severity: 'blocking',
      forEach: { list: { candidates: [{ kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' }], count: 3, tag: 'div' }, array: 'boards', pairBy: { field: 'name' } },
      then: [] }
    await boot({ html: BOARDS_HTML, steps: [...LIST_FLIGHT, saved] })
    await page.click('[data-testid="board-card"]:nth-of-type(2) h3', { modifiers: ['Alt'] })
    await page.click(shadow('.recgear'))
    await page.waitForSelector(shadow('[data-cp-edit="3"]'))
    await page.click(shadow('[data-cp-edit="3"]'))
    await page.waitForSelector(shadow('.rulemodal[data-rule-n="3"]'))
    assert.equal(await page.locator(shadow('.rm-foreach')).count(), 1)
    assert.equal(await page.locator(shadow('[data-add="foreach-array-new"]')).count(), 0)
  })
})
