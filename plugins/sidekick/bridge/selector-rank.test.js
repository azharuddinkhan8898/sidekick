'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const rank = require('./selector-rank')

const testid = { kind: 'testid', css: '[data-testid="x"]', unique: true }
const id = { kind: 'id', css: '#x', unique: true }
const role = { kind: 'role', role: 'button', name: 'Add' }
const text = { kind: 'text', text: 'Add' }
const dompath = { kind: 'path', css: 'div > button', unique: true }

describe('selector-rank', () => {
  test('order puts a testid first and a DOM path last', () => {
    const ordered = rank.order([dompath, text, testid, role, id])
    assert.deepEqual(ordered.map((c) => c.kind), ['testid', 'id', 'role', 'text', 'path'])
  })

  test('a candidate that was already ambiguous at record time is demoted below a unique path', () => {
    // It matched six nodes when recorded, so it cannot resolve at replay either — the executor
    // requires exactly one match. A unique path is worse in principle and better in fact.
    const ambiguous = { kind: 'testid', css: '[data-testid="tile"]', unique: false }
    const ordered = rank.order([ambiguous, dompath])
    assert.deepEqual(ordered.map((c) => c.kind), ['path', 'testid'])
  })

  test('an absent `unique` is treated as unknown, not as ambiguous', () => {
    // role and text candidates carry no uniqueness check because the isolated world has no
    // accessibility engine. Punishing them for a check we never ran would bury the best selectors.
    const ordered = rank.order([dompath, role])
    assert.deepEqual(ordered.map((c) => c.kind), ['role', 'path'])
  })

  test('order is stable for two candidates of the same kind', () => {
    const a = { kind: 'path', css: 'a', unique: true }
    const b = { kind: 'path', css: 'b', unique: true }
    assert.deepEqual(rank.order([a, b]), [a, b])
  })

  test('order does not mutate its input', () => {
    const input = [dompath, testid]
    rank.order(input)
    assert.deepEqual(input.map((c) => c.kind), ['path', 'testid'])
  })

  test('best returns the top-ranked candidate when nothing is preferred', () => {
    assert.deepEqual(rank.best([dompath, testid]), testid)
  })

  test('best honours a preferred candidate that is still in the list', () => {
    // This is what makes an export improve after a green run: the exporter emits the selector the
    // executor actually resolved, not the one that merely ranks highest.
    assert.deepEqual(rank.best([testid, dompath], dompath), dompath)
  })

  test('best ignores a preferred candidate that is no longer offered', () => {
    const gone = { kind: 'id', css: '#removed', unique: true }
    assert.deepEqual(rank.best([testid, dompath], gone), testid)
  })

  test('best returns null for an empty or missing list', () => {
    assert.equal(rank.best([]), null)
    assert.equal(rank.best(undefined), null)
  })

  test('only a DOM path counts as fragile', () => {
    assert.equal(rank.isFragile(dompath), true)
    assert.equal(rank.isFragile(testid), false)
    assert.equal(rank.isFragile(role), false)
    assert.equal(rank.isFragile(null), false)
  })

  test('sameCandidate compares the identifying fields, not object identity', () => {
    assert.equal(rank.sameCandidate(testid, { ...testid }), true)
    assert.equal(rank.sameCandidate(role, { kind: 'role', role: 'button', name: 'Remove' }), false)
    assert.equal(rank.sameCandidate(testid, dompath), false)
  })

  test('an unknown kind sorts last rather than throwing', () => {
    const weird = { kind: 'quantum', css: '?' }
    assert.deepEqual(rank.order([weird, dompath]).map((c) => c.kind), ['path', 'quantum'])
  })
})

describe('prefixPattern', () => {
  // Playwright matches getByText against textContent, which has no separator between block children —
  // <h2>BEFORE YOU DELETE</h2><p>If your…</p> reads "DELETEIf". The recorder's text came from
  // innerText, which does put one there. So every recorded space has to match zero or more whitespace.
  test('anchors at the start and lets each recorded space match no whitespace at all', () => {
    const re = new RegExp(rank.prefixPattern('BEFORE YOU DELETE If your'))
    assert.ok(re.test('BEFORE YOU DELETEIf your account'))
    assert.ok(re.test('BEFORE YOU DELETE\n\nIf your account'))
    assert.ok(!re.test('Read this: BEFORE YOU DELETE If your'), 'must be anchored')
  })

  test('regex metacharacters in recorded text are literal', () => {
    const re = new RegExp(rank.prefixPattern('Pay $34.00 (tax) now?'))
    assert.ok(re.test('Pay $34.00 (tax) now? or later'))
    assert.ok(!re.test('Pay $34a00 (tax) now?'))
  })

  test('is case-sensitive, like the exact match it replaces', () => {
    assert.ok(!new RegExp(rank.prefixPattern('Before you')).test('BEFORE YOU'))
  })
})
