// plugins/sidekick/probes/catalogue/redux.js — `probes: ['sidekick:redux']`
// The Redux store's state on a pick (page scope). react-redux 6–9 put `{ store, … }` in a context value.
// react-redux 5 passes the store to <Provider> as a prop and hands it down through React's legacy context,
// which never appears in contextValues, so for 5 this walks fiber.return for a `store` prop.
;(function () {
  'use strict'
  const MAX_FIBER_DEPTH = 400

  function isStore (value) {
    try {
      return Boolean(value) && typeof value === 'object' && typeof value.getState === 'function' &&
        typeof value.dispatch === 'function' && typeof value.subscribe === 'function'
    } catch {
      return false
    }
  }

  function storeIn (read) {
    let store
    try { store = read() } catch { return undefined }
    return isStore(store) ? store : undefined
  }

  function findStore ({ fiber = null, contextValues = [] } = {}) {
    for (const value of contextValues) {
      const store = storeIn(() => value && value.store)
      if (store) return store
    }
    let f = fiber
    for (let depth = 0; f && depth < MAX_FIBER_DEPTH; depth += 1) {
      const current = f
      const store = storeIn(() => current.memoizedProps && current.memoizedProps.store)
      if (store) return store
      try { f = f.return } catch { return undefined }
    }
    return undefined
  }

  function collect (args) {
    const store = findStore(args)
    return store ? store.getState() : undefined
  }

  const api = { isStore, findStore, collect }
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api
  if (typeof window !== 'undefined' && window.DEV_CHAT_PROBE && typeof window.DEV_CHAT_PROBE.contribute === 'function') {
    window.DEV_CHAT_PROBE.contribute('redux', { scope: 'page', collect })
  }
})()
