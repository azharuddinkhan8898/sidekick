// plugins/sidekick/extension/replay-rules.js
// The screen recorder's rules (replay spec §4, §5.2–5.4), pure so they're tested without a page: which
// stylesheets are stored once by hash, which inputs are masked, what is blocked, how events are batched.
// Loaded in the page's MAIN world before replay-record.js, which is the only caller there.
;(function (root) {
  'use strict'

  const MIN_SHEET_BYTES = 8192
  const BATCH_MS = 2000
  const BATCH_BYTES = 256 * 1024
  const CHECKOUT_MS = 60000

  // bridge/har-redact.js's PAYMENT_KEY, copied because the page can't require it; a test pins the two
  // together. The second list is the card fields redact.js's DROP_KEY names.
  const PAYMENT_KEY = /expir|^exp(month|year|date)?$|securitycode|cardholder|paymenttoken|routing|sortcode|iban|swift|\bbic\b|bankaccount|^pin$|pincode|pinnumber/i
  const CARD_KEY = /card.?num|cardnumber|^pan$|cvv|cvc/i

  // Every input type rrweb knows, so maskInputFn sees every value and decides (probe, Plan 14 Task 1).
  const MASK_ALL = {
    color: true, date: true, 'datetime-local': true, email: true, month: true, number: true, range: true,
    search: true, tel: true, text: true, time: true, url: true, week: true, textarea: true, select: true, password: true,
    hidden: true
  }

  let encoder = null
  // UTF-8 bytes. A string's UTF-8 length is never below its UTF-16 length, so only a short one is encoded.
  function atLeastBytes(text, minBytes) {
    if (text.length >= minBytes) return true
    if (!encoder) encoder = new TextEncoder()
    return encoder.encode(text).length >= minBytes
  }

  function nodeSlots(node, minBytes, out) {
    if (!node || typeof node !== 'object') return
    const attrs = node.attributes
    if (attrs && typeof attrs._cssText === 'string' && atLeastBytes(attrs._cssText, minBytes)) {
      out.push({ text: attrs._cssText, replace: (hash) => { attrs._cssText = `@sheet:${hash}` } })
    }
    if (Array.isArray(node.childNodes)) for (const child of node.childNodes) nodeSlots(child, minBytes, out)
  }

  // Where a big stylesheet's text sits in an rrweb event (ruling 5): a full snapshot's tree, a mutation's
  // added trees and changed attributes, and an adopted stylesheet's rules.
  // A dev server's CSS hot update rewrites a <style>'s text, which rrweb sends as a text change or an added
  // text node holding the whole sheet (final review I6). `helpers` answer from the recorder's mirror whether
  // a node is a <style>, or a text node inside one; rrweb's own `isStyle` flag on a text node counts too.
  function sheetSlots(event, minBytes = MIN_SHEET_BYTES, { isStyleElement = () => false, isTextInStyle = () => false } = {}) {
    const out = []
    if (!event || !event.data) return out
    const data = event.data
    if (event.type === 2) nodeSlots(data.node, minBytes, out)
    if (event.type === 3 && data.source === 0) {
      for (const add of data.adds || []) {
        nodeSlots(add && add.node, minBytes, out)
        const node = add && add.node
        if (node && node.type === 3 && typeof node.textContent === 'string' && atLeastBytes(node.textContent, minBytes) &&
            (node.isStyle === true || isStyleElement(add.parentId))) {
          out.push({ text: node.textContent, replace: (hash) => { node.textContent = `@sheet:${hash}` } })
        }
      }
      for (const change of data.attributes || []) nodeSlots(change, minBytes, out)
      for (const text of data.texts || []) {
        if (text && typeof text.value === 'string' && atLeastBytes(text.value, minBytes) && isTextInStyle(text.id)) {
          out.push({ text: text.value, replace: (hash) => { text.value = `@sheet:${hash}` } })
        }
      }
    }
    if (event.type === 3 && data.source === 15) {
      for (const style of data.styles || []) {
        if (!style || !Array.isArray(style.rules) || !style.rules.length) continue
        const text = style.rules.map((r) => (r && r.rule) || '').join('\n')
        if (!atLeastBytes(text, minBytes)) continue
        out.push({ text, replace: (hash) => { style.rules = []; style._sheet = hash } })
      }
    }
    return out
  }

  const attr = (el, name) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(name) : null)

  // Replay spec §4: an autocomplete token starting cc-, or a name or id on the payment lists.
  function isCardField(el) {
    if (!el) return false
    const autocomplete = String(attr(el, 'autocomplete') || '').toLowerCase()
    if (autocomplete.split(/\s+/).some((token) => token.startsWith('cc-'))) return true
    return [attr(el, 'name'), attr(el, 'id')].some((v) => v && (PAYMENT_KEY.test(v) || CARD_KEY.test(v)))
  }

  function matchesAny(el, selectors) {
    for (const sel of selectors) {
      try {
        if (el && typeof el.matches === 'function' && el.matches(sel)) return true
      } catch {
        // An invalid selector masks nothing; it never stops the recording.
      }
    }
    return false
  }

  function isPassword(el) {
    return Boolean(el) && (String(el.type || '').toLowerCase() === 'password' || String(attr(el, 'type') || '').toLowerCase() === 'password')
  }

  // Whether the page's own engine parses a selector. Outside a page (tests) every one passes.
  function parsesInPage(sel) {
    const doc = root.document
    if (!doc || typeof doc.createDocumentFragment !== 'function') return true
    try {
      doc.createDocumentFragment().querySelector(sel)
      return true
    } catch {
      return false
    }
  }

  function recordOptions(replay, { emit, isValidSelector = parsesInPage }) {
    const config = replay || {}
    const mask = Array.isArray(config.mask) ? config.mask : []
    // rrweb gets one joined selector, and one part that doesn't parse makes all of it match nothing — the
    // panel included (final review I5). A config selector the page can't parse is left out.
    const block = (Array.isArray(config.block) ? config.block : []).filter((sel) => isValidSelector(sel))
    return {
      emit,
      checkoutEveryNms: CHECKOUT_MS,
      inlineStylesheet: true,
      inlineImages: false,
      recordCanvas: false,
      collectFonts: false,
      blockSelector: ['#dev-chat-host', ...block].join(', '),
      maskInputOptions: { ...MASK_ALL },
      maskInputFn: (text, el) => {
        const value = String(text == null ? '' : text)
        if (isPassword(el) || isCardField(el) || matchesAny(el, mask)) return '*'.repeat(value.length)
        return value
      }
    }
  }

  // Batches of at most maxBytes, sent maxMs after their first event at the latest. The push also checks
  // the clock: a background tab's timers can be throttled to once a minute.
  function createBatcher({ send, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, maxMs = BATCH_MS, maxBytes = BATCH_BYTES }) {
    let seq = 0
    let events = []
    let bytes = 0
    let firstAt = 0
    let timer = null

    function flush() {
      if (timer !== null) { clearTimer(timer); timer = null }
      if (!events.length) return
      const batch = { seq: seq++, events }
      events = []
      bytes = 0
      send(batch)
    }

    function push(event, size) {
      const n = Number(size) || 0
      if (n > maxBytes) {
        flush()
        send({ seq: seq++, events: [event] })
        return
      }
      if (events.length && bytes + n > maxBytes) flush()
      if (!events.length) {
        firstAt = now()
        timer = setTimer(flush, maxMs)
        if (timer === undefined) timer = null
      }
      events.push(event)
      bytes += n
      if (bytes >= maxBytes || now() - firstAt >= maxMs) flush()
    }

    return { push, flush }
  }

  root.DEV_CHAT_REPLAY_RULES = {
    MIN_SHEET_BYTES, BATCH_MS, BATCH_BYTES, CHECKOUT_MS, PAYMENT_KEY, CARD_KEY,
    sheetSlots, isCardField, recordOptions, createBatcher
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DEV_CHAT_REPLAY_RULES
})(globalThis)
