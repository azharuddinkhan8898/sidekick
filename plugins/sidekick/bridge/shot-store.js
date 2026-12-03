// plugins/sidekick/bridge/shot-store.js
// Captured bytes waiting for a message id.
//
// The capture has to happen at pick time, for three reasons that all point the same way: it is the
// only moment the panel is already hidden (so no flicker), the page still looks the way it did when
// the user pointed at it, and the marker is certain to still be on the node.
//
// But at pick time there is no message yet, so there is no `<messageId>.el<N>.png` to write to. The
// bytes wait here for the few seconds until the user finishes typing and hits send.
//
// Capped and short-lived on purpose. A PNG of the page is the one thing redact.js cannot mask, so
// while these are in flight the only control available is not keeping them longer than needed.
// Once written, retention passes to evidence.js — pruned with their bundle, wiped by `reset`.
'use strict'

const MAX_ENTRIES = 4 // a couple of picks per message, and only the latest message matters
const TTL_MS = 5 * 60 * 1000 // long enough to outlive a slow turn, short enough not to be an archive

function createStore({ max = MAX_ENTRIES, ttlMs = TTL_MS, now = Date.now } = {}) {
  // Insertion-ordered, which is what makes "drop the oldest" a Map iteration rather than a sort.
  const entries = new Map()

  const expired = (entry) => now() - entry.ts > ttlMs

  function sweep() {
    let dropped = 0
    for (const [key, entry] of entries) {
      if (!expired(entry)) continue
      entries.delete(key)
      dropped += 1
    }
    return dropped
  }

  function hold(pickId, buffer) {
    sweep()
    entries.delete(pickId) // re-holding the same pick replaces it, and moves it to newest
    entries.set(pickId, { buffer, ts: now() })
    while (entries.size > max) entries.delete(entries.keys().next().value)
    return pickId
  }

  function peek(pickId) {
    const entry = entries.get(pickId)
    if (!entry) return null
    if (expired(entry)) { entries.delete(pickId); return null }
    return entry.buffer
  }

  function take(pickId) {
    const buffer = peek(pickId)
    if (buffer) entries.delete(pickId)
    return buffer
  }

  return { hold, take, peek, sweep, size: () => { sweep(); return entries.size } }
}

module.exports = { createStore, MAX_ENTRIES, TTL_MS }
