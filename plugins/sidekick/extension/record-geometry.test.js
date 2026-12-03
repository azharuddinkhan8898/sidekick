// plugins/sidekick/extension/record-geometry.test.js
// Geometry regression tests for the recording chrome — the bar, the checkpoint modal and the save
// card. Same reasoning as panel-collapse.test.js: these are pure layout bugs (overflow, fixed
// positioning, pointer-events), and only a real layout engine catches them. The drive banner overflowed
// at exactly 1280px and 1394px, which is why both widths are pinned here rather than one.
//
// Needs no server, no extension load and no auth: it mounts the real CSS (panel-css.js) and the real
// renderers (record-ui.js) into a shadow root, following panel-collapse.test.js's bootstrap verbatim.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const WIDTHS = [1280, 1394]
const HEIGHT = 800

const { chromium } = require('../cli/launch/playwright').getChromium()

function loadRecordUI() {
  const src = fs.readFileSync(path.join(__dirname, 'record-ui.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_RECORD_UI, 'record-ui.js did not set DEV_CHAT_RECORD_UI')
  return sandbox.DEV_CHAT_RECORD_UI
}

function panelCss() {
  // Same extraction and the same guard as panel-collapse.test.js: the file is one big template
  // literal, so a stray backtick anywhere in it — a comment included — ends the string early.
  const src = fs.readFileSync(path.join(__dirname, 'panel-css.js'), 'utf8')
  const literal = src.match(/globalThis\.DEV_CHAT_CSS = `([\s\S]*)`/)
  assert.ok(literal, 'panel-css.js no longer assigns DEV_CHAT_CSS from a template literal')
  assert.ok(!literal[1].includes('`'),
    'a backtick inside the CSS template literal truncates the stylesheet — use plain words in comments')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_CSS, 'panel-css.js did not set DEV_CHAT_CSS')
  return sandbox.DEV_CHAT_CSS
}

// Forty steps: the step list is the part that grows without bound, and the one that pushes Save
// furthest down the card.
const MANY_STEPS = Array.from({ length: 40 }, (_, i) => ({
  n: i + 1,
  verb: 'click',
  target: { text: `Step ${i + 1}`, candidates: [{ kind: 'id', css: `#s${i + 1}`, unique: true }] }
}))

for (const width of WIDTHS) {
  describe(`recording chrome geometry at ${width}px`, () => {
    const viewport = { width, height: HEIGHT }
    let browser
    let page

    before(async () => {
      browser = await chromium.launch({ headless: true })
      page = await browser.newPage({ viewport })
      await page.setContent('<div id="dev-chat-host"></div>')
      const ui = loadRecordUI()
      await page.evaluate(({ css, recbarHtml, cpmodalHtml, savecardHtml }) => {
        const root = document.getElementById('dev-chat-host').attachShadow({ mode: 'open' })
        const style = document.createElement('style')
        style.textContent = css
        root.appendChild(style)

        const recbar = document.createElement('div')
        recbar.className = 'recbar on'
        recbar.innerHTML = recbarHtml
        root.appendChild(recbar)

        const modalhost = document.createElement('div')
        modalhost.className = 'modalhost on'
        modalhost.innerHTML = cpmodalHtml
        root.appendChild(modalhost)

        const savehost = document.createElement('div')
        savehost.className = 'modalhost on'
        savehost.innerHTML = savecardHtml
        root.appendChild(savehost)
      }, {
        css: panelCss(),
        recbarHtml: ui.renderRecordBar({ steps: 12, checks: 4 }),
        cpmodalHtml: ui.renderCheckpointModal({ target: { tag: 'button', text: 'Add' } }),
        savecardHtml: ui.renderSaveCard({ steps: MANY_STEPS, suggestedName: 'geometry check' })
      })
    })

    after(async () => { if (browser) await browser.close() })

    const measure = (sel) => page.evaluate((selector) => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const el = root.querySelector(selector)
      if (!el) return null
      const b = el.getBoundingClientRect()
      return { x: b.x, right: b.x + b.width, y: b.y, bottom: b.y + b.height, width: b.width, height: b.height }
    }, sel)

    const styleOf = (sel, prop) => page.evaluate(({ selector, property }) => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const el = root.querySelector(selector)
      return el ? getComputedStyle(el)[property] : null
    }, { selector: sel, property: prop })

    // The bar carries the only Stop button available during a recording, and the panel is hidden —
    // so if it overflows, the user cannot stop what they started. The drive banner had exactly this
    // bug at 1280px and 1394px, which is why both widths are pinned here rather than one.
    test('the recording bar fits, and its Stop button is inside the viewport', async () => {
      const barBox = await measure('.recbar-inner')
      const stopBox = await measure('.recbar-stop')
      assert.ok(barBox.width <= viewport.width, `the bar is ${barBox.width}px in a ${viewport.width}px viewport`)
      assert.ok(stopBox.right <= viewport.width, 'the Stop button is off the right edge')
      assert.ok(stopBox.width > 0 && stopBox.height > 0, 'the Stop button has no box')
    })

    test('the bar does not swallow clicks meant for the app', async () => {
      // pointer-events: none on the bar, auto on the button. Without it a full-width bar makes
      // everything behind it unclickable and the recording captures nothing.
      const barEvents = await styleOf('.recbar', 'pointer-events')
      const stopEvents = await styleOf('.recbar-stop', 'pointer-events')
      assert.equal(barEvents, 'none')
      assert.equal(stopEvents, 'auto')
      // Plan 10's two bar buttons need the same re-enabling, or a click on them lands on the app.
      assert.equal(await styleOf('[data-record-variable]', 'pointer-events'), 'auto')
      assert.equal(await styleOf('[data-record-checkpoint]', 'pointer-events'), 'auto')
    })

    test('the bar keeps Variable, Checkpoint and Stop inside the viewport', async () => {
      for (const sel of ['[data-record-variable]', '[data-record-checkpoint]', '.recbar-stop']) {
        const box = await measure(sel)
        assert.ok(box.width > 0 && box.right <= viewport.width, `${sel} is off screen (right ${box.right})`)
      }
    })

    test('the checkpoint modal fits on screen and scrolls rather than clipping', async () => {
      // Nine fields at this width: the card must not exceed the viewport, and its overflow must scroll.
      const cardBox = await measure('.cpmodal-card')
      assert.ok(cardBox.height <= viewport.height, 'the modal is taller than the viewport')
      assert.equal(await styleOf('.cpmodal-card', 'overflowY'), 'auto')
    })

    test('the save card keeps its Save button reachable with forty steps', async () => {
      const saveBox = await measure('.savecard-save')
      assert.ok(saveBox.bottom <= viewport.height, 'Save is below the fold with no way to reach it')
    })
  })
}

// The recordings list renders into .body, the panel's scroller. Its head (title, Import, close) has to
// stay pinned while the rows scroll, flush with the scroller's top edge: .body's 12px padding would
// otherwise leave a strip above the head where rows show through.
describe('recordings list head stays pinned while the list scrolls', () => {
  let browser
  let page
  const MANY = Array.from({ length: 30 }, (_, i) => ({ id: `r_${i}`, name: `Recording ${i}`, steps: 3, checks: 1 }))

  before(async () => {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: { width: 1280, height: HEIGHT } })
    await page.setContent('<div id="dev-chat-host"></div>')
    await page.evaluate(({ css, listHtml }) => {
      const root = document.getElementById('dev-chat-host').attachShadow({ mode: 'open' })
      const style = document.createElement('style')
      style.textContent = css
      root.appendChild(style)
      const body = document.createElement('div')
      body.className = 'body'
      body.style.cssText = 'height: 400px; width: 420px; display: block'
      body.innerHTML = listHtml
      root.appendChild(body)
      body.scrollTop = body.scrollHeight
    }, { css: panelCss(), listHtml: loadRecordUI().renderRecordingsList(MANY, { launcher: true }) })
  })

  after(async () => { if (browser) await browser.close() })

  test('scrolled to the bottom, the head sits at the top edge and is what is painted there', async () => {
    const got = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const body = root.querySelector('.body')
      const head = root.querySelector('.reclist-head')
      const b = body.getBoundingClientRect()
      const h = head.getBoundingClientRect()
      // Just inside the top edge, where an unpinned head would have scrolled away and rows would show.
      const hit = root.elementFromPoint(b.x + 60, b.y + 2)
      return { scrolled: body.scrollTop, bodyTop: b.y, headTop: h.y, onHead: Boolean(hit && hit.closest('.reclist-head')) }
    })
    assert.ok(got.scrolled > 0, 'the list is long enough to scroll')
    assert.ok(Math.abs(got.headTop - got.bodyTop) <= 1, `head top ${got.headTop} vs scroller top ${got.bodyTop}`)
    assert.ok(got.onHead, 'the top edge of the scroller paints the head, not a row behind it')
  })

  // Plan 13 added Download HAR beside Import. Both buttons used to carry margin-left: auto, so the free
  // space was split between them and Import floated in the middle of the head. Plan 14 added Export
  // session after Download HAR: the four stay together at the right, on one line.
  test('Import, Download HAR and Export session sit together at the right, next to the close button, on one line', async () => {
    const got = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const box = (sel) => root.querySelector(`.reclist-head ${sel}`).getBoundingClientRect()
      const imp = box('[data-import]')
      const har = box('[data-har]')
      const exp = box('[data-session-export]')
      const close = box('[data-list-close]')
      return { gap: har.left - imp.right, toExport: exp.left - har.right, toClose: close.left - exp.right, tops: [imp.top, har.top, exp.top, close.top] }
    })
    assert.ok(got.gap >= 0 && got.gap <= 8, `Import → Download HAR gap ${got.gap}px`)
    assert.ok(got.toExport >= 0 && got.toExport <= 8, `Download HAR → Export session gap ${got.toExport}px`)
    assert.ok(got.toClose >= 0 && got.toClose <= 12, `Export session → close gap ${got.toClose}px`)
    assert.ok(Math.max(...got.tops) - Math.min(...got.tops) <= 4, `one line: tops ${got.tops.join(', ')}`)
  })
})

// Plan 21 (ruling 11): at 420 px the folder head's buttons stay on one line; a long name truncates.
describe('a folder head at 420 px (Plan 21)', () => {
  let browser
  let page
  const NAME = 'W'.repeat(60)
  before(async () => {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: { width: 1280, height: HEIGHT } })
    await page.setContent('<div id="dev-chat-host"></div>')
    const listHtml = loadRecordUI().renderRecordingsList(
      [{ id: 'r_a', name: 'A', steps: 1, checks: 0, lastRun: null, folderId: 'f_1' }],
      { launcher: true, folders: [{ id: 'f_1', name: NAME, recordingIds: ['r_a'], lastRun: { batchId: 'b', of: 3, passed: 2, failed: 1 } }] }
    )
    await page.evaluate(({ css, listHtml }) => {
      const root = document.getElementById('dev-chat-host').attachShadow({ mode: 'open' })
      const style = document.createElement('style')
      style.textContent = css
      root.appendChild(style)
      const body = document.createElement('div')
      body.className = 'body'
      body.style.cssText = 'height: 400px; width: 420px; display: block'
      body.innerHTML = listHtml
      root.appendChild(body)
    }, { css: panelCss(), listHtml })
  })
  after(async () => { if (browser) await browser.close() })

  test('▶ Run folder, ▸ History, ✎, ⇩ and ✕ share one line; the name ellipsizes with its full text in title', async () => {
    const got = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const top = (sel) => root.querySelector(`.recfolder-head ${sel}`).getBoundingClientRect().top
      const toggle = root.querySelector('.recfolder-toggle')
      const label = toggle.querySelector('.recfolder-name') || toggle
      return {
        tops: ['[data-run-folder]', '[data-folder-history]', '[data-folder-rename]', '[data-folder-download]', '[data-folder-delete]'].map(top),
        toggleMid: (() => { const r = toggle.getBoundingClientRect(); return r.top + r.height / 2 })(),
        button: (() => { const r = root.querySelector('.recfolder-head [data-run-folder]').getBoundingClientRect(); return [r.top, r.bottom] })(),
        overflow: getComputedStyle(label).textOverflow,
        title: toggle.getAttribute('title')
      }
    })
    assert.ok(Math.max(...got.tops) - Math.min(...got.tops) <= 4, `one line: tops ${got.tops.join(', ')}`)
    assert.ok(got.toggleMid >= got.button[0] && got.toggleMid <= got.button[1], `the name is on the buttons' line: ${got.toggleMid} in ${got.button}`)
    assert.equal(got.overflow, 'ellipsis')
    assert.ok(got.title.includes(NAME), got.title)
  })
})

