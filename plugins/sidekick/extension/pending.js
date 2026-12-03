// extension/pending.js — which of your own messages nobody has read yet.
//
// A user message lives in two places before an agent ever sees it: the panel renders it optimistically
// the instant you press Enter (the bridge deliberately does not echo user messages back), and the
// bridge holds its id in `session.queue` until a `poll` takes it. Those two facts have to be joined up
// on this side, because nothing else can: the bridge knows ids, the panel knows bubbles.
//
// Why it matters at all: nothing forces an agent to be polling. If the loop has stopped, or is busy on
// an earlier turn, a message sits in the queue indefinitely — and until this existed, that looked
// exactly like an agent that had read it and gone quiet. The tag is the difference between "not read
// yet" and "read, no answer", which are opposite problems with opposite fixes.
//
// Split out of panel.js for the reason capture.js, pick.js, consent.js and scroll.js were: panel.js is
// an IIFE that needs `chrome.runtime` and a document, so nothing inside it can be tested. These are
// pure functions over a message list.
;(function (root) {
  'use strict'

  // Two distinct ways to be unread, and the tag must cover both:
  //
  //  1. No `id` — /api/msg has not answered yet, so the bridge has not even acknowledged it. The
  //     optimistic bubble is rendered before that round trip completes, which is the whole point of
  //     rendering optimistically.
  //  2. An `id` that is still in the queue — acknowledged, stored, and waiting for a poll.
  //
  // Deliberately not derived from the session status. `working` means *some* turn is in flight, which
  // says nothing about this message: a message sent while the agent is mid-answer on the previous one
  // is both queued and concurrent with a working status.
  function isPending(message, queue) {
    // A run-notice or analysis-request queues the same way a typed message does (see
    // bridge/state.js appendMessage), and is just as capable of sitting unread if nothing is
    // polling — so it gets the same tag. A run-notice with nothing needing judgment is not queued
    // at all (see finishRun's `pending.length` check), so `queue.includes` below is already false
    // for it — no special-casing needed here beyond allowing the role through.
    if (!message || !['user', 'run-notice', 'analysis-request'].includes(message.role)) return false
    if (!message.id) return true
    return Array.isArray(queue) && queue.includes(message.id)
  }

  // Attach the id (and real seq) /api/msg answered with to the newest user bubble that has none.
  //
  // Newest-first, not oldest-first. Send two messages in quick succession and both bubbles exist
  // before either POST resolves; responses can also land out of order. Scanning from the end and
  // taking the first id-less bubble pairs each answer with the most recent unacknowledged send, which
  // is the only ordering that cannot leave the *last* bubble permanently id-less — and a permanently
  // id-less bubble is a pending tag that never comes down.
  //
  // `seq` is optional so existing callers that only ever cared about the id keep working. Stamping it
  // is what lets message-order.js's sort place this bubble correctly once it stops being the newest
  // thing in the transcript — without it the bubble would carry its placeholder seq forever and a
  // later turn's own output could sort ahead of it.
  //
  // Mutates in place: `state.messages` is the panel's own array and the render reads it directly.
  // Returns the message it stamped, or null, so a caller can tell a no-op from a hit.
  function stampSentId(messages, id, seq) {
    if (!id || !Array.isArray(messages)) return null
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]
      if (m && m.role === 'user' && !m.id) {
        m.id = id
        if (typeof seq === 'number') m.seq = seq
        return m
      }
    }
    return null
  }

  // How many bubbles are currently tagged. Not used by the panel; it exists so a test can assert on
  // the whole list in one call rather than looping, and so the count is defined in one place if the
  // header ever wants to show it.
  const pendingCount = (messages, queue) =>
    (Array.isArray(messages) ? messages : []).filter((m) => isPending(m, queue)).length

  root.DEV_CHAT_PENDING = { isPending, stampSentId, pendingCount }
})(globalThis)
