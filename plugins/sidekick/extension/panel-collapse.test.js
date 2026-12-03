// plugins/sidekick/extension/panel-collapse.test.js
// Geometry regression test for the collapsed panel.
//
// Why a browser test rather than a unit test: the bug this pins was pure layout. Collapsing hid the
// body, composer and title but left the `⌖ Pick` button in the header, so the header's min-content
// width (~102px) far exceeded the 44px rail. Overflow is visible by default and `.wrap` is pinned
// `right: 0`, so the excess spilled *past the right edge of the viewport* — taking the collapse
// button, last in flex order, with it. The panel could be collapsed and then never re-expanded.
// Only a real layout engine can catch that; string assertions on CSS cannot.
//
// Needs no server, no extension load and no auth: it mounts the real CSS and the real header markup
// (read out of panel.js, so the test cannot drift from the source) into a shadow root.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const VIEWPORT = { width: 1280, height: 800 }
const PANEL_JS = path.join(__dirname, 'panel.js')

const { chromium } = require('../cli/launch/playwright').getChromium()

// Pull the header markup straight out of panel.js instead of restating it here. A copy would let
// panel.js change its header while this test kept passing against stale markup.
function panelMarkup() {
  const src = fs.readFileSync(PANEL_JS, 'utf8')
  const match = src.match(/wrap\.innerHTML = `([\s\S]*?)`/)
  assert.ok(match, 'could not find `wrap.innerHTML = `...`` in panel.js')
  assert.ok(!match[1].includes('${'), 'header markup gained an interpolation; this extractor needs updating')
  return match[1]
}

// The picking pill is a *sibling* of .wrap, not a child — it has to outlive .wrap being hidden.
// Extracted from source for the same reason as the header markup.
function pickbarMarkup() {
  const src = fs.readFileSync(PANEL_JS, 'utf8')
  const match = src.match(/pickbar\.innerHTML = `([\s\S]*?)`/)
  assert.ok(match, 'could not find `pickbar.innerHTML = `...`` in panel.js')
  assert.ok(!match[1].includes('${'), 'pill markup gained an interpolation; this extractor needs updating')
  return match[1]
}

function panelCss() {
  // panel-css.js assigns to globalThis; load it in a scratch context so we do not leak the global.
  const src = fs.readFileSync(path.join(__dirname, 'panel-css.js'), 'utf8')
  // The file is one big template literal, so a backtick anywhere else in it — inside a comment very
  // much included — ends the string early. `new Function` then throws a SyntaxError naming whatever
  // CSS identifier came next, every test in this file is cancelled at once, and the cause looks like
  // anything but a comment. Name it here rather than leaving it to be re-diagnosed.
  // Greedy to the last backtick in the file, so any stray one lands *inside* the captured body.
  const literal = src.match(/globalThis\.DEV_CHAT_CSS = `([\s\S]*)`/)
  assert.ok(literal, 'panel-css.js no longer assigns DEV_CHAT_CSS from a template literal')
  assert.ok(!literal[1].includes('`'),
    'a backtick inside the CSS template literal truncates the stylesheet — use plain words in comments')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_CSS, 'panel-css.js did not set DEV_CHAT_CSS')
  return sandbox.DEV_CHAT_CSS
}

describe('collapsed panel geometry', () => {
  let browser
  let page

  before(async () => {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: VIEWPORT })
    await page.setContent('<div id="dev-chat-host"></div>')
    await page.evaluate(({ css, html, pillHtml }) => {
      const root = document.getElementById('dev-chat-host').attachShadow({ mode: 'open' })
      const style = document.createElement('style')
      style.textContent = css
      root.appendChild(style)
      const wrap = document.createElement('div')
      wrap.className = 'wrap'
      wrap.innerHTML = html
      root.appendChild(wrap)
      const pickbar = document.createElement('div')
      pickbar.className = 'pickbar'
      pickbar.innerHTML = pillHtml
      root.appendChild(pickbar)
    }, { css: panelCss(), html: panelMarkup(), pillHtml: pickbarMarkup() })
  })

  after(async () => { if (browser) await browser.close() })

  const geometry = () => page.evaluate(() => {
    const root = document.getElementById('dev-chat-host').shadowRoot
    const box = (sel) => {
      const el = root.querySelector(sel)
      if (!el) return null
      const b = el.getBoundingClientRect()
      const visible = getComputedStyle(el).display !== 'none'
      return { x: b.x, right: b.x + b.width, width: b.width, height: b.height, visible }
    }
    const header = root.querySelector('header')
    return {
      viewportWidth: window.innerWidth,
      wrap: box('.wrap'),
      header: { ...box('header'), scrollWidth: header.scrollWidth, clientWidth: header.clientWidth },
      pick: box('[data-el="pick"]'),
      railpick: box('[data-el="railpick"]'),
      collapse: box('[data-el="collapse"]'),
      dot: box('[data-el="dot"]')
    }
  })

  const setCollapsed = (on) => page.evaluate((collapsed) => {
    const root = document.getElementById('dev-chat-host').shadowRoot
    root.querySelector('.wrap').classList.toggle('collapsed', collapsed)
  }, on)

  test('expanded: the collapse control is inside the viewport', async () => {
    await setCollapsed(false)
    const g = await geometry()
    assert.ok(g.collapse.visible, 'collapse button should be visible when expanded')
    assert.ok(g.collapse.right <= g.viewportWidth,
      `collapse button right edge ${g.collapse.right} exceeds viewport ${g.viewportWidth}`)
  })

  test('collapsed: the expand control stays inside the viewport and is clickable', async () => {
    await setCollapsed(true)
    const g = await geometry()

    assert.ok(g.collapse.visible, 'expand button must remain displayed when collapsed')
    assert.ok(g.collapse.width > 0 && g.collapse.height > 0, 'expand button must have a hit area')
    assert.ok(g.collapse.x >= 0 && g.collapse.right <= g.viewportWidth,
      `expand button (x=${g.collapse.x}, right=${g.collapse.right}) must stay within the ` +
      `${g.viewportWidth}px viewport — otherwise the panel can be collapsed but never re-opened`)

    // The user-level proof: is the centre of the button a point a mouse can actually reach.
    const clickable = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const b = root.querySelector('[data-el="collapse"]').getBoundingClientRect()
      const cx = b.x + b.width / 2
      const cy = b.y + b.height / 2
      if (cx < 0 || cx > window.innerWidth || cy < 0 || cy > window.innerHeight) return 'outside-viewport'
      // elementFromPoint pierces into the shadow root's top-most node at that point.
      const hit = document.elementFromPoint(cx, cy)
      if (hit && hit.id === 'dev-chat-host') {
        const inner = root.elementFromPoint ? root.elementFromPoint(cx, cy) : null
        return inner && inner.getAttribute('data-el') === 'collapse' ? 'ok' : 'host-hit'
      }
      return hit ? `covered-by-${hit.tagName.toLowerCase()}` : 'nothing-there'
    })
    assert.notEqual(clickable, 'outside-viewport',
      'the expand button centre must be a point the user can actually click')
  })

  test('collapsed: the header content fits the rail instead of overflowing off-screen', async () => {
    await setCollapsed(true)
    const g = await geometry()
    assert.ok(g.header.scrollWidth <= g.header.clientWidth + 1,
      `header overflows the collapsed rail (scrollWidth ${g.header.scrollWidth} > ` +
      `clientWidth ${g.header.clientWidth}); because .wrap is pinned right, the excess lands ` +
      'off the right edge of the screen where it cannot be clicked')
  })

  test('collapsed: the labelled Pick is hidden — it is what used to burst the rail', async () => {
    await setCollapsed(true)
    const g = await geometry()
    assert.equal(g.pick.visible, false, 'the ~62px labelled Pick must not sit in a 44px rail')
  })

  // The rail's icon-only picker. Without it, picking from a collapsed panel meant expanding first,
  // which made "collapsed by default" cost a click on the single most common action.
  test('collapsed: the rail picker is visible, fits the rail and is clickable', async () => {
    await setCollapsed(true)
    const g = await geometry()

    assert.ok(g.railpick.visible, 'the rail picker is the only way to pick without expanding')
    assert.ok(g.railpick.width > 0 && g.railpick.height > 0, 'the rail picker needs a hit area')
    assert.ok(g.railpick.width <= 44, `rail picker is ${g.railpick.width}px wide; the rail is 44px`)
    assert.ok(g.railpick.x >= 0 && g.railpick.right <= g.viewportWidth,
      `rail picker (x=${g.railpick.x}, right=${g.railpick.right}) must stay within the ` +
      `${g.viewportWidth}px viewport — off the right edge it cannot be clicked`)

    const clickable = await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const b = root.querySelector('[data-el="railpick"]').getBoundingClientRect()
      const cx = b.x + b.width / 2
      const cy = b.y + b.height / 2
      if (cx < 0 || cx > window.innerWidth || cy < 0 || cy > window.innerHeight) return 'outside-viewport'
      const hit = document.elementFromPoint(cx, cy)
      if (hit && hit.id === 'dev-chat-host') {
        const inner = root.elementFromPoint ? root.elementFromPoint(cx, cy) : null
        return inner && inner.getAttribute('data-el') === 'railpick' ? 'ok' : 'host-hit'
      }
      return hit ? `covered-by-${hit.tagName.toLowerCase()}` : 'nothing-there'
    })
    assert.notEqual(clickable, 'outside-viewport',
      'the rail picker centre must be a point the user can actually click')
  })

  // Exactly one picker at a time: two live toggles would each carry their own `on` state, and the
  // header would be showing the same action twice.
  test('expanded: the rail picker is hidden and the labelled Pick is back', async () => {
    await setCollapsed(false)
    const g = await geometry()
    assert.equal(g.railpick.visible, false, 'the rail picker is for the rail only')
    assert.ok(g.pick.visible, 'the labelled Pick must return when there is room for it')
  })

  test('collapsed: the bridge status dot stays visible', async () => {
    await setCollapsed(true)
    const g = await geometry()
    assert.ok(g.dot.visible, 'the status dot is the only health signal left when collapsed')
    assert.ok(g.dot.right <= g.viewportWidth, 'status dot must be on-screen')
  })

  // Picking hides the panel entirely, which removes the header's own Pick toggle from the screen.
  // The cancel pill is then the only way back, so its geometry is as load-bearing as the collapse
  // button's: off-screen or zero-area means picking mode is a trap.
  describe('picking mode', () => {
    const setPicking = (on) => page.evaluate((picking) => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      root.querySelector('.wrap').classList.toggle('hidden', picking)
      root.querySelector('.pickbar').classList.toggle('on', picking)
    }, on)

    const pickGeometry = () => page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const box = (sel) => {
        const el = root.querySelector(sel)
        if (!el) return null
        const b = el.getBoundingClientRect()
        return {
          x: b.x, right: b.x + b.width, y: b.y, bottom: b.y + b.height,
          width: b.width, height: b.height,
          visible: getComputedStyle(el).display !== 'none'
        }
      }
      return { viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
        wrap: box('.wrap'), pickbar: box('.pickbar'), cancel: box('[data-el="cancelpick"]') }
    })

    test('the pill is hidden until picking starts', async () => {
      await setPicking(false)
      const g = await pickGeometry()
      assert.equal(g.pickbar.visible, false, 'the pill must not sit over the app when not picking')
    })

    test('picking hides the panel so the whole viewport is selectable', async () => {
      await setCollapsed(false)
      await setPicking(true)
      const g = await pickGeometry()
      assert.equal(g.wrap.visible, false,
        'a collapsed 44px rail still blocks the picker; only display:none frees the viewport')
      assert.equal(g.wrap.width, 0, 'a hidden panel occupies no width')
    })

    test('the cancel pill is on-screen and clickable while picking', async () => {
      await setPicking(true)
      const g = await pickGeometry()
      assert.ok(g.pickbar.visible, 'the pill is the only route out of picking mode')
      assert.ok(g.cancel.width > 0 && g.cancel.height > 0, 'cancel needs a hit area')
      assert.ok(g.cancel.x >= 0 && g.cancel.right <= g.viewportWidth,
        `cancel (x=${g.cancel.x}, right=${g.cancel.right}) must stay inside ${g.viewportWidth}px`)
      assert.ok(g.cancel.y >= 0 && g.cancel.bottom <= g.viewportHeight,
        'cancel must be within the viewport vertically too')
    })

    test('the pill clears the right edge where the panel lives', async () => {
      await setPicking(true)
      const g = await pickGeometry()
      // Centre-anchored, so on any sane viewport it cannot collide with the docked panel's column.
      assert.ok(g.pickbar.right < g.viewportWidth,
        'the pill must not run under the panel’s edge, or restoring covers it mid-click')
    })

    test('leaving picking restores the panel to whatever state it was in', async () => {
      await setCollapsed(true) // user had deliberately collapsed it
      await setPicking(true)
      await setPicking(false)
      const g = await pickGeometry()
      assert.ok(g.wrap.visible, 'the panel must come back')
      assert.ok(g.wrap.width <= 44 + 1,
        'it must come back collapsed — picking must not silently expand a panel the user collapsed')
    })
  })
})

// Reported from use: "the bottom bar has a very big line of text which makes the bar very big and goes
// out of the screen."
//
// The bar is `white-space: nowrap`, centred, and pinned `left: 0; right: 0`. A sentence-long grant
// reason therefore became one unbreakable line wider than the viewport, and since the content is
// centred, it overflowed *both* edges — taking the Stop button out of reach on a narrow window. Stop
// being unreachable is the serious half: it is the user's only revoke while the panel is collapsed.
//
// Same reasoning as the collapsed-rail test above: this was pure layout, so only a real engine catches
// it. String assertions on the markup cannot.
describe('drive banner geometry', () => {
  let browser
  let page

  function driveBannerHtml() {
    const src = fs.readFileSync(path.join(__dirname, 'consent.js'), 'utf8')
    const sandbox = {}
    new Function('globalThis', src)(sandbox)
    // Verbatim from the session that reported the bug — 273 characters. The length matters: this test
    // only has teeth if the reason is long enough to overflow when inlined. Measured against the
    // pre-fix markup, this one produced a 1923px-wide bar at a 1394px viewport, overflowing both edges
    // (left −265, right 1659) and putting Stop off screen at 1642. A shorter reason fit at 1280 and
    // would have let the regression back in unnoticed.
    return sandbox.DEV_CHAT_CONSENT.renderDriveBanner(null, {
      active: true,
      why: 'Go to Lists & Todos, open All Todos, add one todo, and purchase it. '
        + 'The final step submits a REAL charge against the registered card. Watch for: the panel '
        + 'should collapse to the rail by itself, and a banner with a Stop button should appear at the bottom.'
    })
  }

  before(async () => {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: VIEWPORT })
    await page.setContent('<div id="dev-chat-host"></div>')
    await page.evaluate(({ css, html }) => {
      const root = document.getElementById('dev-chat-host').attachShadow({ mode: 'open' })
      const style = document.createElement('style')
      style.textContent = css
      root.appendChild(style)
      const bar = document.createElement('div')
      bar.className = 'drivebar on'
      bar.innerHTML = html
      root.appendChild(bar)
    }, { css: panelCss(), html: driveBannerHtml() })
  })

  after(async () => { if (browser) await browser.close() })

  const barGeometry = () => page.evaluate(() => {
    const root = document.getElementById('dev-chat-host').shadowRoot
    const inner = root.querySelector('.drivebar-inner')
    const stop = root.querySelector('.drivebar-stop')
    const b = inner.getBoundingClientRect()
    const s = stop.getBoundingClientRect()
    return {
      viewportWidth: window.innerWidth,
      inner: { left: b.left, right: b.right, width: b.width, height: b.height },
      stop: { left: s.left, right: s.right, width: s.width, pointerEvents: getComputedStyle(stop).pointerEvents }
    }
  })

  test('the bar fits inside the viewport', async () => {
    const g = await barGeometry()
    assert.ok(g.inner.left >= 0, `bar overflows the left edge: left=${g.inner.left}`)
    assert.ok(g.inner.right <= g.viewportWidth,
      `bar overflows the right edge: right=${g.inner.right} viewport=${g.viewportWidth}`)
  })

  test('it stays a single line', async () => {
    const g = await barGeometry()
    assert.ok(g.inner.height < 60, `bar is ${g.inner.height}px tall — it has wrapped or grown`)
  })

  test('the Stop button is on screen and clickable', async () => {
    const g = await barGeometry()
    assert.ok(g.stop.width > 0, 'Stop has no box')
    assert.ok(g.stop.left >= 0 && g.stop.right <= g.viewportWidth,
      `Stop is off screen: ${g.stop.left}..${g.stop.right} of ${g.viewportWidth}`)
    // The bar itself is pointer-events: none so it cannot steal clicks from the app underneath; the
    // button has to opt back in or it renders as a Stop that cannot be pressed.
    assert.equal(g.stop.pointerEvents, 'auto')
  })

  test('it still fits on a narrow window', async () => {
    await page.setViewportSize({ width: 620, height: 700 })
    const g = await barGeometry()
    assert.ok(g.inner.left >= 0 && g.inner.right <= g.viewportWidth,
      `bar overflows at 620px: ${g.inner.left}..${g.inner.right}`)
    assert.ok(g.stop.left >= 0 && g.stop.right <= g.viewportWidth,
      `Stop is off screen at 620px: ${g.stop.left}..${g.stop.right}`)
    await page.setViewportSize(VIEWPORT)
  })
})
