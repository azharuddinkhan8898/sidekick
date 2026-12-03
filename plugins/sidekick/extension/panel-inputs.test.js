// plugins/sidekick/extension/panel-inputs.test.js
// Plan 18's panel flows, run for real like panel-rules.test.js: the content scripts in manifest order in a
// headless page, a fake `chrome.runtime` answering bridgeCall from a table. Both ways in to an item-targeted
// step — the bar's {x} Input before the click (C) and the save card's {x} which …? after Stop (B) — open one
// form, which checks with record-match and saves with record-step-target.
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

const TODOS_LIST_HTML = '<main><div class="todos">' +
  ['Get milk', 'Pack for the trip', 'Get milk + eggs'].map((name) =>
    `<div class="todo-row"><h3>${name}</h3><b>$10.00</b><button aria-label="plus">+</button></div>`).join('') +
  '</div><input id="qty" aria-label="Quantity"></main>'
const PLUS = { candidates: [{ kind: 'role', role: 'button', name: 'plus' }] }
const HINT = {
  levels: [{
    candidates: [{ kind: 'css', css: '.todos > div.todo-row' }], count: 3, tag: 'div', index: 0, control: PLUS,
    rows: [{ lines: ['get milk', '$10.00+'], attrs: {} }, { lines: ['pack for the trip', '$10.00+'], attrs: {} }, { lines: ['get milk + eggs + bread', '$10.00+'], attrs: {} }]
  }],
  level: 0
}
const hinted = (n) => ({ n, verb: 'click', target: { text: '+', candidates: PLUS.candidates }, listHint: HINT })
const MATCHED = { body: { ok: true, count: 1, total: 3, index: 0, how: 'exact', value: 'get milk', verified: true } }

describe('the panel\'s Plan 18 flows', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })

  async function boot({ steps = [], recording = true } = {}) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(TODOS_LIST_HTML)
    await page.evaluate(FAKE_CHROME)
    await page.evaluate((list) => { window.__reply['recordings-list'] = { body: { inFlight: list, inFlightInputs: [], recordings: [] } } }, steps)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate((on) => window.__portEmit({
      type: 'snapshot', status: 'idle', messages: [], recording: on ? { active: true, steps: 1, checks: 0 } : { active: false }, recordingHere: on
    }), recording)
    if (recording) await page.waitForSelector(shadow('[data-record-input]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t), type)
  const reply = (type, value) => page.evaluate(([t, v]) => { window.__reply[t] = v }, [type, value])

  test('C: {x} Input arms the next click; a click in a list opens the form with its default and the check', async () => {
    await boot({ steps: [hinted(2)] })
    await reply('record-step', { body: { ok: true, n: 2 } })
    await reply('record-match', MATCHED)
    await page.click(shadow('[data-record-input]'))
    assert.match(await page.textContent(shadow('.recbar')), /Click the control to make it an input\. Esc to cancel\./)
    await page.click('.todo-row >> nth=0 >> button')
    await page.waitForSelector(shadow('.inputform'))
    const recorded = (await sent('record-step')).filter((m) => m.body.verb === 'click')
    assert.equal(recorded.length, 1)
    assert.ok(recorded[0].body.listHint && recorded[0].body.listHint.levels.length, 'the recorder sent the real list hint')
    assert.equal(await page.inputValue(shadow('[data-input="default"]')), 'get milk')
    await page.waitForFunction(() => /✓ Default matches 1 of 3 rows/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.inputform').textContent))
    const asked = await sent('record-match')
    assert.deepEqual(asked[asked.length - 1].body, { n: 2, level: 0, key: { by: 'text' }, match: { input: 'todo' }, value: 'get milk' })
    assert.doesNotMatch(await page.textContent(shadow('.recbar')), /Click the control to make it an input/, 'the arm is used up')
  })

  test('the form is a card over the page, one field per line (the user\'s screenshot, 2026-10-24)', async () => {
    await boot({ steps: [hinted(2)] })
    await reply('record-step', { body: { ok: true, n: 2 } })
    await reply('record-match', MATCHED)
    await page.click(shadow('[data-record-input]'))
    await page.click('.todo-row >> nth=0 >> button')
    await page.waitForSelector(shadow('.inputform'))
    const look = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const css = (el) => getComputedStyle(el)
      const form = root.querySelector('.inputform')
      const rows = [...root.querySelectorAll('.inputform .if-row')]
      const tops = rows.map((row) => Math.round(row.getBoundingClientRect().top))
      return { bg: css(form).backgroundColor, font: css(form).fontFamily, displays: rows.map((row) => css(row).display), tops }
    })
    assert.equal(look.bg, 'rgb(255, 255, 255)', 'the form has a card behind it')
    assert.doesNotMatch(look.font, /^"?Times/, 'the form uses the panel font, not the page default')
    assert.ok(look.displays.every((d) => d !== 'inline'), `every row is its own line: ${look.displays}`)
    assert.equal(new Set(look.tops).size, look.tops.length, 'no two rows share a line')
  })

  test('the form outlines the list\'s rows in the input colour, the matched row solid; closing clears them', async () => {
    await boot({ steps: [hinted(2)] })
    await reply('record-step', { body: { ok: true, n: 2 } })
    await reply('record-match', MATCHED)
    await page.click(shadow('[data-record-input]'))
    await page.click('.todo-row >> nth=0 >> button')
    await page.waitForSelector(shadow('.if-ok'))
    const look = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const boxes = [...root.querySelectorAll('.listoutline')]
      const rows = [...document.querySelectorAll('.todo-row')].map((el) => el.getBoundingClientRect())
      return {
        boxes: boxes.map((b) => ({ cls: b.className, top: Math.round(parseFloat(b.style.top)), color: getComputedStyle(b).borderTopColor, style: getComputedStyle(b).borderTopStyle })),
        tops: rows.map((r) => Math.round(r.top))
      }
    })
    assert.equal(look.boxes.length, 3, 'one outline per row of the level')
    assert.deepEqual(look.boxes.map((b) => b.top), look.tops, 'each outline sits on its row')
    assert.ok(look.boxes.every((b) => /\binput\b/.test(b.cls)), 'the input colour, not the checkpoint one')
    assert.notEqual(look.boxes[0].color, 'rgb(14, 159, 154)', 'not the checkpoint teal')
    assert.equal(look.boxes[0].style, 'solid', 'the matched row (index 0) is solid')
    assert.equal(look.boxes[1].style, 'dashed')
    await page.click(shadow('[data-input-cancel]'))
    assert.equal(await page.locator(shadow('.listoutline')).count(), 0, 'closing the form clears them')
  })

  test('Save posts the input and the item target', async () => {
    await boot({ steps: [hinted(2)] })
    await reply('record-step', { body: { ok: true, n: 2 } })
    await reply('record-match', MATCHED)
    await reply('record-step-target', { body: { ok: true, n: 2 } })
    await page.click(shadow('[data-record-input]'))
    await page.click('.todo-row >> nth=0 >> button')
    await page.waitForSelector(shadow('[data-input-save]:not([disabled])'))
    await page.click(shadow('[data-input-save]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'record-step-target'))
    const [saved] = await sent('record-step-target')
    assert.deepEqual(saved.body, {
      n: 2, input: { name: 'todo', default: 'get milk' },
      item: { list: { candidates: HINT.levels[0].candidates, count: 3, tag: 'div' }, key: { by: 'text' }, match: { input: 'todo' }, control: PLUS }
    })
    await page.waitForFunction(() => !document.getElementById('dev-chat-host').shadowRoot.querySelector('.inputform'))
  })

  test('typing disables Save until the new value has been checked (final review I3)', async () => {
    await boot({ steps: [hinted(2)] })
    await reply('record-step', { body: { ok: true, n: 2 } })
    await reply('record-match', MATCHED)
    await page.click(shadow('[data-record-input]'))
    await page.click('.todo-row >> nth=0 >> button')
    await page.waitForSelector(shadow('[data-input-save]:not([disabled])'))
    await page.evaluate(() => { delete window.__reply['record-match'] }) // the re-check never answers
    await page.type(shadow('[data-input="default"]'), 'x')
    assert.equal(await page.getAttribute(shadow('[data-input-save]'), 'disabled'), '')
  })

  test('a click outside any list stays a normal step, and says so', async () => {
    await boot({ steps: [{ n: 2, verb: 'click', target: { text: 'x', candidates: [] } }] })
    await reply('record-step', { body: { ok: true, n: 2 } })
    await page.click(shadow('[data-record-input]'))
    await page.click('h3 >> nth=0')
    await page.waitForFunction(() => /wasn't inside a list — it stays a normal step/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
  })

  test('B: on the save card, {x} which todo? opens the form for that step', async () => {
    await boot({ steps: [{ n: 1, verb: 'click', target: { text: 'Todos', candidates: [] } }, hinted(4)] })
    await reply('record-match', MATCHED)
    await page.click(shadow('[data-record-stop]'))
    await page.waitForSelector(shadow('[data-record-target="4"]'))
    assert.match(await page.textContent(shadow('[data-record-target="4"]')), /\{x\} which todo\?/)
    await page.click(shadow('[data-record-target="4"]'))
    await page.waitForSelector(shadow('.inputform'))
    assert.match(await page.textContent(shadow('.if-head')), /Step 4/)
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'record-match' && m.body.n === 4))
    await page.click(shadow('[data-input-cancel]'))
    await page.waitForSelector(shadow('.savecard'), { timeout: 5000 })
  })

  test('the rule modal offers the recording\'s inputs first (I16)', async () => {
    await boot({ steps: [{ n: 1, verb: 'capture', name: 'boards', source: { kind: 'api' }, sample: 1 }] })
    await page.evaluate(() => { window.__reply['recordings-list'].body.inFlightInputs = [{ name: 'todo', default: 'Get milk' }] })
    await page.click(shadow('[data-record-checkpoint]'))
    await page.waitForSelector(shadow('.rulemodal'))
    await page.click(shadow('[data-add="condition"]'))
    const options = await page.innerHTML(shadow('[data-draft="when.entries.0.var"]'))
    assert.match(options, /todo \(input\)/)
    assert.ok(options.indexOf('todo (input)') < options.indexOf('boards'))
  })

  test('Esc while armed leaves the next click a normal step', async () => {
    await boot({ steps: [hinted(2)] })
    await page.click(shadow('[data-record-input]'))
    await page.keyboard.press('Escape')
    assert.doesNotMatch(await page.textContent(shadow('.recbar')), /Click the control to make it an input/)
    await page.click('.todo-row >> nth=0 >> button')
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'record-step' && m.body.verb === 'click'))
    assert.equal(await page.locator(shadow('.inputform')).count(), 0)
  })

  test('the run confirmation reads "a payment or an account change" (Plan 18 ruling 12)', async () => {
    await boot({ recording: false })
    await reply('recordings-list', { body: { recordings: [{ id: 'r_1', name: 'add todo', steps: 1, checks: 0 }], launcher: true, inFlight: [] } })
    await reply('recording-run', { ok: false, status: 409, body: { ok: false, needsConfirmation: true, reasons: ['step 1: Delete Now (project word "delete now")'], steps: 1 } })
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.click(shadow('[data-run="r_1"]'))
    await page.waitForSelector(shadow('[data-confirm-ok]'))
    const text = await page.evaluate(() => document.getElementById('dev-chat-host').shadowRoot.textContent)
    assert.match(text, /including what looks like a payment or an account change/)
  })
})
