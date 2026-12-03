'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { collect, isStore } = require('./redux')
const { fixtures, fromShape } = require('../fixtures')

const STATE = { boards: [{ id: 42 }], user: { name: 'Ada' } }
const v9 = fixtures('react-redux').filter((f) => f.version.startsWith('9.'))
const v5 = fixtures('react-redux').filter((f) => f.version.startsWith('5.'))

test('fixtures exist for react-redux 5 and 9', () => {
  assert.ok(v9.length && v5.length, 'run node verify/capture-probe-fixtures.js')
})

test('react-redux 6–9: the store is found in its context value, and its state returned', () => {
  for (const f of v9) {
    const value = fromShape(f.values.contextValue, { store: { getState: () => STATE } })
    assert.ok(isStore(value.store), `react-redux ${f.version}'s store is recognised by shape`)
    assert.deepEqual(collect({ contextValues: [{ other: 1 }, value], fiber: null }), STATE, f.version)
  }
})

test('react-redux 5: the store is found on <Provider store> up the fiber chain', () => {
  for (const f of v5) {
    const { store } = fromShape(f.values.providerProps, { store: { getState: () => STATE } })
    const fiber = { memoizedProps: { children: null }, return: { memoizedProps: { store }, return: null } }
    assert.deepEqual(collect({ contextValues: [], fiber }), STATE, f.version)
  }
})

test('no store anywhere: nothing comes back', () => {
  assert.equal(collect({ contextValues: [{ store: { getState: 1 } }], fiber: { memoizedProps: {}, return: null } }), undefined)
  assert.equal(collect({}), undefined)
})

test('a throwing getter on a context value or a fiber costs nothing', () => {
  const hostile = Object.defineProperty({}, 'store', { get () { throw new Error('no') } })
  const fiber = Object.defineProperty({ return: null }, 'memoizedProps', { get () { throw new Error('no') } })
  assert.equal(collect({ contextValues: [hostile], fiber }), undefined)
})
