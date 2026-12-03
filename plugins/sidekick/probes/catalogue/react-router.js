// plugins/sidekick/probes/catalogue/react-router.js — `probes: ['sidekick:react-router']`
// The route an element sits under (element scope), from the context values nearest the pick:
//   v5: each <Route> re-provides the router context as { history, location, match } with its own match;
//   v6: RouteContext is { outlet, matches, … }, whose last match is the nearest route, and LocationContext
//       is { location, navigationType }.
;(function () {
  'use strict'
  const safe = (fn) => {
    try { return Boolean(fn()) } catch { return false }
  }
  const isV5 = (v) => safe(() => v && typeof v === 'object' && v.history && typeof v.history.push === 'function' &&
    v.location && typeof v.location.pathname === 'string' && 'match' in v)
  const isV6Route = (v) => safe(() => v && typeof v === 'object' && Array.isArray(v.matches) && 'outlet' in v)
  const isV6Location = (v) => safe(() => v && typeof v === 'object' && v.location && typeof v.location.pathname === 'string' && typeof v.navigationType === 'string')
  const locationOf = (l) => ({ pathname: l.pathname, search: l.search || '', hash: l.hash || '' })

  // A v6 route's full pattern: each matched route's own segment, joined (`/boards` + `:id` → `/boards/:id`).
  function patternOf (matches) {
    const parts = matches.map((m) => (m && m.route && m.route.path) || '').filter((p) => p && p !== '/').map((p) => p.replace(/^\/+|\/+$/g, ''))
    return `/${parts.join('/')}`
  }

  function collect ({ contextValues = [] } = {}) {
    const v5 = contextValues.find(isV5)
    if (v5) {
      const m = v5.match
      return { version: 5, location: locationOf(v5.location), route: m ? { path: m.path, url: m.url, params: m.params || {}, isExact: m.isExact } : null }
    }
    const route = contextValues.find(isV6Route)
    const loc = contextValues.find(isV6Location)
    if (!route && !loc) return undefined
    const matches = route ? route.matches : []
    const nearest = matches[matches.length - 1]
    return {
      version: 6,
      location: loc ? locationOf(loc.location) : null,
      route: nearest ? { path: patternOf(matches), url: nearest.pathname, params: nearest.params || {} } : null
    }
  }

  const api = { isV5, isV6Route, isV6Location, patternOf, collect }
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api
  if (typeof window !== 'undefined' && window.DEV_CHAT_PROBE && typeof window.DEV_CHAT_PROBE.contribute === 'function') {
    window.DEV_CHAT_PROBE.contribute('react-router', { scope: 'element', collect })
  }
})()
