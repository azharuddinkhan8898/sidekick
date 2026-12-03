// plugins/sidekick/extension/variable-ui.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

function loadUI() {
  const src = fs.readFileSync(path.join(__dirname, 'variable-ui.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_VARIABLE_UI, 'variable-ui.js did not set DEV_CHAT_VARIABLE_UI')
  return sandbox.DEV_CHAT_VARIABLE_UI
}

const XSS = '<img src=x onerror="alert(1)">'

describe('the variable chooser', () => {
  test('offers the page and an API call, and shows a reason when the API side is unavailable', () => {
    const ui = loadUI()
    const html = ui.renderVariableChooser()
    assert.match(html, /data-var-source="page"/)
    assert.match(html, /data-var-source="api"/)
    assert.match(ui.renderVariableChooser({ error: `a run is in progress ${XSS}` }), /a run is in progress &lt;img/)
  })
})

describe('the call list', () => {
  const calls = [
    { id: 'c3', label: 'POST /graphql · ListDetails', status: 200, ts: Date.UTC(2026, 9, 17, 9, 5, 7), size: 900 },
    { id: 'c2', label: 'GET /oauth2/token', status: 200, ts: 0, bodySkipped: 'login/token response, never stored' },
    { id: 'c1', label: `GET /api/${XSS}`, status: 404, ts: 0 }
  ]
  test('rows carry their call id, newest first; a skipped body is greyed with its reason and not pickable', () => {
    const html = loadUI().renderCallList(calls, {})
    assert.ok(html.indexOf('data-call-id="c3"') < html.indexOf('data-call-id="c1"'))
    assert.match(html, /ListDetails/)
    assert.doesNotMatch(html, /data-call-id="c2"/)
    assert.match(html, /login\/token response, never stored/)
    assert.match(html, /&lt;img src=x/)
    assert.doesNotMatch(html, /<img src=x/)
  })
  test('the filter narrows by label, case-insensitively', () => {
    const html = loadUI().renderCallList(calls, { filter: 'listdetails' })
    assert.match(html, /data-call-id="c3"/)
    assert.doesNotMatch(html, /data-call-id="c1"/)
  })
  test('an empty list says what to do', () => {
    assert.match(loadUI().renderCallList([], {}), /no API calls/i)
  })
})

describe('the JSON tree', () => {
  test('every value node carries its path', () => {
    const html = loadUI().renderJsonTree({ data: { todoDetails: [{ isArchived: false }] } }, { expanded: new Set() })
    assert.match(html, /data-json-path="data\.todoDetails\[0\]\.isArchived"/)
    assert.match(html, /data-json-path="data\.todoDetails"/, 'an array is pickable too (an array variable)')
    assert.match(html, /data-json-toggle="data\.todoDetails"/)
  })
  test('deeper than two levels is collapsed until expanded', () => {
    const ui = loadUI()
    const value = { a: { b: { c: { d: 1 } } } }
    assert.doesNotMatch(ui.renderJsonTree(value, { expanded: new Set() }), /data-json-path="a\.b\.c\.d"/)
    assert.match(ui.renderJsonTree(value, { expanded: new Set(['a.b.c']) }), /data-json-path="a\.b\.c\.d"/)
  })
  test('every string from a body is escaped', () => {
    const html = loadUI().renderJsonTree({ name: XSS, [XSS]: 1 }, { expanded: new Set() })
    assert.doesNotMatch(html, /<img src=x/)
    assert.match(html, /&lt;img/)
  })
  test('a key that cannot be a path is shown but not pickable', () => {
    const html = loadUI().renderJsonTree({ 'a.b': 1, ok: 2 }, { expanded: new Set() })
    assert.doesNotMatch(html, /data-json-path="a\.b"/)
    assert.match(html, /data-json-path="ok"/)
  })
  test('1 000 keys render 400 and say how many more', () => {
    const big = {}
    for (let i = 0; i < 1000; i += 1) big[`k${i}`] = i
    const html = loadUI().renderJsonTree(big, { expanded: new Set() })
    assert.match(html, /… 600 more/)
    assert.equal((html.match(/data-json-path=/g) || []).length, 400)
  })
})

describe('the capture form', () => {
  test('names the variable, offers the params as checkboxes, and shows the value', () => {
    const html = loadUI().renderCaptureForm({
      source: 'api', path: 'data.isArchived', value: false, suggestedName: 'isArchived',
      params: [{ name: 'variables.listId', value: 'L1', on: true }, { name: 'variables.lang', value: 'en', on: false }]
    })
    assert.match(html, /data-capture-name[^>]*value="isArchived"/)
    assert.match(html, /data-param="variables\.listId"[^>]*checked/)
    assert.doesNotMatch(html, /data-param="variables\.lang"[^>]*checked/)
    assert.match(html, /data-capture-save/)
    assert.doesNotMatch(html, /data-capture-number/, 'read as number is for page text')
    assert.match(html, /same on every account you replay on/)
  })
  test('a page source offers Read as number; an error is shown escaped', () => {
    const html = loadUI().renderCaptureForm({ source: 'page', value: '$34.00', suggestedName: 'price', error: XSS })
    assert.match(html, /data-capture-number/)
    assert.match(html, /&lt;img/)
  })
})

describe('suggestName', () => {
  test('camelCases the last path segment and dedupes with a number', () => {
    const { suggestName } = loadUI()
    assert.equal(suggestName('data.todoDetails[0].is_archived', new Set()), 'isArchived')
    assert.equal(suggestName('data.todoDetails[0].is_archived', new Set(['isArchived'])), 'isArchived2')
    assert.equal(suggestName('data.todoDetails[0].is_archived', new Set(['isArchived', 'isArchived2'])), 'isArchived3')
    assert.equal(suggestName('data.boards[0]', new Set()), 'boards')
    assert.equal(suggestName('$34.00 / month', new Set()), 'month', 'page text: its words')
    assert.equal(suggestName('Total due', new Set()), 'totalDue')
    assert.equal(suggestName('2FA', new Set()), 'v2FA')
    assert.equal(suggestName('', new Set()), 'value')
    assert.equal(suggestName('$status', new Set()), 'status')
  })
})

describe('valueAt', () => {
  test('reads the value at a JSON tree path, own properties only', () => {
    const { valueAt } = loadUI()
    const body = { data: { todoDetails: [{ isArchived: false }] } }
    assert.equal(valueAt(body, 'data.todoDetails[0].isArchived'), false)
    assert.deepEqual(valueAt(body, 'data.todoDetails'), [{ isArchived: false }])
    assert.equal(valueAt(body, 'data.nope'), undefined)
    assert.equal(valueAt({}, 'toString'), undefined)
    assert.equal(valueAt([5, 6], '[1]'), 6)
  })
})

describe('the JSON tree for a for-each array (Plan 11)', () => {
  test('arraysOnly: only arrays are pickable', () => {
    const html = loadUI().renderJsonTree({ data: { boards: [{ name: 'a' }], total: 3 } }, { arraysOnly: true })
    assert.match(html, /data-json-path="data\.boards"/)
    assert.doesNotMatch(html, /data-json-path="data\.boards\[0\]\.name"/)
    assert.doesNotMatch(html, /data-json-path="data\.total"/)
    assert.doesNotMatch(html, /data-json-path="data"/)
    assert.match(loadUI().renderJsonTree({ total: 3 }), /data-json-path="total"/, 'unchanged without the option')
  })
})
