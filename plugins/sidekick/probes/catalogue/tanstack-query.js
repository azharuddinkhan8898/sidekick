// plugins/sidekick/probes/catalogue/tanstack-query.js — `probes: ['sidekick:tanstack-query']`
// TanStack Query's cache on a pick (page scope), one row per query. QueryClientProvider's value is the
// QueryClient itself, recognised by two of its methods: its fields are private, so it has no own keys.
;(function () {
  'use strict'
  const MAX_QUERIES = 50

  function isClient (value) {
    try {
      return Boolean(value) && typeof value === 'object' && typeof value.getQueryCache === 'function' && typeof value.getDefaultOptions === 'function'
    } catch {
      return false
    }
  }

  function errorText (error) {
    if (!error) return null
    try { return String(error.message || error) } catch { return '<unprintable error>' }
  }

  function collect ({ contextValues = [] } = {}) {
    const client = contextValues.find(isClient)
    if (!client) return undefined
    return client.getQueryCache().getAll().slice(0, MAX_QUERIES).map((query) => {
      const state = query.state || {}
      return {
        queryKey: query.queryKey,
        status: state.status,
        fetchStatus: state.fetchStatus,
        dataUpdatedAt: state.dataUpdatedAt,
        error: errorText(state.error),
        data: state.data
      }
    })
  }

  const api = { isClient, collect, MAX_QUERIES }
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api
  if (typeof window !== 'undefined' && window.DEV_CHAT_PROBE && typeof window.DEV_CHAT_PROBE.contribute === 'function') {
    window.DEV_CHAT_PROBE.contribute('tanstack-query', { scope: 'page', collect })
  }
})()
