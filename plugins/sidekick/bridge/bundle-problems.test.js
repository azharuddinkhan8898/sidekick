// plugins/sidekick/bridge/bundle-problems.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const har = require('./har')
const { problemsOf, MAX_PROBLEMS } = require('./bundle-problems')

const T = 1_700_000_000_000
const call = (id, ts, status, url = 'http://a.test/api/x?y=1', method = 'GET') => ({ id, requestTs: ts, url, method, status, ...(status === 0 ? { failure: 'net::ERR_FAILED' } : {}) })

test('problemsOf: one of each kind, in time order, each with the action before it', () => {
  const steps = [
    { n: 1, verb: 'click', label: 'Add todo', status: 'ok', startedAt: T, actedAt: T + 10, endedAt: T + 100 },
    { n: 2, verb: 'click', label: 'Save', status: 'failed', reason: 'no selector resolved for this element', startedAt: T + 1000, endedAt: T + 1500 },
    { n: 3, verb: 'checkpoint', label: 'price shows', status: 'failed', reason: 'expected "$15" but saw "$25"', observed: '$25', startedAt: T + 2000, endedAt: T + 2100 }
  ]
  const actions = har.actionsFromRun(steps)
  const built = har.toHar([call('c1', T + 50, 500, 'http://a.test/api/boards?x=1', 'POST'), call('c2', T + 60, 200), call('c3', T + 1200, 0)], { actions })
  const consoleEntries = [
    { id: 'k1', at: T + 20, level: 'error', text: 'Failed to load boards\nat line 2' },
    { id: 'k2', at: T + 30, level: 'warning', text: 'slow' },
    { id: 'k3', at: T + 1100, level: 'exception', text: 'TypeError: x is undefined', stack: 'TypeError…' }
  ]
  const { problems, dropped } = problemsOf({ actions: built.log._sidekick.actions, steps, console: consoleEntries, har: built })
  assert.equal(dropped, 0)
  assert.deepEqual(problems, [
    { id: 'p1', kind: 'console', at: T + 20, action: 1, title: 'Failed to load boards', ref: { file: 'console.json', id: 'k1' } },
    { id: 'p2', kind: 'call', at: T + 50, action: 1, title: 'POST /api/boards → 500', ref: { file: 'network.har', id: 'c1' } },
    { id: 'p3', kind: 'exception', at: T + 1100, action: 2, title: 'TypeError: x is undefined', ref: { file: 'console.json', id: 'k3' } },
    { id: 'p4', kind: 'call', at: T + 1200, action: 2, title: 'GET /api/x → failed', ref: { file: 'network.har', id: 'c3' } },
    { id: 'p5', kind: 'step', at: T + 1500, action: 2, title: 'step 2 · click "Save": no selector resolved for this element', ref: { file: 'actions.json', id: 2 } },
    { id: 'p6', kind: 'checkpoint', at: T + 2100, action: 3, title: 'step 3 · checkpoint price shows: expected "$15" but saw "$25"', ref: { file: 'actions.json', id: 3 } }
  ])
})

test('problemsOf: before the first action the action is 0; a long console line is clipped to 120', () => {
  const { problems } = problemsOf({ actions: [], console: [{ id: 'k1', at: T, level: 'error', text: 'e'.repeat(300) }], har: har.toHar([]) })
  assert.equal(problems[0].action, 0)
  assert.equal(problems[0].title.length, 120)
})

test('problemsOf: 250 failures keep 200 and count 50, and failed steps are always kept', () => {
  assert.equal(MAX_PROBLEMS, 200)
  const consoleEntries = Array.from({ length: 249 }, (_, i) => ({ id: `k${i + 1}`, at: T + i, level: 'error', text: `e${i}` }))
  const steps = [{ n: 1, verb: 'checkpoint', label: 'last', status: 'failed', reason: 'no', startedAt: T + 9000, endedAt: T + 9001 }]
  const { problems, dropped } = problemsOf({ actions: [], steps, console: consoleEntries, har: har.toHar([]) })
  assert.equal(problems.length, 200)
  assert.equal(dropped, 50)
  assert.equal(problems[199].kind, 'checkpoint')
  assert.deepEqual(problems.map((p) => p.id), Array.from({ length: 200 }, (_, i) => `p${i + 1}`))
  assert.ok(problems.every((p, i) => i === 0 || problems[i - 1].at <= p.at))
})

test('problemsOf: a passing run with clean calls has none', () => {
  const steps = [{ n: 1, verb: 'click', label: 'Go', status: 'ok', startedAt: T, endedAt: T + 5 }]
  const built = har.toHar([call('c1', T + 1, 200), call('c2', T + 2, 304)], { actions: har.actionsFromRun(steps) })
  assert.deepEqual(problemsOf({ actions: built.log._sidekick.actions, steps, console: [{ id: 'k1', at: T, level: 'warning', text: 'w' }], har: built }), { problems: [], dropped: 0 })
})
