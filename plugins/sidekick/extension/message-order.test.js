// plugins/sidekick/extension/message-order.test.js
// message-order.js touches no DOM and assigns to globalThis, so it runs with no browser — same
// trick as pending.test.js, scroll.test.js, consent.test.js, capture.test.js and pick.test.js.
//
// What this pins is the bug reported live: send a message, wait for its reply, send a second
// message, and — while that second turn is still working — send a third. The third bubble is
// pushed to the panel's array the instant it is sent, but the second turn's status notes and reply
// arrive later over the long-poll relay and land in the array *after* the third bubble merely
// because the relay was slower than a keystroke. Rendering the raw array in push order puts the
// second turn's own output below a message that was sent after it. Sorting by the server's `seq`
// before render is the fix; this file pins that sort in isolation, since panel.js itself needs a
// browser to run.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadOrder() {
  const src = fs.readFileSync(path.join(__dirname, 'message-order.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_ORDER, 'message-order.js did not set DEV_CHAT_ORDER')
  return sandbox.DEV_CHAT_ORDER
}

const { sortMessages } = loadOrder()

const user = (seq, text, over = {}) => ({ role: 'user', text, seq, ...over })
const agent = (seq, text) => ({ role: 'agent', text, seq })
const status = (seq, text) => ({ role: 'status', text, seq })

describe('sortMessages', () => {
  test('already-ordered messages are left alone', () => {
    const messages = [user(1, 'hi'), agent(2, 'hello'), user(3, 'thanks')]
    assert.deepEqual(sortMessages(messages).map((m) => m.seq), [1, 2, 3])
  })

  // The exact scenario reported: turn 2 is still working when a third message is sent. The third
  // bubble is pushed to the array first (no round trip yet), the second turn's status note and
  // reply arrive after — both with a lower seq than the third message will eventually get.
  test('a message sent mid-turn does not jump ahead of the turn it interrupted', () => {
    const turn2Reply = agent(4, 'done with the fix')
    const messages = [
      user(1, 'hi'),
      agent(2, 'hello'),
      user(3, "let's do a fix"),
      user(-1, 'hi again') // pushed locally the instant it was sent — no seq yet
    ]
    // The relay delivers turn 2's status note and reply after the third message's local push.
    messages.push(status(3.5, 'investigating'))
    messages.push(turn2Reply)

    const sorted = sortMessages(messages)
    const order = sorted.map((m) => m.text)
    assert.deepEqual(order, ['hi', 'hello', "let's do a fix", 'investigating', 'done with the fix', 'hi again'],
      "the interrupted turn's own notes and reply must render above the message that interrupted it")
  })

  test('once the interrupting message is acknowledged, its real seq keeps it last', () => {
    const messages = [
      user(1, 'hi'), agent(2, 'hello'), user(3, "let's do a fix"),
      user(5, 'hi again'), // acknowledged: /api/msg answered with seq 5
      status(4, 'investigating'), agent(4.1, 'done with the fix')
    ]
    assert.deepEqual(sortMessages(messages).map((m) => m.text),
      ['hi', 'hello', "let's do a fix", 'investigating', 'done with the fix', 'hi again'])
  })

  test('multiple unacknowledged sends keep their relative send order', () => {
    const messages = [user(1, 'first'), user(-1, 'second'), user(-1, 'third')]
    assert.deepEqual(sortMessages(messages).map((m) => m.text), ['first', 'second', 'third'])
  })

  test('a missing seq is treated the same as -1: newest, not oldest', () => {
    const messages = [{ role: 'user', text: 'no seq at all' }, user(1, 'has a seq')]
    assert.deepEqual(sortMessages(messages).map((m) => m.text), ['has a seq', 'no seq at all'])
  })

  test('does not mutate the input array', () => {
    const messages = [user(2, 'b'), user(1, 'a')]
    const copy = messages.slice()
    sortMessages(messages)
    assert.deepEqual(messages, copy)
  })

  test('nothing to sort is a no-op rather than a throw', () => {
    assert.deepEqual(sortMessages([]), [])
    assert.deepEqual(sortMessages(null), [])
    assert.deepEqual(sortMessages(undefined), [])
  })
})
