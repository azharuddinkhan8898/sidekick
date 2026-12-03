// plugins/sidekick/bridge/control-client.test.js
// Pure transport: a fake fetch and a fake capture, no browser and no bridge. What is under test is
// the loop's behaviour — that it runs each command, reports every outcome, and cannot be killed by
// one bad command.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const { attach, fitResult } = require('./control-client')
const { createStore } = require('./shot-store')
// These tests predate session origins; they describe the app session they were written against.
require('./session-origins').configure({ origins: ['http://local.todoapp.test:3000'], assetOrigins: ['http://localhost:3001'] })

// Serves a scripted list of poll responses, then parks forever so the loop does not spin.
function fakeFetch(responses) {
  const calls = []
  let i = 0
  const impl = async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null })
    if (url.includes('/api/control/result')) return { ok: true, status: 204, json: async () => ({}) }
    const next = responses[i++]
    if (!next) return new Promise(() => {}) // park
    return { ok: true, status: 200, json: async () => next }
  }
  impl.calls = calls
  return impl
}

const settle = () => new Promise((r) => setTimeout(r, 30))

// The loop is async and has no completion signal, so tests wait on the effect they care about rather
// than on a timer.
async function waitFor(predicate, { timeoutMs = 2000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error('waitFor timed out')
}

test('a capture command stores bytes and writes nothing', async () => {
  const written = []
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'capture', pickId: 'p1' }] }])
  const store = createStore()

  const client = attach({
    page: {},
    fetchImpl,
    storeImpl: store,
    writeFileImpl: (p, b) => written.push([p, b]),
    captureImpl: async () => ({ ok: true, buffer: Buffer.from([1, 2, 3]), hidPanel: false })
  })
  await settle()
  client.stop()

  assert.equal(written.length, 0, 'a capture must never touch the disk')
  assert.deepEqual([...store.peek('p1')], [1, 2, 3])

  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.pickId, 'p1')
  assert.equal(result.body.ok, true)
})

test('a persist command writes the held bytes and consumes them', async () => {
  const written = []
  const fetchImpl = fakeFetch([{ commands: [
    { id: 'c1', type: 'persist', pickId: 'p1', messageId: 'm1', el: 1, out: '/tmp/a.png' }
  ] }])
  const store = createStore()
  store.hold('p1', Buffer.from([9, 9]))

  const client = attach({
    page: {}, fetchImpl, storeImpl: store,
    writeFileImpl: (p, b) => written.push([p, [...b]]),
    captureImpl: async () => { throw new Error('persist must not re-capture') }
  })
  await settle()
  client.stop()

  assert.deepEqual(written, [['/tmp/a.png', [9, 9]]])
  assert.equal(store.peek('p1'), null, 'persisted bytes should not linger in memory too')

  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.ok, true)
  assert.equal(result.body.messageId, 'm1')
})

test('persisting bytes that were never held, or have expired, fails honestly', async () => {
  const fetchImpl = fakeFetch([{ commands: [
    { id: 'c1', type: 'persist', pickId: 'ghost', messageId: 'm1', el: 1, out: '/tmp/b.png' }
  ] }])

  const client = attach({
    page: {}, fetchImpl,
    storeImpl: createStore(),
    writeFileImpl: () => { throw new Error('should not have written') },
    captureImpl: async () => ({ ok: true, buffer: Buffer.alloc(1) })
  })
  await settle()
  client.stop()

  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.ok, false)
  assert.match(result.body.reason, /no capture is being held/)
})

test('a failed capture stores nothing and says why', async () => {
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'capture', pickId: 'p1' }] }])
  const store = createStore()

  const client = attach({
    page: {}, fetchImpl, storeImpl: store,
    writeFileImpl: () => {},
    captureImpl: async () => ({ ok: false, reason: 'element re-rendered after selection' })
  })
  await settle()
  client.stop()

  assert.equal(store.peek('p1'), null)
  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.match(result.body.reason, /re-rendered/)
})

test('a throwing capture does not kill the attach loop', async () => {
  const fetchImpl = fakeFetch([
    { commands: [{ id: 'c1', type: 'capture', pickId: 'p1' }] },
    { commands: [{ id: 'c2', type: 'capture', pickId: 'p2' }] }
  ])
  let seen = 0

  const client = attach({
    page: {},
    fetchImpl,
    captureImpl: async () => { seen += 1; throw new Error('playwright exploded') }
  })
  await settle()
  client.stop()

  assert.equal(seen, 2, 'loop stopped after the first throw')
  const results = fetchImpl.calls.filter((c) => c.url.includes('/result'))
  assert.equal(results.length, 2)
  assert.match(results[0].body.reason, /playwright exploded/)
})

test('unknown command types are reported, not run', async () => {
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'navigate', messageId: 'm1', el: 1 }] }])
  let ran = false

  const client = attach({
    page: {}, fetchImpl, storeImpl: createStore(), writeFileImpl: () => {},
    captureImpl: async () => { ran = true; return { ok: true, buffer: Buffer.alloc(1) } }
  })
  await settle()
  client.stop()

  assert.equal(ran, false)
  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.match(result.body.reason, /unknown command/)
})

test('stop ends the attach loop', async () => {
  const fetchImpl = fakeFetch([{ commands: [] }, { commands: [] }, { commands: [] }])
  const client = attach({ page: {}, fetchImpl, captureImpl: async () => ({ ok: true }) })
  await settle()
  client.stop()
  const before = fetchImpl.calls.length
  await settle()
  assert.equal(fetchImpl.calls.length, before, 'kept polling after stop')
})

test('a capture queued while the launcher was offline is refused, and says so', async () => {
  // The exact scenario seen live: the bridge queued a capture, the launcher was disconnected, and by
  // the time it reconnected the page had moved on. Running it anyway reported "element re-rendered
  // after selection" — true of the DOM, but a lie about the cause, and it sent the user off to
  // re-pick an element that had been fine all along.
  const fetchImpl = fakeFetch([{ commands: [
    { id: 'c1', type: 'capture', pickId: 'p1', at: Date.now() - 30000 }
  ] }])
  let ran = false

  const client = attach({
    page: {}, fetchImpl, storeImpl: createStore(), writeFileImpl: () => {},
    captureImpl: async () => { ran = true; return { ok: true, buffer: Buffer.alloc(1) } }
  })
  await settle()
  client.stop()

  assert.equal(ran, false, 'a stale capture must not run — the page it was queued for is gone')
  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.ok, false)
  assert.match(result.body.reason, /queued .* offline|stale/i)
})

test('a fresh capture command is not mistaken for a stale one', async () => {
  const fetchImpl = fakeFetch([{ commands: [
    { id: 'c1', type: 'capture', pickId: 'p1', at: Date.now() }
  ] }])
  const store = createStore()

  const client = attach({
    page: {}, fetchImpl, storeImpl: store, writeFileImpl: () => {},
    captureImpl: async () => ({ ok: true, buffer: Buffer.from([7]) })
  })
  await settle()
  client.stop()

  assert.deepEqual([...store.peek('p1')], [7])
})

test('a persist is never called stale — the bytes are already taken', async () => {
  // Only captures are time-sensitive. Writing held bytes late is perfectly correct: they were
  // captured at the right moment, and the file is just their destination.
  const written = []
  const fetchImpl = fakeFetch([{ commands: [
    { id: 'c1', type: 'persist', pickId: 'p1', messageId: 'm1', el: 1, out: '/tmp/x.png', at: Date.now() - 60000 }
  ] }])
  const store = createStore()
  store.hold('p1', Buffer.from([3]))

  const client = attach({
    page: {}, fetchImpl, storeImpl: store,
    writeFileImpl: (p, b) => written.push([p, [...b]]),
    captureImpl: async () => { throw new Error('must not capture') }
  })
  await settle()
  client.stop()

  assert.deepEqual(written, [['/tmp/x.png', [3]]])
})

// ---------------------------------------------------------------------------
// Drive actions — the agent acting in the browser
// ---------------------------------------------------------------------------

function fakePage(overrides = {}) {
  return {
    url: () => 'http://local.todoapp.test:3000/en/app/overview',
    evaluate: async (expr) => ({ echoed: expr }),
    click: async () => undefined,
    goto: async () => undefined,
    ...overrides
  }
}

test('eval returns the value to the agent', async () => {
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd1', action: 'eval', expression: '6*7' }] }])
  const client = attach({ page: fakePage({ evaluate: async () => 42 }), fetchImpl })
  await settle()
  client.stop()

  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.driveId, 'd1')
  assert.equal(result.body.ok, true)
  assert.equal(result.body.value, 42)
})

test('the expression is wrapped so a bare expression, not just a statement, returns a value', async () => {
  const seen = []
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd1', action: 'eval', expression: 'window.location.pathname' }] }])
  const client = attach({ page: fakePage({ evaluate: async (e) => { seen.push(e); return '/x' } }), fetchImpl })
  await settle()
  client.stop()
  assert.match(seen[0], /window\.location\.pathname/)
})

test('a page error becomes a reason, never a thrown loop', async () => {
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd2', action: 'eval', expression: 'x' }] }])
  const client = attach({
    page: fakePage({ evaluate: async () => { throw new Error('x is not defined') } }),
    fetchImpl
  })
  await settle()
  client.stop()

  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.ok, false)
  assert.match(result.body.reason, /x is not defined/)
})

test('navigate refuses an origin that is not the app', async () => {
  const visited = []
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd3', action: 'navigate', url: 'https://example.com/' }] }])
  const client = attach({ page: fakePage({ goto: async (u) => visited.push(u) }), fetchImpl })
  await settle()
  client.stop()

  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.ok, false)
  assert.match(result.body.reason, /only local\.todoapp\.test:3000/)
  assert.deepEqual(visited, [], 'the session must not be walked off its own origin')
})

test('navigate within the app origin goes through', async () => {
  const visited = []
  const url = 'http://local.todoapp.test:3000/en/app/billing'
  // state:false: this test is about the navigation itself; post-action state is act.test.js's job.
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd4', action: 'navigate', url, state: false }] }])
  const client = attach({ page: fakePage({ goto: async (u, o) => visited.push([u, o]) }), fetchImpl })
  await settle()
  client.stop()

  assert.deepEqual(visited[0][0], url)
  assert.equal(visited[0][1].waitUntil, 'domcontentloaded')
  assert.equal(fetchImpl.calls.find((c) => c.url.includes('/result')).body.ok, true)
})

// Clicks now go through act.js: a locator, the 1.5s act budget, and the left-edge aim (the panel is
// docked over the right of the page — see replay-exec.js's clickAim). state:false keeps these tests on
// the click itself; post-action state has its own tests in act.test.js.
function clickPage({ count = 1, box = { x: 0, y: 0, width: 100, height: 40 }, boxThrows = false, clicks }) {
  return fakePage({
    locator: (css) => ({
      count: async () => count,
      boundingBox: async () => {
        if (boxThrows) throw new Error('detached')
        return box
      },
      click: async (opts) => clicks.push([css, opts])
    })
  })
}
const clickCommand = (selector, extra = {}) => ({ commands: [{ id: 'c1', type: 'drive', driveId: 'd5', action: 'click', selector, state: false, ...extra }] })

test('click uses the 1.5s act budget, so a blocked click fails fast', async () => {
  const clicks = []
  const fetchImpl = fakeFetch([clickCommand('#pay')])
  const client = attach({ page: clickPage({ clicks }), fetchImpl })
  await waitFor(() => clicks.length === 1)
  client.stop()
  assert.equal(clicks[0][0], '#pay')
  assert.equal(clicks[0][1].timeout, 1500)
})

test('click accepts target as well as the legacy selector field', async () => {
  const clicks = []
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd5', action: 'click', target: '#new', state: false }] }])
  const client = attach({ page: clickPage({ clicks }), fetchImpl })
  await waitFor(() => clicks.length === 1)
  client.stop()
  assert.equal(clicks[0][0], '#new')
})

test('click aims near the left edge, so a wide CTA is not blocked by the docked panel', async () => {
  const clicks = []
  const fetchImpl = fakeFetch([clickCommand('#wide')])
  const client = attach({ page: clickPage({ clicks, box: { x: 925, y: 400, width: 502, height: 56 } }), fetchImpl })
  await waitFor(() => clicks.length === 1)
  client.stop()
  assert.deepEqual(clicks[0][1].position, { x: 12, y: 28 })
})

test('a narrow element is aimed at its own middle, never outside itself', async () => {
  const clicks = []
  const fetchImpl = fakeFetch([clickCommand('#tiny')])
  const client = attach({ page: clickPage({ clicks, box: { x: 10, y: 10, width: 16, height: 16 } }), fetchImpl })
  await waitFor(() => clicks.length === 1)
  client.stop()
  assert.deepEqual(clicks[0][1].position, { x: 8, y: 8 })
})

test('an unmeasurable element is still clicked, at Playwright\'s own centre', async () => {
  const clicks = []
  const fetchImpl = fakeFetch([clickCommand('#gone')])
  const client = attach({ page: clickPage({ clicks, boxThrows: true }), fetchImpl })
  await waitFor(() => clicks.length === 1)
  client.stop()
  assert.equal(clicks[0][1].position, undefined)
})

test('a selector nothing matches fails with the target named, within the resolve budget', async () => {
  const fetchImpl = fakeFetch([clickCommand('#nope')])
  const client = attach({ page: clickPage({ clicks: [], count: 0 }), fetchImpl, actOptions: { resolveBudgetMs: 30 } })
  await waitFor(() => fetchImpl.calls.some((c) => c.url.includes('/result')))
  client.stop()
  const result = fetchImpl.calls.find((c) => c.url.includes('/result')).body
  assert.equal(result.ok, false)
  assert.match(result.reason, /not found within 0\.03s: #nope/)
})

test('snapshot returns entries without their fallback candidates', async () => {
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd10', action: 'snapshot' }] }])
  const page = fakePage({
    evaluate: async () => ({
      url: 'http://local.todoapp.test:3000/x', title: 'X', total: 1,
      entries: [{ ref: 'e1', role: 'button', name: 'Pay', flags: [], candidates: [{ kind: 'id', css: '#p' }] }]
    })
  })
  const client = attach({ page, fetchImpl })
  await waitFor(() => fetchImpl.calls.some((c) => c.url.includes('/result')))
  client.stop()
  const result = fetchImpl.calls.find((c) => c.url.includes('/result')).body
  assert.equal(result.ok, true)
  assert.equal(result.value.snapshot.entries[0].name, 'Pay')
  assert.equal(result.value.snapshot.entries[0].candidates, undefined)
})

test('a failed batch reports which step stopped it', async () => {
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd11', action: 'batch', state: false, steps: [{ verb: 'click', target: '#nope' }] }] }])
  const client = attach({ page: clickPage({ clicks: [], count: 0 }), fetchImpl, actOptions: { resolveBudgetMs: 30 } })
  await waitFor(() => fetchImpl.calls.some((c) => c.url.includes('/result')))
  client.stop()
  const result = fetchImpl.calls.find((c) => c.url.includes('/result')).body
  assert.equal(result.ok, false)
  assert.match(result.reason, /^step 1 \(click\) failed: not found within/)
  assert.equal(result.value.steps[0].status, 'failed')
})

test('screenshot returns base64 JPEG', async () => {
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd12', action: 'screenshot' }] }])
  const page = fakePage({ evaluate: async () => true, screenshot: async () => Buffer.from('img') })
  const client = attach({ page, fetchImpl })
  await waitFor(() => fetchImpl.calls.some((c) => c.url.includes('/result')))
  client.stop()
  const result = fetchImpl.calls.find((c) => c.url.includes('/result')).body
  assert.equal(result.value.mimeType, 'image/jpeg')
  assert.equal(Buffer.from(result.value.base64, 'base64').toString(), 'img')
})

// ---------------------------------------------------------------------------
// Replay — running a recorded program back
// ---------------------------------------------------------------------------

test('a replay command runs the program and reports the artifact', async () => {
  const posted = []
  let served = false
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/api/control') && !options) {
      // One command, then park forever — an immediately-resolved poll in a tight loop starves
      // Node's timer phase, which is what waitFor's own setTimeout needs to ever fire.
      if (served) return new Promise(() => {})
      served = true
      return {
        json: async () => ({
          commands: [{
            type: 'replay',
            runId: 'run_1',
            shotDir: '/tmp/run_1',
            program: { startUrl: 'http://local.todoapp.test:3000/en', steps: [{ n: 1, verb: 'click' }] }
          }]
        })
      }
    }
    posted.push({ url: String(url), body: JSON.parse(options.body) })
    return { json: async () => ({}) }
  }

  let sawProgram = null
  const replayImpl = async ({ program, onProgress }) => {
    sawProgram = program
    onProgress({ n: 1, total: 1 })
    return { outcome: 'passed', steps: [{ n: 1, verb: 'click', status: 'ok', ms: 12 }], evidence: {} }
  }

  const client = attach({ page: {}, fetchImpl, replayImpl, log: () => {} })
  await waitFor(() => posted.some((p) => p.url.includes('/api/control/result')))
  client.stop()

  assert.equal(sawProgram.steps.length, 1)
  const progress = posted.find((p) => p.url.includes('/api/run/progress'))
  assert.deepEqual(progress.body, { runId: 'run_1', n: 1, total: 1 })
  const result = posted.find((p) => p.url.includes('/api/control/result'))
  assert.equal(result.body.runId, 'run_1')
  assert.equal(result.body.ok, true)
  assert.equal(result.body.value.outcome, 'passed')
})

test('a replay that throws is reported as a failed run, not a dead loop', async () => {
  // A throw from deep inside Playwright must cost one command. The launcher answers every command for
  // the rest of the session or the agent waits forever on the next one.
  const posted = []
  let served = false
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/api/control') && !options) {
      // One command, then park forever — see the comment in the previous test.
      if (served) return new Promise(() => {})
      served = true
      return { json: async () => ({ commands: [{ type: 'replay', runId: 'run_2', program: { steps: [] } }] }) }
    }
    posted.push({ url: String(url), body: JSON.parse(options.body) })
    return { json: async () => ({}) }
  }
  const client = attach({
    page: {}, fetchImpl, log: () => {},
    replayImpl: async () => { throw new Error('browser closed') }
  })
  await waitFor(() => posted.some((p) => p.url.includes('/api/control/result')))
  client.stop()

  const result = posted.find((p) => p.url.includes('/api/control/result'))
  assert.equal(result.body.ok, false)
  assert.match(result.body.reason, /browser closed/)
})

test('the control poll declares the account, so a recording knows who made it', async () => {
  let polled = ''
  let served = false
  const fetchImpl = async (url, options) => {
    if (!options) {
      polled = String(url)
      // One poll tells us what we need; park forever after, for the same reason as the tests above.
      if (served) return new Promise(() => {})
      served = true
      return { json: async () => ({ commands: [] }) }
    }
    return { json: async () => ({}) }
  }
  const client = attach({ page: {}, fetchImpl, account: 'demo.user@example.com', log: () => {} })
  await waitFor(() => polled.includes('account='))
  client.stop()
  assert.match(polled, /account=demo.user%40example\.com/)
})

test('eval is refused on a page outside the session origins (a deployed env login page), and never runs', async () => {
  const seen = []
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'drive', driveId: 'd1', action: 'eval', expression: 'document.title' }] }])
  const client = attach({ page: fakePage({ url: () => 'https://login.example/authorize', evaluate: async (e) => { seen.push(e); return 'x' } }), fetchImpl })
  await waitFor(() => fetchImpl.calls.some((c) => c.url.includes('/result')))
  client.stop()
  const result = fetchImpl.calls.find((c) => c.url.includes('/result'))
  assert.equal(result.body.ok, false)
  assert.match(result.body.reason, /^refused: eval is off on https:\/\/login\.example/)
  assert.deepEqual(seen, [], 'the expression never reached the page')
})

// ---------------------------------------------------------------------------
// The session's API calls — the panel's API picker (Plan 10)
// ---------------------------------------------------------------------------

function eventPage() {
  const handlers = { request: [], response: [] }
  return {
    ...fakePage(),
    on: (event, fn) => { if (handlers[event]) handlers[event].push(fn) },
    fire(url, body) {
      const request = { resourceType: () => 'fetch', method: () => 'GET', url: () => url, postData: () => null }
      handlers.request.forEach((fn) => fn(request))
      handlers.response.forEach((fn) => fn({
        url: () => url, status: () => 200, headers: () => ({ 'content-type': 'application/json' }),
        text: async () => body, request: () => request
      }))
    }
  }
}

test('the session log is listening before the loop starts: calls-list reports what the page fetched', async () => {
  const page = eventPage()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null })
    if (url.includes('/api/control/result')) return { ok: true, status: 204, json: async () => ({}) }
    if (calls.filter((c) => !c.url.includes('/result')).length > 1) return new Promise(() => {})
    await gate
    return { ok: true, status: 200, json: async () => ({ commands: [
      { type: 'drive', driveId: 'd1', action: 'calls-list' },
      { type: 'drive', driveId: 'd2', action: 'calls-body', id: 'c1' },
      { type: 'drive', driveId: 'd3', action: 'calls-body', id: 'c9' }
    ] }) }
  }
  const client = attach({ page, fetchImpl })
  page.fire('http://local.todoapp.test:3000/api/stats?list=L1', '{"isArchived":false}')
  page.fire('https://www.google.com/collect', '{}') // not the app: never listed
  await settle()
  release()
  await waitFor(() => calls.filter((c) => c.url.includes('/result')).length === 3)
  client.stop()
  const results = calls.filter((c) => c.url.includes('/result')).map((c) => c.body)
  const list = results.find((r) => r.driveId === 'd1')
  assert.equal(list.ok, true)
  assert.equal(list.value.calls.length, 1)
  assert.equal(list.value.calls[0].path, '/api/stats')
  assert.equal(list.value.calls[0].body, undefined)
  const body = results.find((r) => r.driveId === 'd2')
  assert.deepEqual([body.ok, body.value], [true, { text: '{"isArchived":false}', truncated: false }])
  const missing = results.find((r) => r.driveId === 'd3')
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /no such call/)
})

test('calls-latest reports the newest matching body, or the session log\'s reason (Plan 11)', async () => {
  const page = eventPage()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  const match = { method: 'GET', path: '/api/boards', operation: null, params: [] }
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null })
    if (url.includes('/api/control/result')) return { ok: true, status: 204, json: async () => ({}) }
    if (calls.filter((c) => !c.url.includes('/result')).length > 1) return new Promise(() => {})
    await gate
    return { ok: true, status: 200, json: async () => ({ commands: [
      { type: 'drive', driveId: 'd1', action: 'calls-latest', match },
      { type: 'drive', driveId: 'd2', action: 'calls-latest', match: { ...match, path: '/api/none' } }
    ] }) }
  }
  const client = attach({ page, fetchImpl })
  page.fire('http://local.todoapp.test:3000/api/boards', '{"boards":[1]}')
  await settle()
  page.fire('http://local.todoapp.test:3000/api/boards', '{"boards":[1,2]}')
  await settle()
  release()
  await waitFor(() => calls.filter((c) => c.url.includes('/result')).length === 2)
  client.stop()
  const results = calls.filter((c) => c.url.includes('/result')).map((c) => c.body)
  const latest = results.find((r) => r.driveId === 'd1')
  assert.equal(latest.ok, true)
  assert.equal(latest.value.text, '{"boards":[1,2]}')
  assert.equal(latest.value.truncated, false)
  const none = results.find((r) => r.driveId === 'd2')
  assert.equal(none.ok, false)
  assert.match(none.reason, /no GET \/api\/none response/)
})

test('a replay still runs beside the session log', async () => {
  const page = eventPage()
  let served = false
  const posted = []
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/api/control') && !options) {
      if (served) return new Promise(() => {})
      served = true
      return { json: async () => ({ commands: [{ type: 'replay', runId: 'r1', program: { steps: [] } }] }) }
    }
    posted.push({ url: String(url), body: JSON.parse(options.body) })
    return { json: async () => ({}) }
  }
  const client = attach({ page, fetchImpl, replayImpl: async () => ({ outcome: 'passed', steps: [], evidence: {} }) })
  await waitFor(() => posted.some((p) => p.url.includes('/api/control/result')))
  client.stop()
  assert.equal(posted.find((p) => p.url.includes('/result')).body.value.outcome, 'passed')
})

test('report: ids go in the query string', async () => {
  // A result over the bridge's ceiling is cut off unread, so the ids have to be readable without the body.
  const fetchImpl = fakeFetch([{ commands: [{ type: 'nope', runId: 'r1', driveId: 'd1' }] }])
  const client = attach({ page: {}, fetchImpl, log: () => {} })
  await waitFor(() => fetchImpl.calls.some((c) => c.url.includes('/api/control/result')))
  client.stop()
  const result = fetchImpl.calls.find((c) => c.url.includes('/api/control/result'))
  assert.ok(result.url.endsWith('/api/control/result?runId=r1&driveId=d1'), result.url)
})

test('fitResult: drops the newest bodies first until it fits', () => {
  const body = 'b'.repeat(1024)
  const value = { outcome: 'passed', evidence: { responses: [1, 2, 3].map((ts) => ({ url: `/u${ts}`, ts, body, size: 1024 })) } }
  const untouched = fitResult(value, 1e9)
  assert.equal(untouched, value, 'a result that fits is returned as is')
  const roomForOne = JSON.stringify(value).length - 2 * 1024 + 200
  const fitted = fitResult(value, roomForOne)
  const byTs = Object.fromEntries(fitted.evidence.responses.map((r) => [r.ts, r]))
  assert.equal(byTs[1].body, body)
  for (const ts of [2, 3]) {
    assert.equal(byTs[ts].body, undefined)
    assert.equal(byTs[ts].bodySkipped, 'result too large')
  }
  assert.equal(value.evidence.responses[2].body, body, 'the original is not changed')
  assert.ok(JSON.stringify(fitted).length <= roomForOne)
})

test('calls-list lists at most 200 of the 1000 kept', async () => {
  const page = eventPage()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null })
    if (url.includes('/api/control/result')) return { ok: true, status: 204, json: async () => ({}) }
    if (calls.filter((c) => !c.url.includes('/result')).length > 1) return new Promise(() => {})
    await gate
    return { ok: true, status: 200, json: async () => ({ commands: [
      { type: 'drive', driveId: 'd1', action: 'calls-list' },
      { type: 'drive', driveId: 'd2', action: 'calls-body', id: 'c6' }
    ] }) }
  }
  const client = attach({ page, fetchImpl })
  for (let i = 1; i <= 1005; i++) page.fire(`http://local.todoapp.test:3000/api/n/${i}`, '{}')
  await settle()
  release()
  await waitFor(() => calls.filter((c) => c.url.includes('/result')).length === 2)
  client.stop()
  const results = calls.filter((c) => c.url.includes('/result')).map((c) => c.body)
  const list = results.find((r) => r.driveId === 'd1')
  assert.equal(list.value.calls.length, 200)
  assert.equal(list.value.calls[0].path, '/api/n/1005', 'newest first')
  const kept = results.find((r) => r.driveId === 'd2')
  assert.equal(kept.ok, true, 'c6 is past the picker\'s 200 but still among the 1000 kept')
})

test('calls-har returns harEntries since the given time', async () => {
  const page = eventPage()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  let since = 0
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null })
    if (url.includes('/api/control/result')) return { ok: true, status: 204, json: async () => ({}) }
    if (calls.filter((c) => !c.url.includes('/result')).length > 1) return new Promise(() => {})
    await gate
    return { ok: true, status: 200, json: async () => ({ commands: [{ type: 'drive', driveId: 'd1', action: 'calls-har', since }] }) }
  }
  const client = attach({ page, fetchImpl })
  page.fire('http://local.todoapp.test:3000/api/old', '{"a":1}')
  await settle()
  since = Date.now()
  await new Promise((r) => setTimeout(r, 5))
  page.fire('http://local.todoapp.test:3000/api/new', '{"b":2}')
  await settle()
  release()
  await waitFor(() => calls.some((c) => c.url.includes('/result')))
  client.stop()
  const result = calls.find((c) => c.url.includes('/result')).body
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.entries.map((e) => [e.id, e.url, e.body]), [['c2', 'http://local.todoapp.test:3000/api/new', '{"b":2}']])
})

test('fitResult: a calls-har result loses its newest bodies first, too', () => {
  const body = 'b'.repeat(1024)
  const value = { entries: [1, 2].map((ts) => ({ id: `c${ts}`, ts, body })) }
  const fitted = fitResult(value, JSON.stringify(value).length - 512)
  assert.equal(fitted.entries[0].body, body)
  assert.equal(fitted.entries[1].body, undefined)
  assert.equal(fitted.entries[1].bodySkipped, 'result too large')
})

test('export-data returns entries, console and context since the given time (Plan 14)', async () => {
  const page = eventPage()
  const consoleHandlers = []
  const baseOn = page.on
  page.on = (event, fn) => { if (event === 'console') consoleHandlers.push(fn); else baseOn(event, fn) }
  const logLine = (text) => consoleHandlers.forEach((fn) => fn({ type: () => 'error', text: () => text, location: () => ({}), args: () => [] }))
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  let since = 0
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null })
    if (url.includes('/api/control/result')) return { ok: true, status: 204, json: async () => ({}) }
    if (calls.filter((c) => !c.url.includes('/result')).length > 1) return new Promise(() => {})
    await gate
    return { ok: true, status: 200, json: async () => ({ commands: [{ type: 'drive', driveId: 'd1', action: 'export-data', since }] }) }
  }
  const context = { takenAt: 5, page: { url: 'http://local.todoapp.test:3000/en', title: 'T', viewport: { width: 1, height: 1 } } }
  const client = attach({ page, fetchImpl, pageContextImpl: async (p) => { assert.equal(p, page); return context } })
  page.fire('http://local.todoapp.test:3000/api/old', '{"a":1}')
  logLine('old error')
  await settle()
  since = Date.now()
  await new Promise((r) => setTimeout(r, 5))
  page.fire('http://local.todoapp.test:3000/api/new', '{"b":2}')
  logLine(`new error eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln`)
  await settle()
  release()
  await waitFor(() => calls.some((c) => c.url.includes('/result')))
  client.stop()
  const result = calls.find((c) => c.url.includes('/result')).body
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.entries.map((e) => e.url), ['http://local.todoapp.test:3000/api/new'])
  assert.deepEqual(result.value.console.map((e) => [e.level, e.text]), [['error', 'new error [dropped]']])
  assert.deepEqual(result.value.context, context)
})

test('fitResult: after the bodies, console args go, newest first (Plan 14)', () => {
  const big = 'a'.repeat(2000)
  const value = { entries: [], console: [1, 2, 3].map((at) => ({ id: `k${at}`, at, level: 'log', text: 't', args: [big] })) }
  const fitted = fitResult(value, JSON.stringify(value).length - 3000)
  assert.deepEqual(fitted.console.map((e) => Boolean(e.args)), [true, false, false])
  assert.equal(fitted.console[2].argsSkipped, 'result too large')
  assert.ok(value.console[2].args, 'the original is not changed')
})

// Final review M5 (re-graded: a run used to always fit the result ceiling by losing bodies): a run's own
// console list loses its arguments too, newest first, after the bodies.
test('fitResult: a run\'s evidence.consoleLog loses args newest first after its bodies (Plan 14)', () => {
  const big = 'a'.repeat(2000)
  const value = { outcome: 'passed', evidence: { responses: [], consoleLog: { entries: [1, 2, 3].map((at) => ({ id: `k${at}`, at, level: 'log', text: 't', args: [big] })) } } }
  const fitted = fitResult(value, JSON.stringify(value).length - 3000)
  assert.deepEqual(fitted.evidence.consoleLog.entries.map((e) => Boolean(e.args)), [true, false, false])
  assert.equal(fitted.evidence.consoleLog.entries[1].argsSkipped, 'result too large')
  assert.ok(value.evidence.consoleLog.entries[2].args, 'the original is not changed')
})

// Plan 15b: with this launch's recId, every font the page loads goes to the bridge's replay store, once.
test('with replayRecId, a font response reaches POST /api/replay/font as { recId, url, contentType, base64 }; without it, nothing is posted', async () => {
  const run = async (replayRecId) => {
    const posts = []
    const handlers = {}
    const page = {
      on: (event, fn) => { (handlers[event] = handlers[event] || []).push(fn) },
      evaluate: async () => [],
      context: () => ({ request: { get: async () => { throw new Error('none') } } })
    }
    const fetchImpl = async (url, options = {}) => {
      if (url.includes('/api/replay/font')) { posts.push({ url, body: JSON.parse(options.body) }); return { ok: true, status: 200, json: async () => ({ ok: true }) } }
      return new Promise(() => {}) // the control poll parks
    }
    const client = attach({ page, fetchImpl, replayRecId })
    const font = {
      url: () => 'https://a.test/static/a.woff2',
      status: () => 200,
      headers: () => ({ 'content-type': 'font/woff2' }),
      body: async () => Buffer.from('bytes'),
      request: () => ({ resourceType: () => 'font', url: () => 'https://a.test/static/a.woff2' })
    }
    for (const fn of handlers.response || []) fn(font)
    await settle()
    client.stop()
    return posts
  }
  const posts = await run('rec_mh0a1b_c0de')
  assert.equal(posts.length, 1)
  assert.match(posts[0].url, /\/api\/replay\/font$/)
  assert.deepEqual(posts[0].body, { recId: 'rec_mh0a1b_c0de', url: 'https://a.test/static/a.woff2', contentType: 'font/woff2', base64: Buffer.from('bytes').toString('base64') })
  assert.deepEqual(await run(''), [])
})

// Plan 17 ruling 16: each toggle adds one more init script; the last one to run wins on the next load.
test('a replay-setting command adds an init script with the new value and reports ok', async () => {
  const { REPLAY_FLAG } = require('../cli/launch/browser')
  const added = []
  const fetchImpl = fakeFetch([{ commands: [{ id: 'c1', type: 'replay-setting', enabled: false }, { id: 'c2', type: 'replay-setting', enabled: true }] }])
  const client = attach({ page: fakePage({ addInitScript: async (fn, arg) => { added.push([fn, arg]) } }), fetchImpl })
  await waitFor(() => fetchImpl.calls.filter((c) => c.url.includes('/result')).length === 2)
  client.stop()
  assert.deepEqual(added, [[REPLAY_FLAG, true], [REPLAY_FLAG, false]])
  const results = fetchImpl.calls.filter((c) => c.url.includes('/result')).map((c) => c.body.ok)
  assert.deepEqual(results, [true, true])
})


// Plan 19 ruling 9: Stop reaches a running replay through the progress answer.
function stopFetch(progressAnswer) {
  const posted = []
  let served = false
  const fetchImpl = async (url, options) => {
    if (String(url).includes('/api/control') && !options) {
      if (served) return new Promise(() => {})
      served = true
      return { json: async () => ({ commands: [{ type: 'replay', runId: 'run_9', program: { steps: [] } }] }) }
    }
    posted.push({ url: String(url), body: JSON.parse(options.body) })
    if (String(url).includes('/api/run/progress')) return progressAnswer()
    return { json: async () => ({}) }
  }
  return { fetchImpl, posted }
}

async function replayWith(progressAnswer) {
  const { fetchImpl, posted } = stopFetch(progressAnswer)
  const seen = []
  const replayImpl = async ({ onProgress, isStopped }) => {
    seen.push(isStopped())
    await onProgress({ n: 1, total: 3 })
    seen.push(isStopped())
    return { outcome: 'passed', steps: [], evidence: {} }
  }
  const client = attach({ page: {}, fetchImpl, replayImpl, log: () => {} })
  await waitFor(() => posted.some((p) => p.url.includes('/api/control/result')))
  client.stop()
  return { seen, result: posted.find((p) => p.url.includes('/api/control/result')) }
}

test('a progress answer with stop: true makes isStopped() true', async () => {
  const { seen } = await replayWith(async () => ({ json: async () => ({ ok: true, stop: true }) }))
  assert.deepEqual(seen, [false, true])
})

test('a failed progress post never stops the run', async () => {
  const { seen, result } = await replayWith(async () => { throw new Error('connection refused') })
  assert.deepEqual(seen, [false, false])
  assert.equal(result.body.value.outcome, 'passed')
})

test('a progress answer with no JSON (204) leaves it running', async () => {
  const { seen } = await replayWith(async () => ({ json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }))
  assert.deepEqual(seen, [false, false])
})
