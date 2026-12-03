// extension/message-order.js — the true order to render the transcript in.
//
// `state.messages` is built by two independent writers racing each other: `send()` pushes the
// user's own bubble to the array the instant Enter is pressed (synchronous, no round trip), while
// agent replies and status notes arrive later through the bridge's long-poll relay and get pushed
// whenever that delivery happens to land. Insertion order therefore reflects *when each write
// happened to run*, not the conversation's real order — so a message sent while an earlier turn is
// still being worked on can end up pushed before that turn's own status notes or reply arrive,
// leaving the earlier turn's output stranded after a bubble that was actually sent later.
//
// The server already has a true order: every message gets a monotonic `seq` from
// `state.js#appendMessage`, assigned in the order the bridge actually received or produced it. This
// sorts the panel's copy back into that order before each render, without touching the underlying
// array — `stampSentId`'s newest-first scan and `collectLiveNotes`'s backward scan both depend on
// push order, not seq order, so mutating `state.messages` itself would break them.
;(function (root) {
  'use strict'

  // A message not yet acknowledged by the bridge has no real seq (panel.js seeds it as -1). It is,
  // by definition, the newest thing in the transcript — nothing already carrying a real seq can have
  // happened after a send this panel has not even finished POSTing yet — so it sorts after every
  // assigned message, ordered against its own kind by the stable sort below.
  const rank = (m) => (m && typeof m.seq === 'number' && m.seq >= 0 ? m.seq : Infinity)

  // Stable regardless of engine guarantees: ties (unassigned messages, or — in principle — a
  // duplicated seq) keep their original relative position rather than whatever order a non-stable
  // sort would leave them in.
  function sortMessages(messages) {
    const arr = Array.isArray(messages) ? messages : []
    return arr
      .map((m, index) => ({ m, index }))
      .sort((a, b) => rank(a.m) - rank(b.m) || a.index - b.index)
      .map((entry) => entry.m)
  }

  root.DEV_CHAT_ORDER = { sortMessages }
})(globalThis)
