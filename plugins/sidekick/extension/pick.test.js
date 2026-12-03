// plugins/sidekick/extension/pick.test.js
// pick.js assigns to globalThis, so it loads into a scratch object with no browser involved —
// the same trick panel-collapse.test.js uses for panel-css.js.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadPick() {
  const src = fs.readFileSync(path.join(__dirname, 'pick.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_PICK, 'pick.js did not set DEV_CHAT_PICK')
  return sandbox.DEV_CHAT_PICK
}

// A DOM node is three methods here. Using a real one would need a browser for no extra coverage.
function fakeEl() {
  const attrs = new Map()
  return {
    attrs,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k)
  }
}

describe('pick', () => {
  test('stamp puts a unique id on the element and returns it', () => {
    const pick = loadPick()
    const a = fakeEl()
    const b = fakeEl()
    const idA = pick.stamp(a)
    const idB = pick.stamp(b)

    assert.equal(a.getAttribute(pick.PICK_ATTR), idA)
    assert.equal(b.getAttribute(pick.PICK_ATTR), idB)
    assert.notEqual(idA, idB)
  })

  test('release removes the attribute and forgets the node', () => {
    const pick = loadPick()
    const el = fakeEl()
    const id = pick.stamp(el)
    assert.equal(pick.size(), 1)

    assert.equal(pick.release([id]), 1)
    assert.equal(el.getAttribute(pick.PICK_ATTR), null)
    assert.equal(pick.size(), 0)
  })

  test('release leaves a node alone when the marker has been overwritten', () => {
    // React replaced the subtree and something else now carries our attribute with a different id.
    // Blindly removing it would strip a *live* marker belonging to a later pick.
    const pick = loadPick()
    const el = fakeEl()
    const id = pick.stamp(el)
    el.setAttribute(pick.PICK_ATTR, 'someone-elses-id')

    assert.equal(pick.release([id]), 0)
    assert.equal(el.getAttribute(pick.PICK_ATTR), 'someone-elses-id')
    assert.equal(pick.size(), 0)
  })

  test('release tolerates unknown ids', () => {
    const pick = loadPick()
    assert.equal(pick.release(['never-stamped']), 0)
  })
})
