// plugins/sidekick/verify/fixture-probe.js
// A probe contribution for live-check's fixture: proves a project file loads after probe.js in the
// MAIN world, registers, runs on a pick, and reaches `sidekick context --extra` through the bridge.
;(function () {
  'use strict'
  if (!window.DEV_CHAT_PROBE || typeof window.DEV_CHAT_PROBE.contribute !== 'function') return
  window.DEV_CHAT_PROBE.contribute('fixture', {
    scope: 'element',
    collect: ({ node, contextValues }) => ({ tag: node && node.tagName, contextValues: contextValues.length })
  })
})()
