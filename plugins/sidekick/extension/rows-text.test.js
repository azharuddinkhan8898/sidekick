// plugins/sidekick/extension/rows-text.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { parseRowsText } = require('./rows-text')

test('tab-separated, as a spreadsheet copies it', () => {
  assert.deepEqual(parseRowsText('todo\tqty\nGet milk\t2\nTrip packing list (3 bags)\t\n'),
    { ok: true, names: ['todo', 'qty'], rows: [{ todo: 'Get milk', qty: '2' }, { todo: 'Trip packing list (3 bags)', qty: '' }] })
})

test('comma-separated with a quoted comma and CRLF (Review Focus 2)', () => {
  assert.deepEqual(parseRowsText('todo,qty\r\n"Get milk, reminder",2\r\n').rows, [{ todo: 'Get milk, reminder', qty: '2' }])
})

test('quotes: "" inside a quoted cell, a newline inside one, blank lines skipped', () => {
  assert.deepEqual(parseRowsText('todo\n\n"Mop ""Plus"" \'n Bucket"\n"two\nlines"\n').rows, [{ todo: 'Mop "Plus" \'n Bucket' }, { todo: 'two\nlines' }])
})

test('header trimmed, missing cells blank, data cells not trimmed', () => {
  assert.deepEqual(parseRowsText(' todo , qty \nA\n').rows, [{ todo: 'A', qty: '' }])
  assert.deepEqual(parseRowsText('todo\n A \n').rows, [{ todo: ' A ' }])
})

test('the last line needs no line ending', () => {
  assert.deepEqual(parseRowsText('todo\tqty\nA\t1').rows, [{ todo: 'A', qty: '1' }])
})

test('refusals', () => {
  assert.equal(parseRowsText('todo,qty\nA,1\nB,2,3\n').reason, 'line 3 has 3 cells; the header has 2')
  assert.equal(parseRowsText('todo,\nA,1\n').reason, "the header's column 2 has no name")
  assert.equal(parseRowsText('todo,todo\nA,B\n').reason, 'the header names todo twice')
  assert.equal(parseRowsText('todo\n').reason, 'no rows under the header')
  assert.equal(parseRowsText('').reason, 'no rows under the header')
  assert.equal(parseRowsText(`todo\n${'A\n'.repeat(23)}`).reason, 'at most 20 rows (got 23)')
})

test('loaded as a content script it sets DEV_CHAT_ROWS_TEXT', () => {
  const sandbox = {}
  new Function('globalThis', fs.readFileSync(path.join(__dirname, 'rows-text.js'), 'utf8'))(sandbox)
  assert.equal(typeof sandbox.DEV_CHAT_ROWS_TEXT.parseRowsText, 'function')
})

test('one column copied from a spreadsheet keeps a comma in a value (final review I2)', () => {
  assert.deepEqual(parseRowsText('todo\nGet milk, reminder\nTravel\n'),
    { ok: true, names: ['todo'], rows: [{ todo: 'Get milk, reminder' }, { todo: 'Travel' }] })
  assert.deepEqual(parseRowsText('todo\r\n"Mop ""Plus"""\r\n').rows, [{ todo: 'Mop "Plus"' }])
})
