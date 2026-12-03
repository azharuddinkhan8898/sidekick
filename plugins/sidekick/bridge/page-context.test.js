// plugins/sidekick/bridge/page-context.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('vm')
const { pageContext } = require('./page-context')

// page.evaluate runs the function in a window: here a vm context with runtime.js's handshake answered
// the way runtime.js answers it (same window, `runtime-result`, the token echoed).
function fakePage({ runtime, answer = true, throws = false } = {}) {
  return {
    url: () => 'http://a.test/en/overview',
    title: async () => 'Overview',
    evaluate: async (fn, arg) => {
      if (throws) throw new Error('Execution context was destroyed')
      const listeners = []
      const win = {
        innerWidth: 1280,
        innerHeight: 720,
        location: { href: 'http://a.test/en/overview' },
        document: { title: 'Overview' },
        addEventListener: (type, l) => listeners.push(l),
        removeEventListener: (type, l) => listeners.splice(listeners.indexOf(l), 1),
        postMessage: (data) => {
          if (!answer || data.type !== 'runtime') return
          setTimeout(() => {
            for (const l of listeners.slice()) l({ source: win, data: { channel: 'devchat', type: 'runtime-result', token: data.token, runtime } })
          }, 5)
        }
      }
      win.window = win
      const ctx = vm.createContext({ window: win, setTimeout, clearTimeout, Date, Math, Promise, JSON })
      // Playwright hands back a serialised copy, never the page's own objects.
      const value = await vm.runInContext(`(${fn.toString()})`, ctx)(arg)
      return JSON.parse(JSON.stringify(value))
    }
  }
}

test('returns url, title, viewport, analytics and serverData, never storage', async () => {
  const runtime = { analytics: { appDataLayer: [{ event: 'x' }] }, serverData: { __APP_DATA__: { a: 1 } }, storage: { local: { token: 's' } }, console: [] }
  const ctx = await pageContext(fakePage({ runtime }), { now: () => 42 })
  assert.deepEqual(ctx, {
    takenAt: 42,
    page: { url: 'http://a.test/en/overview', title: 'Overview', viewport: { width: 1280, height: 720 } },
    analytics: runtime.analytics,
    serverData: runtime.serverData
  })
})

test('a page that throws gives just the page fields; no runtime answer gives them too', async () => {
  assert.deepEqual(await pageContext(fakePage({ throws: true }), { now: () => 1 }),
    { takenAt: 1, page: { url: 'http://a.test/en/overview', title: '', viewport: null } })
  const quiet = await pageContext(fakePage({ answer: false }), { now: () => 2, timeoutMs: 30 })
  assert.deepEqual(quiet, { takenAt: 2, page: { url: 'http://a.test/en/overview', title: 'Overview', viewport: { width: 1280, height: 720 } } })
})
