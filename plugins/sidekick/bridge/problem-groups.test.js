// plugins/sidekick/bridge/problem-groups.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { isDevWarning, groupProblems, groupLabel } = require('./problem-groups')

const T = Date.UTC(2026, 9, 21, 10, 0, 0)
const problem = (id, kind, title, at) => ({ id, kind, at: T + at, action: 0, title, ref: { file: 'console.json', id: `k${id}` } })

test('isDevWarning: React\'s "Warning: " console errors only', () => {
  assert.equal(isDevWarning({ kind: 'console', title: 'Warning: Each child in a list should have a unique "key" prop.%s%s' }), true)
  assert.equal(isDevWarning({ kind: 'console', title: 'crypto.randomUUID is not a function' }), false)
  assert.equal(isDevWarning({ kind: 'exception', title: 'Warning: x' }), false)
})

test('groupProblems: repeats collapse, real first in priority order', () => {
  const problems = [
    problem('p1', 'console', 'Warning: A', 10),
    problem('p2', 'call', 'GET /s → failed', 20),
    problem('p3', 'exception', 'boom', 30),
    problem('p4', 'call', 'GET /s → failed', 40),
    problem('p5', 'console', 'Warning: A', 50),
    problem('p6', 'step', 'step 5 · click "Go": no match', 60)
  ]
  const { real, devWarnings } = groupProblems(problems)
  assert.deepEqual(real.map((g) => g.ids), [['p6'], ['p3'], ['p2', 'p4']])
  assert.equal(real[2].count, 2)
  assert.equal(real[2].firstAt, T + 20)
  assert.equal(real[2].first.id, 'p2')
  assert.equal(devWarnings.length, 1)
  assert.deepEqual(devWarnings[0].ids, ['p1', 'p5'])
  assert.equal(devWarnings[0].count, 2)
})

test('groupProblems: dev warnings by count, then first time', () => {
  const problems = [
    problem('p1', 'console', 'Warning: once', 10),
    problem('p2', 'console', 'Warning: twice', 20),
    problem('p3', 'console', 'Warning: twice', 30),
    problem('p4', 'console', 'Warning: also once', 5)
  ]
  assert.deepEqual(groupProblems(problems).devWarnings.map((g) => g.title), ['Warning: twice', 'Warning: also once', 'Warning: once'])
})

test('groupLabel', () => {
  const g = (ids) => ({ ids, count: ids.length })
  assert.equal(groupLabel(g(['p3'])), 'p3')
  assert.equal(groupLabel(g(['p1', 'p4'])), 'p1, p4 ×2')
  assert.equal(groupLabel(g(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'])), 'p1, p2, p3 … ×7')
})
