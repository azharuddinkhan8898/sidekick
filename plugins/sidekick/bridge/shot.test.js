// plugins/sidekick/bridge/shot.test.js
// A real browser, because the thing under test is Playwright's locator + screenshot behaviour.
// Nothing here needs the app, auth, or the extension: a setContent page carries the marker.
//
// Wrapped in `describe` rather than using file-level hooks: on Node 20.3 a top-level `after` never
// fires, so the browser is never closed and the runner hangs forever with every test passing.
// panel-collapse.test.js already uses this shape for the same reason.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')

const { chromium } = require('../cli/launch/playwright').getChromium()
const shot = require('./shot')

describe('shot.capture', () => {
  let browser
  let page

  before(async () => {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  })

  after(async () => { if (browser) await browser.close() })

  test('capture returns PNG bytes rather than writing a file', async () => {
    await page.setContent(`
      <div id="dev-chat-host" style="position:fixed;inset:0;background:red"></div>
      <div ${shot.PICK_ATTR}="abc" style="width:120px;height:40px;background:#0f0">hi</div>
    `)
    const result = await shot.capture({ page, pickId: 'abc' })

    assert.equal(result.ok, true, result.reason)
    assert.ok(Buffer.isBuffer(result.buffer), 'capture must hand back bytes, not a path')
    assert.deepEqual([...result.buffer.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])
  })

  test('a visible panel is hidden for the shot and restored after', async () => {
    await page.setContent(`
      <div id="dev-chat-host" style="position:fixed;inset:0"></div>
      <div ${shot.PICK_ATTR}="abc" style="width:50px;height:20px">hi</div>
    `)
    const result = await shot.capture({ page, pickId: 'abc' })

    assert.equal(result.hidPanel, true, 'it was visible, so it had to be hidden')
    const display = await page.evaluate(() => getComputedStyle(document.getElementById('dev-chat-host')).display)
    assert.notEqual(display, 'none', 'panel left hidden after capture')
  })

  test('an already-hidden panel is left completely alone', async () => {
    // The whole point of pick-time capture: the panel is already hidden because the user is picking,
    // so there is no mutation to make and therefore no frame in which anything visibly changes.
    await page.setContent(`
      <div id="dev-chat-host" style="position:fixed;inset:0;display:none"></div>
      <div ${shot.PICK_ATTR}="abc" style="width:50px;height:20px">hi</div>
    `)
    const result = await shot.capture({ page, pickId: 'abc' })

    assert.equal(result.ok, true, result.reason)
    assert.equal(result.hidPanel, false, 'nothing needed hiding, so nothing should have been touched')
    const display = await page.evaluate(() => document.getElementById('dev-chat-host').style.display)
    assert.equal(display, 'none', 'restore ran anyway and un-hid a panel the user wanted hidden')
  })

  test('a page with no panel at all captures cleanly', async () => {
    await page.setContent(`<div ${shot.PICK_ATTR}="abc" style="width:40px;height:10px">x</div>`)
    const result = await shot.capture({ page, pickId: 'abc' })

    assert.equal(result.ok, true, result.reason)
    assert.equal(result.hidPanel, false)
  })

  test('capture fails closed when the marker is gone', async () => {
    await page.setContent('<div>nothing marked here</div>')
    const result = await shot.capture({ page, pickId: 'abc' })

    assert.equal(result.ok, false)
    assert.match(result.reason, /re-rendered/)
    assert.equal(result.buffer, undefined)
  })

  test('capture refuses to guess when the marker matches more than one node', async () => {
    await page.setContent(`
      <div ${shot.PICK_ATTR}="dupe">one</div>
      <div ${shot.PICK_ATTR}="dupe">two</div>
    `)
    const result = await shot.capture({ page, pickId: 'dupe' })

    assert.equal(result.ok, false)
    assert.match(result.reason, /matched 2 nodes/)
  })
})

test('captureForAgent hides the panel, takes a CSS-scale JPEG, and puts the panel back', async () => {
  const { captureForAgent, AGENT_SHOT } = require('./shot')
  const calls = []
  const page = {
    evaluate: async (fn, arg) => {
      calls.push(['evaluate', arg])
      return typeof arg === 'string' ? false : undefined // isHostHidden → panel is showing
    },
    screenshot: async (opts) => {
      calls.push(['screenshot', opts])
      return Buffer.from('jpeg-bytes')
    }
  }
  const out = await captureForAgent({ page })
  assert.equal(out.ok, true)
  assert.equal(out.mimeType, 'image/jpeg')
  assert.equal(Buffer.from(out.base64, 'base64').toString(), 'jpeg-bytes')
  assert.deepEqual(AGENT_SHOT, { type: 'jpeg', quality: 70, scale: 'css' })
  const shotAt = calls.findIndex((c) => c[0] === 'screenshot')
  assert.deepEqual(calls[shotAt - 1][1], { id: 'dev-chat-host', hide: true })
  assert.deepEqual(calls[shotAt + 1][1], { id: 'dev-chat-host', hide: false })
})

test('captureForAgent of one element uses its locator, and a failure is a reason', async () => {
  const { captureForAgent } = require('./shot')
  const page = { evaluate: async () => true }
  const ok = await captureForAgent({ page, locator: { screenshot: async () => Buffer.from('el') } })
  assert.equal(Buffer.from(ok.base64, 'base64').toString(), 'el')
  const bad = await captureForAgent({ page, locator: { screenshot: async () => { throw new Error('detached') } } })
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /screenshot failed: detached/)
})
