'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { fixtures, fromShape } = require('./fixtures')

test('fromShape rebuilds own keys, primitive values, and methods on a prototype as a class has them', () => {
  const shape = {
    type: 'object', class: 'Store', methods: ['getState'],
    keys: { name: { type: 'string', value: 'Ada' }, list: { type: 'array', length: 1, items: [{ type: 'number', value: 1 }] }, nested: { type: 'object', keys: ['a'], methods: [] }, gone: { type: 'undefined' } }
  }
  const v = fromShape(shape, { getState: () => ({ ok: true }) })
  assert.deepEqual(Object.keys(v), ['name', 'list', 'nested', 'gone'])
  assert.equal(v.name, 'Ada')
  assert.deepEqual(v.list, [1])
  assert.ok(!Object.keys(v).includes('getState') && typeof v.getState === 'function', 'methods are not own keys')
  assert.deepEqual(v.getState(), { ok: true })
  assert.ok('a' in v.nested)
})

test('every captured fixture names its library, version and React, and was captured, not typed', () => {
  const dir = path.join(__dirname, 'catalogue', 'fixtures')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
  assert.ok(files.length >= 8, 'run node verify/capture-probe-fixtures.js')
  for (const f of files) {
    const x = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    assert.ok(x.library && x.version && x.project && /^\d{4}-\d\d-\d\d$/.test(x.capturedAt), f)
    assert.ok(x.library === 'next' ? Array.isArray(x.contexts) : x.react && x.values, f)
  }
  assert.ok(fixtures('react-redux').length >= 2)
})
