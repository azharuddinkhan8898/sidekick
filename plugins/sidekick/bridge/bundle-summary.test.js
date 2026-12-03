// plugins/sidekick/bridge/bundle-summary.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const har = require('./har')
const { problemsOf } = require('./bundle-problems')
const { summaryOf, MAX_SUMMARY_BYTES, MAX_BODY_CHARS } = require('./bundle-summary')
const { dropTokens } = require('./console-log')

const T = Date.UTC(2026, 9, 20, 10, 0, 0)
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlLXNpZw'

// A small run: a click whose call answered 500 with a big body, then a checkpoint that failed.
function fixture({ consoleEntries = [], gaps = [], calls } = {}) {
  const steps = [
    { n: 1, verb: 'click', label: 'Add todo', status: 'ok', startedAt: T, actedAt: T + 10, endedAt: T + 400 },
    { n: 2, verb: 'checkpoint', label: 'price shows', status: 'failed', reason: 'the text was "$25", expected "$15"', observed: '$25', startedAt: T + 1000, endedAt: T + 1100 }
  ]
  const actions = har.actionsFromRun(steps)
  const entries = calls || [
    {
      id: 'c1', requestTs: T + 50, method: 'POST', url: 'http://local.test:3000/api/boards/change?x=1', status: 500,
      requestHeaders: { 'content-type': 'application/json' }, postData: JSON.stringify({ boardId: 'TASK-1', password: 'hunter2' }),
      responseHeaders: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: 'boom', password: 'x', filler: 'z'.repeat(10 * 1024) }),
      timing: { startTime: T + 50, requestStart: 1, responseStart: 120, responseEnd: 130 }
    },
    { id: 'c2', requestTs: T + 60, method: 'GET', url: 'http://local.test:3000/api/stats', status: 200, body: '{}', timing: { startTime: T + 60, requestStart: 1, responseStart: 5, responseEnd: 9 } }
  ]
  const built = har.toHar(entries, { actions, version: '0.34.0' })
  const { problems } = problemsOf({ actions: built.log._sidekick.actions, steps, console: consoleEntries, har: built })
  const manifest = {
    format: 1, kind: 'run', title: 'add todo', env: 'local', origin: 'http://local.test:3000', user: 'test.user@example.com',
    startedAt: T, endedAt: T + 1100, durationMs: 1100, sidekick: '0.34.0', app: { branch: 'feature/x', commit: 'abc1234def', dirty: true },
    problems, gaps
  }
  return { manifest, actions: built.log._sidekick.actions, har: built, console: consoleEntries, steps }
}

test('summary: problems first, each with the action before it and redacted bodies trimmed to 4 KB', () => {
  const md = summaryOf(fixture())
  assert.match(md, /^# Run: add todo\n/)
  assert.match(md, /- Env: local \(http:\/\/local\.test:3000\)/)
  assert.match(md, /- User: test.user@example\.com/)
  assert.match(md, new RegExp(`\\(${new Date(T).toISOString().replace(/[.]/g, '\\.')}\\)`), 'start in ISO too')
  assert.match(md, /- Duration: 1\.1 s/)
  assert.match(md, /- App: feature\/x @ abc1234def \(uncommitted changes\)/)
  assert.match(md, /- Sidekick 0\.34\.0/)
  const problemsAt = md.indexOf('## Problems')
  const timelineAt = md.indexOf('## Timeline')
  assert.ok(problemsAt > 0 && problemsAt < timelineAt, 'problems lead')
  assert.match(md, /### p1 · POST \/api\/boards\/change → 500\n.*after action 1 · click "Add todo"/)
  assert.match(md, /POST http:\/\/local\.test:3000\/api\/boards\/change\?x=1 → 500 · 129 ms/)
  assert.doesNotMatch(md, /hunter2/)
  assert.doesNotMatch(md, /"password":"x"/)
  const fences = [...md.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1])
  assert.equal(fences.length, 2, 'request and response bodies')
  assert.ok(fences.every((f) => f.length <= MAX_BODY_CHARS + 40), 'each body trimmed to 4 KB')
  assert.equal(MAX_BODY_CHARS, 4096)
  assert.match(md, /### p2 · step 2 · checkpoint price shows: the text was "\$25", expected "\$15"\n/)
  assert.match(md, /- Observed: \$25/)
})

test('summary: gaps are listed; "Gaps: none" when there are none', () => {
  assert.match(summaryOf(fixture()), /- Gaps: none/)
  const md = summaryOf(fixture({ gaps: [{ from: T + 200, to: T + 900, reason: 'missed batches' }, { from: T, to: T + 100, reason: 'before the recording' }] }))
  assert.match(md, /- Gaps:\n {2}- \d\d:\d\d:\d\d\.\d{3}–\d\d:\d\d:\d\d\.\d{3}: missed batches\n {2}- \d\d:\d\d:\d\d\.\d{3}–\d\d:\d\d:\d\d\.\d{3}: before the recording/)
})

test('summary: a JWT logged to the console reads [dropped]', () => {
  // As captured: the console log drops tokens before anything is stored (console-log.js).
  const consoleEntries = [dropTokens({ id: 'k1', at: T + 30, level: 'error', text: `token ${JWT} rejected`, stack: `Error: ${JWT}\n    at f (src/App.js:3)` })]
  const md = summaryOf(fixture({ consoleEntries }))
  assert.doesNotMatch(md, /eyJhbGci/)
  assert.match(md, /### p\d · token \[dropped\] rejected/)
  assert.match(md, /at f \(src\/App\.js:3\)/, 'the stack is there, mapped')
  // And one that somehow wasn't filtered is still caught here, by redactText on top.
  const raw = summaryOf(fixture({ consoleEntries: [{ id: 'k1', at: T + 30, level: 'error', text: `token ${JWT} rejected` }] }))
  assert.doesNotMatch(raw, /eyJhbGci/)
})

test('summary: never over 200 KB, and says what was cut', () => {
  assert.equal(MAX_SUMMARY_BYTES, 200 * 1024)
  const calls = Array.from({ length: 400 }, (_, i) => ({
    id: `c${i + 1}`, requestTs: T + 20 + i, method: 'GET', url: `http://local.test:3000/api/item/${i}`, status: 404,
    body: JSON.stringify({ message: 'item not found '.repeat(330) }), timing: { startTime: T + 20 + i, requestStart: 1, responseStart: 2, responseEnd: 3 }
  }))
  const consoleEntries = Array.from({ length: 300 }, (_, i) => ({ id: `k${i + 1}`, at: T + 500 + i, level: 'warning', text: `w${i} ${'x'.repeat(200)}` }))
  const md = summaryOf(fixture({ calls, consoleEntries }))
  assert.ok(Buffer.byteLength(md) <= MAX_SUMMARY_BYTES, `${Buffer.byteLength(md)} bytes`)
  assert.match(md, /cut to fit 200 KB/)
  assert.match(md, /## In this zip/, 'the closing section survives')
})

test('summary.md: a repeated problem is one block with its ids', () => {
  const call = (id, ts) => ({ id, requestTs: ts, method: 'GET', url: 'http://local.test:3000/s', status: 0, timing: { startTime: ts, requestStart: 1, responseStart: 2, responseEnd: 3 } })
  const md = summaryOf(fixture({ calls: [call('c1', T + 50), call('c2', T + 60)] }))
  const headings = md.split('\n').filter((l) => l.startsWith('### '))
  assert.equal(headings.filter((h) => h.includes('GET /s → failed')).length, 1)
  assert.ok(headings.includes('### p1, p2 ×2 · GET /s → failed'), headings.join('\n'))
})

test('summary.md: dev warnings fold into one block with no stacks', () => {
  const warn = (id, at, text) => ({ id, at: T + at, level: 'error', text, stack: 'at WarnStack (react-dom.development.js:1)' })
  const consoleEntries = [
    warn('k1', 20, 'Warning: Each child in a list should have a unique "key" prop.%s'),
    warn('k2', 30, 'Warning: Each child in a list should have a unique "key" prop.%s'),
    warn('k3', 40, 'Warning: Cannot update a component while rendering a different component')
  ]
  const md = summaryOf(fixture({ consoleEntries, calls: [] }))
  assert.equal(md.split('\n').filter((l) => l.startsWith('### Dev warnings')).length, 1)
  const at = md.indexOf('### Dev warnings (3 in 2 kinds)')
  assert.ok(at > 0, md)
  const block = md.slice(at, md.indexOf('## Timeline'))
  assert.match(block, /\n- p\d, p\d ×2 · Warning: Each child in a list should have a unique "key" prop\.%s\n/)
  assert.match(block, /\n- p\d · Warning: Cannot update a component while rendering a different component\n/)
  assert.doesNotMatch(md, /WarnStack/)
  assert.ok(md.indexOf('step 2 · checkpoint') < at, 'the real problem leads')
})

test('summary.md: no problems still says None.', () => {
  const f = fixture({ calls: [] })
  const md = summaryOf({ ...f, manifest: { ...f.manifest, problems: [] } })
  assert.match(md, /## Problems\n\nNone\.\n/)
})

test('summary: the timeline nests calls and console warnings under their action', () => {
  const consoleEntries = [
    { id: 'k1', at: T + 70, level: 'warning', text: 'slow boards' },
    { id: 'k2', at: T + 80, level: 'log', text: 'just a log' },
    { id: 'k3', at: T + 1050, level: 'error', text: 'checkpoint error' }
  ]
  const md = summaryOf(fixture({ consoleEntries }))
  const timeline = md.slice(md.indexOf('## Timeline'), md.indexOf('## In this zip'))
  assert.match(timeline, /- \d\d:\d\d:\d\d\.\d{3} 1 · click "Add todo"\n {2}- POST \/api\/boards\/change 500 129 ms\n {2}- GET \/api\/stats 200 8 ms\n {2}- warning: slow boards\n- \d\d:\d\d:\d\d\.\d{3} 2 · checkpoint price shows\n {2}- error: checkpoint error\n/)
  assert.doesNotMatch(timeline, /just a log/)
  assert.match(md, /## In this zip\n[\s\S]*network\.har[\s\S]*console\.json[\s\S]*sidekick investigate/)
})
