// plugins/sidekick/extension/replay-rules.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const rules = require('./replay-rules')
const harRedact = require('../bridge/har-redact')

const { sheetSlots, isCardField, recordOptions, createBatcher, MIN_SHEET_BYTES, BATCH_MS, BATCH_BYTES, CHECKOUT_MS } = rules

const styleNode = (id, cssText) => ({ type: 2, tagName: 'style', id, attributes: { _cssText: cssText }, childNodes: [] })
const fullSnapshot = (...styles) => ({
  type: 2, timestamp: 1,
  data: { node: { type: 0, id: 1, childNodes: [{ type: 2, tagName: 'html', id: 2, attributes: {}, childNodes: [{ type: 2, tagName: 'head', id: 3, attributes: {}, childNodes: styles }] }] } }
})

// A stand-in element: the attributes rrweb's maskInputFn hands over, and matches() for replay.mask.
const el = (attrs = {}, matching = []) => ({
  tagName: attrs.tag || 'INPUT',
  type: attrs.type || 'text',
  getAttribute: (n) => (attrs[n] === undefined ? null : attrs[n]),
  matches: (sel) => matching.includes(sel)
})

test('the budgets are the spec\'s', () => {
  assert.equal(MIN_SHEET_BYTES, 8192)
  assert.equal(BATCH_MS, 2000)
  assert.equal(BATCH_BYTES, 256 * 1024)
  assert.equal(CHECKOUT_MS, 60000)
})

test('sheetSlots: a full snapshot\'s big _cssText becomes @sheet:<hash>, a small one stays', () => {
  const big = '.a{color:red}'.repeat(800) // 10.4 KB
  const small = '.b{color:blue}'.repeat(140) // ~2 KB
  const event = fullSnapshot(styleNode(4, big), styleNode(5, small))
  const slots = sheetSlots(event)
  assert.equal(slots.length, 1)
  assert.equal(slots[0].text, big)
  slots[0].replace('abc123')
  const head = event.data.node.childNodes[0].childNodes[0]
  assert.equal(head.childNodes[0].attributes._cssText, '@sheet:abc123')
  assert.equal(head.childNodes[1].attributes._cssText, small)
})

test('sheetSlots: counts UTF-8 bytes, not characters', () => {
  const wide = 'é'.repeat(4100) // 4,100 characters, 8,200 bytes
  assert.equal(sheetSlots(fullSnapshot(styleNode(4, wide))).length, 1)
  assert.equal(sheetSlots(fullSnapshot(styleNode(4, 'e'.repeat(4100)))).length, 0)
})

test('sheetSlots: a mutation that adds a style node, and an adopted sheet over 8 KB', () => {
  const big = '.a{color:red}'.repeat(800)
  const mutation = {
    type: 3, timestamp: 2,
    data: {
      source: 0, texts: [], removes: [],
      adds: [{ parentId: 3, nextId: null, node: { type: 2, tagName: 'div', id: 9, attributes: {}, childNodes: [styleNode(10, big)] } }],
      attributes: [{ id: 11, attributes: { _cssText: big } }, { id: 12, attributes: { class: 'x' } }]
    }
  }
  const slots = sheetSlots(mutation)
  assert.equal(slots.length, 2)
  slots.forEach((s) => s.replace('h1'))
  assert.equal(mutation.data.adds[0].node.childNodes[0].attributes._cssText, '@sheet:h1')
  assert.equal(mutation.data.attributes[0].attributes._cssText, '@sheet:h1')
  assert.deepEqual(mutation.data.attributes[1].attributes, { class: 'x' })

  const rule = '.c{margin:0 auto;padding:1px}'
  const adopted = {
    type: 3, timestamp: 3,
    data: { source: 15, id: 1, styleIds: [1, 2], styles: [
      { styleId: 1, rules: Array.from({ length: 400 }, (_, i) => ({ rule: rule, index: i })) },
      { styleId: 2, rules: [{ rule: '.d{}' }] }
    ] }
  }
  const adoptedSlots = sheetSlots(adopted)
  assert.equal(adoptedSlots.length, 1)
  assert.equal(adoptedSlots[0].text, Array.from({ length: 400 }, () => rule).join('\n'))
  adoptedSlots[0].replace('h2')
  assert.deepEqual(adopted.data.styles[0], { styleId: 1, rules: [], _sheet: 'h2' })
  assert.deepEqual(adopted.data.styles[1].rules, [{ rule: '.d{}' }])
})

test('sheetSlots: other events have none', () => {
  assert.deepEqual(sheetSlots({ type: 4, timestamp: 1, data: { href: 'x', width: 1, height: 1 } }), [])
  assert.deepEqual(sheetSlots({ type: 3, timestamp: 1, data: { source: 1, positions: [] } }), [])
  assert.deepEqual(sheetSlots(null), [])
})

test('isCardField: name=cardNumber, autocomplete=cc-csc and id=cvv are card fields; name=trackingNumber and type=email are not', () => {
  assert.equal(isCardField(el({ name: 'cardNumber' })), true)
  assert.equal(isCardField(el({ autocomplete: 'cc-csc' })), true)
  assert.equal(isCardField(el({ autocomplete: 'billing cc-number' })), true)
  assert.equal(isCardField(el({ id: 'cvv' })), true)
  assert.equal(isCardField(el({ name: 'pan' })), true)
  assert.equal(isCardField(el({ name: 'expiryDate' })), true, 'har-redact\'s payment list')
  assert.equal(isCardField(el({ name: 'securityCode' })), true)
  assert.equal(isCardField(el({ name: 'trackingNumber' })), false)
  assert.equal(isCardField(el({ type: 'email', name: 'email' })), false)
  assert.equal(isCardField(el({ name: 'company', autocomplete: 'organization' })), false)
  assert.equal(isCardField(null), false)
})

test('isCardField: its payment list is har-redact\'s', () => {
  assert.equal(rules.PAYMENT_KEY.source, harRedact.PAYMENT_KEY.source)
  assert.equal(rules.PAYMENT_KEY.flags, harRedact.PAYMENT_KEY.flags)
})

test('recordOptions: blocks #dev-chat-host plus the config\'s selectors; masks passwords, card fields and replay.mask; leaves an email field as typed', () => {
  const emit = () => {}
  const opts = recordOptions({ enabled: true, mask: ['input[name="otp"]'], block: ['iframe[id^="iframe_"]'] }, { emit })
  assert.equal(opts.emit, emit)
  assert.equal(opts.checkoutEveryNms, 60000)
  assert.equal(opts.inlineStylesheet, true)
  assert.equal(opts.inlineImages, false)
  assert.equal(opts.recordCanvas, false)
  assert.equal(opts.collectFonts, false)
  assert.equal(opts.blockSelector, '#dev-chat-host, iframe[id^="iframe_"]')
  for (const type of ['text', 'email', 'password', 'tel', 'number', 'search', 'url', 'date', 'textarea', 'select']) {
    assert.equal(opts.maskInputOptions[type], true, type)
  }
  assert.equal(opts.maskInputFn('hunter2', el({ type: 'password' })), '*******')
  assert.equal(opts.maskInputFn('4111111111111111', el({ name: 'cardNumber' })), '****************')
  assert.equal(opts.maskInputFn('123', el({ autocomplete: 'cc-csc' })), '***')
  assert.equal(opts.maskInputFn('9999', el({ name: 'otp' }, ['input[name="otp"]'])), '****')
  assert.equal(opts.maskInputFn('a@b.c', el({ type: 'email', name: 'email' })), 'a@b.c')
  assert.equal(opts.maskInputFn('1234', el({ name: 'trackingNumber' })), '1234')
})

test('recordOptions: no config selectors → only the panel host is blocked; a bad mask selector masks nothing and never throws', () => {
  const opts = recordOptions({ enabled: true, mask: ['input['], block: [] }, { emit () {} })
  assert.equal(opts.blockSelector, '#dev-chat-host')
  const throwing = { ...el({ name: 'x' }), matches: () => { throw new Error('SyntaxError') } }
  assert.equal(opts.maskInputFn('abc', throwing), 'abc')
  assert.equal(recordOptions(undefined, { emit () {} }).blockSelector, '#dev-chat-host')
})

function fakeClock() {
  let t = 1000
  let timers = []
  return {
    now: () => t,
    setTimer: (fn, ms) => { const timer = { fn, at: t + ms }; timers.push(timer); return timer },
    clearTimer: (timer) => { timers = timers.filter((x) => x !== timer) },
    advance(ms) {
      t += ms
      for (const timer of timers.filter((x) => x.at <= t)) { timers = timers.filter((x) => x !== timer); timer.fn() }
    },
    pending: () => timers.length
  }
}

test('createBatcher: flushes at 2 s, at 256 KB, and an oversize event alone, with seq counting up', () => {
  const clock = fakeClock()
  const sent = []
  const b = createBatcher({ send: (batch) => sent.push(batch), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
  b.push({ n: 1 }, 100)
  b.push({ n: 2 }, 100)
  clock.advance(1999)
  assert.equal(sent.length, 0)
  clock.advance(1)
  assert.deepEqual(sent, [{ seq: 0, events: [{ n: 1 }, { n: 2 }] }])

  // 256 KB: the batch that reaches it goes at once, before 2 s.
  b.push({ n: 3 }, 200 * 1024)
  b.push({ n: 4 }, 56 * 1024)
  assert.deepEqual(sent[1], { seq: 1, events: [{ n: 3 }, { n: 4 }] })
  assert.equal(clock.pending(), 0, 'no timer left for a sent batch')

  // An event that would push the batch past 256 KB starts the next one.
  b.push({ n: 5 }, 200 * 1024)
  b.push({ n: 6 }, 100 * 1024)
  assert.deepEqual(sent[2], { seq: 2, events: [{ n: 5 }] })

  // Bigger than the whole budget: what was waiting goes first, then the big one alone.
  b.push({ n: 7 }, 300 * 1024)
  assert.deepEqual(sent.slice(3), [{ seq: 3, events: [{ n: 6 }] }, { seq: 4, events: [{ n: 7 }] }])

  b.flush()
  assert.equal(sent.length, 5, 'flushing nothing sends nothing')
  b.push({ n: 8 }, 10)
  b.flush()
  assert.deepEqual(sent[5], { seq: 5, events: [{ n: 8 }] })
})

test('createBatcher: a throttled timer (a background tab) still flushes on the next push past 2 s', () => {
  const clock = fakeClock()
  const sent = []
  const b = createBatcher({ send: (batch) => sent.push(batch), now: clock.now, setTimer: () => null, clearTimer: () => {} })
  b.push({ n: 1 }, 10)
  clock.advance(5000)
  b.push({ n: 2 }, 10)
  assert.deepEqual(sent, [{ seq: 0, events: [{ n: 1 }, { n: 2 }] }])
})

// Final review I5: rrweb gets one joined selector, and one that doesn't parse makes it match nothing —
// the panel itself would be recorded. Each config selector is checked alone; a bad one is left out.
test('recordOptions: an invalid block selector is left out, and the panel host is always blocked', () => {
  const valid = (sel) => !sel.includes('iframe[id^="iframe_"')  || sel === 'iframe[id^="iframe_"]'
  const opts = recordOptions({ enabled: true, mask: [], block: ['iframe[id^="iframe_"', '.card-frame'] }, { emit () {}, isValidSelector: valid })
  assert.equal(opts.blockSelector, '#dev-chat-host, .card-frame')
  const real = recordOptions({ enabled: true, mask: [], block: ['a[b'] }, { emit () {}, isValidSelector: (sel) => sel !== 'a[b' })
  assert.equal(real.blockSelector, '#dev-chat-host')
})

// Final review M1 (re-graded: spec §4's card rule): a hidden input is an input too, and rrweb only asks
// maskInputFn about the types maskInputOptions lists.
test('recordOptions: hidden inputs reach maskInputFn, so a hidden card field is masked', () => {
  const opts = recordOptions({ enabled: true, mask: [], block: [] }, { emit () {}, isValidSelector: () => true })
  assert.equal(opts.maskInputOptions.hidden, true)
  assert.equal(opts.maskInputFn('tok_4111', el({ type: 'hidden', name: 'paymentToken' })), '********')
  assert.equal(opts.maskInputFn('abc', el({ type: 'hidden', name: 'csrf' })), 'abc')
})

// Final review I6: a dev server's CSS hot update rewrites the <style>'s text, so rrweb sends the whole
// stylesheet as a text change (texts[].value) or as an added text node under the <style>. Those take the
// same path as _cssText, when the recorder's mirror says the node sits in a <style>.
test('sheetSlots: a big text change or added text node inside a <style> becomes @sheet:<hash>', () => {
  const big = '.a{color:red}'.repeat(800)
  const styleIds = new Set([20])
  const textInStyle = new Set([21])
  const helpers = { isStyleElement: (id) => styleIds.has(id), isTextInStyle: (id) => textInStyle.has(id) }
  const mutation = {
    type: 3, timestamp: 5,
    data: {
      source: 0, removes: [], attributes: [],
      texts: [{ id: 21, value: big }, { id: 99, value: big }, { id: 21, value: 'small' }],
      adds: [
        { parentId: 20, nextId: null, node: { type: 3, id: 22, textContent: big } },
        { parentId: 30, nextId: null, node: { type: 3, id: 23, textContent: big } },
        { parentId: 31, nextId: null, node: { type: 3, id: 24, textContent: big, isStyle: true } }
      ]
    }
  }
  assert.equal(sheetSlots(mutation).length, 1, 'with no helpers, only the isStyle flag is known')
  const slots = sheetSlots(mutation, undefined, helpers)
  assert.equal(slots.length, 3)
  slots.forEach((s) => s.replace('h9'))
  assert.equal(mutation.data.texts[0].value, '@sheet:h9')
  assert.equal(mutation.data.texts[1].value, big, 'not inside a <style>: left as text')
  assert.equal(mutation.data.texts[2].value, 'small')
  assert.equal(mutation.data.adds[0].node.textContent, '@sheet:h9')
  assert.equal(mutation.data.adds[1].node.textContent, big)
  assert.equal(mutation.data.adds[2].node.textContent, '@sheet:h9', 'rrweb\'s own isStyle flag counts too')
})
