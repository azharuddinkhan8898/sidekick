// plugins/sidekick/extension/session.js — loaded into sw.js with importScripts, and by its tests.
// The bridge port is per session: `sidekick launch` writes it to session.json beside this file. The
// worker reads it once (retrying after a failure) instead of hard-coding 4599 — so the code files
// stay byte-identical across sessions, and a stale cached worker can't carry an old port.
;(function (root) {
  'use strict'
  function createSessionLoader({ fetchImpl, url }) {
    let pending = null
    function load() {
      if (!pending) {
        pending = Promise.resolve()
          .then(() => fetchImpl(url))
          .then((res) => res.json())
          .then((s) => {
            if (!s || !Number.isInteger(s.port)) throw new Error('session.json has no port')
            return { port: s.port, name: String(s.name || ''), base: `http://127.0.0.1:${s.port}` }
          })
          .catch((err) => {
            pending = null
            throw err
          })
      }
      return pending
    }
    return { load }
  }
  root.SIDEKICK_SESSION = { createSessionLoader }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.SIDEKICK_SESSION
})(typeof globalThis !== 'undefined' ? globalThis : this)
