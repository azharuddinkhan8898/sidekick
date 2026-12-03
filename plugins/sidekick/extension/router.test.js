// plugins/sidekick/extension/router.test.js
// react-router-dom@^5 uses the `history` v4 package, which stores navigation state in
// window.history.state as {key, state}. That is a browser API, not a page expando — so unlike
// props or flags it is readable from the isolated world, needs no fiber walk, and is available
// on every message whether or not the user picked anything.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadRouter() {
  const src = fs.readFileSync(path.join(__dirname, 'router.js'), 'utf8')
  const sandbox = {}
  // plain.js first, as the manifest loads it: router.js bounds the app's state through it.
  new Function('globalThis', fs.readFileSync(path.join(__dirname, 'plain.js'), 'utf8'))(sandbox)
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_ROUTER, 'router.js did not set DEV_CHAT_ROUTER')
  return sandbox.DEV_CHAT_ROUTER
}

describe('router state', () => {
  test('reads the state history v4 stores', () => {
    const r = loadRouter()
    const win = { history: { state: { key: 'a1b2c3', state: { event: 'editTodo' } }, length: 4 } }

    const out = r.read(win)

    assert.deepEqual(out.state, { event: 'editTodo' },
      'this is the branch TodoDetailsPage takes, and it is invisible in the URL')
    assert.equal(out.key, 'a1b2c3')
    assert.equal(out.length, 4)
  })

  test('is absent on a page navigated to without state', () => {
    const r = loadRouter()
    assert.equal(r.read({ history: { state: null, length: 1 } }), undefined,
      '"nothing captured for router" must mean there was none')
  })

  test('is absent when there is no history at all', () => {
    const r = loadRouter()
    assert.equal(r.read({}), undefined)
  })

  test('survives a history.state that throws', () => {
    const r = loadRouter()
    const win = { history: {} }
    Object.defineProperty(win.history, 'state', { get() { throw new Error('denied') } })
    assert.doesNotThrow(() => r.read(win))
    assert.equal(r.read(win), undefined)
  })

  test('keeps a bare state that is not the {key, state} wrapper', () => {
    const r = loadRouter()
    const out = r.read({ history: { state: { plain: true }, length: 2 } })
    assert.deepEqual(out.state, { plain: true },
      'anything that pushed state directly still deserves to be reported')
  })
})

describe('react-router v6/v7', () => {
  test('usr is the state; key and idx come along', () => {
    const router = loadRouter()
    const win = { history: { state: { usr: { hideCompleted: true }, key: 'k1', idx: 3 }, length: 4 } }
    assert.deepEqual(router.read(win), { key: 'k1', idx: 3, state: { hideCompleted: true }, length: 4 })
  })

  test('state is bounded and clone-safe, whatever the app pushed', () => {
    const router = loadRouter()
    const big = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]))
    const node = { nodeType: 1, nodeName: 'DIV' }
    const win = { history: { state: { usr: { big, node }, key: 'k', idx: 0 } } }
    const read = router.read(win)
    assert.equal(Object.keys(read.state.big).length, 60)
    assert.equal(read.state.node, '<DIV>')
  })
})
