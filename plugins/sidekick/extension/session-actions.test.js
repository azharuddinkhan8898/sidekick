// plugins/sidekick/extension/session-actions.test.js
// The session action log's page half (Plan 13 Task 7). The real record.js, in the same sandbox the
// manifest composes (selectors.js, record.js, session-actions.js), with a fake document to fire events on.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function load() {
  const sandbox = {}
  for (const file of ['selectors.js', 'record.js', 'session-actions.js']) {
    new Function('globalThis', fs.readFileSync(path.join(__dirname, file), 'utf8'))(sandbox)
  }
  assert.ok(sandbox.DEV_CHAT_SESSION_ACTIONS, 'session-actions.js did not set DEV_CHAT_SESSION_ACTIONS')
  return sandbox
}

function fakeDoc() {
  const handlers = {}
  return {
    body: null,
    querySelectorAll: () => ({ length: 1 }),
    addEventListener: (type, fn) => { (handlers[type] = handlers[type] || []).push(fn) },
    removeEventListener: (type, fn) => { handlers[type] = (handlers[type] || []).filter((h) => h !== fn) },
    fire: (type, event) => (handlers[type] || []).forEach((fn) => fn(event))
  }
}

const button = (text) => ({
  tagName: 'BUTTON', nodeType: 1, id: '', innerText: text, value: '', checked: false, children: [], parentElement: null,
  getAttribute: (k) => (k === 'data-testid' ? 'add-todo' : null)
})

// What panel.js does: each recorder's `send` becomes a port message of its own type.
function setup() {
  const g = load()
  const sent = []
  const doc = fakeDoc()
  const win = { location: { pathname: '/en/app/overview', search: '' } }
  const installs = []
  const install = (opts) => {
    const handle = g.DEV_CHAT_RECORD.install({ ...opts, intervalMs: 0 })
    installs.push(handle)
    return handle
  }
  const session = g.DEV_CHAT_SESSION_ACTIONS.start({
    install, navigateStep: g.DEV_CHAT_RECORD.navigateStep, doc, win, isOurs: () => false,
    send: (step) => sent.push({ type: 'session-action', step }), href: 'http://app.test/en/app/overview'
  })
  const stopAll = () => installs.forEach((h) => h.stop())
  return { g, sent, doc, win, install, session, stopAll }
}

test('start: installs a recorder that posts session-action, never record-step', () => {
  const { sent, doc, stopAll } = setup()
  doc.fire('click', { target: button('Add todo'), preventDefault: () => {}, stopPropagation: () => {} })
  stopAll()
  const clicks = sent.filter((m) => m.step.verb === 'click')
  assert.equal(clicks.length, 1)
  assert.ok(sent.every((m) => m.type === 'session-action'))
  assert.equal(clicks[0].step.target.text, 'Add todo')
  assert.equal(typeof clicks[0].step.wallTs, 'number', 'dated by the page, like a recorded step')
})

test('start: sends a load action for the page first', () => {
  const before = Date.now()
  const { sent, stopAll } = setup()
  stopAll()
  assert.equal(sent[0].type, 'session-action')
  assert.equal(sent[0].step.verb, 'navigate')
  assert.equal(sent[0].step.cause, 'load')
  assert.equal(sent[0].step.url, 'http://app.test/en/app/overview')
  assert.ok(sent[0].step.wallTs >= before && sent[0].step.wallTs <= Date.now())
})

test('start: a recorder for recording is separate — both run, and each sends only its own message', () => {
  const { sent, doc, install, stopAll } = setup()
  // What installRecorder does when ⏺ Rec is pressed.
  install({ doc, win: { location: { pathname: '/en/app/overview', search: '' } }, isOurs: () => false, send: (step) => sent.push({ type: 'record-step', step }) })
  sent.length = 0
  doc.fire('click', { target: button('Add todo'), preventDefault: () => {}, stopPropagation: () => {} })
  stopAll()
  assert.deepEqual(sent.map((m) => [m.type, m.step.verb]), [['session-action', 'click'], ['record-step', 'click']])
})

test('stop: the session recorder stops listening', () => {
  const { sent, doc, session } = setup()
  session.stop()
  sent.length = 0
  doc.fire('click', { target: button('Add todo'), preventDefault: () => {}, stopPropagation: () => {} })
  assert.deepEqual(sent, [])
})

test('start: the load action is dated by the document\'s navigation start, not when the panel got going (final review #2)', () => {
  const g = load()
  const sent = []
  const handles = []
  const timeOrigin = Date.now() - 4321.6
  g.DEV_CHAT_SESSION_ACTIONS.start({
    install: (opts) => { const h = g.DEV_CHAT_RECORD.install({ ...opts, intervalMs: 0 }); handles.push(h); return h },
    navigateStep: g.DEV_CHAT_RECORD.navigateStep, doc: fakeDoc(),
    win: { location: { pathname: '/en', search: '' }, performance: { timeOrigin } },
    isOurs: () => false, send: (step) => sent.push(step), href: 'http://app.test/en'
  })
  handles.forEach((h) => h.stop())
  assert.equal(sent[0].wallTs, Math.round(timeOrigin))
})
