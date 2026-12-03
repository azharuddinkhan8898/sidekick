'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { formatDiff } = require('./diff')

test('formatDiff prints changed lines with two lines of context, and nothing for equal text', () => {
  const a = ['1', '2', '3', '4', '5', '6', '7', '8'].join('\n')
  const b = ['1', '2', '3', '4', 'new', '5', '6', '7', '8'].join('\n')
  assert.equal(formatDiff(a, b, { from: 'a', to: 'b' }), ['--- a', '+++ b', '…', ' 3', ' 4', '+new', ' 5', ' 6', '…'].join('\n'))
  assert.equal(formatDiff(a, a), '')
  assert.equal(formatDiff('x\ny', 'x\nz', { from: 'a', to: 'b' }), ['--- a', '+++ b', ' x', '-y', '+z'].join('\n'))
})
