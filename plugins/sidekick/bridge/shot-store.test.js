// plugins/sidekick/bridge/shot-store.test.js
// Retention policy for captured bytes, with an injectable clock so nothing sleeps.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const { createStore } = require('./shot-store')

const buf = (n) => Buffer.alloc(n, 1)

test('a held buffer can be taken exactly once', () => {
  const store = createStore()
  store.hold('p1', buf(10))

  assert.equal(store.take('p1').length, 10)
  assert.equal(store.take('p1'), null, 'a second take must not resurrect it')
})

test('peek reads without consuming', () => {
  const store = createStore()
  store.hold('p1', buf(4))

  assert.equal(store.peek('p1').length, 4)
  assert.equal(store.peek('p1').length, 4)
  assert.equal(store.take('p1').length, 4)
})

test('the oldest entry is dropped once the cap is reached', () => {
  const store = createStore({ max: 2 })
  store.hold('p1', buf(1))
  store.hold('p2', buf(1))
  store.hold('p3', buf(1))

  assert.equal(store.size(), 2)
  assert.equal(store.take('p1'), null, 'oldest should have been evicted')
  assert.ok(store.take('p3'))
})

test('entries past their TTL are gone, even under the cap', () => {
  // These are pictures of an authenticated account. Holding them indefinitely because
  // nothing else needed the slot is exactly the retention behaviour to avoid.
  let clock = 1000
  const store = createStore({ ttlMs: 500, now: () => clock })
  store.hold('p1', buf(1))

  clock = 1400
  assert.ok(store.peek('p1'), 'still inside the window')

  clock = 1600
  assert.equal(store.peek('p1'), null, 'expired entry served after its TTL')
  assert.equal(store.size(), 0, 'expired entry left occupying the store')
})

test('holding the same pickId twice keeps the newer bytes', () => {
  const store = createStore()
  store.hold('p1', buf(1))
  store.hold('p1', buf(9))

  assert.equal(store.take('p1').length, 9)
})

test('sweep reports how many it dropped', () => {
  let clock = 0
  const store = createStore({ ttlMs: 100, now: () => clock })
  store.hold('a', buf(1))
  store.hold('b', buf(1))
  clock = 200

  assert.equal(store.sweep(), 2)
  assert.equal(store.size(), 0)
})
