// plugins/sidekick/probes/catalogue/next-router.js — `probes: ['sidekick:next-router']`
// Next.js's router state for a pick (element scope).
//   App Router: the nearest PathnameContext, PathParamsContext and SearchParamsContext providers up the fiber
//   chain. Their values are a string, a params object and URLSearchParams, so they are found by the contexts'
//   displayName (Next sets it in development; captured from 14.2 and 16.2), not by shape.
//   Pages Router: window.next.router, checked first (window.next has no appDir there).
;(function () {
  'use strict'
  const MAX_FIBER_DEPTH = 400
  const NAMES = { PathnameContext: 'pathname', PathParamsContext: 'params', SearchParamsContext: 'searchParams' }

  // A provider fiber's context name. React 19 renders the context itself as the provider; 16–18 render
  // { $$typeof: provider, _context }. A consumer has no `value` prop, so it never counts.
  function providerName (fiber) {
    try {
      const props = fiber.memoizedProps
      if (!props || !Object.prototype.hasOwnProperty.call(props, 'value')) return null
      const type = fiber.type
      const ctx = type && typeof type === 'object' ? (type._context || type) : null
      return (ctx && typeof ctx.displayName === 'string' && ctx.displayName) || null
    } catch {
      return null
    }
  }

  function appRouterValues (fiber) {
    const found = {}
    let f = fiber
    for (let depth = 0; f && depth < MAX_FIBER_DEPTH; depth += 1) {
      const key = NAMES[providerName(f)]
      if (key && !(key in found)) found[key] = f.memoizedProps.value
      try { f = f.return } catch { break }
    }
    return found
  }

  function plainParams (sp) {
    try {
      return sp && typeof sp.entries === 'function' ? Object.fromEntries(sp.entries()) : (sp || {})
    } catch {
      return {}
    }
  }

  function collect ({ fiber = null } = {}, win = typeof window !== 'undefined' ? window : undefined) {
    const next = win && win.next
    // window.next decides the router: Next 13+ mounts PathnameContext and its siblings in the Pages Router
    // too (for next/navigation's hooks), so the contexts alone can't tell the two apart.
    const r = next && next.appDir !== true ? next.router : null
    if (r && typeof r.pathname === 'string') return { router: 'pages', pathname: r.pathname, asPath: r.asPath, query: r.query || {}, locale: r.locale }
    const found = appRouterValues(fiber)
    if ('pathname' in found || (next && next.appDir === true)) {
      const named = 'pathname' in found
      return {
        router: 'app',
        pathname: named ? found.pathname : (win && win.location ? win.location.pathname : null),
        params: found.params || {},
        searchParams: plainParams(found.searchParams),
        ...(named ? {} : { note: 'no PathnameContext above the pick (a production build has no context names)' })
      }
    }
    return undefined
  }

  const api = { providerName, NAMES, collect }
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api
  if (typeof window !== 'undefined' && window.DEV_CHAT_PROBE && typeof window.DEV_CHAT_PROBE.contribute === 'function') {
    window.DEV_CHAT_PROBE.contribute('next-router', { scope: 'element', collect: (args) => collect(args) })
  }
})()
