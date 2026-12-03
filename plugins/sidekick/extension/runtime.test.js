// plugins/sidekick/extension/runtime.test.js
// runtime.js assigns to globalThis and takes its window as an argument, so it loads into a scratch
// object and runs against a fake window — no browser involved. Same trick as pick.test.js.
//
// The whole point of this module is that it lives in the page's MAIN world and records things the
// isolated world cannot see. That is untestable directly, so what these tests pin is the contract
// either side depends on: what gets recorded, what gets dropped, and that the buffers cannot grow
// without bound.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const vm = require('vm')

// An app's page globals, as its .sidekick/config.js names them.
const APP_SESSION = { dataLayers: ['appDataLayer'], serverGlobals: ['__APP_DATA__'] }

function loadRuntime({ sessionConfig } = {}) {
  const sandbox = sessionConfig ? { DEV_CHAT_SESSION_CONFIG: sessionConfig } : {}
  // plain.js first, as the manifest loads it: runtime.js posts page-owned values through it.
  const plainFile = path.join(__dirname, 'plain.js')
  new vm.Script(`(function (globalThis) {\n${fs.readFileSync(plainFile, 'utf8')}\n})`, { filename: plainFile })
    .runInThisContext()(sandbox)
  const src = fs.readFileSync(path.join(__dirname, 'runtime.js'), 'utf8')
  const filename = 'chrome-extension://sidekick-test/runtime.js'
  // vm.Script with a real `filename`, not `new Function`: `new Function` stamps every frame as
  // anonymous eval, so a stack captured inside runtime.js would never contain the literal string
  // "runtime.js" regardless of whether the module's own frames are actually filtered out — which
  // would make the console-stack tests below pass even if that filter were deleted. Giving the
  // compiled script its real filename reproduces the one thing that filter depends on: in the
  // extension, frames inside this file carry a chrome-extension://.../runtime.js URL, which is the
  // filename given here.
  const script = new vm.Script(`(function (globalThis) {\n${src}\n})`, { filename })
  script.runInThisContext()(sandbox)
  assert.ok(sandbox.DEV_CHAT_RUNTIME, 'runtime.js did not set DEV_CHAT_RUNTIME')
  return sandbox.DEV_CHAT_RUNTIME
}

// Just enough window for the recorder to patch. Anything it does not touch is left off deliberately,
// so a test failure points at a new dependency rather than at missing scaffolding.
function fakeWindow({ storage = {} } = {}) {
  const listeners = {}
  const calls = { console: [] }
  return {
    calls,
    listeners,
    console: {
      log: (...a) => calls.console.push(['log', a]),
      warn: (...a) => calls.console.push(['warn', a]),
      error: (...a) => calls.console.push(['error', a]),
      info: (...a) => calls.console.push(['info', a]),
      debug: (...a) => calls.console.push(['debug', a])
    },
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn) },
    dispatch: (type, event) => (listeners[type] || []).forEach((fn) => fn(event)),
    location: { href: 'http://local.todoapp.test:3000/en/app/overview' },
    localStorage: makeStorage(storage.local),
    sessionStorage: makeStorage(storage.session)
  }
}

function makeStorage(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    get length() { return map.size },
    key: (i) => Array.from(map.keys())[i],
    getItem: (k) => (map.has(k) ? map.get(k) : null)
  }
}

describe('console capture', () => {
  test('records a console.error without swallowing it', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)

    win.console.error('payment blew up', 42)

    const { console: lines } = rt.snapshot(win)
    assert.equal(lines.length, 1)
    assert.equal(lines[0].level, 'error')
    assert.match(lines[0].text, /payment blew up/)
    assert.match(lines[0].text, /42/)
    assert.equal(win.calls.console.length, 1,
      'the page must still see its own console output — this is a tap, not a replacement')
  })

  test('keeps the most recent lines and drops the oldest', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)

    for (let i = 0; i < rt.LIMITS.console + 10; i += 1) win.console.log(`line ${i}`)

    const { console: lines } = rt.snapshot(win)
    assert.equal(lines.length, rt.LIMITS.console, 'an all-day session must not grow this without bound')
    assert.match(lines[lines.length - 1].text, /line \d+/)
    assert.ok(!lines.some((l) => l.text === 'line 0'), 'the oldest line should have been evicted')
  })

  test('installing twice does not double-record', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)
    rt.install(win) // the content script can be injected again on a soft navigation

    win.console.log('once')

    assert.equal(rt.snapshot(win).console.length, 1)
  })
})

describe('error capture', () => {
  test('records an uncaught error with its stack', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)

    win.dispatch('error', { message: 'x is not a function', error: { stack: 'at TodoCard.js:42' } })

    const { errors } = rt.snapshot(win)
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /not a function/)
    assert.match(errors[0].stack, /TodoCard/)
  })

  test('records an unhandled promise rejection', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)

    win.dispatch('unhandledrejection', { reason: new Error('payment request rejected') })

    const { errors } = rt.snapshot(win)
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /payment request rejected/)
  })
})

// A fake Response that behaves like the real one in the only way that matters here: the body can be
// read exactly once, so a recorder that reads it without cloning steals it from the application.
function fakeResponse({ status = 200, body = '' } = {}) {
  // Each clone gets its own consumed flag, which is what the real Response.clone() gives you — that
  // independence is the entire reason cloning is the correct way to read a body you do not own.
  const make = () => {
    let used = false
    return {
      status,
      ok: status >= 200 && status < 300,
      get bodyUsed() { return used },
      clone: () => make(),
      text: async () => {
        if (used) throw new Error('body already consumed')
        used = true
        return body
      }
    }
  }
  return make()
}

describe('network capture', () => {
  test('records a successful request without keeping its body', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 200, body: '{"result":true}' })
    rt.install(win)

    await win.fetch('/payment', { method: 'POST' })

    const { network } = rt.snapshot(win)
    assert.equal(network.length, 1)
    assert.equal(network[0].method, 'POST')
    assert.match(network[0].url, /\/payment/)
    assert.equal(network[0].status, 200)
    assert.equal(network[0].body, undefined,
      'success bodies are the bulk of the traffic and answer nothing — only failures earn one')
  })

  test('keeps the response body when the request failed', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 502, body: '{"errorMessage":"paymentDeclined"}' })
    rt.install(win)

    await win.fetch('/payment', { method: 'POST' })

    const { network } = rt.snapshot(win)
    assert.equal(network[0].status, 502)
    assert.match(network[0].body, /paymentDeclined/,
      'this is the field that answers "why did the payment fail" — it is the reason to capture at all')
  })

  test('the application still gets an unconsumed body', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 500, body: 'boom' })
    rt.install(win)

    const res = await win.fetch('/payment')

    assert.equal(await res.text(), 'boom',
      'reading the body without clone() would break every caller that reads its own response')
  })

  test('records a rejected request and rethrows it unchanged', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    const boom = new TypeError('Failed to fetch')
    win.fetch = async () => { throw boom }
    rt.install(win)

    await assert.rejects(() => win.fetch('/payment'), (e) => e === boom,
      'the app must see its own rejection, not a wrapped one')

    const { network } = rt.snapshot(win)
    assert.equal(network[0].failed, true)
    assert.match(network[0].error, /Failed to fetch/)
  })

  test('keeps the most recent requests and drops the oldest', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 200 })
    rt.install(win)

    for (let i = 0; i < rt.LIMITS.network + 5; i += 1) await win.fetch(`/req/${i}`)

    const { network } = rt.snapshot(win)
    assert.equal(network.length, rt.LIMITS.network)
    assert.ok(!network.some((n) => n.url.endsWith('/req/0')))
  })

  test('a page with no fetch at all still installs', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    delete win.fetch
    assert.doesNotThrow(() => rt.install(win))
  })
})

// Many apps talk to their backend through Axios, which uses XMLHttpRequest in the browser — so a
// fetch-only recorder would capture none of their calls, `POST /api/todos` included. A fake XHR is enough: what matters is that the recorder observes the lifecycle without
// owning it, and never displaces a handler the app installed.
function fakeXHRClass(calls) {
  return class FakeXHR {
    constructor() {
      this.listeners = {}
      this.status = 0
      this.responseText = ''
    }

    open(method, url) {
      this.method = method
      this.url = url
      calls.push(['open', method, url])
    }

    setRequestHeader(key, value) {
      this.sentHeaders = this.sentHeaders || {}
      this.sentHeaders[key] = value
      calls.push(['setRequestHeader', key, value])
    }

    send(body) {
      calls.push(['send', body])
    }

    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn)
    }

    // Test-side helper: pretend the response arrived.
    finish({ status, responseText = '' }) {
      this.status = status
      this.responseText = responseText
      ;(this.listeners.loadend || []).forEach((fn) => fn.call(this))
    }
  }
}

describe('XHR capture (this is what Axios uses)', () => {
  test('records method, url and status from an XHR', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    const calls = []
    win.XMLHttpRequest = fakeXHRClass(calls)
    rt.install(win)

    const xhr = new win.XMLHttpRequest()
    xhr.open('POST', '/payment')
    xhr.send('{}')
    xhr.finish({ status: 200, responseText: '{"result":true}' })

    const { network } = rt.snapshot(win)
    assert.equal(network.length, 1)
    assert.equal(network[0].method, 'POST')
    assert.match(network[0].url, /\/payment/)
    assert.equal(network[0].status, 200)
    assert.equal(network[0].body, undefined)
    assert.deepEqual(calls[0], ['open', 'POST', '/payment'],
      'the real open() must still run — we are observing, not reimplementing')
  })

  test('keeps the response text when the XHR failed', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.XMLHttpRequest = fakeXHRClass([])
    rt.install(win)

    const xhr = new win.XMLHttpRequest()
    xhr.open('POST', '/payment')
    xhr.send()
    xhr.finish({ status: 502, responseText: '{"errorMessage":"paymentDeclined"}' })

    const { network } = rt.snapshot(win)
    assert.equal(network[0].status, 502)
    assert.match(network[0].body, /paymentDeclined/)
  })

  test("the app's own loadend handler still fires", () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.XMLHttpRequest = fakeXHRClass([])
    rt.install(win)

    let sawIt = false
    const xhr = new win.XMLHttpRequest()
    xhr.addEventListener('loadend', () => { sawIt = true })
    xhr.open('GET', '/boards')
    xhr.send()
    xhr.finish({ status: 200 })

    assert.ok(sawIt, 'wrapping must not displace handlers the application installed')
  })

  test('a page with no XMLHttpRequest still installs', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    assert.doesNotThrow(() => rt.install(win))
  })
})

// serverData, storage and analytics are genuine page globals, so they are read on demand rather than
// buffered — there is nothing to miss by waiting until the user actually sends a message.
//
// Feature flags are deliberately NOT here: they live in React context (FeatureFlagsContext), not on
// any global, so it is probe.js's job. Putting a fake global here would have made these tests pass
// against a page that never sets one.
describe('page-global readers', () => {
  test('reads window.__APP_DATA__', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = fakeWindow()
    win.__APP_DATA__ = { APP_ENV: 'local', THEME: 'light' }
    rt.install(win)

    assert.deepEqual(rt.snapshot(win).serverData, { APP_ENV: 'local', THEME: 'light' })
  })

  test('reads both storages, tagged by which one', () => {
    const rt = loadRuntime()
    const win = fakeWindow({ storage: { local: { cartId: 'abc' }, session: { step: '2' } } })
    rt.install(win)

    const { storage } = rt.snapshot(win)
    assert.deepEqual(storage.local, { cartId: 'abc' })
    assert.deepEqual(storage.session, { step: '2' })
  })

  test('reads the tail of the app data layer', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = fakeWindow()
    win.appDataLayer = [{ event: 'pageView' }, { event: 'purchaseBoard' }]
    rt.install(win)

    const { analytics } = rt.snapshot(win)
    assert.equal(analytics.length, 2)
    assert.equal(analytics[1].event, 'purchaseBoard')
  })

  test('a global that is absent stays absent rather than becoming an empty shell', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    delete win.localStorage
    delete win.sessionStorage
    rt.install(win)

    const snap = rt.snapshot(win)
    assert.equal(snap.serverData, undefined,
      '"nothing captured for serverData" must stay truthful — an empty object would claim we looked and found nothing')
    assert.equal(snap.analytics, undefined)
    assert.equal(snap.storage, undefined)
  })

  test('a storage that throws on access does not take the snapshot down', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    Object.defineProperty(win, 'localStorage', {
      get() { throw new Error('SecurityError: storage is disabled') }
    })
    rt.install(win)

    assert.doesNotThrow(() => rt.snapshot(win))
  })
})

// The panel lives in the isolated world and cannot call into this module directly — same boundary
// that forces the probe handshake. So the recorder answers over postMessage, and this is the only
// route by which anything it records ever reaches the agent.
describe('the postMessage bridge to the isolated world', () => {
  function listeningWindow() {
    const win = fakeWindow()
    win.posted = []
    win.postMessage = (msg) => win.posted.push(msg)
    return win
  }

  test('answers a runtime request with a snapshot, tagged with the same token', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = listeningWindow()
    win.__APP_DATA__ = { APP_ENV: 'local' }
    rt.install(win)
    win.console.error('boom')

    win.dispatch('message', {
      source: win,
      data: { channel: 'devchat', type: 'runtime', token: 'tok1' }
    })

    const reply = win.posted.find((m) => m.type === 'runtime-result')
    assert.ok(reply, 'no answer means the panel waits for its timeout and sends nothing')
    assert.equal(reply.token, 'tok1')
    assert.equal(reply.runtime.console[0].text, 'boom')
    assert.deepEqual(reply.runtime.serverData, { APP_ENV: 'local' })
  })

  // The regression these exist for. The fake postMessage above once accepted anything,
  // so every test here passed against a payload the browser would have refused outright: snapshot()
  // handed the live window.appDataLayer straight through, its entries hold the element that
  // triggered each event, and structured clone cannot clone a DOM node. The throw was swallowed, so
  // the panel timed out and reported `recorder: UNAVAILABLE` — for a recorder that had recorded
  // everything and simply could not hand it back. A window that refuses non-cloneable values is
  // therefore the only honest fake.
  function cloningWindow() {
    const win = listeningWindow()
    const assertCloneable = (value, seen) => {
      if (value === null || typeof value !== 'object') {
        if (typeof value === 'function') throw new Error('function could not be cloned')
        return
      }
      if (typeof value.nodeType === 'number') {
        throw new Error(`${value.constructor ? value.constructor.name : 'Node'} object could not be cloned.`)
      }
      if (seen.has(value)) return
      seen.add(value)
      Object.keys(value).forEach((key) => assertCloneable(value[key], seen))
    }
    win.postMessage = (msg) => {
      assertCloneable(msg, new WeakSet())
      win.posted.push(msg)
    }
    return win
  }

  // A stand-in for the HTMLDivElement a real appDataLayer entry carries.
  const fakeNode = () => ({ nodeType: 1, nodeName: 'DIV', constructor: { name: 'HTMLDivElement' } })

  test('flattens a DOM node in appDataLayer instead of failing to post', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = cloningWindow()
    win.appDataLayer = [{ event: 'boardChange', element: fakeNode() }]
    rt.install(win)
    win.console.error('boom')

    win.dispatch('message', { source: win, data: { channel: 'devchat', type: 'runtime', token: 'tok3' } })

    const reply = win.posted.find((m) => m.type === 'runtime-result')
    assert.ok(reply, 'a payload the browser refuses is indistinguishable from no recorder at all')
    assert.equal(reply.runtime.analytics[0].event, 'boardChange')
    assert.equal(reply.runtime.analytics[0].element, '<DIV>', 'name what cannot travel; do not drop it')
    assert.equal(reply.runtime.console[0].text, 'boom', 'the tails must survive the trip intact')
    assert.equal(reply.runtime.postError, undefined, 'nothing should have needed the fallback')
  })

  test('flattens functions, cycles and a Window in serverData', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = cloningWindow()
    const cyclic = { name: 'account' }
    cyclic.self = cyclic
    win.__APP_DATA__ = { APP_ENV: 'local', onReady: () => 'nope', cyclic, win: { window: null } }
    win.__APP_DATA__.win.window = win.__APP_DATA__.win
    rt.install(win)

    win.dispatch('message', { source: win, data: { channel: 'devchat', type: 'runtime', token: 'tok4' } })

    const { serverData } = win.posted.find((m) => m.type === 'runtime-result').runtime
    assert.equal(serverData.APP_ENV, 'local')
    assert.equal(serverData.onReady, '<fn>')
    assert.equal(serverData.cyclic.self, '<circular>', 'a cycle must terminate, not recurse forever')
    assert.equal(serverData.win, '<Window>', 'a Window leads everywhere there is; never walk one')
  })

  test('a getter that throws costs one key, not the snapshot', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = cloningWindow()
    win.__APP_DATA__ = { good: 'kept', get bad() { throw new Error('nope') } }
    rt.install(win)

    win.dispatch('message', { source: win, data: { channel: 'devchat', type: 'runtime', token: 'tok5' } })

    const { serverData } = win.posted.find((m) => m.type === 'runtime-result').runtime
    assert.equal(serverData.good, 'kept')
    assert.equal(serverData.bad, '<unreadable>')
  })

  // The belt to plain()'s braces. If something ever gets past the flattener, the tails are still the
  // half worth saving, and the payload has to say what was lost — silence here is what made the
  // original bug take an entire session to find.
  test('falls back to the tails alone when a payload cannot be posted, and says so', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = listeningWindow()
    win.__APP_DATA__ = { APP_ENV: 'local' }
    rt.install(win)
    win.console.error('boom')

    let first = true
    win.postMessage = (msg) => {
      if (first && msg.runtime && msg.runtime.serverData !== undefined) {
        first = false
        throw new Error('HTMLDivElement object could not be cloned.')
      }
      win.posted.push(msg)
    }

    win.dispatch('message', { source: win, data: { channel: 'devchat', type: 'runtime', token: 'tok6' } })

    const reply = win.posted.find((m) => m.type === 'runtime-result')
    assert.ok(reply, 'the tails must still get through')
    assert.equal(reply.runtime.console[0].text, 'boom')
    assert.equal(reply.runtime.serverData, undefined)
    // Every global that was captured and then lost, not just the one that caused the throw — the
    // agent needs to know the whole set whose absence below is meaningless.
    assert.deepEqual(reply.runtime.droppedGlobals, ['serverData', 'storage'])
    assert.match(reply.runtime.postError, /could not be cloned/)
  })

  test('ignores messages from another window', () => {
    const rt = loadRuntime()
    const win = listeningWindow()
    rt.install(win)

    win.dispatch('message', {
      source: { not: 'us' },
      data: { channel: 'devchat', type: 'runtime', token: 'tok2' }
    })

    assert.equal(win.posted.length, 0, 'a page can be framed; only our own window may ask')
  })

  test('ignores traffic on other channels', () => {
    const rt = loadRuntime()
    const win = listeningWindow()
    rt.install(win)

    win.dispatch('message', { source: win, data: { channel: 'something-else', type: 'runtime', token: 't' } })

    assert.equal(win.posted.length, 0)
  })
})

describe('what the request sent', () => {
  test('records a JSON request body and its headers', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 200 })
    rt.install(win)

    await win.fetch('/payment', {
      method: 'POST',
      body: '{"amount":3400}',
      headers: { 'content-type': 'application/json' }
    })

    const [entry] = rt.snapshot(win).network
    assert.equal(entry.reqBody, '{"amount":3400}',
      'the response told us it failed; only the request tells us why')
    assert.equal(entry.reqHeaders['content-type'], 'application/json')
  })

  test('normalises a Headers-like object', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 200 })
    rt.install(win)

    // A real Headers is iterable as [key, value] pairs.
    const headers = { forEach: (fn) => { fn('application/json', 'content-type') } }
    await win.fetch('/payment', { method: 'POST', headers })

    assert.equal(rt.snapshot(win).network[0].reqHeaders['content-type'], 'application/json')
  })

  test('describes bodies that were never text instead of serialising them', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 200 })
    rt.install(win)

    class FakeFormData {}
    await win.fetch('/upload', { method: 'POST', body: new FakeFormData() })

    assert.match(rt.snapshot(win).network[0].reqBody, /FormData|object/,
      'a FormData has no useful string form; naming it beats inventing one')
  })

  test('a GET with no body records no reqBody at all', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 200 })
    rt.install(win)

    await win.fetch('/boards')

    assert.equal(rt.snapshot(win).network[0].reqBody, undefined,
      'absent must stay absent — an empty string would claim a body was sent')
  })

  test('clips a body far past the cap', async () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.fetch = async () => fakeResponse({ status: 200 })
    rt.install(win)

    await win.fetch('/payment', { method: 'POST', body: 'x'.repeat(9000) })

    assert.ok(rt.snapshot(win).network[0].reqBody.length <= 2100)
  })
})

describe('console stacks', () => {
  test('an error carries a stack pointing at the code that logged it', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)

    win.console.error('payment blew up')

    const [line] = rt.snapshot(win).console
    assert.ok(line.stack, 'a stack is the same class of answer that source: gives for elements')
    assert.doesNotMatch(line.stack, /runtime\.js/,
      'our own frames are noise — the interesting frame is the app\'s')
  })

  test('warn carries one too', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)
    win.console.warn('deprecated')
    assert.ok(rt.snapshot(win).console[0].stack)
  })

  test('log does not — that is where loops live', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)
    win.console.log('tick')
    assert.equal(rt.snapshot(win).console[0].stack, undefined,
      'an Error allocation per call is free at 28 lines and not free in a render loop')
  })

  test("an app file whose name ends in runtime.js keeps its frames — only the extension's are dropped", () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)
    new vm.Script('(function (w) { w.console.error("boom") })', { filename: 'http://app.test/static/js/app-runtime.js' })
      .runInThisContext()(win)
    const [line] = rt.snapshot(win).console
    assert.match(line.stack, /app-runtime\.js/)
    assert.doesNotMatch(line.stack, /chrome-extension:/)
  })
})

describe('what the XHR sent (this is the Axios path)', () => {
  test('records the request body and headers', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.XMLHttpRequest = fakeXHRClass([])
    rt.install(win)

    const xhr = new win.XMLHttpRequest()
    xhr.open('POST', '/payment')
    xhr.setRequestHeader('content-type', 'application/json')
    xhr.send('{"amount":3400}')
    xhr.finish({ status: 502, responseText: '{"errorMessage":"paymentDeclined"}' })

    const [entry] = rt.snapshot(win).network
    assert.equal(entry.reqBody, '{"amount":3400}')
    assert.equal(entry.reqHeaders['content-type'], 'application/json')
    assert.match(entry.body, /paymentDeclined/, 'the response half must still work')
  })

  test("the app's own setRequestHeader still runs", () => {
    const rt = loadRuntime()
    const calls = []
    const win = fakeWindow()
    win.XMLHttpRequest = fakeXHRClass(calls)
    rt.install(win)

    const xhr = new win.XMLHttpRequest()
    xhr.open('POST', '/payment')
    xhr.setRequestHeader('x-app-version', '1.0.0')
    xhr.send()

    assert.deepEqual(calls[1], ['setRequestHeader', 'x-app-version', '1.0.0'],
      'we observe the header, we do not replace the method that sets it')
  })

  test('a send with no body records no reqBody', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.XMLHttpRequest = fakeXHRClass([])
    rt.install(win)

    const xhr = new win.XMLHttpRequest()
    xhr.open('GET', '/boards')
    xhr.send()
    xhr.finish({ status: 200 })

    assert.equal(rt.snapshot(win).network[0].reqBody, undefined)
  })
})

// The failure that motivated all of this: a message arrived with no console and no network, and
// nothing anywhere said so. The tail is fetched by one handshake, so whatever breaks the answer path
// takes every section with it — and an empty result is indistinguishable from a quiet page.
describe('surviving a hostile page', () => {
  test('the answer channel is up even when a tap throws', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    // A page can defeat a tap in plenty of ways; a getter that throws stands in for all of them.
    Object.defineProperty(win, 'XMLHttpRequest', {
      get () { throw new Error('nope') },
      configurable: true
    })

    rt.install(win) // listen() is part of install, and must survive the tap that follows it

    const sent = []
    win.postMessage = (msg) => sent.push(msg)
    win.dispatch('message', { source: win, data: { channel: 'devchat', type: 'runtime', token: 't1' } })

    assert.equal(sent.length, 1, 'a throwing tap must not take the handshake down with it')
    assert.equal(sent[0].type, 'runtime-result')
    assert.equal(sent[0].token, 't1')
  })

  test('a tap that threw is reported rather than hidden', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    Object.defineProperty(win, 'XMLHttpRequest', {
      get () { throw new Error('nope') },
      configurable: true
    })

    rt.install(win)

    const { installErrors } = rt.snapshot(win)
    assert.ok(Array.isArray(installErrors) && installErrors.length >= 1)
    assert.equal(installErrors[0].tap, 'xhr')
  })

  test('the console tap still works when the XHR tap threw', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    Object.defineProperty(win, 'XMLHttpRequest', {
      get () { throw new Error('nope') },
      configurable: true
    })

    rt.install(win)
    win.console.error('still recording')

    assert.match(rt.snapshot(win).console[0].text, /still recording/)
  })

  test('a clean install reports neither lateness nor errors', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.document = { readyState: 'loading' } // document_start, the normal path

    rt.install(win)

    const snap = rt.snapshot(win)
    assert.equal(snap.late, undefined, 'provenance keys cost bytes; they belong only on the bad path')
    assert.equal(snap.installErrors, undefined)
  })

  test('an install into an already-loaded document marks itself late', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.document = { readyState: 'complete' } // only the recovery injection can see this

    rt.install(win)

    assert.equal(rt.snapshot(win).late, true,
      'an empty console after a late install means we missed it, not that the page was quiet')
  })
})

// The counts that cannot fail to travel. Everything else in the payload is built from whatever the
// application put on the page; this is five primitives, and it is the only thing that can tell the
// agent "the recorder was alive and held 46 requests" when the requests themselves did not arrive.
describe('the recorder heartbeat', () => {
  function listeningWindow() {
    const win = fakeWindow()
    win.posted = []
    win.postMessage = (msg) => win.posted.push(msg)
    return win
  }

  test('reports what was recorded, not what was sent', () => {
    const rt = loadRuntime()
    const win = listeningWindow()
    win.__APP_DATA__ = { APP_ENV: 'local' }
    rt.install(win)
    win.console.error('boom')

    let first = true
    win.postMessage = (msg) => {
      if (first && msg.runtime && msg.runtime.serverData !== undefined) {
        first = false
        throw new Error('HTMLDivElement object could not be cloned.')
      }
      win.posted.push(msg)
    }
    win.dispatch('message', { source: win, data: { channel: 'devchat', type: 'runtime', token: 'hb' } })

    const { heartbeat } = win.posted.find((m) => m.type === 'runtime-result').runtime
    assert.ok(heartbeat, 'the degraded path is exactly where this matters most')
    assert.equal(heartbeat.installed, true)
    assert.equal(heartbeat.console, 1, 'the counts describe the store, not the payload')
    assert.equal(heartbeat.errors, 0)
    assert.equal(heartbeat.late, false)
  })

  test('rides the ordinary snapshot too', () => {
    const rt = loadRuntime()
    const win = listeningWindow()
    rt.install(win)
    win.console.error('one')
    win.console.error('two')

    win.dispatch('message', { source: win, data: { channel: 'devchat', type: 'runtime', token: 'hb2' } })
    const { heartbeat } = win.posted.find((m) => m.type === 'runtime-result').runtime
    assert.equal(heartbeat.console, 2)
    assert.equal(heartbeat.installed, true)
  })

  test('is primitives only, so nothing in it can refuse to clone', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)
    const { heartbeat } = rt.snapshot(win)
    for (const [key, value] of Object.entries(heartbeat)) {
      assert.ok(['number', 'boolean'].includes(typeof value), `${key} must be a primitive, got ${typeof value}`)
    }
  })
})

// The seam between the two MAIN-world scripts. It is exactly the kind of join that unit tests on
// either side alone will happily miss — observe.js can be perfect, runtime.js can be perfect, and
// the payload still arrive without a single response shape in it.
describe('the observe.js merge', () => {
  // The MAIN document_start entry into one sandbox, in manifest order, so runtime.js sees
  // DEV_CHAT_OBSERVE and DEV_CHAT_PLAIN on the same `root` it uses.
  function loadBoth() {
    const sandbox = {}
    for (const name of ['plain.js', 'observe.js', 'runtime.js']) {
      const filename = path.join(__dirname, name)
      const src = fs.readFileSync(filename, 'utf8')
      new vm.Script(`(function (globalThis) {\n${src}\n})`, { filename }).runInThisContext()(sandbox)
    }
    assert.ok(sandbox.DEV_CHAT_OBSERVE && sandbox.DEV_CHAT_RUNTIME)
    return sandbox
  }

  test('response shapes, clicks and timing ride the runtime snapshot', () => {
    const sandbox = loadBoth()
    const win = fakeWindow()
    win.performance = {
      getEntriesByType: () => ([{
        requestStart: 0, responseStart: 120, domContentLoadedEventEnd: 300, loadEventEnd: 400, transferSize: 1024
      }])
    }
    sandbox.DEV_CHAT_OBSERVE.install(win)
    sandbox.DEV_CHAT_RUNTIME.install(win)
    sandbox.DEV_CHAT_OBSERVE.recordResponse(win, {
      method: 'GET', url: '/api/stats', status: 200, text: '{"todoDetails":[]}'
    })

    const snap = sandbox.DEV_CHAT_RUNTIME.snapshot(win)
    assert.deepEqual(snap.responses[0].shape, { todoDetails: '<arr:0>' },
      'this single line answers "why is the list empty?"')
    assert.equal(snap.responses[0].url, '/api/stats')
    assert.deepEqual(snap.clicks, [])
    assert.equal(snap.timing.ttfbMs, 120)
  })

  test('a missing observe.js degrades to no shapes, never to a broken snapshot', () => {
    const rt = loadRuntime() // runtime.js alone, in its own sandbox — no DEV_CHAT_OBSERVE anywhere
    const win = fakeWindow()
    rt.install(win)
    win.console.error('boom')

    const snap = rt.snapshot(win)
    assert.equal(snap.responses, undefined)
    assert.equal(snap.console[0].text, 'boom', 'the recorder must be unaffected by its absence')
  })
})

describe('page globals come from the session config', () => {
  test('nothing configured: dataLayer is the analytics layer, and no server global is read', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    rt.install(win)
    win.dataLayer = [{ event: 'view' }]
    win.__APP_DATA__ = { secretish: true }
    const snap = rt.snapshot(win)
    assert.deepEqual(snap.analytics, [{ event: 'view' }])
    assert.equal(snap.serverData, undefined)
  })

  test('one name keeps today\'s bare shape', () => {
    const rt = loadRuntime({ sessionConfig: APP_SESSION })
    const win = fakeWindow()
    rt.install(win)
    win.appDataLayer = [{ event: 'a' }]
    win.__APP_DATA__ = { page: 'x' }
    const snap = rt.snapshot(win)
    assert.deepEqual(snap.analytics, [{ event: 'a' }])
    assert.deepEqual(snap.serverData, { page: 'x' })
  })

  test('several names are keyed; a DOM node in one is named, an absent one is skipped', () => {
    const rt = loadRuntime({ sessionConfig: { dataLayers: ['appDataLayer', 'dataLayer', 'missingLayer'], serverGlobals: ['__A__', '__B__'] } })
    const win = fakeWindow()
    rt.install(win)
    win.appDataLayer = [{ event: 'click', target: { nodeType: 1, nodeName: 'BUTTON' } }]
    win.dataLayer = []
    win.__A__ = { a: 1 }
    const snap = rt.snapshot(win)
    assert.deepEqual(snap.analytics, { appDataLayer: [{ event: 'click', target: '<BUTTON>' }], dataLayer: [] })
    assert.deepEqual(snap.serverData, { __A__: { a: 1 } })
  })
})

// Some APM/monitoring agents replace XMLHttpRequest
// with a proxy whose prototype is built from the current one — Object.create(proto,
// getOwnPropertyDescriptors(proto)) — and wraps every method a for…in over that prototype finds, so
// that each call is forwarded to a real inner XHR. A subclass's methods are own NON-enumerable
// properties: for…in skips them and they hide the native enumerable ones, so the agent never wrapped
// open/send/setRequestHeader, and our open ran with the proxy as `this` — "Illegal invocation", and
// every XHR on the page died before it started.
describe('a page whose monitoring agent proxies XMLHttpRequest', () => {
  // A platform-like XHR: methods enumerable on the prototype, as WebIDL makes them, and brand-checked.
  function nativeLikeXHR() {
    const real = new WeakSet()
    function XMLHttpRequest() { real.add(this); this.status = 0; this.responseText = ''; this.listeners = {} }
    const check = (self) => { if (!real.has(self)) throw new TypeError('Illegal invocation') }
    XMLHttpRequest.prototype.open = function (method, url) { check(this); this.url = url }
    XMLHttpRequest.prototype.setRequestHeader = function () { check(this) }
    XMLHttpRequest.prototype.send = function () { check(this); this.status = 200; this.responseText = '{"ok":true}'; for (const fn of this.listeners.loadend || []) fn() }
    XMLHttpRequest.prototype.addEventListener = function (type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn) }
    return XMLHttpRequest
  }

  // A monitoring agent's XHR wrapper, minus everything that does not decide which `open` runs on which object.
  function monitoringProxy(win) {
    const Inner = win.XMLHttpRequest
    function Proxied() { this.agentProps = { originalXhr: new Inner() } }
    Proxied.prototype = Object.create(Inner.prototype, Object.getOwnPropertyDescriptors(Inner.prototype))
    for (const name in Inner.prototype) {
      if (!['open', 'send', 'setRequestHeader'].includes(name)) continue
      Proxied.prototype[name] = function (...args) { return Inner.prototype[name].apply(this.agentProps.originalXhr, args) }
    }
    win.XMLHttpRequest = Proxied
  }

  test('a request through the proxy still runs, and is still recorded', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    win.XMLHttpRequest = nativeLikeXHR()
    rt.install(win)
    monitoringProxy(win)

    const xhr = new win.XMLHttpRequest()
    assert.doesNotThrow(() => xhr.open('GET', 'https://cdn.example.com/content/entries'))
    xhr.send()
    const net = rt.snapshot(win).network
    assert.equal(net.length, 1)
    assert.match(net[0].url, /cdn\.example\.com/)
    assert.equal(net[0].status, 200)
  })

  test('the page keeps its own XMLHttpRequest constructor, and its methods stay enumerable', () => {
    const rt = loadRuntime()
    const win = fakeWindow()
    const Native = nativeLikeXHR()
    win.XMLHttpRequest = Native
    rt.install(win)
    assert.equal(win.XMLHttpRequest, Native)
    for (const name of ['open', 'send', 'setRequestHeader']) {
      assert.equal(Object.getOwnPropertyDescriptor(Native.prototype, name).enumerable, true, name)
    }
  })
})
