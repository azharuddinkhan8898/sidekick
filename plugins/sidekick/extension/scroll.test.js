// plugins/sidekick/extension/scroll.test.js
// scroll.js touches no DOM and assigns to globalThis, so it runs with no browser — same trick as
// consent.test.js, capture.test.js and pick.test.js.
//
// What this pins is a bug that was invisible until someone tried to *read* the panel: the body was
// re-scrolled to the bottom on every bridge event, and the tool-activity feed emits one every few
// seconds, so a long message could not be read while a turn was in flight.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadScroll() {
  const src = fs.readFileSync(path.join(__dirname, 'scroll.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_SCROLL, 'scroll.js did not set DEV_CHAT_SCROLL')
  return sandbox.DEV_CHAT_SCROLL
}

describe('scrollTopAfterRender', () => {
  test('a reader scrolled up is left exactly where they were', () => {
    const { scrollTopAfterRender } = loadScroll()
    // 4000px of content, 800px viewport, parked near the top.
    const kept = scrollTopAfterRender({ scrollTop: 400, scrollHeight: 4000, clientHeight: 800 }, 4200)
    assert.equal(kept, 400, 'the whole bug was this returning the new scrollHeight')
  })

  test('a reader at the bottom keeps following the tail', () => {
    const { scrollTopAfterRender } = loadScroll()
    const next = scrollTopAfterRender({ scrollTop: 3200, scrollHeight: 4000, clientHeight: 800 }, 4200)
    assert.equal(next, 4200)
  })

  test('a hair short of the bottom still counts as the bottom', () => {
    const { scrollTopAfterRender, BOTTOM_SLACK_PX } = loadScroll()
    // Sub-pixel line heights and fractional DPR routinely leave a body a fraction short of its own
    // arithmetic. A strict comparison would read that as "scrolled up" and stop following forever.
    const next = scrollTopAfterRender({ scrollTop: 3199.5, scrollHeight: 4000, clientHeight: 800 }, 4200)
    assert.equal(next, 4200)
    assert.ok(BOTTOM_SLACK_PX > 0, 'the slack is the point; zero reintroduces the stuck-forever bug')
  })

  test('just outside the slack is treated as deliberate', () => {
    const { scrollTopAfterRender, BOTTOM_SLACK_PX } = loadScroll()
    const scrollTop = 4000 - 800 - (BOTTOM_SLACK_PX + 1)
    const next = scrollTopAfterRender({ scrollTop, scrollHeight: 4000, clientHeight: 800 }, 4200)
    assert.equal(next, scrollTop)
  })

  test('content shorter than the viewport always goes to the bottom', () => {
    const { scrollTopAfterRender } = loadScroll()
    // Nothing to preserve, and the first render of a short transcript must not be pinned at 0.
    assert.equal(scrollTopAfterRender({ scrollTop: 0, scrollHeight: 120, clientHeight: 800 }, 200), 200)
  })

  test('a first render, with no geometry at all, goes to the bottom', () => {
    const { scrollTopAfterRender } = loadScroll()
    assert.equal(scrollTopAfterRender({}, 900), 900)
    assert.equal(scrollTopAfterRender(null, 900), 900)
  })
})
