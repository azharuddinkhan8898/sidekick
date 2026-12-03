// plugins/sidekick/probes/catalogue/next-intl.js — `probes: ['sidekick:next-intl']`
// next-intl's locale and messages on a pick (page scope): the locale, the time zone, and each message
// namespace's keys. Never the messages themselves: they are long, and the keys are what code reads.
// Its provider is use-intl's IntlProvider; the value is { locale, messages, timeZone, formatters, cache, … }.
;(function () {
  'use strict'
  const MAX_NAMESPACES = 40
  const MAX_KEYS = 100

  function isIntl (value) {
    try {
      return Boolean(value) && typeof value === 'object' && typeof value.locale === 'string' &&
        'messages' in value && 'timeZone' in value && 'formatters' in value
    } catch {
      return false
    }
  }

  // Dotted leaf keys (`errors.offline`), as code passes them to t().
  function keysOf (node, prefix = '', out = []) {
    if (out.length >= MAX_KEYS) return out
    let keys = null
    try { keys = node && typeof node === 'object' ? Object.keys(node) : null } catch { keys = null }
    if (!keys) {
      if (prefix) out.push(prefix)
      return out
    }
    for (const k of keys) {
      let child
      try { child = node[k] } catch { continue }
      keysOf(child, prefix ? `${prefix}.${k}` : k, out)
    }
    return out
  }

  function collect ({ contextValues = [] } = {}) {
    const intl = contextValues.find(isIntl)
    if (!intl) return undefined
    const messages = intl.messages && typeof intl.messages === 'object' ? intl.messages : {}
    const namespaces = {}
    for (const ns of Object.keys(messages).slice(0, MAX_NAMESPACES)) namespaces[ns] = keysOf(messages[ns]).slice(0, MAX_KEYS)
    return { locale: intl.locale, timeZone: intl.timeZone || null, messages: namespaces }
  }

  const api = { isIntl, keysOf, collect }
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api
  if (typeof window !== 'undefined' && window.DEV_CHAT_PROBE && typeof window.DEV_CHAT_PROBE.contribute === 'function') {
    window.DEV_CHAT_PROBE.contribute('next-intl', { scope: 'page', collect })
  }
})()
