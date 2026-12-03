// extension/scroll.js — whether a re-render is allowed to move the reader.
//
// The panel replaces its whole body on every bridge event, and the tool-activity feed produces one
// every few seconds while a turn is in flight. Pinning scrollTop to the bottom after each of those
// yanks the user out of a long message they are halfway through reading, repeatedly, with no way to
// stop it short of ending the turn.
//
// The rule every chat client converges on: follow the tail only for someone already at the tail.
// Scrolling up is a deliberate act and reads as "leave me here" — so it is honoured until the user
// returns to the bottom themselves.
//
// Split out of panel.js for the reason capture.js, pick.js and consent.js were: panel.js is an IIFE
// that needs `chrome.runtime` and a document, so nothing inside it can be tested. This is a pure
// function of four numbers.
;(function (root) {
  'use strict'

  // Not zero. A body scrolled to its own bottom routinely sits a fraction of a pixel short of the
  // arithmetic under fractional device pixel ratios and sub-pixel line heights, and a strict test
  // would read that as "the user scrolled up" and then never follow the conversation again. It is
  // also a small grace zone: someone a line or two off the bottom is still reading the tail.
  const BOTTOM_SLACK_PX = 40

  // `before` is the body's scroll geometry read *before* the innerHTML replacement, `afterHeight`
  // its scrollHeight afterwards. Returns the scrollTop to apply.
  //
  // Restoring the old scrollTop is deliberate rather than doing nothing: replacing innerHTML resets
  // scrollTop to 0 on its own, so "leave the reader alone" has to be actively re-applied.
  function scrollTopAfterRender(before, afterHeight, slack) {
    const { scrollTop = 0, scrollHeight = 0, clientHeight = 0 } = before || {}
    const grace = typeof slack === 'number' ? slack : BOTTOM_SLACK_PX
    // A body shorter than its viewport has no scroll to preserve and no tail to be away from.
    if (scrollHeight <= clientHeight) return afterHeight
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight
    return distanceFromBottom <= grace ? afterHeight : scrollTop
  }

  root.DEV_CHAT_SCROLL = { scrollTopAfterRender, BOTTOM_SLACK_PX }
})(globalThis)
