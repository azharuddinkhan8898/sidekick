// extension/activity.js — rendering the tool-activity feed.
//
// Three things this fixes, all reported from the panel rather than found in code:
//
//  1. **One line told you nothing.** A row was `<tool> <target>`, and `target` was the first 60
//     characters of the command — which in this repo is always the `cd '<repo path>' &&` prefix, so
//     every Bash row rendered identically. The row now carries the real command, and expands to show
//     what was run and what came back.
//  2. **The feed vanished when the turn ended.** It was cleared as "progress, not conversation", but
//     the moment you most want to read how an answer was reached is *after* you have the answer. A
//     turn's calls are now attached to its reply and rendered collapsed beneath it.
//  3. **It was capped at 14.** Fine for a live tail, wrong for a record — the entries it dropped were
//     the beginning, which is usually where the reasoning is. The cap is now on bytes, bridge-side.
//
// Split out of panel.js for the reason capture.js, pick.js, consent.js, scroll.js and pending.js
// were: panel.js is an IIFE needing `chrome.runtime` and a document, so nothing inside it can be
// tested. This is a pure string function.
;(function (root) {
  'use strict'

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  // Expansion has to survive a re-render, and the panel replaces its whole body on every bridge
  // event — several times a second during a busy turn. So "which rows are open" cannot live in the
  // DOM; it lives in a Set the caller owns, keyed by these ids. Live rows and a past turn's rows need
  // different prefixes or the third step of the current turn would open the third step of an old one.
  const rowKey = (scope, index) => `${scope}#${index}`
  const listKey = (scope) => `${scope}$list`

  // Only rows with something behind them are made expandable — a caret that opens nothing reads as
  // broken. Tools that send neither field (or an older hook) degrade to exactly the previous row.
  const hasBody = (entry) => Boolean((entry && entry.detail) || (entry && entry.result))

  function renderRow(entry, scope, index, expanded) {
    const key = rowKey(scope, index)
    const open = expanded && expanded.has(key)
    const count = entry.count > 1 ? `<span class="n">×${entry.count}</span>` : ''

    if (!hasBody(entry)) {
      return `<li class="act"><div class="actrow plain">` +
        `<span class="t">${escape(entry.tool)}</span>` +
        `<span class="g">${escape(entry.target || '')}</span>${count}</div></li>`
    }

    const io = []
    if (entry.detail) io.push(`<div class="io"><span class="lbl">IN</span><pre>${escape(entry.detail)}</pre></div>`)
    if (entry.result) io.push(`<div class="io"><span class="lbl">OUT</span><pre>${escape(entry.result)}</pre></div>`)

    return `<li class="act${open ? ' open' : ''}">` +
      `<button class="actrow" data-toggle="${escape(key)}" aria-expanded="${open}">` +
      `<span class="caret">${open ? '▾' : '▸'}</span>` +
      `<span class="t">${escape(entry.tool)}</span>` +
      `<span class="g">${escape(entry.target || '')}</span>${count}</button>` +
      `<div class="actio">${io.join('')}</div></li>`
  }

  // The live feed for the turn in flight. Always open — this is the thing being watched.
  function renderActivity(activity, { scope = 'live', expanded } = {}) {
    const list = Array.isArray(activity) ? activity : []
    if (!list.length) return ''
    return `<ul class="acts">${list.map((e, i) => renderRow(e, scope, i, expanded)).join('')}</ul>`
  }

  // A finished turn's record, under its reply. Collapsed by default: the answer is what you came for,
  // and an unrolled 40-step log above every past reply would bury the conversation.
  function renderPastActivity(activity, { scope, expanded } = {}) {
    const list = Array.isArray(activity) ? activity : []
    if (!list.length || !scope) return ''
    const key = listKey(scope)
    const open = expanded && expanded.has(key)
    const label = `${list.length} step${list.length === 1 ? '' : 's'}`
    return `<div class="past${open ? ' open' : ''}">` +
      `<button class="pasttoggle" data-toggle="${escape(key)}" aria-expanded="${open}">` +
      `<span class="caret">${open ? '▾' : '▸'}</span>${escape(label)}</button>` +
      `${open ? renderActivity(list, { scope, expanded }) : ''}</div>`
  }

  // Toggle membership. Returns the new open state so a caller can act on it without re-reading.
  function toggle(expanded, key) {
    if (!expanded || !key) return false
    if (expanded.has(key)) { expanded.delete(key); return false }
    expanded.add(key)
    return true
  }

  root.DEV_CHAT_ACTIVITY = { renderActivity, renderPastActivity, toggle, rowKey, listKey, hasBody }
})(globalThis)
