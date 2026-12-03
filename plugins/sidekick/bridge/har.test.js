// plugins/sidekick/bridge/har.test.js
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const har = require('./har')

test('actionLabel: one label per verb (ruling 7)', () => {
  const L = har.actionLabel
  assert.equal(L({ verb: 'click', target: { text: 'Add todo' } }), 'click "Add todo"')
  assert.equal(L({ verb: 'click', target: { text: 'x'.repeat(80) } }), `click "${'x'.repeat(60)}"`)
  assert.equal(L({ verb: 'fill', field: 'reminder', value: 'SAVE10', target: { text: '' } }), 'fill reminder')
  assert.equal(L({ verb: 'fill', field: '', value: 'x', target: { text: 'New todo' } }), 'fill New todo')
  assert.equal(L({ verb: 'select', value: 'high', target: {} }), 'select "high"')
  assert.equal(L({ verb: 'select', value: '4111111111111111', secret: true, target: {} }), 'select "[dropped]"')
  assert.equal(L({ verb: 'check', checked: true, target: { text: 'Auto-pay' } }), 'check Auto-pay')
  assert.equal(L({ verb: 'check', checked: false, target: { text: 'Auto-pay' } }), 'uncheck Auto-pay')
  assert.equal(L({ verb: 'press', key: 'Enter', target: {} }), 'press Enter')
  assert.equal(L({ verb: 'navigate', url: '/en/app/board?x=1', cause: 'spa' }), 'navigate /en/app/board')
  assert.equal(L({ verb: 'navigate', url: 'http://app.test/en/app/overview', cause: 'load' }), 'load /en/app/overview')
  assert.equal(L({ verb: 'capture', name: 'boards' }), 'capture boards')
  assert.equal(L({ verb: 'checkpoint', label: 'total shows' }), 'checkpoint total shows')
})

test('actionLabel: a run step uses its own label when it has one', () => {
  assert.equal(har.actionLabel({ n: 1, verb: 'click', label: 'Add', status: 'ok' }), 'click "Add"')
  assert.equal(har.actionLabel({ n: 2, verb: 'fill', label: 'reminder', status: 'ok' }), 'fill reminder')
  assert.equal(har.actionLabel({ n: 0, verb: 'navigate', label: 'http://app.test/en/x', status: 'failed' }), 'navigate /en/x')
  assert.equal(har.actionLabel({ n: 3, verb: 'select', label: 'high', secret: true }), 'select "[dropped]"')
})

// ---------------------------------------------------------------------------
// The builder (Plan 13 Task 8, HAR spec §5.1, §5.2)
// ---------------------------------------------------------------------------

const fs = require('fs')
const path = require('path')
const GOLDEN = path.join(__dirname, 'fixtures', 'har', 'golden.har')

const T0 = Date.UTC(2026, 9, 19, 12, 0, 0) // 2026-10-19T12:00:00.000Z
const CHROMIUM_TIMING = (startTime) => ({
  startTime, domainLookupStart: 0.5, domainLookupEnd: 2.5, connectStart: 2.5, secureConnectionStart: 4, connectEnd: 9,
  requestStart: 9.5, responseStart: 40, responseEnd: 52.25
})

// One of each kind the recorder produces: a call with a body (Chromium timing), an auth-routed call, a
// stylesheet from the network list, a failed request.
const FIXTURE_ENTRIES = [
  {
    id: 'c1', method: 'POST', url: 'https://app.test/graphql?lang=en', status: 200, ts: T0 + 160, ms: 52,
    contentType: 'application/json', resourceType: 'fetch', statusText: 'OK', httpVersion: 'HTTP/2.0',
    requestHeaders: { 'content-type': 'application/json', authorization: '[dropped]' },
    responseHeaders: { 'content-type': 'application/json; charset=utf-8', 'set-cookie': '[dropped]' },
    postData: '{"operationName":"Boards","variables":{"listId":4}}',
    timing: CHROMIUM_TIMING(T0 + 100), timingSource: 'chromium',
    sizes: { requestBodySize: 51, requestHeadersSize: 300, responseBodySize: 20, responseHeadersSize: 120 },
    body: '{"data":{"boards":[]}}', size: 21, requestTs: T0 + 100, operation: 'Boards'
  },
  {
    id: 'c2', method: 'GET', url: 'http://local.test:3000/api/stats', status: 200, ts: T0 + 2300, contentType: 'application/json',
    resourceType: 'xhr', statusText: 'OK', httpVersion: 'HTTP/1.1', requestHeaders: { accept: '*/*' }, responseHeaders: {},
    timing: { startTime: T0 + 2200, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: 0, responseStart: 80, responseEnd: 80 },
    timingSource: 'route', body: 'x'.repeat(10), size: 300, truncated: true, requestTs: T0 + 2200, operation: null
  },
  {
    id: 'n1', method: 'GET', url: 'http://localhost:3001/static/css/main.css', status: 200, ts: T0 + 120, contentType: 'text/css',
    resourceType: 'stylesheet', statusText: 'OK', httpVersion: 'HTTP/1.1', requestHeaders: {}, responseHeaders: { 'content-type': 'text/css' },
    timing: { startTime: T0 + 50, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: 1, responseStart: 3, responseEnd: 9 },
    timingSource: 'chromium', sizes: { requestBodySize: 0, requestHeadersSize: 200, responseBodySize: 4096, responseHeadersSize: 90 }, requestTs: T0 + 50
  },
  {
    id: 'n2', method: 'POST', url: 'https://app.test/api/down', status: 0, ts: T0 + 3100, contentType: '', resourceType: 'fetch',
    requestHeaders: { 'content-type': 'application/json' }, failure: 'net::ERR_CONNECTION_REFUSED',
    timing: { startTime: T0 + 3000, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: -1, responseStart: -1, responseEnd: -1 },
    requestTs: T0 + 3000
  }
]

const FIXTURE_RUN_STEPS = [
  { n: 1, verb: 'click', label: 'Add todo', status: 'ok', startedAt: T0 + 90, actedAt: T0 + 95, endedAt: T0 + 1000 },
  { n: 2, verb: 'checkpoint', label: 'stats shows', status: 'ok', startedAt: T0 + 2000, actedAt: T0 + 2500, endedAt: T0 + 2510 },
  { n: 3, verb: 'click', label: 'Retry', status: 'failed', startedAt: T0 + 2900, endedAt: T0 + 3500 },
  { n: 4, verb: 'click', label: 'Never', status: 'skipped' }
]

const fixtureHar = () => har.toHar(FIXTURE_ENTRIES, {
  version: '0.33.0', title: 'add todo', actions: har.actionsFromRun(FIXTURE_RUN_STEPS)
})

test('toHar: a golden HAR from fixtures passes harProblems and matches bridge/fixtures/har/golden.har', () => {
  const built = fixtureHar()
  assert.deepEqual(har.harProblems(built), [])
  const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'))
  assert.deepEqual(har.harProblems(golden), [])
  assert.deepEqual(built, golden)
})

test('harTimings: -1 where unknown, and time sums the rest', () => {
  const t = har.harTimings({ status: 200, timing: CHROMIUM_TIMING(T0) })
  assert.deepEqual(t, { blocked: -1, dns: 2, connect: 6.5, ssl: 5, send: 0, wait: 30.5, receive: 12.25 })
  // HAR 1.2: ssl is already inside connect, so `time` leaves it out (as Chrome's own export does).
  assert.equal(har.toHar([{ ...FIXTURE_ENTRIES[0] }], { version: 'x' }).log.entries[0].time, 2 + 6.5 + 0 + 30.5 + 12.25)
  const reused = har.harTimings({ status: 200, timing: { startTime: T0, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: 0.2, responseStart: 1.1, responseEnd: 1.5 } })
  assert.deepEqual(reused, { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 0.9000000000000001, receive: 0.3999999999999999 })
  const noRequestStart = har.harTimings({ status: 200, timing: { startTime: T0, requestStart: -1, responseStart: 8, responseEnd: 10 } })
  assert.equal(noRequestStart.wait, -1)
  assert.equal(noRequestStart.send, -1, 'no request start: no send either')
  assert.equal(noRequestStart.receive, 2)
  assert.deepEqual(har.harTimings({ status: 200 }), { blocked: -1, dns: -1, connect: -1, ssl: -1, send: -1, wait: -1, receive: -1 })
})

test('toHar: a failed entry has status 0, _error, all -1 timings and no content text (Review Focus 3)', () => {
  const out = har.toHar([FIXTURE_ENTRIES[3]], { version: 'x' })
  const [entry] = out.log.entries
  assert.equal(entry.response.status, 0)
  assert.equal(entry._error, 'net::ERR_CONNECTION_REFUSED')
  assert.deepEqual(Object.values(entry.timings), [-1, -1, -1, -1, -1, -1, -1])
  assert.equal(entry.time, 0)
  assert.equal(entry.response.content.text, undefined)
  assert.equal(entry.response.content.size, 0)
  assert.deepEqual(har.harProblems(out), [])
})

test('toHar: truncation keeps the real content.size and sets _sidekick.truncated', () => {
  const [entry] = har.toHar([FIXTURE_ENTRIES[1]], { version: 'x' }).log.entries
  assert.equal(entry.response.content.size, 300)
  assert.equal(entry.response.content.text, 'x'.repeat(10))
  assert.equal(entry._sidekick.truncated, true)
  assert.equal(entry._sidekick.timing, 'route')
  assert.equal(entry.timings.wait, 80)
})

test('toHar: an old artifact\'s entries (no headers or timing) still pass harProblems', () => {
  const old = [{ method: 'GET', url: 'https://app.test/profile?x=1', status: 200, ts: T0, ms: 42, contentType: 'application/json', size: 2, body: '{}' }]
  const out = har.toHar(old, { version: 'x', comment: 'saved before HAR capture: no headers, timing or failed requests' })
  assert.deepEqual(har.harProblems(out), [])
  const [entry] = out.log.entries
  assert.deepEqual(entry.request.headers, [])
  assert.deepEqual(entry.response.headers, [])
  assert.deepEqual(entry.request.queryString, [{ name: 'x', value: '1' }])
  assert.equal(entry.startedDateTime, new Date(T0).toISOString())
  assert.ok(Object.values(entry.timings).every((v) => v === -1))
  assert.equal(entry._sidekick.id, 'e1')
  assert.equal(out.log.comment, 'saved before HAR capture: no headers, timing or failed requests')
})

test('attribute: the action that acted just before the request, and action 0 before the first', () => {
  const actions = [
    { n: 1, startedAt: 100, actedAt: 100 },
    { n: 2, startedAt: 200, actedAt: 250 }
  ]
  const entries = [{ id: 'a', requestTs: 50 }, { id: 'b', requestTs: 100 }, { id: 'c', requestTs: 249 }, { id: 'd', requestTs: 250 }, { id: 'e', requestTs: 900 }]
  const owner = har.attribute(entries, actions)
  assert.deepEqual([...owner.entries()], [['a', 0], ['b', 1], ['c', 1], ['d', 2], ['e', 2]])
})

test('attribute: a run step that never acted owns from its startedAt; a skipped step owns nothing', () => {
  const actions = har.actionsFromRun([
    { n: 1, verb: 'click', label: 'A', status: 'ok', startedAt: 100, actedAt: 110, endedAt: 150 },
    { n: 2, verb: 'click', label: 'B', status: 'failed', startedAt: 200, endedAt: 300 },
    { n: 3, verb: 'click', label: 'C', status: 'skipped' }
  ])
  assert.deepEqual(actions.map((a) => a.n), [1, 2])
  const owner = har.attribute([{ id: 'x', requestTs: 205 }, { id: 'y', requestTs: 105 }], actions)
  assert.equal(owner.get('x'), 2)
  assert.equal(owner.get('y'), 0, 'before step 1 acted')
})

test('deriveEndedAt: the latest owned response end, else actedAt', () => {
  const actions = har.actionsFromSession([{ n: 1, verb: 'click', label: 'Go', at: 100 }, { n: 2, verb: 'click', label: 'Idle', at: 500 }])
  const entries = [
    { id: 'a', requestTs: 110, timing: { responseEnd: 40 } },
    { id: 'b', requestTs: 120, timing: { responseEnd: 300 } },
    { id: 'c', requestTs: 130 }
  ]
  const owner = har.attribute(entries, actions)
  const ended = har.deriveEndedAt(actions, entries, owner)
  assert.equal(ended[0].endedAt, 420)
  assert.equal(ended[1].endedAt, 500)
  const run = har.deriveEndedAt(har.actionsFromRun([{ n: 1, verb: 'click', label: 'A', status: 'ok', startedAt: 100, actedAt: 100, endedAt: 105 }]), entries, owner)
  assert.equal(run[0].endedAt, 105, 'a run step keeps its own endedAt')
})

test('toHar: the same attribution for run and session actions', () => {
  const entries = [{ id: 'a', method: 'GET', url: 'https://app.test/a', status: 200, ts: 1, requestTs: T0 + 150 }, { id: 'b', method: 'GET', url: 'https://app.test/b', status: 200, ts: 1, requestTs: T0 + 50 }]
  const run = har.actionsFromRun([{ n: 1, verb: 'click', label: 'Go', status: 'ok', startedAt: T0 + 90, actedAt: T0 + 100, endedAt: T0 + 200 }])
  const session = har.actionsFromSession([{ n: 41, verb: 'click', label: 'click "Go"', at: T0 + 100 }])
  const refs = [run, session].map((actions) => har.toHar(entries, { version: 'x', actions }).log.entries.map((e) => [e._sidekick.id, e.pageref]))
  for (const r of refs) assert.deepEqual(r, [['b', 'action-0'], ['a', 'action-1']])
  const out = har.toHar(entries, { version: 'x', actions: session })
  assert.deepEqual(out.log.pages.map((p) => [p.id, p.title]), [['action-0', '0 · page already open'], ['action-1', '1 · click "Go"']])
  assert.equal(out.log._sidekick.actions[0].source, 'session')
  assert.equal(out.log._sidekick.actions[0].n, 1, 'session actions are renumbered within the export')
})

test('toHar: a reload\'s load action owns the calls after it (Review Focus 4)', () => {
  const ring = [
    { n: 7, verb: 'click', label: 'click "Add todo"', at: T0 + 100 },
    { n: 8, verb: 'navigate', label: 'load /en/app/board', at: T0 + 400, url: 'http://local.test:3000/en/app/board' }
  ]
  const entries = [
    { id: 'doc', method: 'GET', url: 'http://local.test:3000/en/app/board', status: 200, ts: 1, resourceType: 'document', requestTs: T0 + 150 },
    { id: 'api', method: 'GET', url: 'http://local.test:3000/api/boards', status: 200, ts: 1, requestTs: T0 + 450 }
  ]
  const out = har.toHar(entries, { version: 'x', actions: har.actionsFromSession(ring) })
  assert.deepEqual(out.log.entries.map((e) => [e._sidekick.id, e.pageref]), [['doc', 'action-1'], ['api', 'action-2']])
  assert.equal(out.log.pages[2].title, '2 · load /en/app/board')
})

test('toHar: no actions → one page, and every entry\'s pageref is action-0 (Review Focus 5)', () => {
  const out = har.toHar(FIXTURE_ENTRIES, { version: '0.33.0' })
  assert.equal(out.log.pages.length, 1)
  assert.equal(out.log.pages[0].id, 'action-0')
  assert.equal(out.log.pages[0].title, 'Sidekick session')
  assert.equal(out.log.pages[0].startedDateTime, new Date(T0 + 50).toISOString(), 'the earliest entry')
  assert.ok(out.log.entries.every((e) => e.pageref === 'action-0'))
  assert.deepEqual(har.harProblems(out), [])
  assert.deepEqual(har.harProblems(har.toHar([], { version: 'x' })), [], 'an empty export is still a valid HAR')
})

test('harProblems: catches what a HAR reader would reject', () => {
  const out = fixtureHar()
  out.log.entries[0].pageref = 'action-99'
  out.log.entries[1].time = 1
  delete out.log.entries[2].request.headers
  out.log.entries[3].startedDateTime = 'yesterday'
  const problems = har.harProblems(out)
  assert.equal(problems.length, 4, problems.join('\n'))
  assert.match(problems.join('\n'), /pageref/)
  assert.match(problems.join('\n'), /time/)
  assert.match(problems.join('\n'), /headers/)
  assert.match(problems.join('\n'), /startedDateTime/)
})

// Backlog S1: a sign-in redirect's #id_token=<JWT> spread into referer/location headers and beacon bodies.
test('toHar: credentials never reach a HAR — a referer\'s and a location\'s #id_token, a beacon body\'s encoded JWT, an access_token query value', () => {
  const JWT = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIiLCJleHAiOjF9.c2lnbmF0dXJlLXBhcnQtb25l'
  const page = `https://app.test/en/app/overview?acr_values=loa2pm#id_token=${JWT}`
  const entries = [
    { ...FIXTURE_ENTRIES[1], id: 'c9', requestHeaders: { referer: page }, responseHeaders: { location: page } },
    { ...FIXTURE_ENTRIES[0], id: 'c10', url: 'https://app.test/rb_bf?type=js&access_token=opaque123', postData: `$a=1%7C${encodeURIComponent(page)}%7C0` }
  ]
  const text = JSON.stringify(har.toHar(entries, { version: '0.35.0' }))
  assert.ok(!text.includes(JWT.slice(0, 24)), 'no JWT anywhere')
  assert.ok(!text.includes('opaque123'), 'no access_token value')
  assert.ok(text.includes('https://app.test/en/app/overview?acr_values=loa2pm#id_token=[dropped]'), 'the referer keeps its shape')
  assert.ok(text.includes('access_token=[dropped]'))
})
