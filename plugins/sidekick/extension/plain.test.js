// plugins/sidekick/extension/plain.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { plain, LIMITS } = require('./plain')

test('scalars pass, long strings are clipped, functions are named', () => {
  assert.equal(plain(3), 3)
  assert.equal(plain(true), true)
  assert.equal(plain(null), null)
  assert.equal(plain(undefined), undefined)
  assert.equal(plain('x'.repeat(400)), `${'x'.repeat(LIMITS.text)}…`)
  assert.equal(plain(() => 1), '<fn>')
})

test('a DOM node is named, never walked; a Window is named', () => {
  assert.deepEqual(plain({ target: { nodeType: 1, nodeName: 'DIV', parentNode: {} } }), { target: '<DIV>' })
  const win = {}
  win.window = win
  assert.equal(plain(win), '<Window>')
})

test('an ancestor cycle is marked, a shared sibling is not', () => {
  const a = { name: 'a' }
  a.self = a
  assert.deepEqual(plain(a), { name: 'a', self: '<circular>' })
  const shared = { n: 1 }
  assert.deepEqual(plain({ x: shared, y: shared }), { x: { n: 1 }, y: { n: 1 } })
})

test('a throwing getter costs one key, not the value', () => {
  const v = { ok: 1 }
  Object.defineProperty(v, 'bad', { enumerable: true, get () { throw new Error('nope') } })
  assert.deepEqual(plain(v), { ok: 1, bad: '<unreadable>' })
})

test('depth, key and item caps', () => {
  let deep = {}
  const root = deep
  for (let i = 0; i < 10; i += 1) { deep.next = {}; deep = deep.next }
  let probe = plain(root)
  for (let i = 0; i < LIMITS.depth; i += 1) probe = probe.next
  assert.equal(probe, '<…>')
  const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]))
  assert.equal(Object.keys(plain(wide)).length, LIMITS.keys)
  assert.equal(plain(Array.from({ length: 100 }, (_, i) => i)).length, LIMITS.items)
})
