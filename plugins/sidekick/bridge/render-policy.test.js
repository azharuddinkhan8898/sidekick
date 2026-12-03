// The policy object is data, so these tests pin the things that go quietly wrong when it is edited:
// a regex that no longer matches the phrasing people actually use, a gate that fires on absent data,
// and budget numbers that stop being coherent with each other.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const {
  BUDGET, CLAMP, PULL, GATES, ROUTES, pushesFor, STYLE_FIELDS, STYLE_NOISE, isNoise, styleFieldsFor
} = require('./render-policy')

test('budgets are internally coherent', () => {
  assert.ok(BUDGET.element < BUDGET.message, 'one element must not be able to spend the message budget')
  assert.ok(BUDGET.message < BUDGET.messageMax)
  assert.ok(CLAMP.text < BUDGET.element)
  assert.ok(CLAMP.propsInline < CLAMP.propsPushed, 'a route asking for props should widen the clamp')
  assert.ok(PULL.html > CLAMP.html, 'pulls are opt-in, so they can afford to be generous')
  assert.ok(PULL.max >= PULL.html)
  // 25 providers × 20 keys is what probe.js is allowed to send, and a real 15 × 8 page already
  // measures 8.4k — the generic section budget cannot hold it.
  assert.ok(PULL.contexts > PULL.max, 'the contexts section is structurally wider than any other')
})

test('a plain question pushes nothing', () => {
  assert.deepEqual([...pushesFor({ text: 'what does this component do?' })], [],
    'the common case must cost nothing beyond the always-on fields')
})

test('layout wording pushes styles', () => {
  for (const text of [
    'why is this misaligned?',
    'the padding looks off',
    'this card overlaps the footer',
    'text is cut off on mobile',
    'the font is too small',
    'wrong colour on this button'
  ]) {
    assert.ok(pushesFor({ text }).has('styles'), `expected styles for: ${text}`)
  }
})

test('failure wording pushes the runtime tails', () => {
  const pushes = pushesFor({ text: 'this page is blank and the boards never load' })
  assert.ok(pushes.has('console'))
  assert.ok(pushes.has('network'))
})

test('copy wording pushes props, where CMS text lives', () => {
  assert.ok(pushesFor({ text: 'the german translation is wrong here' }).has('props'))
})

test('interaction wording pushes both styles and props', () => {
  const pushes = pushesFor({ text: 'clicking this button does nothing' })
  assert.ok(pushes.has('styles'))
  assert.ok(pushes.has('props'))
})

// ---- gates ------------------------------------------------------------------------------------

test('an invisible element pushes its styles without being asked', () => {
  const el = { visibility: { visible: false, reason: 'ancestor display:none' }, react: { source: { file: 'x', line: 1 } } }
  assert.ok(pushesFor({ text: 'where is the card?', element: el }).has('styles'))
})

test('a missing verdict does not claim the element is invisible', () => {
  const el = { react: { source: { file: 'x', line: 1 } } } // Phase 1: no visibility field at all
  assert.ok(!pushesFor({ text: 'q', element: el }).has('styles'),
    'absence of a verdict is not a verdict')
})

test('a visible element pushes nothing', () => {
  const el = { visibility: { visible: true }, react: { source: { file: 'x', line: 1 } } }
  assert.deepEqual([...pushesFor({ text: 'q', element: el })], [])
})

test('no source pointer pushes the markup instead', () => {
  const el = { visibility: { visible: true }, react: { available: true, source: null } }
  assert.ok(pushesFor({ text: 'q', element: el }).has('html'),
    'with no file:line to read, the markup is the only way to locate anything')
})

test('every gate and route names itself and pushes something real', () => {
  const targets = new Set(['styles', 'html', 'props', 'console', 'network'])
  for (const rule of [...GATES, ...ROUTES]) {
    assert.ok(rule.name, 'an unnamed rule cannot be discussed in a bug report')
    assert.ok(rule.push.length > 0)
    for (const p of rule.push) assert.ok(targets.has(p), `unknown push target: ${p}`)
  }
})

// ---- styles -----------------------------------------------------------------------------------

test('noise values are recognised, real ones are not', () => {
  assert.equal(isNoise('position', 'static'), true)
  assert.equal(isNoise('background-color', 'rgba(0, 0, 0, 0)'), true)
  assert.equal(isNoise('opacity', '1'), true)
  assert.equal(isNoise('position', 'absolute'), false)
  assert.equal(isNoise('opacity', '0'), false, 'opacity:0 is exactly the interesting case')
  assert.equal(isNoise('display', 'block'), false, 'display is always worth reporting')
})

test('flex and grid properties appear only under the matching display', () => {
  const block = styleFieldsFor('block')
  assert.ok(!block.includes('flex-direction'))
  assert.ok(!block.includes('grid-template-columns'))

  const flex = styleFieldsFor('flex')
  assert.ok(flex.includes('flex-direction'))
  assert.ok(flex.includes('gap'))
  assert.ok(!flex.includes('grid-template-columns'))

  assert.ok(styleFieldsFor('inline-grid').includes('grid-template-columns'))
})

test('style fields are unique and every noise entry refers to a rendered field', () => {
  assert.equal(new Set(STYLE_FIELDS).size, STYLE_FIELDS.length, 'a duplicate would render twice')
  for (const prop of Object.keys(STYLE_NOISE)) {
    assert.ok(styleFieldsFor('flex grid').includes(prop),
      `${prop} has a noise rule but is never rendered`)
  }
})
