// plugins/sidekick/bridge/batch.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const batch = require('./batch')

describe('validateSteps', () => {
  test('normalises every shorthand', () => {
    const out = batch.validateSteps([
      { click: 'e3' }, { type: ['e4', '2026-12-01'] }, { select: ['e5', 'high'] }, { check: ['e6', false] },
      { press: 'Enter' }, { press: ['e4', 'Tab'] }, { navigate: '/en/app' },
      { waitFor: 'idle' }, { waitFor: 'text=Done' }, { eval: 'location.pathname' }, { snapshot: true }
    ])
    assert.equal(out.ok, true)
    assert.deepEqual(out.steps, [
      { verb: 'click', target: 'e3' },
      { verb: 'type', target: 'e4', text: '2026-12-01' },
      { verb: 'select', target: 'e5', value: 'high' },
      { verb: 'check', target: 'e6', checked: false },
      { verb: 'press', key: 'Enter' },
      { verb: 'press', target: 'e4', key: 'Tab' },
      { verb: 'navigate', url: '/en/app' },
      { verb: 'waitFor', idle: true },
      { verb: 'waitFor', target: 'text=Done' },
      { verb: 'eval', expression: 'location.pathname' },
      { verb: 'snapshot' }
    ])
  })

  test('an empty string is a legal thing to type — it clears the field', () => {
    assert.equal(batch.validateSteps([{ type: ['e4', ''] }]).ok, true)
  })

  test('names the step that is wrong', () => {
    assert.equal(batch.validateSteps([{ click: 'e3' }, { clik: 'e4' }]).reason,
      'step 2: unknown verb "clik" — one of click, type, select, check, press, navigate, waitFor, eval, snapshot')
    assert.equal(batch.validateSteps([{ click: 'e3', type: ['e4', 'x'] }]).reason, 'step 1: must have exactly one verb, got click, type')
    assert.equal(batch.validateSteps([{ type: 'e4' }]).reason, 'step 1: type takes [target, text]')
    assert.equal(batch.validateSteps([{ check: ['e4', 'yes'] }]).reason, 'step 1: check takes [target, true|false]')
    assert.equal(batch.validateSteps(['click e3']).reason, 'step 1: must be an object like {"click":"e12"}')
  })

  test('refuses an empty batch and an oversized one', () => {
    assert.equal(batch.validateSteps([]).reason, 'steps must be a non-empty array')
    assert.equal(batch.validateSteps('nope').reason, 'steps must be a non-empty array')
    const many = Array.from({ length: 26 }, () => ({ click: 'e1' }))
    assert.equal(batch.validateSteps(many).reason, 'at most 25 steps per batch, got 26')
  })
})

describe('needsConsent', () => {
  test('any acting step needs consent; reading never does', () => {
    const read = batch.validateSteps([{ snapshot: true }, { eval: '1' }, { waitFor: 'idle' }]).steps
    assert.equal(batch.needsConsent(read), false)
    for (const step of [{ click: 'e1' }, { type: ['e1', 'x'] }, { select: ['e1', 'x'] }, { check: ['e1', true] }, { press: 'Enter' }, { navigate: '/x' }]) {
      assert.equal(batch.needsConsent(batch.validateSteps([{ snapshot: true }, step]).steps), true, JSON.stringify(step))
    }
  })
})

describe('describeSteps', () => {
  test('the why, then a numbered list the user can read', () => {
    const steps = batch.validateSteps([{ click: 'e3' }, { type: ['e4', '2026-12-01'] }, { waitFor: 'idle' }]).steps
    assert.equal(batch.describeSteps(steps, 'Change the due date'),
      'Change the due date\n\n1. click e3\n2. type e4 "2026-12-01"\n3. wait for the page to settle')
  })

  test('a card-shaped value is masked on the card', () => {
    const steps = batch.validateSteps([{ type: ['e9', '4111 1111 1111 1111'] }]).steps
    assert.equal(batch.describeSteps(steps, ''), '1. type e9 "••••••"')
  })
})
