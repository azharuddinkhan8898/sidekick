// plugins/sidekick/bridge/values.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const values = require('./values')

test('readPath walks dots and brackets', () => {
  const body = { data: { todoDetails: [{ isArchived: false, x: null }] } }
  assert.deepEqual(values.readPath(body, 'data.todoDetails[0].isArchived'), { found: true, value: false })
  assert.deepEqual(values.readPath(body, 'data.todoDetails[0].x'), { found: true, value: null })
  assert.deepEqual(values.readPath(body, 'data.todoDetails[3].isArchived'), { found: false, value: undefined })
  assert.deepEqual(values.readPath(body, 'data.nope.deeper'), { found: false, value: undefined })
  assert.deepEqual(values.readPath([1, 2], '[1]'), { found: true, value: 2 })
})

test('readPath reads own properties only, and a malformed path finds nothing', () => {
  assert.deepEqual(values.readPath({}, 'toString'), { found: false, value: undefined })
  assert.deepEqual(values.readPath({ a: [1] }, 'a.length'), { found: false, value: undefined })
  assert.deepEqual(values.readPath({ a: 1 }, 'a..b'), { found: false, value: undefined })
  assert.deepEqual(values.readPath(null, 'a'), { found: false, value: undefined })
})

test('parsePath refuses malformed paths', () => {
  assert.deepEqual(values.parsePath('a.b[2].c'), ['a', 'b', 2, 'c'])
  for (const bad of ['', 'a..b', 'a[x]', 'a[', '.a', '__proto__.x', 'a.constructor', 'a.prototype']) {
    assert.equal(values.parsePath(bad), null, bad)
  }
})

test('parseNumber reads en-US and European money', () => {
  const cases = [['$34.00', 34], ['34,00 €', 34], ['$1,234.56', 1234.56], ['1 234,56 €', 1234.56],
    ['1 234,56 €', 1234.56], ['-5', -5], ['Total: $16.30', 16.3], ['1,234', 1234], ['1.234', 1234],
    ['1.5', 1.5], [42, 42]]
  for (const [text, want] of cases) assert.equal(values.parseNumber(text), want, String(text))
  for (const bad of ['abc', '', null, undefined, true, NaN, Infinity]) assert.equal(values.parseNumber(bad), null, String(bad))
})

test('parseNumber never joins two numbers a space separates (final review)', () => {
  const cases = [['$34.00 30 days', 34], ['$34.00 2 todos', 34], ['$55 10 items', 55], ['5 1234567890', 5],
    ['1 234 567,89 €', 1234567.89], ['12 345', 12345], ['3 tasks', 3], ['$1,234.56 per week', 1234.56]]
  for (const [text, want] of cases) assert.equal(values.parseNumber(text), want, text)
})

test('isMissing is undefined or null, nothing else', () => {
  assert.equal(values.isMissing(undefined), true)
  assert.equal(values.isMissing(null), true)
  for (const v of [0, '', false, []]) assert.equal(values.isMissing(v), false)
})

test('parsePath refuses control characters and line separators (final review: a field ends up in exported code)', () => {
  for (const bad of ['name\nx', 'name\u2028x', 'name\u2029x', 'a\u0000b', 'a\rb', 'a.b\tc', 'a\u007fb']) {
    assert.equal(values.parsePath(bad), null, JSON.stringify(bad))
  }
  assert.deepEqual(values.parsePath('board name.price'), ['board name', 'price'], 'a plain space is still a key character')
})
