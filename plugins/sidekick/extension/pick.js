// plugins/sidekick/extension/pick.js
// Element identity for screenshots.
//
// The launcher takes the picture, but it never has the node — it only ever sees a *description* of
// what the user clicked. Re-deriving the node from that description is where this feature goes
// wrong: a generated selector can match the wrong todo card out of six identical ones, and a
// saved rectangle is only correct until the page reflows. Both fail silently, producing a crisp
// picture of something the user never selected.
//
// So identity is established here, in the one place that holds the live reference, by stamping a
// nonce the launcher can target exactly. A React re-render that replaces the node takes the
// attribute with it — which is the point: the locator then matches nothing and the capture fails
// closed instead of guessing.
//
// Same shape as the existing data-devchat-probe handshake in panel.js: stamp, use, unstamp.
;(function (g) {
  'use strict'

  const PICK_ATTR = 'data-devchat-pick'

  // Held so release() can find the node again. Strong refs, but the map is emptied on every send.
  const nodes = new Map()

  const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

  function stamp(el) {
    const id = newId()
    el.setAttribute(PICK_ATTR, id)
    nodes.set(id, el)
    return id
  }

  // Only removes markers still holding *our* id. If something else has since written to the
  // attribute, that belongs to a later pick and stripping it would break that capture instead.
  function release(ids) {
    let removed = 0
    for (const id of ids || []) {
      const node = nodes.get(id)
      if (node && node.getAttribute && node.getAttribute(PICK_ATTR) === id) {
        node.removeAttribute(PICK_ATTR)
        removed += 1
      }
      nodes.delete(id)
    }
    return removed
  }

  g.DEV_CHAT_PICK = { PICK_ATTR, stamp, release, size: () => nodes.size }
})(globalThis)
