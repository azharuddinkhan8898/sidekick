// extension/observe.js
// MAIN world, document_start. The producers that runtime.js does not own, kept separate so neither
// file grows past the size where it can be held in mind at once.
//
// Why shapes and not bodies: a 200 response body is the largest thing on the wire and the most
// likely to hold customer data, so runtime.js deliberately keeps bodies only for failures. That can cost
// a real answer — "todoDetails: []" and "todoDetails missing" render identically as
// an empty table but mean completely different things, and only one of them is a bug. A shape is a
// few dozen bytes, holds no values, and settles it outright.
;(function (root) {
  'use strict'

  const INSTALLED = '__devChatObserveInstalled'
  const STORE = '__devChatObserveStore'
  const LIMITS = { responses: 40, clicks: 30 }
  const MAX_KEYS = 40
  const MAX_CLICK_TEXT = 60

  function storeFor(win) {
    if (!win[STORE]) win[STORE] = { responses: [], clicks: [] }
    return win[STORE]
  }

  // The same rule the contexts section follows: shape, never content. Booleans and numbers survive
  // because "loading: false" and "totalRecords: 0" are frequently the whole answer.
  function shapeOf(value) {
    if (value === null) return null
    if (Array.isArray(value)) return `<arr:${value.length}>`
    const type = typeof value
    if (type === 'string') return `<str:${value.length}>`
    if (type === 'number' || type === 'boolean') return value
    if (type === 'object') return `<obj:${Object.keys(value).length} keys>`
    return `<${type}>`
  }

  function shapeOfJson(text) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      // An HTML error page or a redirect body. Saying so beats reporting `{}` for something that was
      // never JSON in the first place.
      return '<non-json>'
    }
    if (parsed === null || typeof parsed !== 'object') return shapeOf(parsed)
    if (Array.isArray(parsed)) return `<arr:${parsed.length}>`
    const out = {}
    for (const key of Object.keys(parsed).slice(0, MAX_KEYS)) out[key] = shapeOf(parsed[key])
    return out
  }

  function push(list, entry, cap) {
    list.push(entry)
    if (list.length > cap) list.splice(0, list.length - cap)
  }

  function recordResponse(win, { method, url, status, text }) {
    push(storeFor(win).responses, { method, url, status, shape: shapeOfJson(text) }, LIMITS.responses)
  }

  function recordClick(win, { selector, text, ts }) {
    push(storeFor(win).clicks, { selector, text, ts }, LIMITS.clicks)
  }

  // Navigation timing turns "this took 6.3s" into "6.3s of which 6.1 was waiting on the server",
  // which is a different bug from 6.3s of render.
  function timingOf(win) {
    try {
      const nav = win.performance && win.performance.getEntriesByType('navigation')[0]
      if (!nav) return undefined
      return {
        ttfbMs: Math.round(nav.responseStart - nav.requestStart),
        domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
        loadMs: Math.round(nav.loadEventEnd),
        transferKb: Math.round((nav.transferSize || 0) / 1024)
      }
    } catch {
      return undefined
    }
  }

  function snapshot(win) {
    const target = win || root
    const store = storeFor(target)
    return {
      responses: store.responses.slice(),
      clicks: store.clicks.slice(),
      timing: timingOf(target)
    }
  }

  // What the user did just before the thing they are asking about. "Why did the payment fail" is a
  // much easier question when the three clicks that led to it are in the payload.
  function selectorFor(el) {
    const attr = (root.DEV_CHAT_SESSION_CONFIG && root.DEV_CHAT_SESSION_CONFIG.testIdAttribute) || 'data-testid'
    const testId = el.getAttribute && el.getAttribute(attr)
    if (testId) return `[${attr}="${testId}"]`
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`
  }

  function install(win) {
    const target = win || root
    if (target[INSTALLED]) return storeFor(target)
    const store = storeFor(target)
    try {
      // Capture phase, so a handler that stops propagation cannot hide the click from the trail.
      target.addEventListener('click', (event) => {
        const el = event && event.target
        if (!el || !el.tagName) return
        recordClick(target, {
          selector: selectorFor(el),
          text: String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CLICK_TEXT),
          ts: Date.now()
        })
      }, true)
    } catch {
      // A page that defeats the click tap still gets responses and timing.
    }
    target[INSTALLED] = true
    return store
  }

  root.DEV_CHAT_OBSERVE = { install, snapshot, shapeOfJson, shapeOf, recordResponse, recordClick, LIMITS }

  // Self-install when loaded as a content script, guarded the same way runtime.js is so the test
  // harness — which loads this into a bare object — does not trip over it.
  if (root && typeof root.addEventListener === 'function' && root.document) install(root)
})(globalThis)
