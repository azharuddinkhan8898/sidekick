// verify/capture-probe-fixtures.js records what the catalogue probes recognise. Its shapes must say what the
// library really holds: a value reached twice is still a value, only an ancestor of itself is a cycle.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { shapeOf } = require('../verify/capture-probe-fixtures')

// TanStack Query 5's Query holds its queryKey array twice: as query.queryKey and query.options.queryKey.
test('a value shared by two keys is shaped at both, not marked as a cycle', () => {
  const key = ['boards']
  const shape = shapeOf({ options: { queryKey: key }, queryKey: key })
  assert.deepEqual(shape.keys.queryKey, { type: 'array', length: 1, items: [{ type: 'string', value: 'boards' }] })
  assert.deepEqual(shape.keys.options.keys.queryKey, shape.keys.queryKey)
})

test('a value that contains itself is a cycle', () => {
  const store = { name: 'root' }
  store.self = store
  assert.deepEqual(shapeOf(store).keys.self, { type: 'cycle' })
})
