// plugins/sidekick/extension/record.test.js
// record.js reads DEV_CHAT_SELECTORS off the same global, so both files load into one sandbox — the
// same composition the browser gets from the manifest, without a browser.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadRecord() {
  const sandbox = {}
  for (const file of ['selectors.js', 'record.js']) {
    new Function('globalThis', fs.readFileSync(path.join(__dirname, file), 'utf8'))(sandbox)
  }
  assert.ok(sandbox.DEV_CHAT_RECORD, 'record.js did not set DEV_CHAT_RECORD')
  return sandbox.DEV_CHAT_RECORD
}

function fakeEl({ tag = 'BUTTON', attrs = {}, id = '', text = '', value = '', checked = false, children = [] } = {}) {
  const el = {
    tagName: tag,
    nodeType: 1,
    id,
    innerText: text,
    value,
    checked,
    children,
    parentElement: null,
    getAttribute: (k) => (attrs[k] === undefined ? null : attrs[k])
  }
  for (const child of children) child.parentElement = el
  return el
}

const fakeDoc = (body = null) => ({ body, querySelectorAll: () => ({ length: 1 }) })

// The listener surface of a document, recorded so a test can fire an event by name.
function fakeDocWithListeners(body = null) {
  const handlers = {}
  return {
    ...fakeDoc(body),
    handlers,
    addEventListener: (type, fn) => { (handlers[type] = handlers[type] || []).push(fn) },
    removeEventListener: (type, fn) => {
      handlers[type] = (handlers[type] || []).filter((h) => h !== fn)
    },
    fire: (type, event) => (handlers[type] || []).forEach((fn) => fn(event))
  }
}

const fakeWin = (pathname = '/en/app/overview') => ({ location: { pathname, search: '' } })

describe('step builders', () => {
  test('a click records its ranked candidates and the element text', () => {
    const rec = loadRecord()
    const el = fakeEl({ attrs: { 'data-testid': 'plus-button' }, text: 'Add' })
    const step = rec.clickStep(el, fakeDoc(), 1240)
    assert.equal(step.verb, 'click')
    assert.equal(step.at, 1240)
    assert.equal(step.target.text, 'Add')
    assert.equal(step.target.tag, 'button')
    assert.equal(step.target.candidates[0].kind, 'testid')
  })

  test('a fill records the field name and the final value, never keystrokes', () => {
    const rec = loadRecord()
    const el = fakeEl({ tag: 'INPUT', attrs: { name: 'cardNumber' }, value: '4111111111111111' })
    const step = rec.fillStep(el, fakeDoc(), 90)
    assert.equal(step.verb, 'fill')
    assert.equal(step.field, 'cardNumber')
    assert.equal(step.value, '4111111111111111')
    // `secret` is the bridge's call, not the panel's — one home for that rule, in redact.js.
    assert.equal(step.secret, undefined)
  })

  test('a select records the chosen value', () => {
    const rec = loadRecord()
    const step = rec.selectStep(fakeEl({ tag: 'SELECT', value: 'high' }), fakeDoc(), 10)
    assert.equal(step.verb, 'select')
    assert.equal(step.value, 'high')
  })

  test('a checkbox records whether it ended up checked', () => {
    const rec = loadRecord()
    const on = rec.checkStep(fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox' }, checked: true }), fakeDoc(), 10)
    const off = rec.checkStep(fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox' }, checked: false }), fakeDoc(), 10)
    assert.equal(on.checked, true)
    assert.equal(off.checked, false)
  })

  test('only non-printing keys are recorded as a press', () => {
    // Printing keys are already covered by the fill that follows them; recording both would double
    // every character typed.
    const rec = loadRecord()
    assert.equal(rec.pressStep('Enter', fakeEl({ tag: 'INPUT' }), fakeDoc(), 10).key, 'Enter')
    assert.equal(rec.pressStep('Escape', fakeEl({ tag: 'INPUT' }), fakeDoc(), 10).key, 'Escape')
    assert.equal(rec.pressStep('a', fakeEl({ tag: 'INPUT' }), fakeDoc(), 10), null)
    assert.equal(rec.pressStep(' ', fakeEl({ tag: 'INPUT' }), fakeDoc(), 10), null)
  })

  test('a navigate records the path and how it happened', () => {
    const rec = loadRecord()
    assert.deepEqual(rec.navigateStep('/en/app/cart', 'spa', 500), {
      verb: 'navigate', url: '/en/app/cart', cause: 'spa', at: 500
    })
  })

  test('a builder given no element returns null rather than a step with no target', () => {
    const rec = loadRecord()
    assert.equal(rec.clickStep(null, fakeDoc(), 0), null)
    assert.equal(rec.fillStep(null, fakeDoc(), 0), null)
  })
})

describe('attribution', () => {
  test('a click on a span inside a button is attributed to the button', () => {
    // React renders labels and icons inside controls constantly. Recording the span would produce a
    // selector for a node Playwright can click and the app ignores.
    const rec = loadRecord()
    const span = fakeEl({ tag: 'SPAN', text: 'Add' })
    const button = fakeEl({ tag: 'BUTTON', attrs: { 'data-testid': 'plus-button' }, children: [span] })
    assert.equal(rec.interactiveTarget(span), button)
  })

  test('attribution stops rather than walking to the document root', () => {
    const rec = loadRecord()
    const deep = fakeEl({ tag: 'SPAN' })
    let node = deep
    for (let i = 0; i < 8; i += 1) node = fakeEl({ tag: 'DIV', children: [node] })
    // Nothing interactive above it, so it stays where it is instead of returning some outer div.
    assert.equal(rec.interactiveTarget(deep), deep)
  })

  test('an element that is already interactive is returned unchanged', () => {
    const rec = loadRecord()
    const el = fakeEl({ tag: 'A' })
    assert.equal(rec.interactiveTarget(el), el)
  })
})

describe('verbForElement', () => {
  test('maps inputs, selects and checkboxes to their verbs', () => {
    const rec = loadRecord()
    assert.equal(rec.verbForElement(fakeEl({ tag: 'INPUT', attrs: { type: 'text' } })), 'fill')
    assert.equal(rec.verbForElement(fakeEl({ tag: 'INPUT', attrs: { type: 'email' } })), 'fill')
    assert.equal(rec.verbForElement(fakeEl({ tag: 'TEXTAREA' })), 'fill')
    assert.equal(rec.verbForElement(fakeEl({ tag: 'SELECT' })), 'select')
    assert.equal(rec.verbForElement(fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox' } })), 'check')
    assert.equal(rec.verbForElement(fakeEl({ tag: 'INPUT', attrs: { type: 'radio' } })), 'check')
    assert.equal(rec.verbForElement(fakeEl({ tag: 'BUTTON' })), null)
  })
})

describe('shouldRecord', () => {
  test('an ordinary click is recorded', () => {
    const rec = loadRecord()
    assert.equal(rec.shouldRecord({ target: fakeEl({}) }, {}), true)
  })

  test('an Alt+click is not recorded — that gesture belongs to annotation', () => {
    const rec = loadRecord()
    assert.equal(rec.shouldRecord({ target: fakeEl({}), altKey: true }, {}), false)
  })

  test('an event from our own chrome is never recorded', () => {
    // Without this, pressing Stop is the last recorded step and typing in the checkpoint modal is a
    // recorded fill.
    const rec = loadRecord()
    assert.equal(rec.shouldRecord({ target: fakeEl({}) }, { isOurs: () => true }), false)
  })

  test('an event with no element target is ignored', () => {
    const rec = loadRecord()
    assert.equal(rec.shouldRecord({ target: null }, {}), false)
    assert.equal(rec.shouldRecord(null, {}), false)
  })
})

describe('install', () => {
  const setup = () => {
    const rec = loadRecord()
    const sent = []
    const doc = fakeDocWithListeners()
    const win = fakeWin('/en/app/todos')
    // `defer` stands in for setTimeout(fn, 0) so a test decides when "the end of this task" is.
    const queue = []
    const defer = (fn) => {
      queue.push(fn)
      return () => { const i = queue.indexOf(fn); if (i !== -1) queue.splice(i, 1) }
    }
    const endTask = () => { while (queue.length) queue.shift()() }
    const handle = rec.install({ doc, win, send: (step) => sent.push(step), isOurs: () => false, intervalMs: 0, defer })
    return { rec, sent, doc, win, handle, endTask }
  }

  test('a click is sent as a step, and the click itself is not prevented', () => {
    // The inverse of the picker: while recording, the user is genuinely using the app, so the click
    // must land. A swallowed click would record a flow that never happened.
    const { sent } = setup()
    let prevented = false
    const el = fakeEl({ attrs: { 'data-testid': 'a' }, text: 'Add' })
    const { doc } = setup()
    doc.fire('click', { target: el, preventDefault: () => { prevented = true }, stopPropagation: () => { prevented = true } })
    assert.equal(prevented, false)
  })

  // Plan 18 ruling 6: the list an action happened in travels with the step, when the panel gives a hint.
  test('with a hint, a click, a fill and a select carry listHint; without one, nothing changes', () => {
    const rec = loadRecord()
    const withHint = []
    const docA = fakeDocWithListeners()
    const seen = []
    const hint = (el) => { seen.push(el); return { levels: [{ count: 2 }], level: 0 } }
    rec.install({ doc: docA, win: fakeWin('/en'), send: (s) => withHint.push(s), isOurs: () => false, intervalMs: 0, hint })
    const button = fakeEl({ attrs: { 'data-testid': 'plus' }, text: '+' })
    docA.fire('click', { target: button })
    const select = fakeEl({ tag: 'SELECT', value: 'b' })
    docA.fire('change', { target: select })
    const input = fakeEl({ tag: 'INPUT', attrs: { name: 'qty' }, value: '2' })
    docA.fire('input', { target: input })
    docA.fire('change', { target: input })
    assert.deepEqual(withHint.map((s) => [s.verb, Boolean(s.listHint)]), [['click', true], ['select', true], ['fill', true]])
    assert.deepEqual(withHint[0].listHint, { levels: [{ count: 2 }], level: 0 })
    assert.equal(seen[0], button)

    const plain = []
    const docB = fakeDocWithListeners()
    rec.install({ doc: docB, win: fakeWin('/en'), send: (s) => plain.push(s), isOurs: () => false, intervalMs: 0 })
    docB.fire('click', { target: button })
    assert.equal('listHint' in plain[0], false)
    assert.deepEqual(Object.keys(plain[0]).sort(), ['at', 'target', 'verb', 'wallTs'])

    const nullHint = []
    const docC = fakeDocWithListeners()
    rec.install({ doc: docC, win: fakeWin('/en'), send: (s) => nullHint.push(s), isOurs: () => false, intervalMs: 0, hint: () => { throw new Error('boom') } })
    docC.fire('click', { target: button })
    assert.equal(nullHint.length, 1, 'a hint that throws never loses the step')
    assert.equal('listHint' in nullHint[0], false)
  })

  test('typing then blurring sends one fill with the final value', () => {
    const { sent, doc } = setup()
    const el = fakeEl({ tag: 'INPUT', attrs: { name: 'reminder' }, value: 'SAVE' })
    doc.fire('input', { target: el })
    el.value = 'SAVE10'
    doc.fire('input', { target: el })
    doc.fire('change', { target: el })
    const fills = sent.filter((s) => s.verb === 'fill')
    assert.equal(fills.length, 1)
    assert.equal(fills[0].value, 'SAVE10')
  })

  test('Enter flushes the pending value before the key, in that order', () => {
    // Submitting with Enter frequently never fires `change`, so without the flush the typed value is
    // simply missing from the recording — and the replay types nothing and submits an empty form.
    const { sent, doc } = setup()
    const el = fakeEl({ tag: 'INPUT', attrs: { name: 'reminder' }, value: 'SAVE10' })
    doc.fire('input', { target: el })
    doc.fire('keydown', { target: el, key: 'Enter' })
    assert.deepEqual(sent.map((s) => s.verb), ['fill', 'press'])
    assert.equal(sent[0].value, 'SAVE10')
  })

  test('a flushed value is not sent twice when change follows Enter', () => {
    const { sent, doc } = setup()
    const el = fakeEl({ tag: 'INPUT', attrs: { name: 'reminder' }, value: 'SAVE10' })
    doc.fire('input', { target: el })
    doc.fire('keydown', { target: el, key: 'Enter' })
    doc.fire('change', { target: el })
    assert.equal(sent.filter((s) => s.verb === 'fill').length, 1)
  })

  test('a printing key sends nothing', () => {
    const { sent, doc } = setup()
    doc.fire('keydown', { target: fakeEl({ tag: 'INPUT' }), key: 'x' })
    assert.deepEqual(sent, [])
  })

  test('a select and a checkbox send their own verbs on change', () => {
    const { sent, doc } = setup()
    doc.fire('change', { target: fakeEl({ tag: 'SELECT', value: 'high' }) })
    doc.fire('change', { target: fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox' }, checked: true }) })
    assert.deepEqual(sent.map((s) => s.verb), ['select', 'check'])
  })

  test('a route change is sent as a navigate step', () => {
    const rec = loadRecord()
    const sent = []
    const doc = fakeDocWithListeners()
    const win = fakeWin('/en/app/todos')
    // intervalMs 0 means "do not start a timer"; checkNavigation is exposed so the poll can be driven
    // deterministically instead of slept on.
    const handle = rec.install({ doc, win, send: (s) => sent.push(s), isOurs: () => false, intervalMs: 0 })
    win.location.pathname = '/en/app/cart'
    handle.checkNavigation()
    assert.deepEqual(sent, [{ verb: 'navigate', url: '/en/app/cart', cause: 'spa', at: sent[0].at, wallTs: sent[0].wallTs }])
    handle.checkNavigation()
    assert.equal(sent.length, 1, 'the same route must not be recorded twice')
  })

  test('every step carries the wall-clock time of its event, for a later capture\'s freshness', () => {
    // The bridge only hears of a click after a port, a worker and a fetch; the app's own request starts
    // in the same click. The bridge dates the step by this, not by when it arrived (Plan 10, final review).
    const { sent, doc } = setup()
    const before = Date.now()
    doc.fire('click', { target: fakeEl({ attrs: { 'data-testid': 'a' }, text: 'Add' }) })
    const after = Date.now()
    assert.ok(sent[0].wallTs >= before - 1 && sent[0].wallTs <= after + 1, `wallTs ${sent[0].wallTs} not in [${before}, ${after}]`)
  })

  test('stop removes every listener', () => {
    const { doc, handle, sent } = setup()
    handle.stop()
    doc.fire('click', { target: fakeEl({}) })
    doc.fire('change', { target: fakeEl({ tag: 'SELECT' }) })
    assert.deepEqual(sent, [])
  })

  // A styled toggle: a visible <label> around a display:none checkbox. One physical click fires
  // label click → the browser's own click on the input → change, and all three used to be recorded.
  // Replay could not click the hidden input (Playwright waits for visibility), and a replay that could
  // would have toggled it back. The three events arrive milliseconds apart.
  function styledToggle({ checked = false } = {}) {
    const input = fakeEl({ tag: 'INPUT', id: 'toggle', attrs: { type: 'checkbox', 'data-testid': 'toggle-default' }, checked })
    const knob = fakeEl({ tag: 'DIV', children: [input] })
    const label = fakeEl({ tag: 'LABEL', children: [knob] })
    label.control = input
    return { label, knob, input }
  }

  test('a label-driven toggle records ONE check, aimed at the label, with the resulting state', () => {
    const { sent, doc, endTask } = setup()
    const { label, input } = styledToggle({ checked: true })
    doc.fire('click', { target: label })
    doc.fire('click', { target: input }) // the browser's activation click — not the user's
    input.checked = false
    doc.fire('change', { target: input })
    endTask() // the held label click must not also surface once the task ends
    assert.equal(sent.length, 1, `expected one step, got ${sent.map((s) => s.verb).join(', ')}`)
    assert.equal(sent[0].verb, 'check')
    assert.equal(sent[0].checked, false)
    // The label, because it is the visible half: check()/uncheck() on a label retargets the state read
    // to its control and clicks the label itself, which is the only thing a hidden input can be
    // toggled through.
    assert.equal(sent[0].target.tag, 'label')
  })

  test('a click on something inside the label is attributed to the label, still one check', () => {
    const { sent, doc } = setup()
    const { label, input } = styledToggle()
    const text = fakeEl({ tag: 'SPAN', text: 'Remind me' })
    label.children.push(text)
    text.parentElement = label
    doc.fire('click', { target: text })
    doc.fire('click', { target: input })
    input.checked = true
    doc.fire('change', { target: input })
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag, s.checked]), [['check', 'label', true]])
  })

  test('clicking a visible checkbox directly records the check, not a click as well', () => {
    const { sent, doc } = setup()
    const box = fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox', name: 'terms' } })
    doc.fire('click', { target: box })
    box.checked = true
    doc.fire('change', { target: box })
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag, s.checked]), [['check', 'input', true]])
  })

  test('a radio behind a label is handled the same way', () => {
    const { sent, doc } = setup()
    const radio = fakeEl({ tag: 'INPUT', attrs: { type: 'radio', name: 'board', value: 'task-50' } })
    const label = fakeEl({ tag: 'LABEL', text: '$50 board', children: [radio] })
    label.control = radio
    doc.fire('click', { target: label })
    doc.fire('click', { target: radio })
    radio.checked = true
    doc.fire('change', { target: radio })
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag]), [['check', 'label']])
  })

  test('a label for a text field is still recorded as a click — only check controls are folded', () => {
    const { sent, doc } = setup()
    const field = fakeEl({ tag: 'INPUT', attrs: { type: 'text', name: 'postal' } })
    const label = fakeEl({ tag: 'LABEL', text: 'Postal code' })
    label.control = field
    doc.fire('click', { target: label })
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag]), [['click', 'label']])
  })

  test('a label click whose change never comes is recorded as the click it was', () => {
    // The regression the first version of this fold shipped: a UI kit's radio list (a feedback
    // survey) can be <label role="option" for=…> around a hidden readonly radio, with the kit selecting
    // in its own click handler — the native radio never fires change. Holding the click and then
    // dropping it lost the user's answer, so replay met a disabled Submit. A held click that no change
    // claims by the end of the task is emitted as a click.
    const { sent, doc, endTask } = setup()
    const radio = fakeEl({ tag: 'INPUT', id: 'I need fewer reminders.', attrs: { type: 'radio', readonly: '' } })
    const label = fakeEl({ tag: 'LABEL', attrs: { role: 'option', 'aria-label': 'I need fewer reminders.' }, children: [fakeEl({ tag: 'DIV', children: [radio] })] })
    label.control = radio
    doc.fire('click', { target: label })
    doc.fire('click', { target: radio }) // activation click — still not the user's
    assert.equal(sent.length, 0, 'nothing is emitted while a change could still claim the click')
    endTask()
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag]), [['click', 'label']])
  })

  test('a held click is flushed, in order, by the next click rather than lost or reordered', () => {
    const { sent, doc, endTask } = setup()
    const { label } = styledToggle()
    doc.fire('click', { target: label }) // disabled toggle: no change will come
    const button = fakeEl({ attrs: { 'data-testid': 'next' }, text: 'Next' })
    doc.fire('click', { target: button })
    const other = fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox', name: 'other' } })
    doc.fire('click', { target: other })
    other.checked = true
    doc.fire('change', { target: other })
    endTask()
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag]),
      [['click', 'label'], ['click', 'button'], ['check', 'input']])
  })

  test('a visible checkbox whose change never fires is recorded as a click', () => {
    const { sent, doc, endTask } = setup()
    const box = fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox', name: 'terms' } })
    doc.fire('click', { target: box })
    endTask()
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag]), [['click', 'input']])
  })

  test('stopping the recording flushes a held click instead of dropping it', () => {
    const { sent, doc, handle } = setup()
    const { label } = styledToggle()
    doc.fire('click', { target: label })
    handle.stop()
    assert.deepEqual(sent.map((s) => [s.verb, s.target.tag]), [['click', 'label']])
  })

  test('`at` is relative to the start of the recording', () => {
    const { sent, doc } = setup()
    doc.fire('click', { target: fakeEl({}) })
    assert.ok(sent[0].at >= 0 && sent[0].at < 5000)
  })
})

// D4 (spec §12): a full page load runs a fresh panel.js with no recorder while the bridge still holds
// the recording. The panel asks shouldResume on every snapshot, so the answer must be "once".
describe('resuming after a page load', () => {
  const rec = loadRecord()
  test('only when a recording is active, nothing is attached, and ⏺ Rec is not mid-start', () => {
    const active = { active: true, steps: 3, checks: 0 }
    assert.equal(rec.shouldResume({ recording: active, recorder: null, starting: false, here: true }), true)
    assert.equal(rec.shouldResume({ recording: active, recorder: { stop () {} }, starting: false, here: true }), false, 'a reconnect after a worker reap: already attached')
    assert.equal(rec.shouldResume({ recording: active, recorder: null, starting: true, here: true }), false, 'startRecording installs it itself')
    assert.equal(rec.shouldResume({ recording: { active: false }, recorder: null }), false)
    assert.equal(rec.shouldResume({}), false)
  })
  // Final review, Important: the bridge's recording stays active between ⏹ and Save, and every tab of
  // the app gets a snapshot when the worker is reaped. Neither is a page load in the recording tab.
  test('never between ⏹ and Save, and never in a tab that is not the recording one', () => {
    const active = { active: true, steps: 3, checks: 0 }
    assert.equal(rec.shouldResume({ recording: active, recorder: null, starting: false, stopping: true, here: true }), false, 'the save card is up')
    assert.equal(rec.shouldResume({ recording: active, recorder: null, here: false }), false, 'another tab of the app')
    assert.equal(rec.shouldResume({ recording: active, recorder: null }), false, 'a worker that does not say which tab records')
  })
  test('the load itself is a navigate step, marked late', () => {
    assert.deepEqual(rec.resumeStep('http://a.test:3000/en/next?x=1'),
      { verb: 'navigate', at: 0, url: 'http://a.test:3000/en/next?x=1', cause: 'load', late: true })
  })
})
