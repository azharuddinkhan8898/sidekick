// plugins/sidekick/bridge/asserts.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const asserts = require('./asserts')

describe('assertion vocabulary', () => {
  test('the six kinds are exactly the ones the modal offers', () => {
    assert.deepEqual(
      Object.keys(asserts.KINDS),
      ['exists', 'visible', 'notPresent', 'enabled', 'containsText', 'equalsText']
    )
  })

  test('only the text kinds need a value', () => {
    const needy = Object.entries(asserts.KINDS).filter(([, spec]) => spec.needsValue).map(([k]) => k)
    assert.deepEqual(needy, ['containsText', 'equalsText'])
  })

  test('normalise keeps a valid value-less kind and drops any value it was sent', () => {
    assert.deepEqual(asserts.normalise({ kind: 'visible', value: 'ignored' }), { kind: 'visible' })
  })

  test('normalise keeps the value for containsText', () => {
    assert.deepEqual(
      asserts.normalise({ kind: 'containsText', value: '$16.30' }),
      { kind: 'containsText', value: '$16.30' }
    )
  })

  test('containsText keeps ignoreCase only when it is literally true', () => {
    assert.deepEqual(
      asserts.normalise({ kind: 'containsText', value: 'before you', ignoreCase: true }),
      { kind: 'containsText', value: 'before you', ignoreCase: true }
    )
    // Absent rather than false, so every check recorded before the option existed reads unchanged.
    assert.deepEqual(asserts.normalise({ kind: 'containsText', value: 'x', ignoreCase: false }), { kind: 'containsText', value: 'x' })
    assert.deepEqual(asserts.normalise({ kind: 'containsText', value: 'x', ignoreCase: 'yes' }), { kind: 'containsText', value: 'x' })
    assert.deepEqual(asserts.normalise({ kind: 'exists', ignoreCase: true }), { kind: 'exists' })
  })

  test('describe says when case is ignored', () => {
    assert.equal(asserts.describe({ kind: 'containsText', value: 'before you', ignoreCase: true }), 'contains "before you" (any case)')
    assert.equal(asserts.describe({ kind: 'containsText', value: 'Total' }), 'contains "Total"')
  })

  test('containsText with no value is rejected, not silently turned into `exists`', () => {
    // An empty containsText passes against literally anything, so accepting it would create a check
    // that always passes and looks like coverage.
    assert.equal(asserts.normalise({ kind: 'containsText', value: '' }), null)
    assert.equal(asserts.normalise({ kind: 'containsText' }), null)
  })

  test('an unknown kind is rejected', () => {
    assert.equal(asserts.normalise({ kind: 'looksNice' }), null)
    assert.equal(asserts.normalise(null), null)
    assert.equal(asserts.isKind('exists'), true)
    assert.equal(asserts.isKind('looksNice'), false)
    assert.equal(asserts.isKind('constructor'), false) // not an inherited property
  })

  test('a long value is clipped rather than rejected', () => {
    const long = asserts.normalise({ kind: 'containsText', value: 'x'.repeat(500) })
    assert.equal(long.value.length, asserts.MAX_VALUE)
  })

  test('normaliseAll drops the invalid entries and caps the rest', () => {
    const input = [
      { kind: 'visible' },
      { kind: 'nonsense' },
      { kind: 'containsText', value: 'a' },
      { kind: 'containsText' }
    ]
    assert.deepEqual(asserts.normaliseAll(input), [
      { kind: 'visible' },
      { kind: 'containsText', value: 'a' }
    ])
    assert.equal(asserts.normaliseAll(new Array(20).fill({ kind: 'visible' })).length, asserts.MAX_ASSERTS)
    assert.deepEqual(asserts.normaliseAll(undefined), [])
  })

  test('describe reads as a report row', () => {
    assert.equal(asserts.describe({ kind: 'containsText', value: '$16.30' }), 'contains "$16.30"')
    assert.equal(asserts.describe({ kind: 'visible' }), 'is visible')
    assert.equal(asserts.describe({ kind: 'notPresent' }), 'is not present')
    assert.equal(asserts.describe(null), '')
  })

  test('equalsText keeps its value and refuses an empty one, as containsText does', () => {
    assert.deepEqual(asserts.normalise({ kind: 'equalsText', value: '$34' }), { kind: 'equalsText', value: '$34' })
    assert.equal(asserts.normalise({ kind: 'equalsText', value: '' }), null)
    assert.equal(asserts.describe({ kind: 'equalsText', value: '$34' }), 'equals "$34"')
  })
})

describe('value comparisons', () => {
  test('compareValues', () => {
    const c = asserts.compareValues
    assert.equal(c('equals', 34, '34.00').ok, true) // both numeric → numeric
    assert.equal(c('equals', 'Bread', 'bread').ok, false) // strings: exact, trimmed
    assert.equal(c('equals', ' Bread ', 'Bread').ok, true)
    assert.equal(c('equals', false, 'false').ok, true) // String() on non-numbers
    assert.equal(c('equals', '34,00 €', '$34.00').ok, true) // money on both sides
    assert.equal(c('equals', 'Total: $16.30', '16.3').ok, false) // not just a number: compared as text
    assert.equal(c('notEquals', 'a', 'b').ok, true)
    assert.equal(c('notEquals', 'a', 'a').ok, false)
    assert.equal(c('contains', 'Weekly shop', 'shop').ok, true)
    assert.equal(c('contains', ['a', 'b'], 'b').ok, true) // arrays: any element equals
    assert.equal(c('contains', ['ab'], 'b').ok, false)
    assert.equal(c('isTrue', 'true').ok, true)
    assert.equal(c('isTrue', true).ok, true)
    assert.equal(c('isTrue', 1).ok, false)
    assert.equal(c('isFalse', 0).ok, false) // only false / 'false'
    assert.equal(c('isFalse', false).ok, true)
    assert.equal(c('greaterThan', '$55', 40).ok, true)
    assert.equal(c('greaterThan', 40, 40).ok, false)
    const nan = c('lessThan', 'abc', 4)
    assert.equal(nan.ok, false); assert.match(nan.reason, /not a number/)
    assert.equal(c('exists', null).ok, false)
    assert.equal(c('exists', 0).ok, true)
    assert.equal(c('isMissing', undefined).ok, true)
    assert.match(c('nope', 1).reason, /unknown comparison/)
    assert.match(c('constructor', 1).reason, /unknown comparison/)
  })

  test('every VALUE_OP has a label and needsValue', () => {
    assert.deepEqual(Object.keys(asserts.VALUE_OPS),
      ['equals', 'notEquals', 'contains', 'isTrue', 'isFalse', 'greaterThan', 'lessThan', 'exists', 'isMissing'])
    for (const [op, spec] of Object.entries(asserts.VALUE_OPS)) {
      assert.equal(typeof spec.label, 'string', op); assert.equal(typeof spec.needsValue, 'boolean', op)
    }
  })

  test('PAGE_KINDS are the URL and the page text', () => {
    assert.deepEqual(Object.keys(asserts.PAGE_KINDS), ['urlContains', 'containsText'])
    assert.equal(asserts.PAGE_KINDS.urlContains.label, 'URL contains')
    assert.equal(asserts.PAGE_KINDS.containsText.label, 'page contains')
  })
})
