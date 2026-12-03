'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { collect, isClient, MAX_QUERIES } = require('./tanstack-query')
const { fixtures, fromShape } = require('../fixtures')

const captured = fixtures('@tanstack/react-query')

test('a fixture exists for TanStack Query 5', () => {
  assert.ok(captured.some((f) => f.version.startsWith('5.')), 'run node verify/capture-probe-fixtures.js')
})

test('the QueryClient is recognised by its methods (it has no own keys), and each query becomes a row', () => {
  for (const f of captured) {
    const query = fromShape(f.values.query)
    const client = fromShape(f.values.contextValue, { getQueryCache: () => ({ getAll: () => [query] }) })
    assert.ok(isClient(client), f.version)
    const rows = collect({ contextValues: [{ other: 1 }, client] })
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].queryKey, ['boards'])
    assert.equal(rows[0].status, 'success')
    assert.equal(rows[0].fetchStatus, 'idle')
    assert.equal(typeof rows[0].dataUpdatedAt, 'number')
    assert.equal(rows[0].error, null)
    assert.deepEqual(rows[0].data, [{ id: 42 }])
  }
})

test('an error becomes its message, and the rows are capped', () => {
  const many = Array.from({ length: MAX_QUERIES + 5 }, (_, i) => ({ queryKey: [i], state: { status: 'error', error: new Error(`boom ${i}`) } }))
  const client = { getQueryCache: () => ({ getAll: () => many }), getDefaultOptions: () => ({}) }
  const rows = collect({ contextValues: [client] })
  assert.equal(rows.length, MAX_QUERIES)
  assert.equal(rows[0].error, 'boom 0')
})

test('no client: nothing comes back', () => {
  assert.equal(collect({ contextValues: [{ getQueryCache: 1 }] }), undefined)
  assert.equal(collect({}), undefined)
})
