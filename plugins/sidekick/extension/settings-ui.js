// plugins/sidekick/extension/settings-ui.js
// The panel's Settings view (Plan 17, HANDOFF decision 36), as a pure string function — split from
// panel.js for the reason record-ui.js was: panel.js needs chrome.runtime and a live document, so
// nothing inside it can be tested outside a browser.
//
// A list, one row per setting, like the recordings list; the first is the screen recording switch. The
// locked reason comes from the bridge (the project's config), so it is escaped like any other text.
;(function (root) {
  'use strict'

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  // Ruling 20's copy.
  const SETTINGS = [{
    key: 'screenRecording',
    label: 'Screen recording',
    help: 'Records this tab for session exports and run replays. Off: nothing is recorded until you turn it back on.',
    fallback: true
  }]

  function renderSettings({ settings = {}, locked = {}, saving = false } = {}) {
    const rows = SETTINGS.map((s) => {
      const on = typeof settings[s.key] === 'boolean' ? settings[s.key] : s.fallback
      const lockedWhy = locked && locked[s.key]
      const disabled = saving || Boolean(lockedWhy)
      return '<li class="setting">' +
        `<div class="setting-row"><span class="setting-label">${escape(s.label)}</span>` +
        `<button class="switch${on ? ' on' : ''}" role="switch" aria-checked="${on}" data-setting="${s.key}"${disabled ? ' disabled' : ''}>${on ? 'On' : 'Off'}</button></div>` +
        `<div class="setting-help">${escape(s.help)}</div>` +
        (lockedWhy ? `<div class="setting-locked">${escape(lockedWhy)}</div>` : '') +
        '</li>'
    }).join('')
    return '<div class="settings">' +
      '<div class="settings-head"><span>Settings</span><button class="settings-close" data-settings-close title="Back to the chat">✕</button></div>' +
      `<ul class="settings-list">${rows}</ul></div>`
  }

  root.DEV_CHAT_SETTINGS_UI = { renderSettings }
})(globalThis)
