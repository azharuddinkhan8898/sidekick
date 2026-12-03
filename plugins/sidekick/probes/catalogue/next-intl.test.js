'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { collect, isIntl, keysOf } = require('./next-intl')
const { fixtures, fromShape } = require('../fixtures')

test("next-intl 4's provider value (use-intl's) is recognised, and its namespaces' keys listed", () => {
  const captured = fixtures('use-intl')
  assert.ok(captured.length, 'run node verify/capture-probe-fixtures.js')
  for (const f of captured) {
    const value = fromShape(f.values.contextValue)
    assert.ok(isIntl(value), f.version)
    assert.deepEqual(collect({ contextValues: [{ other: 1 }, value] }), {
      locale: 'en', timeZone: 'UTC', messages: { Chat: ['title', 'send'], Errors: ['offline'] }
    })
  }
})

test('nested keys are dotted, as code passes them to t()', () => {
  assert.deepEqual(keysOf({ a: 'x', b: { c: 'y', d: { e: 'z' } } }), ['a', 'b.c', 'b.d.e'])
})

test('no intl provider: nothing comes back', () => {
  assert.equal(collect({ contextValues: [{ locale: 'en' }] }), undefined)
  assert.equal(collect({}), undefined)
})
