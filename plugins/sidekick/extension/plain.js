// plugins/sidekick/extension/plain.js
// Flattens page-owned values into something postMessage can structured-clone. Loaded wherever a
// page-owned value is posted: runtime.js (MAIN, document_start), probe.js and the project's probe
// contributions (MAIN, document_idle), router.js (isolated). Each world has its own copy of this
// global — the worlds cannot see each other's.
//
// postMessage structured-clones its argument, and the page's own objects are not built for that
// trip: an analytics data layer entry routinely carries the HTMLDivElement that triggered the event, and
// a DOM node cannot be cloned. The throw is synchronous and takes the WHOLE payload with it. Left
// unhandled, that is an entire session in which every message reads `recorder: UNAVAILABLE` with
// console lines and requests sitting in the store, unreachable.
//
// So nothing the page owns is posted by reference. It is flattened to primitives first, and what
// cannot survive the trip is named rather than dropped: `<div>` is a useful thing to find in a
// payload, and a silently missing key is not.
;(function (root) {
  'use strict'
  const LIMITS = { text: 300, depth: 6, keys: 60, items: 60 }

  const clip = (value, max = LIMITS.text) => {
    const s = String(value == null ? '' : value)
    return s.length > max ? `${s.slice(0, max)}…` : s
  }

  function safely(read) {
    try {
      const value = read()
      return value == null ? undefined : value
    } catch {
      return undefined
    }
  }

  // A getter that throws must cost one key, not the whole value.
  function plainKey(read) {
    try {
      return read()
    } catch {
      return '<unreadable>'
    }
  }

  function plain(value, depth, seen) {
    const at = depth || 0
    const visited = seen || new WeakSet()
    if (value === null || value === undefined) return value
    const type = typeof value
    if (type === 'string') return clip(value)
    if (type === 'number' || type === 'boolean') return value
    if (type === 'function') return '<fn>'
    if (type === 'symbol' || type === 'bigint') return clip(String(value))
    if (type !== 'object') return undefined

    // Named, never walked. A DOM node's own properties run to hundreds of keys and lead back into
    // the whole document; a Window leads everywhere there is.
    const node = safely(() => (typeof value.nodeType === 'number' ? `<${clip(value.nodeName || 'Node', 40)}>` : undefined))
    if (node) return node
    if (safely(() => value.window === value)) return '<Window>'

    if (at >= LIMITS.depth) return '<…>'
    if (visited.has(value)) return '<circular>'
    visited.add(value)
    try {
      if (Array.isArray(value)) {
        return value.slice(0, LIMITS.items).map((item) => plainKey(() => plain(item, at + 1, visited)))
      }
      const out = {}
      const keys = safely(() => Object.keys(value)) || []
      for (const key of keys.slice(0, LIMITS.keys)) {
        out[key] = plainKey(() => plain(value[key], at + 1, visited))
      }
      return out
    } finally {
      // Sibling branches may legitimately share an object; only an ancestor is a cycle.
      visited.delete(value)
    }
  }

  root.DEV_CHAT_PLAIN = { plain: (value) => plain(value), LIMITS }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DEV_CHAT_PLAIN
})(typeof globalThis !== 'undefined' ? globalThis : this)
