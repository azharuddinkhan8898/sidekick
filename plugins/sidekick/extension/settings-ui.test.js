// plugins/sidekick/extension/settings-ui.test.js
// settings-ui.js assigns to globalThis and touches no DOM, so it runs with no browser — the same
// sandbox load panel-consent.test.js uses.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

function loadSettingsUi() {
  const src = fs.readFileSync(path.join(__dirname, 'settings-ui.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_SETTINGS_UI, 'settings-ui.js did not set DEV_CHAT_SETTINGS_UI')
  return sandbox.DEV_CHAT_SETTINGS_UI
}

const HELP = 'Records this tab for session exports and run replays. Off: nothing is recorded until you turn it back on.'

describe('the Settings view (Plan 17)', () => {
  test('renders the switch on and off with ruling 20\'s copy', () => {
    const { renderSettings } = loadSettingsUi()
    const on = renderSettings({ settings: { screenRecording: true }, locked: { screenRecording: null } })
    assert.match(on, /<div class="settings-head">[^]*Settings[^]*data-settings-close/)
    assert.match(on, /<li class="setting">/)
    assert.match(on, /Screen recording/)
    assert.ok(on.includes(HELP))
    assert.match(on, /<button[^>]*role="switch"[^>]*aria-checked="true"[^>]*data-setting="screenRecording"[^>]*>On<\/button>/)
    assert.doesNotMatch(on, /disabled/)
    assert.doesNotMatch(on, /setting-locked/)
    const off = renderSettings({ settings: { screenRecording: false }, locked: {} })
    assert.match(off, /aria-checked="false"[^>]*>Off<\/button>/)
  })

  test('a locked setting is disabled and shows its reason, escaped', () => {
    const { renderSettings } = loadSettingsUi()
    const html = renderSettings({ settings: { screenRecording: true }, locked: { screenRecording: 'off in <config> & "x"' } })
    assert.match(html, /<button[^>]*data-setting="screenRecording"[^>]*disabled/)
    assert.ok(html.includes('<div class="setting-locked">off in &lt;config&gt; &amp; &quot;x&quot;</div>'))
  })

  test('saving disables the switch', () => {
    const { renderSettings } = loadSettingsUi()
    assert.match(renderSettings({ settings: { screenRecording: true }, locked: {}, saving: true }), /<button[^>]*data-setting="screenRecording"[^>]*disabled/)
  })

  test('no settings yet reads as the defaults', () => {
    const { renderSettings } = loadSettingsUi()
    assert.match(renderSettings({}), /aria-checked="true"/)
  })
})
