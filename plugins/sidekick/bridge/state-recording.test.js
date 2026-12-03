// plugins/sidekick/bridge/state-recording.test.js
// The in-flight recording lives on the session because a recorded navigate reloads the page and takes
// panel.js's memory with it. These are pure functions over a session object, so they are tested
// directly rather than through the bridge.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const state = require('./state')

const session = () => state.emptySession('/repo')
const click = (css) => ({ verb: 'click', target: { candidates: [{ kind: 'testid', css }] } })

describe('state: in-flight recording', () => {
  test('a fresh session is not recording', () => {
    assert.deepEqual(state.recordingSummary(session()), { active: false, steps: 0, checks: 0 })
  })

  test('startRecording captures the page identity the replay will need', () => {
    const s = session()
    const rec = state.startRecording(s, {
      startUrl: 'http://local.todoapp.test:3000/en/app/todos',
      viewport: { w: 1536, h: 864 },
      lang: 'en',
      recordedAs: 'demo.user@example.com'
    })
    assert.equal(rec.startUrl, 'http://local.todoapp.test:3000/en/app/todos')
    assert.deepEqual(rec.viewport, { w: 1536, h: 864 })
    assert.equal(rec.lang, 'en')
    assert.equal(rec.recordedAs, 'demo.user@example.com')
    assert.deepEqual(rec.steps, [])
    assert.ok(rec.startedAt)
    assert.equal(state.recordingSummary(s).active, true)
  })

  test('appendStep numbers steps from 1 and reports the running count', () => {
    const s = session()
    state.startRecording(s, {})
    assert.deepEqual(state.appendStep(s, click('#a')), {
      ok: true, step: { ...click('#a'), n: 1 }, count: 1
    })
    assert.equal(state.appendStep(s, click('#b')).step.n, 2)
    assert.equal(state.recordingSummary(s).steps, 2)
  })

  test('appendStep is refused when nothing is recording', () => {
    const result = state.appendStep(session(), click('#a'))
    assert.deepEqual(result, { ok: false, reason: 'not recording' })
  })

  test('a checkpoint is an ordinary step, so ordering is intrinsic', () => {
    // The whole reason a checkpoint carries verb:'checkpoint' instead of living in its own array:
    // "verify the cart before removing the item" needs no index reconciliation.
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, click('#a'))
    state.appendStep(s, { verb: 'checkpoint', label: 'Cart is right' })
    state.appendStep(s, click('#remove'))
    assert.deepEqual(s.recording.steps.map((step) => step.verb), ['click', 'checkpoint', 'click'])
    assert.deepEqual(state.recordingSummary(s), { active: true, steps: 3, checks: 1 })
  })

  test('the step list is capped so state.json cannot grow without bound', () => {
    const s = session()
    state.startRecording(s, {})
    for (let i = 0; i < state.MAX_RECORDING_STEPS; i += 1) state.appendStep(s, click(`#a${i}`))
    const overflow = state.appendStep(s, click('#one-too-many'))
    assert.equal(overflow.ok, false)
    assert.equal(overflow.capped, true)
    assert.equal(s.recording.steps.length, state.MAX_RECORDING_STEPS)
  })

  test('updateStep patches one step in place and leaves its number alone', () => {
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, { verb: 'checkpoint', label: 'draft' })
    const result = state.updateStep(s, 1, { label: 'Cart is right', severity: 'warning' })
    assert.equal(result.ok, true)
    assert.equal(s.recording.steps[0].label, 'Cart is right')
    assert.equal(s.recording.steps[0].severity, 'warning')
    assert.equal(s.recording.steps[0].n, 1)
    assert.equal(s.recording.steps[0].verb, 'checkpoint')
  })

  test('updateStep refuses an unknown step number', () => {
    const s = session()
    state.startRecording(s, {})
    assert.deepEqual(state.updateStep(s, 9, { label: 'x' }), { ok: false, reason: 'no step 9' })
  })

  test('deleteStep drops a stray click and renumbers what is left', () => {
    // The save card lets the user drop a misclick before saving. Renumbering matters because the run
    // report and the screenshot filenames are keyed by step number.
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, click('#a'))
    state.appendStep(s, click('#stray'))
    state.appendStep(s, click('#b'))
    assert.deepEqual(state.deleteStep(s, 2), { ok: true, count: 2 })
    assert.deepEqual(s.recording.steps.map((step) => step.n), [1, 2])
    assert.deepEqual(
      s.recording.steps.map((step) => step.target.candidates[0].css),
      ['#a', '#b']
    )
  })

  test('deleteStep refuses an unknown step number', () => {
    const s = session()
    state.startRecording(s, {})
    assert.deepEqual(state.deleteStep(s, 3), { ok: false, reason: 'no step 3' })
  })

  test('stopRecording hands back the recording and clears the slot', () => {
    const s = session()
    state.startRecording(s, { startUrl: '/x' })
    state.appendStep(s, click('#a'))
    const stopped = state.stopRecording(s)
    assert.equal(stopped.steps.length, 1)
    assert.equal(s.recording, null)
    assert.equal(state.recordingSummary(s).active, false)
    assert.equal(state.stopRecording(s), null)
  })

  test('an in-flight recording survives a save/load round trip', () => {
    // This is the property the whole design rests on: a recorded navigate reloads the page, and the
    // steps have to still be there afterwards.
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devchat-state-'))
    const file = path.join(dir, 'state.json')

    const s = session()
    state.startRecording(s, { startUrl: '/en/app/todos' })
    state.appendStep(s, click('#a'))
    state.save(s, { file, dir })

    const reloaded = state.load('/repo', { file })
    assert.equal(reloaded.recording.steps.length, 1)
    assert.equal(reloaded.recording.startUrl, '/en/app/todos')
  })

  test('state.json is 0600 and its directory 0700 — an in-flight recording holds raw, unredacted fill values', () => {
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devchat-state-'))
    const file = path.join(dir, 'state.json')

    state.save(session(), { file, dir })

    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  })

  test('clearMessages leaves an in-flight recording alone', () => {
    // `reset` is about emptying the transcript. A recording in progress is not conversation, and
    // wiping it would lose work the user is in the middle of.
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, click('#a'))
    state.clearMessages(s)
    assert.equal(s.recording.steps.length, 1)
  })
})

describe('state: captures in a recording', () => {
  const capture = (name, after) => ({ verb: 'capture', name, source: { kind: 'api' }, after })

  test("deleting a step shifts every later capture's after", () => {
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, click('#a'))
    state.appendStep(s, click('#b'))
    state.appendStep(s, capture('x', 2))
    state.appendStep(s, { verb: 'checkpoint', then: [] })
    state.deleteStep(s, 1)
    const cap = s.recording.steps.find((step) => step.verb === 'capture')
    assert.equal(cap.n, 2)
    assert.equal(cap.after, 1)
  })

  test('deleting the step a capture is after moves it to the step before', () => {
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, click('#a'))
    state.appendStep(s, click('#b'))
    state.appendStep(s, capture('x', 2))
    state.deleteStep(s, 2)
    assert.equal(s.recording.steps[1].after, 1)
  })

  test('an after of 0 (the page load) stays 0, and an earlier after does not move', () => {
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, capture('x', 0))
    state.appendStep(s, click('#a'))
    state.appendStep(s, click('#b'))
    state.appendStep(s, capture('y', 1))
    state.deleteStep(s, 3)
    assert.deepEqual(s.recording.steps.map((step) => step.after), [0, undefined, 1])
  })

  test('replaceStep swaps a step whole, keeping its number', () => {
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, { verb: 'checkpoint', label: 'old', when: { mode: 'all', entries: [] }, then: [], t: 5 })
    const result = state.replaceStep(s, 1, { verb: 'checkpoint', label: 'new', then: [], n: 9 })
    assert.equal(result.ok, true)
    assert.deepEqual(s.recording.steps[0], { verb: 'checkpoint', label: 'new', then: [], n: 1, t: 5 })
    assert.deepEqual(state.replaceStep(s, 7, { verb: 'checkpoint' }), { ok: false, reason: 'no step 7' })
  })

  test('the summary counts variables, and only says so when there are any', () => {
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, click('#a'))
    assert.deepEqual(state.recordingSummary(s), { active: true, steps: 1, checks: 0 })
    state.appendStep(s, capture('x', 1))
    state.appendStep(s, capture('y', 1))
    assert.deepEqual(state.recordingSummary(s), { active: true, steps: 3, checks: 0, variables: 2 })
  })
})

describe('state: inputs while recording (Plan 18)', () => {
  test('a recording starts with no inputs; addInput appends', () => {
    const s = session()
    state.startRecording(s, {})
    assert.deepEqual(s.recording.inputs, [])
    assert.deepEqual(state.addInput(s, { name: 'todo', default: 'A' }), { ok: true, inputs: [{ name: 'todo', default: 'A' }] })
    assert.equal(state.addInput(session(), { name: 'x', default: '' }).ok, false)
  })

  test('setStepTarget patches item or valueFrom, and nothing else', () => {
    const s = session()
    state.startRecording(s, {})
    state.appendStep(s, click('#plus'))
    const item = { list: { candidates: [] }, key: { by: 'text' }, match: { input: 'todo' }, control: { candidates: [] } }
    const r = state.setStepTarget(s, 1, { item, verb: 'fill', n: 9 })
    assert.equal(r.ok, true)
    assert.deepEqual(s.recording.steps[0].item, item)
    assert.equal(s.recording.steps[0].verb, 'click')
    assert.equal(s.recording.steps[0].n, 1)
    assert.equal(state.setStepTarget(s, 7, { item }).ok, false)
  })

  test('a recording persisted before inputs existed still takes one', () => {
    const s = session()
    state.startRecording(s, {})
    delete s.recording.inputs
    assert.equal(state.addInput(s, { name: 'todo', default: '' }).ok, true)
    assert.deepEqual(s.recording.inputs.map((i) => i.name), ['todo'])
  })
})
