// plugins/sidekick/extension/panel-composer.test.js
// Plan 17: the card order, the Auto/Ask select and the Settings view, run for real like
// panel-exports.test.js — the isolated-world content scripts in a headless page, with a fake port
// answered from a table.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { chromium } = require('../cli/launch/playwright').getChromium()
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))
const ISOLATED = MANIFEST.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js

// The fake extension: answers bridgeCall from window.__reply[type], records everything in window.__sent
// and every chrome.storage.local.set in window.__stored.
const FAKE_CHROME = () => {
  window.__sent = []
  window.__reply = {}
  window.__stored = []
  const listeners = []
  window.__portEmit = (msg) => listeners.forEach((fn) => fn(msg))
  const port = {
    onMessage: { addListener: (fn) => listeners.push(fn), removeListener: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      window.__sent.push(JSON.parse(JSON.stringify(msg)))
      const answer = window.__reply[msg.type]
      if (!answer) return
      const res = typeof answer === 'function' ? answer(msg.body) : answer
      setTimeout(() => window.__portEmit({ type: `${msg.type}-result`, reqId: msg.reqId, ok: res.ok !== false, status: res.status || 200, body: res.body || {} }), 0)
    }
  }
  window.chrome = {
    runtime: { connect: () => port, onMessage: { addListener: () => {} }, sendMessage: () => {} },
    storage: {
      local: { get: (keys, cb) => cb({}), set: (items) => { window.__stored.push(JSON.parse(JSON.stringify(items))) } },
      session: { get: (keys, cb) => cb && cb({}), set: () => {} }
    },
    downloads: { download: () => {} }
  }
}

const user = (seq, text) => ({ role: 'user', id: `u${seq}`, seq, text, polled: true })
const card = (seq, driveId, decision, description = 'Open the menu') => ({ role: 'consent', seq, driveId, action: 'click', description, decision })
const agent = (seq, text) => ({ role: 'agent', seq, text })

describe('the composer and the panel\'s controls (Plan 17)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`

  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })

  async function boot(snapshot = {}, { beforeSnapshot } = {}) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    if (beforeSnapshot) await page.evaluate(beforeSnapshot)
    await page.evaluate((snap) => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [], ...snap }), snapshot)
    // The panel starts as the collapsed rail; a click on it opens it.
    await page.click(shadow('.wrap.collapsed'))
    await page.waitForSelector(shadow('[data-el="input"]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t), type)
  const reply = (type, value) => page.evaluate(([t, v]) => { window.__reply[t] = v }, [type, value])
  // -1 when a comes before b in the body, 1 when after, 0 when either is missing.
  const order = (a, b) => page.evaluate(([sa, sb]) => {
    const body = document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="body"]')
    const x = body.querySelector(sa)
    const y = body.querySelector(sb)
    if (!x || !y) return 0
    return x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
  }, [a, b])

  // ---- Task 3: a card waiting for an answer shows below the turn's progress (ruling 12) ----

  test('a pending card renders after the working bubble', async () => {
    await boot({ status: 'working', messages: [user(1, 'click it'), card(2, 'd1', 'pending')], activity: [{ tool: 'Bash', input: 'sidekick click e1', ts: 1 }] })
    assert.equal(await order('.typing', '.consent'), -1)
  })

  test('a decided card stays in transcript order', async () => {
    await boot({ status: 'working', messages: [user(1, 'click it'), card(2, 'd1', 'allowed')], activity: [{ tool: 'Bash', input: 'sidekick click e1', ts: 1 }] })
    assert.equal(await order('.consent.done', '.typing'), -1)
  })

  test('two pending cards keep their order, both last', async () => {
    await boot({ status: 'working', messages: [user(1, 'go'), card(2, 'd1', 'pending', 'first card'), card(3, 'd2', 'pending', 'second card')] })
    const texts = await page.evaluate(() => {
      const body = document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="body"]')
      return [...body.children].map((el) => el.matches('.consent') ? el.querySelector('.consent-body').textContent : el.querySelector('.typing') ? 'working' : 'other')
    })
    assert.deepEqual(texts.slice(-3), ['working', 'first card', 'second card'])
  })

  test('with nothing working, a pending card is still last', async () => {
    await boot({ status: 'idle', messages: [user(1, 'go'), card(2, 'd1', 'pending'), agent(3, 'I asked to click.')] })
    assert.equal(await order('.msg.agent', '.consent'), -1)
  })

  // ---- Task 5: the Auto/Ask select (rulings 8 and 9) ----

  const selectValue = () => page.evaluate(() => document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="permission"]').value)

  test('the permission select sits between the hint and the context select, and shows Ask by default', async () => {
    await boot()
    const row = await page.evaluate(() => [...document.getElementById('dev-chat-host').shadowRoot.querySelector('.composer .row').children].map((el) => el.dataset.el || el.className))
    assert.deepEqual(row, ['attach', 'hint', 'permission', 'contextMode', 'send'])
    assert.equal(await selectValue(), 'ask')
    const options = await page.evaluate(() => [...document.getElementById('dev-chat-host').shadowRoot.querySelectorAll('[data-el="permission"] option')].map((o) => [o.value, o.textContent]))
    assert.deepEqual(options, [['ask', 'Ask'], ['auto', 'Auto']])
    assert.equal(await page.getAttribute(shadow('[data-el="permission"]'), 'title'), 'Ask: Claude asks before it clicks, types or navigates. Auto: it just does.')
  })

  test('choosing Auto posts permission-set { mode: \'auto\' }', async () => {
    await boot()
    await reply('permission-set', { body: { ok: true, permission: 'auto' } })
    await page.selectOption(shadow('[data-el="permission"]'), 'auto')
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'permission-set'))
    assert.deepEqual((await sent('permission-set')).map((m) => m.body), [{ mode: 'auto' }])
    assert.equal(await selectValue(), 'auto')
  })

  test('Review Focus 3: the select follows the bridge', async () => {
    await boot({ permission: 'auto' })
    assert.equal(await selectValue(), 'auto', 'the snapshot sets it')
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [], permission: 'ask' }))
    assert.equal(await selectValue(), 'ask', 'an events message sets it')
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [], permission: 'auto' }))
    assert.equal(await selectValue(), 'auto')
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [] }))
    assert.equal(await selectValue(), 'auto', 'an events message without the field leaves it')
    await boot()
    assert.equal(await selectValue(), 'ask', 'a fresh snapshot with no permission reads Ask')
    await reply('permission-set', { body: { ok: true, permission: 'auto' } })
    await page.selectOption(shadow('[data-el="permission"]'), 'auto')
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'permission-set'))
    const stored = await page.evaluate(() => window.__stored)
    assert.ok(stored.every((items) => !('permission' in items)), JSON.stringify(stored))
  })

  test('a refused permission-set puts the select back and says so', async () => {
    await boot()
    await reply('permission-set', { ok: false, status: 400, body: { ok: false, reason: 'mode is ask or auto' } })
    await page.selectOption(shadow('[data-el="permission"]'), 'auto')
    await page.waitForSelector(shadow('.cpmodal'), { timeout: 5000 })
    assert.equal(await selectValue(), 'ask')
    assert.match(await page.textContent(shadow('.cpmodal')), /mode is ask or auto/)
  })

  // ---- Task 8: the Settings view (rulings 19 and 20) ----

  const body = (sel) => page.locator(shadow(`[data-el="body"] ${sel}`))
  const settingsReply = (screenRecording, locked = null) => ({ body: { ok: true, settings: { screenRecording }, locked: { screenRecording: locked } } })

  test('⚙ opens Settings in the body; ⚙ again, or ✕, goes back to the chat', async () => {
    await boot({ messages: [user(1, 'hello there')] })
    await reply('settings-get', settingsReply(true))
    const gear = shadow('header [data-el="settings"]')
    assert.equal(await page.getAttribute(gear, 'title'), 'Settings')
    await page.click(gear)
    await page.waitForSelector(shadow('[data-el="body"] .settings'))
    assert.equal(await body('.msg.user').count(), 0)
    assert.equal(await page.textContent(shadow('[data-setting="screenRecording"]')), 'On')
    assert.equal((await sent('settings-get')).length, 1)
    await page.click(gear)
    await page.waitForSelector(shadow('[data-el="body"] .msg.user'))
    assert.equal(await body('.settings').count(), 0)
    await page.click(gear)
    await page.waitForSelector(shadow('[data-el="body"] .settings'))
    await page.click(shadow('[data-settings-close]'))
    await page.waitForSelector(shadow('[data-el="body"] .msg.user'))
    // An event while Settings is open doesn't replace it with the transcript.
    await page.click(gear)
    await page.waitForSelector(shadow('[data-el="body"] .settings'))
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [{ role: 'agent', seq: 2, text: 'hi' }] }))
    assert.equal(await body('.settings').count(), 1)
  })

  test('opening Settings closes the recordings list, and the other way round', async () => {
    await boot()
    await reply('settings-get', settingsReply(true))
    await reply('recordings-list', { body: { recordings: [], launcher: true } })
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForSelector(shadow('[data-el="body"] .reclist-head'))
    await page.click(shadow('header [data-el="settings"]'))
    await page.waitForSelector(shadow('[data-el="body"] .settings'))
    assert.equal(await body('.reclist-head').count(), 0)
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForSelector(shadow('[data-el="body"] .reclist-head'))
    assert.equal(await body('.settings').count(), 0)
    // ▤ again closes the list, not a Settings view left behind it.
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForFunction(() => !document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="body"] .reclist-head'))
    assert.equal(await body('.settings').count(), 0)
  })

  test('flipping the switch posts settings-set { screenRecording: false } and shows Off', async () => {
    await boot()
    await reply('settings-get', settingsReply(true))
    await reply('settings-set', settingsReply(false))
    await page.click(shadow('header [data-el="settings"]'))
    await page.waitForSelector(shadow('[data-setting="screenRecording"]'))
    await page.click(shadow('[data-setting="screenRecording"]'))
    await page.waitForFunction(() => document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-setting="screenRecording"]').textContent === 'Off')
    assert.deepEqual((await sent('settings-set')).map((m) => m.body), [{ screenRecording: false }])
    assert.equal(await page.getAttribute(shadow('[data-setting="screenRecording"]'), 'aria-checked'), 'false')
  })

  test('a 409 leaves it On and shows the bridge\'s reason in a notice', async () => {
    await boot()
    await reply('settings-get', settingsReply(true))
    await reply('settings-set', { ok: false, status: 409, body: { ok: false, reason: 'off in .sidekick/config.js (replay.enabled: false)' } })
    await page.click(shadow('header [data-el="settings"]'))
    await page.waitForSelector(shadow('[data-setting="screenRecording"]'))
    await page.click(shadow('[data-setting="screenRecording"]'))
    await page.waitForSelector(shadow('.cpmodal'), { timeout: 5000 })
    assert.match(await page.textContent(shadow('.cpmodal')), /off in \.sidekick\/config\.js \(replay\.enabled: false\)/)
    assert.equal(await page.textContent(shadow('[data-setting="screenRecording"]')), 'On')
    assert.equal(await page.getAttribute(shadow('[data-setting="screenRecording"]'), 'disabled'), null, 'no longer saving')
  })

  test('a locked setting shows the reason under a disabled switch', async () => {
    await boot()
    await reply('settings-get', settingsReply(true, 'off in .sidekick/config.js (replay.enabled: false)'))
    await page.click(shadow('header [data-el="settings"]'))
    await page.waitForSelector(shadow('.setting-locked'))
    assert.equal(await page.textContent(shadow('.setting-locked')), 'off in .sidekick/config.js (replay.enabled: false)')
    assert.notEqual(await page.getAttribute(shadow('[data-setting="screenRecording"]'), 'disabled'), null)
  })

  test('another panel\'s change arrives on events and re-renders an open Settings view', async () => {
    await boot({ settings: { screenRecording: true } })
    await reply('settings-get', settingsReply(true))
    await page.click(shadow('header [data-el="settings"]'))
    await page.waitForSelector(shadow('[data-setting="screenRecording"]'))
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [], settings: { screenRecording: false } }))
    await page.waitForFunction(() => document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-setting="screenRecording"]').textContent === 'Off')
  })

  test('⚙ is hidden on the collapsed rail', async () => {
    await boot()
    await page.click(shadow('[data-el="collapse"]'))
    await page.waitForSelector(shadow('.wrap.collapsed'))
    assert.equal(await page.isVisible(shadow('header [data-el="settings"]')), false)
  })

  // ---- Final review I1: the recorder is reconciled with the setting, not assumed to match it ----

  // A stub screen-recording link in the state given; window.__linkCalls records stop/start.
  const stubLink = (initial) => `(() => {
    window.__linkCalls = []
    globalThis.DEV_CHAT_SESSION_CONFIG = { ...(globalThis.DEV_CHAT_SESSION_CONFIG || {}), replay: { enabled: true, recId: 'rec_x_0000' } }
    let state = ${JSON.stringify(initial)}
    globalThis.DEV_CHAT_REPLAY_LINK = {
      connect: async () => ({
        get state () { return state },
        stop: () => { window.__linkCalls.push('stop'); if (state === 'recording') state = 'off' },
        start: async () => { window.__linkCalls.push('start'); await new Promise((r) => setTimeout(r, 30)); state = 'recording'; return state }
      })
    }
  })()`
  const linkCalls = async () => { await page.waitForTimeout(150); return page.evaluate(() => window.__linkCalls) }

  test('final I1: Off in the snapshot, but the page is recording (the flag came too late) → stop', async () => {
    await boot({ settings: { screenRecording: false } }, { beforeSnapshot: stubLink('recording') })
    assert.deepEqual(await linkCalls(), ['stop'])
  })

  test('final I1: On in the snapshot, but the page loaded off → start', async () => {
    await boot({ settings: { screenRecording: true } }, { beforeSnapshot: stubLink('off') })
    assert.deepEqual(await linkCalls(), ['start'])
  })

  test('final I1: setting and recorder agree → nothing is sent', async () => {
    await boot({ settings: { screenRecording: true } }, { beforeSnapshot: stubLink('recording') })
    assert.deepEqual(await linkCalls(), [])
  })

  test('final I1: a switch heard twice (the POST answer and the event) stops once; back on starts once', async () => {
    await boot({ settings: { screenRecording: true } }, { beforeSnapshot: stubLink('recording') })
    await reply('settings-get', settingsReply(true))
    await reply('settings-set', settingsReply(false))
    await page.click(shadow('header [data-el="settings"]'))
    await page.waitForSelector(shadow('[data-setting="screenRecording"]'))
    await page.click(shadow('[data-setting="screenRecording"]'))
    await page.waitForFunction(() => document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-setting="screenRecording"]').textContent === 'Off')
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [], settings: { screenRecording: false } }))
    assert.deepEqual(await linkCalls(), ['stop'])
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [], settings: { screenRecording: true } }))
    await page.evaluate(() => window.__portEmit({ type: 'events', status: 'idle', events: [], settings: { screenRecording: true } }))
    assert.deepEqual(await linkCalls(), ['stop', 'start'])
  })
})
