// plugins/sidekick/extension/session-actions.js
// What the user did while just using the app, recording or not (HAR spec §3.5, Plan 13). A session HAR
// needs actions to line its calls up with, and recorded steps exist only while recording.
//
// Its own record.js recorder, installed once per document and never stopped by recording: the same verbs,
// labels and passive listeners as a recording, but its `send` posts `session-action`, never `record-step`.
// While recording, both recorders run; neither cancels or delays an event, so the page sees no difference.
// A full page load starts this script fresh, so each document begins with a `load` action.
;(function (root) {
  'use strict'

  function start({ install, navigateStep, doc, win, isOurs, send, href }) {
    const recorder = install({ doc, win, isOurs, send })
    // Dated by the document's navigation start, not by when the panel got going (after document_idle and a
    // port round trip): the document request, its assets and the app's first calls belong to this load.
    const origin = win && win.performance && Number(win.performance.timeOrigin)
    send({ ...navigateStep(href, 'load', 0), wallTs: origin > 0 ? Math.round(origin) : Date.now() })
    return {
      stop() {
        if (recorder && typeof recorder.stop === 'function') recorder.stop()
      }
    }
  }

  root.DEV_CHAT_SESSION_ACTIONS = { start }
})(globalThis)
