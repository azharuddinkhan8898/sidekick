// plugins/sidekick/extension/run-table-ui.test.js
// The Run table (Plan 19, spec §7.1), loaded as the manifest loads it: record-ui.js and rows-text.js
// first, then run-table-ui.js, as plain scripts into one sandbox.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

function loadUI() {
  const sandbox = {}
  for (const file of ['record-ui.js', 'rows-text.js', 'run-table-ui.js']) {
    new Function('globalThis', fs.readFileSync(path.join(__dirname, file), 'utf8'))(sandbox)
  }
  assert.ok(sandbox.DEV_CHAT_RUN_TABLE, 'run-table-ui.js did not set DEV_CHAT_RUN_TABLE')
  return sandbox.DEV_CHAT_RUN_TABLE
}

const XSS = '<img src=x onerror="alert(1)">'
const TABLE = (over = {}) => ({
  name: 'todos',
  inputs: [{ name: 'todo', default: 'Get milk' }, { name: 'qty', default: '1' }],
  secrets: [],
  rows: [{}],
  gate: null,
  paste: { open: false, text: '', error: '' },
  error: '',
  ...over
})

describe('the Run table', () => {
  const { renderRunTable, runLabel } = loadUI()

  test('runLabel: the rows, and what will really happen', () => {
    assert.equal(runLabel(1, null), '▶ Run')
    assert.equal(runLabel(3, { changing: 3, kind: 'payment' }), '▶ Run 3 rows · 3 real purchases')
    assert.equal(runLabel(2, { changing: 1, kind: 'change' }), '▶ Run 2 rows · 1 account change')
    assert.equal(runLabel(2, { changing: 0 }), '▶ Run 2 rows')
    assert.equal(runLabel(2, { changing: 1, kind: 'payment' }), '▶ Run 2 rows · 1 real purchase')
  })

  test('a column per plain input, the default as a blank cell\'s placeholder, the two lines', () => {
    const html = renderRunTable(TABLE({ secrets: ['pin'], rows: [{ todo: 'Travel' }, {}] }))
    assert.match(html, /<th[^>]*>todo<\/th>/)
    assert.match(html, /<th[^>]*>qty<\/th>/)
    assert.doesNotMatch(html, /<th[^>]*>pin<\/th>/)
    assert.match(html, /data-rt-cell="0:todo"[^>]*value="Travel"/)
    assert.match(html, /data-rt-cell="1:todo"[^>]*placeholder="Get milk"/)
    assert.match(html, /data-rt-cell="1:qty"[^>]*placeholder="1"/)
    assert.match(html, /Secret inputs \(pin\) aren't in rows: replay types the recorded value\./)
    assert.match(html, /Rows run one after another in this signed-in browser; what one row leaves \(a cart, a changed board\) is there for the next\./)
    assert.doesNotMatch(renderRunTable(TABLE()), /Secret inputs/)
  })

  test('＋ Row stops at 20; ✕ only with two or more rows', () => {
    const twenty = renderRunTable(TABLE({ rows: Array.from({ length: 20 }, () => ({})) }))
    assert.match(twenty, /<button[^>]*data-rt-add[^>]*disabled/)
    assert.doesNotMatch(renderRunTable(TABLE()), /<button[^>]*data-rt-add[^>]*disabled/)
    assert.doesNotMatch(renderRunTable(TABLE()), /data-rt-remove/)
    assert.match(renderRunTable(TABLE({ rows: [{}, {}] })), /data-rt-remove="1"/)
  })

  test('the paste box, its error, the table\'s error and the Run button', () => {
    const open = renderRunTable(TABLE({ paste: { open: true, text: 'todo\nA', error: 'no rows under the header' } }))
    assert.match(open, /<textarea[^>]*data-rt-paste-text/)
    assert.match(open, /data-rt-paste-use/)
    assert.match(open, /no rows under the header/)
    const refused = renderRunTable(TABLE({ error: 'row 2: todo is longer than 200 characters' }))
    assert.match(refused, /row 2: todo is longer than 200 characters/)
    assert.match(refused, /<button[^>]*data-rt-run[^>]*disabled/)
    assert.match(renderRunTable(TABLE({ rows: [{}, {}], gate: { changing: 2, kind: 'payment' } })), /▶ Run 2 rows · 2 real purchases/)
    for (const hook of ['data-rt-reset', 'data-rt-cancel', 'data-rt-paste']) assert.match(renderRunTable(TABLE()), new RegExp(hook))
  })

  test('names, defaults and cells are escaped', () => {
    const html = renderRunTable(TABLE({ name: XSS, inputs: [{ name: XSS, default: XSS }], secrets: [XSS], rows: [{ [XSS]: XSS }], error: XSS }))
    assert.doesNotMatch(html, /<img src=x/)
  })
})

// Plan 20 (ruling 16): the same table as a step of a folder run's forms.
describe('the folder run\'s forms (Plan 20)', () => {
  const rt = require('./run-table-ui')
  const ARGS = { name: 'todos', inputs: [{ name: 'todo', default: 'Get milk' }], secrets: ['pin'], rows: [{ todo: 'X' }, {}], gate: { changing: 2, kind: 'payment' }, error: '' }

  test('folderRunLabel: tests, singular, and what the confirmation would count', () => {
    assert.equal(rt.folderRunLabel(7, null), '▶ Run folder · 7 tests')
    assert.equal(rt.folderRunLabel(1, null), '▶ Run folder · 1 test')
    assert.equal(rt.folderRunLabel(7, { changing: 3, kind: 'change' }), '▶ Run folder · 7 tests · 3 account changes')
    assert.equal(rt.folderRunLabel(2, { changing: 1, kind: 'payment' }), '▶ Run folder · 2 tests · 1 real purchase')
  })

  test('a step: the title counts the forms; Next, then Back and the run label on the last', () => {
    const first = rt.renderRunTable({ ...ARGS, step: { index: 1, of: 2, recording: 'Todos (inputs)' }, primaryLabel: 'Next', back: false })
    assert.match(first, /<div class="cpmodal-head">Inputs · 1 of 2 · Todos \(inputs\)<\/div>/)
    assert.match(first, /<button class="cpmodal-save" data-rt-next>Next<\/button>/)
    assert.doesNotMatch(first, /data-rt-back|data-rt-run/)
    const last = rt.renderRunTable({ ...ARGS, step: { index: 2, of: 2, recording: 'payments' }, primaryLabel: '▶ Run folder · 4 tests', back: true })
    assert.match(last, /data-rt-back/)
    assert.match(last, /<button class="cpmodal-save" data-rt-run>▶ Run folder · 4 tests<\/button>/)
    assert.doesNotMatch(last, /data-rt-next/)
    assert.match(rt.renderRunTable({ ...ARGS, step: { index: 1, of: 1, recording: '<b>' }, primaryLabel: 'x', error: 'bad' }), /Inputs · 1 of 1 · &lt;b&gt;[\s\S]*data-rt-run disabled/)
  })

  test('without a step the table is byte for byte Plan 19\'s', () => {
    assert.equal(rt.renderRunTable(ARGS), "<div class=\"cpmodal\"><div class=\"cpmodal-card runtable\"><div class=\"cpmodal-head\">Run \"todos\"</div><table class=\"rt-table\"><thead><tr><th>#</th><th>todo</th><th></th></tr></thead><tbody><tr><td class=\"rt-n\">1</td><td><input type=\"text\" data-rt-cell=\"0:todo\" value=\"X\" placeholder=\"Get milk\"></td><td><button class=\"rt-remove\" data-rt-remove=\"0\" title=\"Remove this row\">\u2715</button></td></tr><tr><td class=\"rt-n\">2</td><td><input type=\"text\" data-rt-cell=\"1:todo\" value=\"\" placeholder=\"Get milk\"></td><td><button class=\"rt-remove\" data-rt-remove=\"1\" title=\"Remove this row\">\u2715</button></td></tr></tbody></table><div class=\"rt-tools\"><button data-rt-add>\uff0b Row</button><button data-rt-paste>Paste rows</button><button data-rt-reset>Reset to default</button></div><div class=\"rt-error\" data-rt-error></div><div class=\"rt-note\">Secret inputs (pin) aren't in rows: replay types the recorded value.</div><div class=\"rt-note\">Rows run one after another in this signed-in browser; what one row leaves (a cart, a changed board) is there for the next.</div><div class=\"cpmodal-actions\"><button data-rt-cancel>Cancel</button><button class=\"cpmodal-save\" data-rt-run>\u25b6 Run 2 rows \u00b7 2 real purchases</button></div></div></div>")
  })
})
