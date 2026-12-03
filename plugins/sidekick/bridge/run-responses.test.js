// plugins/sidekick/bridge/run-responses.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const rr = require('./run-responses')

function fakePage() {
  const handlers = []
  return { on: (event, fn) => { if (event === 'response') handlers.push(fn) }, fire: (r) => handlers.forEach((fn) => fn(r)) }
}

function fakeResponse({ url, body = '{}', status = 200, type = 'fetch', method = 'GET', textThrows = false }) {
  return {
    url: () => url,
    status: () => status,
    headers: () => ({ 'content-type': 'application/json; charset=utf-8' }),
    text: async () => { if (textThrows) throw new Error('no body'); return body },
    request: () => ({ resourceType: () => type, method: () => method, timing: () => ({ responseEnd: 41.6 }) })
  }
}

const APP = 'http://app.test'
const recorderWith = (opts = {}) => rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => 1000, ...opts })

describe('createResponseRecorder', () => {
  test('keeps an app response raw, with its metadata', async () => {
    const page = fakePage()
    const rec = recorderWith()
    rec.attach(page)
    page.fire(fakeResponse({ url: `${APP}/profile`, method: 'POST', body: '{"userId":"123456789","email":"a@b.c"}' }))
    const [entry] = await rec.drain()
    // Plan 13 adds HAR fields beside these (headers, timing…); the ones a run artifact always had are unchanged.
    const { method, url, status, ts, ms, contentType, size, body } = entry
    assert.deepEqual({ method, url, status, ts, ms, contentType, size, body }, {
      method: 'POST', url: `${APP}/profile`, status: 200, ts: 1000, ms: 42, contentType: 'application/json',
      size: 38, body: '{"userId":"123456789","email":"a@b.c"}'
    })
  })

  test('only fetch/XHR on an app origin: no third-party beacons, no documents or scripts', async () => {
    const page = fakePage()
    const rec = recorderWith()
    rec.attach(page)
    page.fire(fakeResponse({ url: 'https://www.google.com/ccm/collect' }))
    page.fire(fakeResponse({ url: `${APP}/static/js/client.js`, type: 'script' }))
    page.fire(fakeResponse({ url: `${APP}/en/app/overview`, type: 'document' }))
    page.fire(fakeResponse({ url: `${APP}/proxy`, type: 'xhr' }))
    const entries = await rec.drain()
    assert.deepEqual(entries.map((e) => e.url), [`${APP}/proxy`])
  })

  test('a login or token response is listed but its body is never stored, by URL or by body', async () => {
    const page = fakePage()
    const rec = recorderWith()
    rec.attach(page)
    page.fire(fakeResponse({ url: `${APP}/api/session/expiry`, body: '{"exp":1}' }))
    page.fire(fakeResponse({ url: `${APP}/oauth2/access_token`, body: '{"x":1}' }))
    page.fire(fakeResponse({ url: `${APP}/proxy`, body: '{"data":{"login":{"id_token":"eyJhbGciOi"}}}' }))
    page.fire(fakeResponse({ url: `${APP}/profile`, body: '{"accessToken":"abc"}' }))
    page.fire(fakeResponse({ url: `${APP}/tokenized-cards`, body: '{"ok":true}' }))
    const entries = await rec.drain()
    for (const e of entries.slice(0, 4)) {
      assert.equal(e.body, undefined, e.url)
      assert.equal(e.bodySkipped, rr.SKIPPED_AUTH, e.url)
    }
    assert.equal(entries[4].body, '{"ok":true}', 'a path that merely contains "token" is not an auth endpoint')
  })

  test('a body over the per-response cap is truncated and flagged; the run budget stops storing past it', async () => {
    const page = fakePage()
    const rec = recorderWith({ maxBody: 10, maxTotal: 25 })
    rec.attach(page)
    page.fire(fakeResponse({ url: `${APP}/a`, body: 'x'.repeat(30) }))
    page.fire(fakeResponse({ url: `${APP}/b`, body: 'y'.repeat(8) }))
    page.fire(fakeResponse({ url: `${APP}/c`, body: 'z'.repeat(12) }))
    page.fire(fakeResponse({ url: `${APP}/d`, body: 'w' }))
    const [a, b, c, d] = await rec.drain()
    assert.equal(a.body, 'x'.repeat(10))
    assert.equal(a.truncated, true)
    assert.equal(a.size, 30)
    assert.equal(b.body, 'y'.repeat(8))
    assert.equal(b.truncated, undefined)
    assert.equal(c.body, 'z'.repeat(7), 'only what is left of the run budget')
    assert.equal(c.truncated, true)
    assert.equal(d.body, undefined)
    assert.match(d.bodySkipped, /budget/)
  })

  test('a response whose body cannot be read is listed, not dropped and not fatal', async () => {
    const page = fakePage()
    const rec = recorderWith()
    rec.attach(page)
    page.fire(fakeResponse({ url: `${APP}/redirect`, status: 302, textThrows: true }))
    page.fire({ url: () => { throw new Error('navigated away') } })
    const entries = await rec.drain()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].bodySkipped, 'no body available')
  })

  test('drain waits for bodies still being read, but not forever', async () => {
    const page = fakePage()
    const rec = recorderWith()
    rec.attach(page)
    let release
    const slow = fakeResponse({ url: `${APP}/slow`, body: '{"done":true}' })
    slow.text = () => new Promise((r) => { release = () => r('{"done":true}') })
    page.fire(slow)
    setTimeout(() => release(), 20)
    const [entry] = await rec.drain()
    assert.equal(entry.body, '{"done":true}')

    const page2 = fakePage()
    const rec2 = recorderWith()
    rec2.attach(page2)
    const never = fakeResponse({ url: `${APP}/never` })
    never.text = () => new Promise(() => {})
    page2.fire(never)
    const entries = await rec2.drain({ timeoutMs: 10 })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].body, undefined)
  })
})

// A page that emits `request` as well as `response`, with one request object shared by both, as
// Playwright's are — so the recorder can stamp when each request started.
function eventPage() {
  const handlers = { request: [], response: [] }
  return {
    on: (event, fn) => { if (handlers[event]) handlers[event].push(fn) },
    request: (r) => handlers.request.forEach((fn) => fn(r)),
    response: (r) => handlers.response.forEach((fn) => fn(r))
  }
}

function call({ url, body = '{}', status = 200, method = 'GET', postData = null }) {
  const request = { resourceType: () => 'fetch', method: () => method, url: () => url, postData: () => postData }
  return {
    request,
    response: {
      url: () => url, status: () => status, headers: () => ({ 'content-type': 'application/json' }),
      text: async () => body, request: () => request
    }
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
const STATS = { method: 'POST', path: '/graphql', operation: 'ListDetails', params: [] }
const statsCall = (body) => call({ url: `${APP}/graphql`, method: 'POST', body, postData: JSON.stringify({ operationName: 'ListDetails' }) })

describe('the session log (rolling mode) and latest()', () => {
  test('each entry is stamped with when its request started, its operation and its params', async () => {
    let clock = 100
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => clock, rolling: true })
    rec.attach(page)
    const c = call({ url: `${APP}/api/stats?list=L1`, body: '{"a":1}' })
    page.request(c.request)
    clock = 180
    page.response(c.response)
    await tick()
    const [entry] = rec.list()
    assert.equal(entry.id, 'c1')
    assert.equal(entry.requestTs, 100)
    assert.equal(entry.ts, 180)
    assert.equal(entry.path, '/api/stats')
    assert.equal(entry.operation, null)
    assert.deepEqual(entry.params, [{ name: 'query.list', value: 'L1' }])
    assert.equal(entry.body, undefined, 'list() never carries bodies')
    assert.deepEqual(rec.body('c1'), { ok: true, text: '{"a":1}', truncated: false })
    assert.match(rec.body('c99').reason, /no such call/)
  })

  test('requestTs is when the browser started the request, when Playwright says, not when Node heard of it', async () => {
    let clock = 100
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => clock, rolling: true })
    rec.attach(page)
    const c = call({ url: `${APP}/api/stats`, body: '{}' })
    c.request.timing = () => ({ startTime: 40, responseEnd: 12 })
    page.request(c.request) // the event reaches Node late, at 100
    page.response(c.response)
    await tick()
    assert.equal(rec.list()[0].requestTs, 40)
  })

  test('latest() skips a response whose request started before sinceTs, then waits for a fresh one', async () => {
    let clock = 100
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => clock, rolling: true })
    rec.attach(page)
    const stale = statsCall('{"isArchived":true}')
    page.request(stale.request)
    page.response(stale.response)
    await tick()
    clock = 150
    let fired = false
    const sleep = async (ms) => {
      clock += ms
      if (!fired) {
        fired = true
        const fresh = statsCall('{"isArchived":false}')
        page.request(fresh.request)
        page.response(fresh.response)
      }
      await tick()
    }
    const got = await rec.latest(STATS, { sinceTs: 150, timeoutMs: 5000, sleep, now: () => clock })
    assert.equal(got.ok, true)
    assert.equal(got.entry.body, '{"isArchived":false}')
    assert.ok(got.entry.requestTs > 150)
  })

  test('latest() never returns another operation on the same path', async () => {
    let clock = 100
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => clock, rolling: true })
    rec.attach(page)
    const boards = call({ url: `${APP}/graphql`, method: 'POST', body: '{"boards":[]}', postData: JSON.stringify({ operationName: 'Boards' }) })
    page.request(boards.request)
    page.response(boards.response)
    await tick()
    const sleep = async (ms) => { clock += ms; await tick() }
    const got = await rec.latest(STATS, { sinceTs: 0, timeoutMs: 1000, sleep, now: () => clock })
    assert.equal(got.ok, false)
  })

  test('latest() gives up after timeoutMs with a reason naming the call', async () => {
    let clock = 100
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => clock, rolling: true })
    rec.attach(page)
    const stale = statsCall('{}')
    page.request(stale.request)
    page.response(stale.response)
    await tick()
    const sleep = async (ms) => { clock += ms; await tick() }
    const got = await rec.latest(STATS, { sinceTs: 500, timeoutMs: 90000, sleep, now: () => clock })
    assert.equal(got.ok, false)
    assert.match(got.reason, /no POST \/graphql · ListDetails response within 90s/)
    assert.match(got.reason, /before/, 'says a stale one was there')
  })

  test('latest() waits for a fresh body still being read', async () => {
    let clock = 100
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => clock, rolling: true })
    rec.attach(page)
    const slow = statsCall('{"v":2}')
    let release
    slow.response.text = () => new Promise((resolve) => { release = () => resolve('{"v":2}') })
    page.request(slow.request)
    page.response(slow.response)
    setTimeout(() => release(), 20)
    const got = await rec.latest(STATS, { sinceTs: 0, timeoutMs: 5000, now: () => clock })
    assert.equal(got.ok, true)
    assert.equal(got.entry.body, '{"v":2}')
  })

  test('rolling mode drops the oldest entries instead of the newest bodies', async () => {
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), rolling: true, maxEntries: 2 })
    rec.attach(page)
    for (const n of [1, 2, 3]) page.response(call({ url: `${APP}/a${n}`, body: `{"n":${n}}` }).response)
    await tick()
    assert.deepEqual(rec.list().map((e) => e.id), ['c3', 'c2'])
    assert.match(rec.body('c1').reason, /no longer kept/)

    const page2 = eventPage()
    const rec2 = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), rolling: true, maxTotal: 25 })
    rec2.attach(page2)
    for (const n of [1, 2, 3]) {
      page2.response(call({ url: `${APP}/b${n}`, body: String(n).repeat(10) }).response)
      await tick()
    }
    assert.deepEqual(rec2.list().map((e) => e.id), ['c3', 'c2'])
    assert.deepEqual(rec2.body('c3'), { ok: true, text: '3'.repeat(10), truncated: false })
  })

  test('the session log never keeps a token response', async () => {
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), rolling: true })
    rec.attach(page)
    page.response(call({ url: `${APP}/oauth2/token`, body: '{"x":1}' }).response)
    await tick()
    const [entry] = rec.list()
    assert.equal(entry.bodySkipped, rr.SKIPPED_AUTH)
    assert.equal(rec.body(entry.id).ok, false)
  })

  test('a login call keeps none of its request params either (a GraphQL login\'s variables carry the password)', async () => {
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), rolling: true })
    rec.attach(page)
    page.response(call({ url: `${APP}/graphql`, method: 'POST', body: '{"data":{"login":{"idToken":"x"}}}',
      postData: JSON.stringify({ operationName: 'Login', variables: { username: 'jane', password: 'hunter2' } }) }).response)
    page.response(call({ url: `${APP}/oauth2/authorize?code=abc123`, body: '{}' }).response)
    await tick()
    for (const entry of rec.list()) assert.deepEqual(entry.params, [], entry.path)
  })

  test('run mode is unchanged: drain() returns every entry in order, in the shape it always had', async () => {
    const page = eventPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => 1000 })
    rec.attach(page)
    const a = call({ url: `${APP}/one`, body: '{"a":1}' })
    page.request(a.request)
    page.response(a.response)
    page.response(call({ url: `${APP}/two`, body: '{"b":2}' }).response)
    const entries = await rec.drain()
    assert.deepEqual(entries.map((e) => e.url), [`${APP}/one`, `${APP}/two`])
    // The keys it always had, first and in order; Plan 13's HAR fields come after them.
    assert.deepEqual(Object.keys(entries[0]).filter((k) => ['method', 'url', 'status', 'ts', 'contentType', 'size', 'body'].includes(k)),
      ['method', 'url', 'status', 'ts', 'contentType', 'size', 'body'])
    assert.deepEqual(Object.keys(entries[0]).slice(0, 5), ['method', 'url', 'status', 'ts', 'contentType'])
  })
})

// What reaches the agent is GET /api/run's `evidence: redact(artifact.evidence)`. Its `body` rule has to
// reach inside each stored body, or the raw artifact would be handed over as is.
describe('a stored body on its way to the agent', () => {
  test('redact() drops credentials and masks customer fields inside each body, and keeps ids and flags', () => {
    const { redact } = require('./redact')
    const evidence = { responses: [{ url: `${APP}/profile`, status: 200,
      body: JSON.stringify({ data: { owner: '123456789', email: 'jane@example.com', password: 'hunter2', active: true, progress: 80 } }) }] }
    const out = redact(evidence)
    const body = JSON.parse(out.responses[0].body)
    assert.equal(body.data.owner, '123456789', 'ids survive, so they can be matched to requests')
    assert.equal(body.data.active, true)
    assert.equal(body.data.progress, 80)
    assert.notEqual(body.data.email, 'jane@example.com', 'customer fields are masked')
    assert.ok(!JSON.stringify(out).includes('hunter2'), 'credentials never pass')
    assert.equal(JSON.parse(evidence.responses[0].body).data.email, 'jane@example.com', 'the stored copy stays raw')
  })

  test('the CLI prints shapes by default, redacted bodies with --full, and narrows with --match', () => {
    const { printResponses } = require('../cli/sidekick')
    const entries = [
      { method: 'POST', status: 200, url: `${APP}/profile`, ms: 40, body: '{"data":{"userId":"123456789","active":true}}' },
      { method: 'GET', status: 200, url: `${APP}/api/session/expiry`, bodySkipped: rr.SKIPPED_AUTH },
      { method: 'POST', status: 200, url: `${APP}/boards`, body: '{"boards":[]}', truncated: true, size: 999999 }
    ]
    const lines = []
    printResponses((l) => lines.push(l), entries)
    const text = lines.join('\n')
    assert.match(text, /responses: 3 of 3, 2 with a body/)
    assert.match(text, /POST 200 \/profile 40ms · \{"data":\{"userId":"<str:9>","active":true\}\}/)
    assert.ok(!text.includes('123456789'), 'the default view never prints a value')
    assert.match(text, /expiry — login\/token response, never stored/)
    assert.match(text, /\/boards — truncated, 999999 bytes in full/)

    const full = []
    printResponses((l) => full.push(l), entries, { full: true, match: '/profile' })
    assert.match(full.join('\n'), /responses: 1 matching "\/profile" of 3/)
    assert.match(full.join('\n'), /"userId": "123456789"/)
    assert.doesNotMatch(full.join('\n'), /boards/)

    const none = []
    printResponses((l) => none.push(l), undefined)
    assert.match(none[0], /no responses recorded/)
  })
})

describe('shapeOfBody', () => {
  test('values become shapes; booleans and numbers survive; three levels, for GraphQL `data`', () => {
    const shape = rr.shapeOfBody(JSON.stringify({
      data: { getProfile: { owner: '123456789', active: true, progress: 80, deep: { deeper: { x: 1 } } } },
      items: [{ id: 'a' }, { id: 'b' }],
      none: null,
      empty: []
    }))
    assert.deepEqual(shape, {
      data: { getProfile: { owner: '<str:9>', active: true, progress: 80, deep: '<obj:1 keys>' } },
      items: { '<arr:2>': { id: '<str:1>' } },
      none: null,
      empty: '<arr:0>'
    })
  })

  test('a non-JSON body says so instead of pretending to be {}', () => {
    assert.equal(rr.shapeOfBody('<html>oops</html>'), '<non-json:17>')
    assert.equal(rr.shapeOfBody(undefined), undefined)
  })

  test('never echoes a string value', () => {
    const secret = 'Customer Name 42 Main St'
    assert.ok(!JSON.stringify(rr.shapeOfBody(JSON.stringify({ a: { b: secret }, c: [secret] }))).includes('Customer'))
  })
})

// Plan 13 Task 4: what a HAR needs on every recorded call. A page that emits any event, and a request and
// response with Playwright's HAR accessors, one request object shared by both, as Playwright's are.
function harPage() {
  const handlers = {}
  return {
    on: (event, fn) => { (handlers[event] = handlers[event] || []).push(fn) },
    emit: (event, value) => (handlers[event] || []).forEach((fn) => fn(value))
  }
}

function harCall({
  url = `${APP}/api/board`, method = 'POST', body = '{"ok":true}', status = 200, statusText = 'OK', httpVersion = 'HTTP/2.0',
  postData = null, requestHeaders = { accept: 'application/json', 'content-type': 'application/json' },
  responseHeaders = { 'content-type': 'application/json' }, type = 'fetch',
  timing = { startTime: 500, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: 1, responseStart: 30, responseEnd: 41 },
  sizes = { requestBodySize: 10, requestHeadersSize: 200, responseBodySize: 11, responseHeadersSize: 90 }, failure = null
} = {}) {
  const request = {
    resourceType: () => type, method: () => method, url: () => url, postData: () => postData,
    headers: () => requestHeaders, allHeaders: async () => requestHeaders, timing: () => timing, sizes: async () => sizes,
    response: async () => response, failure: () => (failure ? { errorText: failure } : null)
  }
  const response = {
    url: () => url, status: () => status, statusText: () => statusText,
    ...(httpVersion ? { httpVersion: async () => httpVersion } : {}),
    headers: () => responseHeaders, allHeaders: async () => responseHeaders, text: async () => body, request: () => request
  }
  return { request, response }
}

async function recordOne(opts, recorderOpts = {}) {
  const page = harPage()
  const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => 1000, ...recorderOpts })
  rec.attach(page)
  const c = harCall(opts)
  page.emit('request', c.request)
  page.emit('response', c.response)
  page.emit('requestfinished', c.request)
  const [entry] = await rec.drain()
  return { rec, entry }
}

describe('HAR fields on every recorded call (Plan 13 Task 4)', () => {
  test('record: an entry carries headers, status text, HTTP version, timing and sizes', async () => {
    const { entry } = await recordOne({ postData: '{"board":"TASK-1"}' })
    assert.equal(entry.resourceType, 'fetch')
    assert.equal(entry.statusText, 'OK')
    assert.equal(entry.httpVersion, 'HTTP/2.0')
    assert.deepEqual(entry.requestHeaders, { accept: 'application/json', 'content-type': 'application/json' })
    assert.deepEqual(entry.responseHeaders, { 'content-type': 'application/json' })
    assert.equal(entry.postData, '{"board":"TASK-1"}')
    assert.equal(entry.timing.responseStart, 30)
    assert.deepEqual(entry.sizes, { requestBodySize: 10, requestHeadersSize: 200, responseBodySize: 11, responseHeadersSize: 90 })
    assert.equal(entry.body, '{"ok":true}')
  })

  test('record: HTTP/1.1 when Playwright gives no version, and no sizes when requestfinished never came', async () => {
    const page = harPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => 1000 })
    rec.attach(page)
    const c = harCall({ httpVersion: null })
    page.emit('response', c.response)
    const [entry] = await rec.drain()
    assert.equal(entry.httpVersion, 'HTTP/1.1')
    assert.equal(entry.sizes, undefined)
  })

  test('record: auth headers and cookies are [dropped] in both header sets', async () => {
    const { entry } = await recordOne({
      requestHeaders: { authorization: 'Bearer abc', 'x-id-token': 'eyJx', cookie: 'sid=1', accept: '*/*' },
      responseHeaders: { 'set-cookie': 'sid=2', 'content-type': 'application/json' }
    })
    assert.deepEqual(entry.requestHeaders, { authorization: '[dropped]', 'x-id-token': '[dropped]', cookie: '[dropped]', accept: '*/*' })
    assert.deepEqual(entry.responseHeaders, { 'set-cookie': '[dropped]', 'content-type': 'application/json' })
    assert.ok(!JSON.stringify(entry).includes('Bearer abc'))
  })

  test('record: a drop-list query parameter is [dropped] in the url', async () => {
    const { entry, rec } = await recordOne({ url: `${APP}/api/x?token=abc&page=2` })
    assert.equal(entry.url, `${APP}/api/x?token=%5Bdropped%5D&page=2`)
    assert.equal(rec.list()[0].path, '/api/x', 'the picker is unchanged')
  })

  test('record: postData passes through redactPostData', async () => {
    const { entry } = await recordOne({ postData: '{"cardNumber":"4111111111111111","number":"4111 1111 1111 1111","board":"TASK-1"}' })
    assert.deepEqual(JSON.parse(entry.postData), { cardNumber: '[dropped]', number: '[dropped]', board: 'TASK-1' })
  })

  test('record: postData is clipped to the per-body cap', async () => {
    const { entry } = await recordOne({ postData: `{"a":"${'x'.repeat(100)}"}` }, { maxBody: 20 })
    assert.equal(Buffer.byteLength(entry.postData), 20)
    assert.equal(entry.postDataTruncated, true)
  })

  test('record: a login URL keeps neither postData nor body', async () => {
    const { entry } = await recordOne({ url: `${APP}/api/auth/authenticate`, postData: '{"password":"hunter2"}' })
    assert.equal(entry.postData, undefined)
    assert.equal(entry.body, undefined)
    assert.equal(entry.bodySkipped, rr.SKIPPED_AUTH)
    assert.ok(!JSON.stringify(entry).includes('hunter2'))
  })

  test('list(): unchanged, with no header fields', async () => {
    const { rec } = await recordOne({ postData: '{"board":"TASK-1"}' }, { rolling: true })
    assert.deepEqual(rec.list(), [{
      id: 'c1', method: 'POST', path: '/api/board', operation: null, params: [],
      status: 200, ts: 1000, requestTs: 500, size: 11
    }])
  })

  test('latest() and body(): unchanged', async () => {
    const { rec } = await recordOne({}, { rolling: true })
    assert.deepEqual(rec.body('c1'), { ok: true, text: '{"ok":true}', truncated: false })
    const got = await rec.latest({ method: 'POST', path: '/api/board', operation: null, params: [] }, { timeoutMs: 0 })
    assert.equal(got.ok, true)
    assert.equal(got.entry.id, 'c1')
    assert.equal(got.entry.body, '{"ok":true}')
    assert.equal(got.entry.requestTs, 500)
  })
})

// Plan 13 Task 5: the second, bodiless list — documents, assets and failed requests.
describe('the network list (Plan 13 Task 5)', () => {
  const ASSET = 'http://assets.test'
  const NO_TIMING = { startTime: 0, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: -1, responseStart: -1, responseEnd: -1 }
  const netRecorder = (opts = {}) => {
    const page = harPage()
    const rec = rr.createResponseRecorder({
      isAppOrigin: (u) => u.startsWith(APP), isAssetOrigin: (u) => u.startsWith(ASSET), now: () => 1000, ...opts
    })
    rec.attach(page)
    return { page, rec }
  }
  // A request that finished without a `response` the recorder keeps (an asset, a document).
  const finish = (page, opts) => {
    const c = harCall(opts)
    page.emit('request', c.request)
    if (opts.failure) page.emit('requestfailed', c.request)
    else page.emit('requestfinished', c.request)
    return c
  }

  test('network: a stylesheet on an asset origin is a network entry, never a call', async () => {
    const { page, rec } = netRecorder()
    const c = harCall({ url: `${ASSET}/static/css/main.css`, method: 'GET', type: 'stylesheet', responseHeaders: { 'content-type': 'text/css' } })
    page.emit('request', c.request)
    page.emit('response', c.response)
    page.emit('requestfinished', c.request)
    assert.deepEqual(await rec.drain(), [])
    const [entry] = rec.network()
    assert.equal(entry.id, 'n1')
    assert.equal(entry.url, `${ASSET}/static/css/main.css`)
    assert.equal(entry.resourceType, 'stylesheet')
    assert.equal(entry.status, 200)
    assert.equal(entry.contentType, 'text/css')
    assert.deepEqual(entry.sizes.responseBodySize, 11)
    assert.equal(entry.requestTs, 500)
    for (const key of ['body', 'postData', 'size']) assert.equal(entry[key], undefined, key)
  })

  test('network: a document on the app origin is a network entry', async () => {
    const { page, rec } = netRecorder()
    const c = harCall({ url: `${APP}/en/app/overview`, method: 'GET', type: 'document', responseHeaders: { 'content-type': 'text/html' } })
    page.emit('request', c.request)
    page.emit('response', c.response)
    page.emit('requestfinished', c.request)
    await rec.drain()
    assert.deepEqual(rec.network().map((e) => [e.resourceType, e.status]), [['document', 200]])
    assert.equal(rec.list().length, 0)
  })

  test('network: a failed fetch is status 0 with its failure text (Review Focus 3)', async () => {
    const { page, rec } = netRecorder()
    finish(page, { url: `${APP}/api/down`, failure: 'net::ERR_CONNECTION_REFUSED', timing: NO_TIMING, postData: '{"a":1}' })
    assert.deepEqual(await rec.drain(), [])
    const [entry] = rec.network()
    assert.equal(entry.status, 0)
    assert.equal(entry.failure, 'net::ERR_CONNECTION_REFUSED')
    assert.equal(entry.resourceType, 'fetch')
    assert.equal(entry.body, undefined)
    assert.equal(entry.postData, undefined)
  })

  test('network: a third-party origin is ignored', async () => {
    const { page, rec } = netRecorder()
    finish(page, { url: 'https://www.google.com/collect', type: 'image' })
    finish(page, { url: 'https://cdn.other.test/x.js', type: 'script', failure: 'net::ERR_ABORTED' })
    await rec.drain()
    assert.deepEqual(rec.network(), [])
  })

  test('network: a run recorder keeps the first 1000 and counts the rest', async () => {
    const { page, rec } = netRecorder()
    for (let i = 1; i <= 1005; i++) finish(page, { url: `${ASSET}/img/${i}.png`, method: 'GET', type: 'image' })
    await rec.drain()
    const kept = rec.network()
    assert.equal(kept.length, 1000)
    assert.equal(kept[0].url, `${ASSET}/img/1.png`)
    assert.equal(kept[999].url, `${ASSET}/img/1000.png`)
    assert.equal(rec.networkDropped(), 5)
  })

  test('network: a rolling recorder keeps the newest 3000', async () => {
    const { page, rec } = netRecorder({ rolling: true, maxNetwork: 3000 })
    for (let i = 1; i <= 3005; i++) finish(page, { url: `${ASSET}/img/${i}.png`, method: 'GET', type: 'image' })
    await rec.drain()
    const kept = rec.network()
    assert.equal(kept.length, 3000)
    assert.equal(kept[0].url, `${ASSET}/img/6.png`)
    assert.equal(kept[2999].url, `${ASSET}/img/3005.png`)
    assert.equal(rec.networkDropped(), 0, 'a rolling log drops its oldest; it does not count them')
  })

  test('harEntries: merged, sorted by request start, filtered by sinceTs', async () => {
    const { page, rec } = netRecorder({ rolling: true })
    const at = (startTime) => ({ startTime, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: 1, responseStart: 5, responseEnd: 9 })
    const call1 = harCall({ url: `${APP}/api/a`, timing: at(300) })
    page.emit('response', call1.response)
    page.emit('requestfinished', call1.request)
    finish(page, { url: `${ASSET}/a.css`, type: 'stylesheet', timing: at(200) })
    finish(page, { url: `${APP}/api/b`, failure: 'net::ERR_ABORTED', timing: at(400) })
    await rec.drain()
    const all = rec.harEntries()
    assert.deepEqual(all.map((e) => [e.id, e.requestTs]), [['n1', 200], ['c1', 300], ['n2', 400]])
    assert.equal(all[1].body, '{"ok":true}', 'calls keep their bodies')
    assert.equal(all[1].operation, null)
    assert.deepEqual(rec.harEntries({ sinceTs: 300 }).map((e) => e.id), ['c1', 'n2'])
  })

  test('timing: Chromium\'s breakdown wins; the route\'s interval is used, and marked, only without it', async () => {
    const routed = new Map()
    const { page, rec } = netRecorder({ routeTimingOf: (request) => routed.get(request) || null })
    const chromium = harCall({ url: `${APP}/api/real` })
    const viaRoute = harCall({
      url: `${APP}/api/routed`,
      timing: { startTime: 5000, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: -1, responseStart: 8, responseEnd: 10 }
    })
    const neither = harCall({ url: `${APP}/api/none`, timing: { ...NO_TIMING, startTime: 6000 } })
    routed.set(chromium.request, { start: 1, end: 2 })
    routed.set(viaRoute.request, { start: 5001, end: 5031 })
    for (const c of [chromium, viaRoute, neither]) {
      page.emit('response', c.response)
      page.emit('requestfinished', c.request)
    }
    const [a, b, c] = await rec.drain()
    assert.equal(a.timingSource, 'chromium')
    assert.equal(a.timing.responseStart, 30)
    assert.equal(b.timingSource, 'route')
    assert.deepEqual(b.timing, {
      startTime: 5001, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1,
      requestStart: 0, responseStart: 30, responseEnd: 30
    })
    assert.equal(c.timingSource, undefined)
  })
})

// Final review fixes (Plan 13).
describe('final review fixes (Plan 13)', () => {
  test('record: a token in the page URL never reaches the HAR through referer or location (#1)', async () => {
    const { entry } = await recordOne({
      requestHeaders: { referer: `${APP}/reset-password?token=RESETTOKEN` },
      responseHeaders: { location: `${APP}/done?token=LOC`, 'content-type': 'application/json' }
    })
    assert.ok(!JSON.stringify(entry).includes('RESETTOKEN'))
    assert.ok(!JSON.stringify(entry).includes('LOC'))
  })

  test('record: a header read that never resolves cannot hold up body(), latest() or drain() (#3)', async () => {
    const page = harPage()
    const rec = rr.createResponseRecorder({ isAppOrigin: (u) => u.startsWith(APP), now: () => 1000, rolling: true, headerTimeoutMs: 20 })
    rec.attach(page)
    const c = harCall({ url: `${APP}/api/boards` })
    c.request.allHeaders = () => new Promise(() => {})
    c.response.allHeaders = () => new Promise(() => {})
    page.emit('response', c.response)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(rec.body('c1'), { ok: true, text: '{"ok":true}', truncated: false }, 'the body is read without waiting on headers')
    const got = await rec.latest({ method: 'POST', path: '/api/boards', operation: null, params: [] }, { timeoutMs: 0 })
    assert.equal(got.ok, true)
    const started = Date.now()
    const [entry] = await rec.drain({ timeoutMs: 5000 })
    assert.ok(Date.now() - started < 1000, 'drain does not wait out its own timeout')
    assert.deepEqual(entry.requestHeaders, {}, 'a header read that never came is empty, not missing')
    assert.deepEqual(entry.responseHeaders, {})
  })

  test('record: a call whose response carries a token keeps no request body either (#5)', async () => {
    const { entry } = await recordOne({ url: `${APP}/api/verify`, postData: '{"passcode":"9911"}', body: '{"accessToken":"abc"}' })
    assert.equal(entry.bodySkipped, rr.SKIPPED_AUTH)
    assert.equal(entry.postData, undefined)
    assert.ok(!JSON.stringify(entry).includes('9911'))
  })
})
