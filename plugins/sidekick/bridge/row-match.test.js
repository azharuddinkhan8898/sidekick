// plugins/sidekick/bridge/row-match.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { skMatchRow, rowLinesOf, rowsClipped, skDescribeMatch } = require('./row-match')

const rows = (...texts) => texts.map((text) => ({ text }))

test('exact line beats containment (Review Focus 1)', () => {
  const r = skMatchRow(rows('Get milk\n$10.00', 'Get milk + eggs\n$25.00'), { by: 'text' }, 'get milk')
  assert.deepEqual(r, { index: 0, count: 1, total: 2, how: 'exact' })
  const amb = skMatchRow(rows('Get milk reminder\n$10', 'Get milk + eggs'), { by: 'text' }, 'Get milk')
  assert.deepEqual(amb, { index: null, count: 2, total: 2, how: null })
})

test('two rows with the same exact line are ambiguous, not contained', () => {
  const r = skMatchRow(rows('Get milk\n$10', 'Get milk\n$12', 'Get milk + eggs'), { by: 'text' }, 'Get milk')
  assert.deepEqual(r, { index: null, count: 2, total: 3, how: null })
})

test('containment on word boundaries, punctuation and quotes kept literal (Review Focus 3)', () => {
  const list = rows('Pack for the trip\n$4.00', 'Trip packing list (3 bags)\n$8.00', 'Mop "Plus" \'n Bucket')
  assert.equal(skMatchRow(list, { by: 'text' }, 'Trip packing list (3 bags)').index, 1)
  assert.equal(skMatchRow(list, { by: 'text' }, 'Mop "Plus" \'n Bucket').index, 2)
  assert.equal(skMatchRow(list, { by: 'text' }, 'packing list (3').index, 1)
  assert.equal(skMatchRow(list, { by: 'text' }, 'packing list (3').how, 'contained')
  assert.equal(skMatchRow(rows('$134'), { by: 'text' }, '34').index, null)
  assert.equal(skMatchRow(rows('x a. y'), { by: 'text' }, 'a.').index, 0)
  assert.equal(skMatchRow(rows('axb'), { by: 'text' }, 'a.b').index, null)
})

test('NFKC, case and spacing are ignored; lines are used when given', () => {
  assert.equal(skMatchRow(rows('Get milk'), { by: 'text' }, 'GET  MILK').how, 'exact')
  assert.equal(skMatchRow(rows('ｍｉｌｋ'), { by: 'text' }, 'milk').index, 0)
  const withLines = [{ text: 'Get milk $10', lines: ['get milk', '$10'] }, { text: 'Get milk + eggs', lines: ['get milk + eggs'] }]
  assert.equal(skMatchRow(withLines, { by: 'text' }, 'Get milk').how, 'exact')
})

test('attribute key is whole-value equality; blank matches nothing', () => {
  const list = [{ text: '', attr: 'TODO-1001' }, { text: '', attr: 'TODO-10010' }]
  assert.deepEqual(skMatchRow(list, { by: 'attr', attr: 'id' }, 'todo-1001'), { index: 0, count: 1, total: 2, how: 'attr' })
  assert.deepEqual(skMatchRow([{ text: '', attr: 'a' }, { text: '', attr: 'A' }], { by: 'attr', attr: 'id' }, 'a'), { index: null, count: 2, total: 2, how: null })
  assert.equal(skMatchRow(list, { by: 'text' }, '   ').index, null)
  assert.equal(skMatchRow(list, { by: 'attr', attr: 'id' }, '').count, 0)
  assert.equal(skMatchRow(rows('x'), { by: 'text' }, null).index, null)
  assert.equal(skMatchRow([], { by: 'text' }, 'x').total, 0)
})

test('a number value matches its text', () => {
  assert.equal(skMatchRow(rows('Qty 2'), { by: 'text' }, 2).index, 0)
})

test('skMatchRow and skDescribeMatch run from their own source', () => {
  const fn = new Function(`return (${skMatchRow.toString()})`)()
  assert.equal(fn(rows('a\nb'), { by: 'text' }, 'b').index, 0)
  const describe = new Function(`return (${skDescribeMatch.toString()})`)()
  assert.equal(describe({ index: null, count: 0, total: 1 }, { by: 'text' }, 'x'), '0 of 1 row matched "x" (text, any case)')
})

test('rowLinesOf bounds and skDescribeMatch wording', () => {
  assert.deepEqual(rowLinesOf('  A  \n\nB  b '), ['a', 'b b'])
  assert.equal(rowLinesOf(Array(15).fill('x').join('\n')).length, 12)
  assert.equal(rowLinesOf('y'.repeat(300))[0].length, 200)
  assert.equal(rowsClipped('a\nb'), false)
  assert.equal(rowsClipped(Array(13).fill('x').join('\n')), true, 'a 13th line is cut')
  assert.equal(rowsClipped('y'.repeat(201)), true, 'a line past 200 is cut')
  assert.deepEqual(rowLinesOf(null), [])
  assert.equal(skDescribeMatch({ index: null, count: 0, total: 9 }, { by: 'text' }, 'Get milk'), '0 of 9 rows matched "Get milk" (text, any case)')
  assert.equal(skDescribeMatch({ index: null, count: 2, total: 14 }, { by: 'attr', attr: 'id' }, 'TODO-1004'), '2 of 14 rows have id "TODO-1004"')
  assert.equal(skDescribeMatch({ index: 2, count: 1, total: 9, how: 'exact' }, { by: 'text' }, 'Get milk'), 'row 3 of 9 · text matches "Get milk"')
  assert.equal(skDescribeMatch({ index: 0, count: 1, total: 14, how: 'attr' }, { by: 'attr', attr: 'id' }, 'TASK-1'), 'row 1 of 14 · id is "TASK-1"')
})
