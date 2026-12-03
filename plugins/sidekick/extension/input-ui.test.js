// plugins/sidekick/extension/input-ui.test.js
// The item and value forms (Plan 18, spec §5.2, §5.3), loaded as the manifest loads them: record-ui.js and
// checkpoint-ui.js first, then input-ui.js, as plain scripts into one sandbox.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

function loadUI() {
  const sandbox = {}
  for (const file of ['record-ui.js', 'checkpoint-ui.js', 'input-ui.js']) {
    new Function('globalThis', fs.readFileSync(path.join(__dirname, file), 'utf8'))(sandbox)
  }
  assert.ok(sandbox.DEV_CHAT_INPUT_UI, 'input-ui.js did not set DEV_CHAT_INPUT_UI')
  return sandbox.DEV_CHAT_INPUT_UI
}

const XSS = '<img src=x onerror="alert(1)">'
const PLUS = { candidates: [{ kind: 'role', role: 'button', name: 'plus' }, { kind: 'path', css: ':scope > button:nth-of-type(2)' }] }
const level = (rows, extra = {}) => ({ candidates: [{ kind: 'css', css: 'main > div.row' }], count: rows.length, tag: 'div', index: 0, rows, control: PLUS, ...extra })
const TODO_ROWS = [
  { lines: ['pack for the trip', '$4.00'], attrs: {} },
  { lines: ['trip packing list (3 bags)', '$8.00'], attrs: {} },
  { lines: ['get milk', '$4.00'], attrs: {} }
]
const TASK_CARDS = ['TODO-1001', 'TODO-1002', 'TODO-1004'].map((id) => ({ lines: ['$12', '5 items'], attrs: { id, 'data-testid': `test-${id}` } }))
const hintOf = (lvl) => ({ levels: [lvl], level: 0 })
const TODO_LIST = [{ kind: 'css', css: '.todos > div.todo-row' }]
const step = (hint) => ({ n: 4, verb: 'click', target: { text: '+' }, listHint: hint })

describe('defaultItemDraft', () => {
  test('cards with a unique id: matched by id, defaulting to the clicked card\'s', () => {
    const d = loadUI().defaultItemDraft(step(hintOf(level(TASK_CARDS, { candidates: [{ kind: 'testid', css: '[data-testid^="todo-card-TASK-"]' }] }))), { taken: [] })
    assert.deepEqual(d.key, { by: 'attr', attr: 'id' })
    assert.equal(d.default, 'TODO-1001')
    assert.equal(d.source, 'input')
  })

  test('todo rows with no attributes: matched by text, defaulting to the first line only that row has', () => {
    const d = loadUI().defaultItemDraft(step(hintOf(level(TODO_ROWS, { candidates: [{ kind: 'css', css: '.todos > div.todo-row' }] }))), { taken: [] })
    assert.deepEqual(d.key, { by: 'text' })
    assert.equal(d.default, 'pack for the trip')
    assert.equal(d.name, 'todo')
    assert.equal(d.control, 0)
  })

  test('the name is made unique, and is "value" with no noun', () => {
    const ui = loadUI()
    assert.equal(ui.defaultItemDraft(step(hintOf(level(TODO_ROWS))), { taken: ['value'] }).name, 'value2')
    assert.equal(ui.defaultItemDraft(step(hintOf(level(TASK_CARDS, { candidates: [{ kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' }] }))), { taken: ['board'] }).name, 'board2')
  })

  test('a line that may have been cut short is never suggested (final review I2)', () => {
    const long = 'a'.repeat(200)
    const rows = [{ lines: [long, 'get milk'], attrs: {}, clipped: true }, { lines: ['b'.repeat(200), 'get eggs'], attrs: {} }]
    assert.equal(loadUI().defaultItemDraft(step(hintOf(level(rows))), { taken: [] }).default, 'get milk')
  })

  test('a row whose first line is shared falls back to a line only it has', () => {
    const rows = [{ lines: ['groceries', 'get milk'], attrs: {} }, { lines: ['groceries', 'get eggs'], attrs: {} }]
    assert.equal(loadUI().defaultItemDraft(step(hintOf(level(rows))), { taken: [] }).default, 'get milk')
  })
})

describe('renderItemForm', () => {
  const render = (check, draftOver = {}, extra = {}) => {
    const ui = loadUI()
    const s = step(hintOf(level(TODO_ROWS, { candidates: TODO_LIST })))
    const draft = { ...ui.defaultItemDraft(s, { taken: [] }), ...draftOver }
    return ui.renderItemForm({ step: s, level: s.listHint.levels[0], draft, check, inputs: [], variables: [], ...extra })
  }

  test('Save is enabled only for exactly one row, or when the value can\'t be verified', () => {
    assert.match(render({ ok: true, count: 1, total: 3, verified: true }), /data-input-save="1"(?! disabled)/)
    assert.match(render({ ok: true, count: 1, total: 3, verified: true }), /✓ Default matches 1 of 3 rows/)
    assert.match(render({ ok: true, count: 2, total: 3, verified: true }), /data-input-save="1" disabled/)
    assert.match(render({ ok: true, count: 2, total: 3, verified: true }), /✗ 2 of 3 rows match: be more specific/)
    assert.match(render({ ok: true, count: 0, total: 3, verified: true }), /✗ 0 of 3 rows match/)
    assert.match(render(null), /data-input-save="1" disabled/)
    const unverified = render({ ok: true, verified: false, reason: 'no launcher' })
    assert.match(unverified, /⚠ not verified: no launcher/)
    assert.doesNotMatch(unverified, /data-input-save="1" disabled/)
  })

  test('the parts: the list with Narrower/Wider, the key, the source, the control', () => {
    const html = render({ count: 1, total: 3, verified: true })
    assert.match(html, /3 todo rows on this page/)
    assert.match(html, /data-input-level="narrower"/)
    assert.match(html, /data-input-level="wider"/)
    assert.match(html, /<select data-input="key">/)
    assert.match(html, /<option value="text" selected>/)
    assert.match(html, /<select data-input="source">/)
    assert.match(html, /data-input="name" value="todo"/)
    assert.match(html, /<select data-input="control">/)
    assert.match(html, /button &quot;plus&quot;/)
  })

  test('a variable source shows the variable, its field and "first item where" tests', () => {
    const variables = [{ name: 'boards', n: 1, isArray: true, itemFields: ['id', 'starred'] }, { name: 'boardId', n: 2, isArray: false, itemFields: [] }]
    const html = render({ count: 1, total: 3, verified: true, value: 'TASK-2' }, { source: 'var', var: 'boards', field: 'id', where: [{ field: 'starred', op: 'isTrue', value: '' }] }, { variables })
    assert.match(html, /<select data-input="var">/)
    assert.match(html, /<select data-input="field">/)
    assert.match(html, /first item where/)
    assert.match(html, /data-input="where\.0\.field"/)
    assert.match(html, /data-input-add-where="1"/)
    assert.match(html, /✓ boards → TASK-2 → 1 of 3 rows/)
  })

  test('every value from the page or a row is escaped', () => {
    const ui = loadUI()
    const rows = [{ lines: [XSS], attrs: { id: XSS } }, { lines: ['b'], attrs: { id: 'b' } }]
    const s = { n: 1, verb: 'click', target: { text: XSS }, listHint: hintOf(level(rows, { control: { candidates: [{ kind: 'text', text: XSS }] } })) }
    const draft = ui.defaultItemDraft(s, { taken: [] })
    const html = ui.renderItemForm({ step: s, level: s.listHint.levels[0], draft, check: { count: 0, total: 2, verified: true, reason: XSS }, inputs: [], variables: [] })
    assert.doesNotMatch(html, /<img/)
  })
})

describe('applyItemInput and the request bodies', () => {
  test('changes are pure and shaped', () => {
    const ui = loadUI()
    const d0 = ui.defaultItemDraft(step(hintOf(level(TASK_CARDS))), { taken: [] })
    const d1 = ui.applyItemInput(d0, 'key', 'text')
    assert.deepEqual(d1.key, { by: 'text' })
    assert.deepEqual(d0.key, { by: 'attr', attr: 'id' }, 'the old draft is untouched')
    assert.deepEqual(ui.applyItemInput(d0, 'key', 'attr:data-testid').key, { by: 'attr', attr: 'data-testid' })
    assert.equal(ui.applyItemInput(d0, 'source', 'var').source, 'var')
    const w = ui.applyItemInput(ui.applyItemInput(d0, 'add-where', ''), 'where.0.op', 'isFalse')
    assert.equal(w.where[0].op, 'isFalse')
    let full = d0
    for (let i = 0; i < 6; i += 1) full = ui.applyItemInput(full, 'add-where', '')
    assert.equal(full.where.length, 4)
  })

  test('the target body for an input and for a variable', () => {
    const ui = loadUI()
    const s = step(hintOf(level(TODO_ROWS, { candidates: TODO_LIST })))
    const d = ui.defaultItemDraft(s, { taken: [] })
    assert.deepEqual(ui.targetBody(s, d, { verified: true }), {
      n: 4, input: { name: 'todo', default: 'pack for the trip' },
      item: { list: { candidates: TODO_LIST, count: 3, tag: 'div' }, key: { by: 'text' }, match: { input: 'todo' }, control: { candidates: [PLUS.candidates[0]] } }
    })
    const v = ui.targetBody(s, { ...d, source: 'var', var: 'boards', field: 'id', where: [{ field: 'starred', op: 'isTrue', value: '' }] }, { verified: false })
    assert.deepEqual(v.item.match, { var: 'boards', field: 'id', where: [{ field: 'starred', op: 'isTrue' }] })
    assert.equal(v.item.unverified, true)
    assert.equal('input' in v, false)
    assert.deepEqual(ui.matchBody(s, d), { n: 4, level: 0, key: { by: 'text' }, match: { input: 'todo' }, value: 'pack for the trip' })
  })
})

describe('the control inside the row', () => {
  const UI_KIT = { candidates: [
    { kind: 'role', role: 'button', name: 'button-ui', unique: false },
    { kind: 'text', text: 'button-ui', unique: false },
    { kind: 'text', text: 'Delete Now', unique: true },
    { kind: 'path', css: ':scope > button:nth-of-type(2)', unique: true }
  ] }
  const s = () => step(hintOf(level(TASK_CARDS, { candidates: [{ kind: 'testid', css: '[data-testid^="todo-card-TASK-"]' }], control: UI_KIT })))

  test('a row that is its own control reads "the row itself"', () => {
    assert.equal(loadUI().candidateLabel({ kind: 'css', css: ':scope', unique: true }), 'the row itself')
  })

  test('the default is the first candidate that is unique in the row', () => {
    assert.equal(loadUI().defaultItemDraft(s(), { taken: [] }).control, 2)
    assert.equal(loadUI().defaultItemDraft(step(hintOf(level(TODO_ROWS))), { taken: [] }).control, 0, 'no counts: the first')
  })

  test('a control that is not unique in the row cannot be saved, and the form says why', () => {
    const ui = loadUI()
    const d = { ...ui.defaultItemDraft(s(), { taken: [] }), control: 0 }
    const check = { verified: true, count: 1, total: 3, value: 'TODO-1001' }
    const html = ui.renderItemForm({ step: s(), level: s().listHint.levels[0], draft: d, check })
    assert.match(html, /isn't unique inside the row/)
    assert.match(html, /data-input-save="1" disabled/)
    const ok = ui.renderItemForm({ step: s(), level: s().listHint.levels[0], draft: { ...d, control: 2 }, check })
    assert.doesNotMatch(ok, /isn't unique inside the row/)
    assert.doesNotMatch(ok, /data-input-save="1" disabled/)
  })
})

describe('the check verifies the value that will be saved (final review I3)', () => {
  test('reusing an input checks its existing default, not this row\'s suggestion', () => {
    const ui = loadUI()
    const s = step(hintOf(level(TODO_ROWS, { candidates: TODO_LIST })))
    const d = ui.defaultItemDraft(s, { taken: [] })
    assert.equal(ui.matchBody(s, d, [{ name: 'todo', default: 'get milk' }]).value, 'get milk')
    assert.equal(ui.matchBody(s, d, []).value, 'pack for the trip')
  })
})

describe('renderValueForm', () => {
  test('a fill takes its value from an input; a secret fill says its value stays the recorded one', () => {
    const ui = loadUI()
    const fill = { n: 7, verb: 'fill', field: 'Quantity', value: '1', target: {} }
    const d = ui.defaultValueDraft(fill, { taken: [] })
    assert.deepEqual([d.name, d.default, d.source], ['quantity', '1', 'input'])
    const html = ui.renderValueForm({ step: fill, draft: d, inputs: [], variables: [] })
    assert.match(html, /data-input="name" value="quantity"/)
    assert.match(html, /data-input-save="1"(?! disabled)/)
    assert.deepEqual(ui.valueBody(fill, d), { n: 7, input: { name: 'quantity', default: '1' }, valueFrom: { input: 'quantity' } })
    const secret = { n: 8, verb: 'fill', field: 'pin', value: '1234', secret: true, target: {} }
    const sh = ui.renderValueForm({ step: secret, draft: ui.defaultValueDraft(secret, { taken: [] }), inputs: [], variables: [] })
    assert.doesNotMatch(sh, /1234/)
    assert.match(sh, /secret/)
  })
})
