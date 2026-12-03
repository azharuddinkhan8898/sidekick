// plugins/sidekick/extension/session-config.js
// Per-session values for the page side: which window arrays are analytics layers, which globals hold
// server data, which attribute is the test id, the project's name, and the screen recording's settings. `sidekick launch` overwrites this
// file in the generated extension with the session's values (cli/launch/extension.js); this copy holds
// the defaults, so the source extension and the tests see the same shape. Listed first in the MAIN
// document_start entry and first in the isolated entry: both worlds read it, and neither can see the
// other's globals.
;(function (root) {
  'use strict'
  root.DEV_CHAT_SESSION_CONFIG = {
    project: '',
    dataLayers: ['dataLayer'],
    serverGlobals: [],
    testIdAttribute: 'data-testid',
    replay: { enabled: true, mask: [], block: [], recId: '' }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
