// plugins/sidekick/bridge/item.engine.test.js
// Plan 18 against a real engine: an item-targeted step acts on the row an input or a variable names (spec
// §6), on a page shaped like a todo list (rows with no test ids, a plus per row, a hidden tab holding a
// duplicate) and its Add Todo cards (an `id` per card). What only a real page can settle: that the
// rows' innerText matches the way skMatchRow expects, that a hidden duplicate doesn't count, and that the
// control is found inside the chosen row and nowhere else.
// Needs Sidekick's Playwright (`sidekick setup-browser`, or SIDEKICK_PLAYWRIGHT) — no server, no auth.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const { chromium } = require('../cli/launch/playwright').getChromium()
const replay = require('./replay')
const replayExec = require('./replay-exec')
require('./session-origins').configure({ origins: ['http://sk.test'], assetOrigins: [] })

const ORIGIN = 'http://sk.test'
const BOARDS = [{ id: 'TASK-1', starred: false }, { id: 'TASK-2', starred: true }]
const TODOS_LIST = ['Pack for the trip', 'Trip packing list (3 bags)', 'Get milk + eggs', 'Get milk']

const row = (name, price) => `<div class="row"><h3>${name}</h3><b>$${price}.00</b>` +
  '<button aria-label="minus" class="minus">−</button><input class="qty" value="0" aria-label="count">' +
  '<button aria-label="plus" class="plus">+</button></div>'

const PAGE = `<!doctype html><html><body>
  <main>
    <label>Quantity <input id="quantity" aria-label="Quantity"></label>
    <div class="rows">${TODOS_LIST.map((name, i) => row(name, 10 + i)).join('')}</div>
    <div class="tab" hidden><div class="rows">${row('Get milk', 99)}</div></div>
    <section class="boards"></section>
    <div class="tabs"><button class="tab-b"><span>Done</span></button><button class="tab-b"><span>Active</span></button></div>
    <p id="out"></p>
    <p id="tabout"></p>
  </main>
  <script>
    document.addEventListener('click', (e) => {
      const tab = e.target.closest('.tab-b')
      if (tab) document.querySelector('#tabout').textContent = tab.textContent
      const plus = e.target.closest('.plus')
      if (plus) { const q = plus.parentElement.querySelector('.qty'); q.value = String(Number(q.value) + 1) }
      const change = e.target.closest('.change')
      if (change) document.querySelector('#out').textContent = 'chosen=' + change.closest('.card').id
    })
    fetch('/api/boards').then((r) => r.json()).then((body) => {
      document.querySelector('.boards').innerHTML = body.boards.map((p) =>
        '<div class="card" id="' + p.id + '"><h3>Board ' + p.id + '</h3><button class="change">Delete Now</button></div>').join('')
    })
  </script>
</body></html>`

let browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { if (browser) await browser.close() })

async function run(recording, inputs, read = async () => null) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.route(`${ORIGIN}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/boards') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ boards: BOARDS }) })
    return route.fulfill({ contentType: 'text/html', body: PAGE })
  })
  try {
    const result = await replayExec.runProgram({
      page, timeoutMs: 8000, shotPath: () => '/dev/null', writeFile: () => {},
      program: replay.buildProgram({ id: 'r_item', name: 'item', startUrl: '/en/todos', startOrigin: 0, lastRun: null, ...recording }, { inputs })
    })
    return { result, read: await read(page) }
  } finally {
    await page.close()
  }
}

const PLUS = { candidates: [{ kind: 'role', role: 'button', name: 'plus' }, { kind: 'path', css: ':scope > button:nth-of-type(2)' }] }
const ROWS = { candidates: [{ kind: 'css', css: 'div.rows > div.row' }], count: 4, tag: 'div' }
const todoStep = (extra = {}) => ({
  n: 1, verb: 'click', target: { text: '+', candidates: PLUS.candidates },
  item: { list: ROWS, key: { by: 'text' }, match: { input: 'todo' }, control: PLUS, ...extra }
})
const todos = (extra) => ({ inputs: [{ name: 'todo', default: TODOS_LIST[0] }], steps: [todoStep(extra)] })
const qtys = (page) => page.$$eval('div.rows > div.row .qty', (all) => all.map((el) => el.value))

describe('item-targeted steps against a real page (Plan 18)', () => {
  test('a contained name picks its row; the role candidate is not fragile', async () => {
    const { result, read } = await run(todos(), { todo: 'Trip packing list' }, qtys)
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[0]))
    const step = result.steps[0]
    assert.deepEqual(step.item, { key: { by: 'text' }, value: 'Trip packing list', index: 1, count: 1, total: 4, how: 'contained' })
    assert.equal(step.fragile, false)
    assert.deepEqual(step.usedCandidates, { list: ROWS.candidates[0], control: PLUS.candidates[0] })
    assert.deepEqual(read, ['0', '1', '0', '0', '0'])
  })

  // A tab bar: the row is the button, so the control is the row itself.
  test('a row that is its own control: `:scope` clicks the row the input names', async () => {
    const TABS = { candidates: [{ kind: 'css', css: 'div.tabs > button.tab-b' }], count: 2, tag: 'button' }
    const SELF = { candidates: [{ kind: 'css', css: ':scope', unique: true }] }
    const recording = {
      inputs: [{ name: 'tab', default: 'Done' }],
      steps: [{ n: 1, verb: 'click', target: { text: 'Done', candidates: [{ kind: 'text', text: 'Done' }] }, item: { list: TABS, key: { by: 'text' }, match: { input: 'tab' }, control: SELF } }]
    }
    const { result, read } = await run(recording, { tab: 'Active' }, (page) => page.textContent('#tabout'))
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[0]))
    assert.equal(result.steps[0].item.index, 1)
    assert.equal(read, 'Active')
  })

  test('the exact line wins over "Get milk + eggs", and the hidden duplicate doesn\'t count (Review Focus 1, 2)', async () => {
    const { result, read } = await run(todos(), { todo: 'Get milk' }, qtys)
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[0]))
    assert.equal(result.steps[0].item.how, 'exact')
    assert.equal(result.steps[0].item.index, 3)
    assert.equal(result.steps[0].item.total, 4)
    assert.deepEqual(read, ['0', '0', '0', '1', '0'])
  })

  test('a name no row has fails, says so, and acts on nothing', async () => {
    const { result, read } = await run(todos(), { todo: 'Nope' }, qtys)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.steps[0].status, 'failed')
    assert.equal(result.steps[0].reason, '0 of 4 rows matched "Nope" (text, any case)')
    assert.deepEqual(read, ['0', '0', '0', '0', '0'])
  })

  test('an ambiguous name fails without a guess', async () => {
    const { result, read } = await run(todos(), { todo: 'milk' }, qtys)
    assert.equal(result.steps[0].reason, '2 of 4 rows matched "milk" (text, any case)')
    assert.deepEqual(read, ['0', '0', '0', '0', '0'])
  })

  test('the card a variable names: the first board where starred is true, by id', async () => {
    const recording = {
      steps: [
        { n: 1, verb: 'capture', name: 'boards', after: 0, itemFields: ['id', 'starred'],
          source: { kind: 'api', match: { method: 'GET', path: '/api/boards', operation: null, params: [] }, field: 'boards' } },
        { n: 2, verb: 'click', target: { text: 'Delete Now', candidates: [{ kind: 'role', role: 'button', name: 'Delete Now' }] },
          item: { list: { candidates: [{ kind: 'css', css: 'section.boards > div.card' }], count: 2, tag: 'div' }, key: { by: 'attr', attr: 'id' },
            match: { var: 'boards', field: 'id', where: [{ field: 'starred', op: 'isTrue' }] },
            control: { candidates: [{ kind: 'role', role: 'button', name: 'Delete Now' }] } } }
      ]
    }
    const { result, read } = await run(recording, {}, (page) => page.textContent('#out'))
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[1]))
    assert.equal(read, 'chosen=TASK-2')
    assert.deepEqual(result.steps[1].item, { key: { by: 'attr', attr: 'id' }, value: 'TASK-2', index: 1, count: 1, total: 2, how: 'attr' })
  })

  test('a fill takes its value from an input', async () => {
    const recording = {
      inputs: [{ name: 'qty', default: '1' }],
      steps: [{ n: 1, verb: 'fill', field: 'Quantity', value: '1', valueFrom: { input: 'qty' }, target: { candidates: [{ kind: 'testid', css: '#quantity' }] } }]
    }
    const { result, read } = await run(recording, { qty: '3' }, (page) => page.inputValue('#quantity'))
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[0]))
    assert.equal(read, '3')
  })

  test('a list found only by its DOM path is fragile', async () => {
    const { result } = await run(todos({ list: { candidates: [{ kind: 'path', css: 'main > div.rows > div' }], count: 4, tag: 'div' } }), { todo: 'Get milk' })
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[0]))
    assert.equal(result.steps[0].fragile, true)
  })
})

// The round-trip invariant (spec §8): a run that passes exports as a spec that acts on the same row.
describe('item-targeted steps: replay → export round trip (Plan 18)', () => {
  const vm = require('vm')
  const exporter = require('./export')

  test('the exported spec uses the list and control replay used, and its matcher picks the row replay picked', async () => {
    const recording = todos()
    const { result, read: texts } = await run(recording, { todo: 'Get milk' },
      (page) => page.$$eval('div.rows > div.row', (all) => all.filter((el) => el.getClientRects().length).map((el) => el.innerText)))
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[0]))
    // As finishRun stores them.
    const usedCandidates = {}
    for (const step of result.steps) {
      if (step.usedCandidate) usedCandidates[step.n] = step.usedCandidate
      for (const [key, candidate] of Object.entries(step.usedCandidates || {})) usedCandidates[`${step.n}.${key}`] = candidate
    }
    const content = exporter.exportRecording({ ...recording, id: 'r_item', name: 'item', slug: 'item', startUrl: '/en/todos', lastRun: { usedCandidates } }).content
    assert.ok(content.includes(`skOneRow(page, '${usedCandidates['1.list'].css}'`), content)
    assert.ok(content.includes(exporter.locatorExpr(usedCandidates['1.control'], { scope: 'skHit1' })), content)
    const start = content.indexOf('\n', content.indexOf("from '@playwright/test'"))
    const sandbox = { process: { env: {} } }
    vm.runInNewContext(`${content.slice(start, content.indexOf('// ── sidekick:rows ──'))}\nthis.m = skMatchRow; this.e = skEachRow`, sandbox)
    const [row] = sandbox.e(exporter.readRows(content).rows, [{ name: 'todo', env: 'SIDEKICK_TODO', default: TODOS_LIST[0] }])
    assert.equal(row.todo, TODOS_LIST[0], 'the exported row is the default')
    const picked = sandbox.m(texts.map((text) => ({ text })), { by: 'text' }, 'Get milk')
    assert.equal(picked.index, result.steps[0].item.index)
  })
})

// Plan 19: the saved rows, replayed one by one and run through the exported spec's own helpers on the same
// page — each row passes in both, and a row naming a todo the page doesn't have fails in both with the
// same words.
describe('saved rows: replay and the exported spec agree (Plan 19)', () => {
  const vm = require('vm')
  const exporter = require('./export')
  const recording = { ...todos(), id: 'r_rows', name: 'todos', slug: 'todos', startUrl: '/en/todos', rows: [{ todo: 'Get milk' }, { todo: 'Trip packing list' }, { todo: 'Nope' }] }

  async function specRow(content, values) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
    try {
      await page.goto(`${ORIGIN}/en/todos`)
      const start = content.indexOf('\n', content.indexOf("from '@playwright/test'"))
      const sandbox = { process: { env: {} }, Array, Object, String, JSON, Number, Error, RegExp, Map, Set, Promise }
      vm.runInNewContext(`${content.slice(start, content.indexOf('// ── sidekick:rows ──'))}\nthis.skOneRow = skOneRow`, sandbox)
      await sandbox.skOneRow(page, 'div.rows > div.row', { by: 'text' }, values.todo)
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: err.message }
    } finally {
      await page.close()
    }
  }

  test('each saved row passes in both; the missing todo fails in both with the same text', async () => {
    const content = exporter.exportRecording(recording).content
    const rows = exporter.readRows(content).rows
    assert.deepEqual(rows, recording.rows)
    for (const values of rows) {
      const { result } = await run(recording, values)
      const spec = await specRow(content, values)
      if (values.todo === 'Nope') {
        assert.equal(result.outcome, 'failed')
        assert.equal(spec.ok, false)
        assert.equal(spec.reason, result.steps[0].reason)
        assert.match(spec.reason, /^0 of 4 rows matched "Nope"/)
      } else {
        assert.equal(result.outcome, 'passed', JSON.stringify(result.steps[0]))
        assert.equal(spec.ok, true, spec.reason)
      }
    }
  })
})
