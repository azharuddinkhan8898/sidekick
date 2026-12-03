// plugins/sidekick/extension/router.js
// Reads the route state that never reaches the URL.
//
// Apps branch on it often — e.g. a TodoDetailsPage that decides whether to show completed items from
// `location.state?.hideCompleted`, which no amount of looking at the address bar will reveal.
//
// react-router-dom v5 delegates to the `history` v4 package, which calls
// window.history.pushState({key, state}, ...); react-router v6/v7 push {usr, key, idx}. Both are read.
// So the state is on a *browser* API rather than a page expando — the one piece of React's world
// readable from the isolated world, with no fiber walk and no MAIN round trip. It is therefore
// available on every message, picked element or not. What it posts is bounded by plain() (plain.js,
// loaded before this file): the state is the app's, and can be anything.
;(function (root) {
  'use strict'

  function read(win) {
    const target = win || root
    let raw
    try {
      raw = target.history && target.history.state
    } catch {
      // Some embedding contexts throw on access rather than returning null.
      return undefined
    }
    if (raw == null) return undefined

    let length
    try {
      length = target.history.length
    } catch { /* optional */ }

    // react-router v6/v7 store {usr, key, idx}; the `history` v4 package that react-router 5 uses
    // stores {key, state}. Anything else pushed state directly and is reported as-is. Either way the
    // value is the app's, so it goes through plain(): Next's App Router puts whole internal trees here.
    const flatten = (value) => (root.DEV_CHAT_PLAIN ? root.DEV_CHAT_PLAIN.plain(value) : value)
    let state
    let key
    let idx
    if (typeof raw === 'object' && 'usr' in raw) {
      state = raw.usr
      key = raw.key
      idx = raw.idx
    } else if (typeof raw === 'object' && ('state' in raw || 'key' in raw)) {
      state = raw.state
      key = raw.key
    } else {
      state = raw
    }
    if (state == null && key === undefined) return undefined

    return {
      ...(key !== undefined ? { key } : {}),
      ...(typeof idx === 'number' ? { idx } : {}),
      ...(state != null ? { state: flatten(state) } : {}),
      ...(typeof length === 'number' ? { length } : {})
    }
  }

  root.DEV_CHAT_ROUTER = { read }
})(globalThis)
