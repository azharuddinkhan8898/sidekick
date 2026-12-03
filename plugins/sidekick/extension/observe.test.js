// plugins/sidekick/extension/observe.test.js
// observe.js assigns to globalThis and takes its window as an argument, so it runs against fake
// windows with no browser — same trick as capture.test.js.
//
// The question these pin: "todoDetails: []" and "todoDetails missing" render identically as an
// empty table and mean opposite things. Only one of them is a bug.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadObserve() {
  const src = fs.readFileSync(path.join(__dirname, 'observe.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_OBSERVE, 'observe.js did not set DEV_CHAT_OBSERVE')
  return sandbox.DEV_CHAT_OBSERVE
}

// Enough window to install against: a listener registry and nothing else.
function fakeWindow() {
  const listeners = {}
  return {
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn) },
    dispatch: (type, event) => (listeners[type] || []).forEach((fn) => fn(event))
  }
}

describe('response shapes', () => {
  test('an empty array is distinguishable from a missing key — the whole point', () => {
    const obs = loadObserve()
    assert.deepEqual(obs.shapeOfJson('{"todoDetails":[],"totalRecords":0}'), {
      todoDetails: '<arr:0>', totalRecords: 0
    })
    assert.deepEqual(obs.shapeOfJson('{"totalRecords":0}'), { totalRecords: 0 })
  })

  test('values never survive, lengths do', () => {
    const obs = loadObserve()
    const shape = obs.shapeOfJson('{"email":"someone@example.com","items":[1,2,3],"nested":{"a":1,"b":2}}')
    assert.equal(shape.email, '<str:19>')
    assert.equal(shape.items, '<arr:3>')
    assert.equal(shape.nested, '<obj:2 keys>')
    assert.doesNotMatch(JSON.stringify(shape), /example\.com/)
  })

  test('a non-JSON body is reported as such rather than guessed at', () => {
    const obs = loadObserve()
    assert.equal(obs.shapeOfJson('<html>nope</html>'), '<non-json>')
  })

  test('booleans and numbers survive, because "loading: false" is often the whole answer', () => {
    const obs = loadObserve()
    assert.deepEqual(obs.shapeOfJson('{"ok":true,"count":7}'), { ok: true, count: 7 })
  })

  test('a top-level array reports its length', () => {
    const obs = loadObserve()
    assert.equal(obs.shapeOfJson('[1,2,3]'), '<arr:3>')
  })

  test('null is null, not "missing" — they are different answers', () => {
    const obs = loadObserve()
    assert.deepEqual(obs.shapeOfJson('{"board":null}'), { board: null })
  })
})

describe('the response log', () => {
  test('records method, url, status and shape, and caps itself', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    for (let i = 0; i < obs.LIMITS.responses + 5; i += 1) {
      obs.recordResponse(win, { method: 'GET', url: `/api/${i}`, status: 200, text: '{"a":1}' })
    }
    const { responses } = obs.snapshot(win)
    assert.equal(responses.length, obs.LIMITS.responses, 'an all-day session must not grow without bound')
    assert.equal(responses[responses.length - 1].url, `/api/${obs.LIMITS.responses + 4}`,
      'the tail is what matters — the newest requests are the ones being asked about')
    assert.deepEqual(responses[0].shape, { a: 1 })
    assert.equal(responses[0].status, 200)
  })
})

describe('the click trail', () => {
  test('a click records a selector and its visible text', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    obs.install(win)
    win.dispatch('click', {
      target: {
        tagName: 'BUTTON',
        id: 'pay',
        innerText: '  Pay   now  ',
        getAttribute: () => null
      }
    })
    const { clicks } = obs.snapshot(win)
    assert.equal(clicks.length, 1)
    assert.equal(clicks[0].selector, 'button#pay')
    assert.equal(clicks[0].text, 'Pay now', 'whitespace is noise; the label is the identifier')
  })

  test('a data-testid wins over the tag, because that is what a selector would use', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    obs.install(win)
    win.dispatch('click', {
      target: {
        tagName: 'DIV',
        id: '',
        innerText: 'Add todo',
        getAttribute: (k) => (k === 'data-testid' ? 'board-card' : null)
      }
    })
    assert.equal(obs.snapshot(win).clicks[0].selector, '[data-testid="board-card"]')
  })

  test("the project's test-id attribute wins over the tag in the click trail", () => {
    const sandbox = { DEV_CHAT_SESSION_CONFIG: { testIdAttribute: 'data-qa' } }
    new Function('globalThis', fs.readFileSync(path.join(__dirname, 'observe.js'), 'utf8'))(sandbox)
    const obs = sandbox.DEV_CHAT_OBSERVE
    const win = fakeWindow()
    obs.install(win)
    win.dispatch('click', { target: { tagName: 'DIV', id: '', innerText: 'Pay', getAttribute: (k) => (k === 'data-qa' ? 'pay' : null) } })
    assert.equal(obs.snapshot(win).clicks[0].selector, '[data-qa="pay"]')
  })

  test('a click on something with no tagName is ignored rather than recorded as junk', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    obs.install(win)
    win.dispatch('click', { target: {} })
    win.dispatch('click', {})
    assert.equal(obs.snapshot(win).clicks.length, 0)
  })

  test('installing twice does not double-record', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    obs.install(win)
    obs.install(win)
    win.dispatch('click', { target: { tagName: 'BUTTON', id: 'x', innerText: 'x', getAttribute: () => null } })
    assert.equal(obs.snapshot(win).clicks.length, 1)
  })
})

describe('timing', () => {
  test('turns a slow page into where the time went', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    win.performance = {
      getEntriesByType: () => ([{
        requestStart: 100, responseStart: 6200, domContentLoadedEventEnd: 6400,
        loadEventEnd: 6600, transferSize: 2048
      }])
    }
    const { timing } = obs.snapshot(win)
    assert.equal(timing.ttfbMs, 6100, '6.1s of waiting is a different bug from 6.1s of render')
    assert.equal(timing.domContentLoadedMs, 6400)
    assert.equal(timing.transferKb, 2)
  })

  test('a window with no navigation entry reports nothing rather than zeroes', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    win.performance = { getEntriesByType: () => [] }
    assert.equal(obs.snapshot(win).timing, undefined)
  })

  test('a performance API that throws does not take the snapshot with it', () => {
    const obs = loadObserve()
    const win = fakeWindow()
    win.performance = { getEntriesByType: () => { throw new Error('nope') } }
    const snap = obs.snapshot(win)
    assert.equal(snap.timing, undefined)
    assert.deepEqual(snap.responses, [], 'the rest of the snapshot must still be there')
  })
})
