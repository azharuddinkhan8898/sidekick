// plugins/sidekick/extension/pending.test.js
// pending.js touches no DOM and assigns to globalThis, so it runs with no browser — same trick as
// scroll.test.js, consent.test.js, capture.test.js and pick.test.js.
//
// What this pins is the failure the tag exists to prevent: a message sitting in the bridge's queue
// because nothing is polling looked exactly like a message an agent had read and not answered. The
// two have opposite fixes — start the loop, versus wait — so rendering them identically was actively
// misleading.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadPending() {
  const src = fs.readFileSync(path.join(__dirname, 'pending.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_PENDING, 'pending.js did not set DEV_CHAT_PENDING')
  return sandbox.DEV_CHAT_PENDING
}

const { isPending, stampSentId, pendingCount } = loadPending()

const user = (over = {}) => ({ role: 'user', text: 'hello', ...over })

describe('isPending', () => {
  test('an un-acknowledged bubble is pending, with no queue to consult', () => {
    // The optimistic render happens before /api/msg answers, so there is no id yet. This is the state
    // every message passes through, and it is genuinely unread.
    assert.equal(isPending(user({ id: null }), []), true)
    assert.equal(isPending(user({}), []), true, 'a missing id field counts the same as a null one')
    assert.equal(isPending(user({ id: null }), undefined), true,
      'no queue yet must not make an un-acknowledged message look read')
  })

  test('an acknowledged id still in the queue is pending', () => {
    assert.equal(isPending(user({ id: '7-abc' }), ['7-abc']), true)
  })

  test('an id the queue no longer holds is not pending', () => {
    assert.equal(isPending(user({ id: '7-abc' }), []), false, 'a poll took it — the tag must come down')
    assert.equal(isPending(user({ id: '7-abc' }), ['9-def']), false,
      'someone else being queued says nothing about this message')
  })

  test('only user and run-notice messages can be pending', () => {
    // Agent and status entries arrive *from* the bridge and are never queued, but they also have ids,
    // and an id that happened to collide would otherwise tag Claude's own reply as unread.
    assert.equal(isPending({ role: 'agent', id: '7-abc' }, ['7-abc']), false)
    assert.equal(isPending({ role: 'status', text: 'a note' }, []), false,
      'a note has no id at all — without the role check it would read as pending')
    assert.equal(isPending({ role: 'consent', driveId: 'd1' }, []), false)
    assert.equal(isPending(null, []), false)
    assert.equal(isPending(undefined, ['x']), false)
  })

  test('a run-notice queues the same way a typed message does', () => {
    // The bridge posts this the instant a run finishes, before any agent has read it — same queue,
    // same "unread" problem, so it gets the same tag rather than a silent exception to the rule above.
    assert.equal(isPending({ role: 'run-notice', id: '7-abc' }, ['7-abc']), true)
    assert.equal(isPending({ role: 'run-notice', id: '7-abc' }, []), false, 'a poll took it')
  })

  test('a run-notice with nothing needing judgment was never queued, so it reads as not pending', () => {
    // finishRun only queues a run-notice when a checkpoint needs the agent's judgment (see
    // bridge/state.js's `queued` override) — a clean pass or an unreviewed failure never enters
    // session.queue at all, so this is the ordinary "not in the queue" case, not a special one.
    assert.equal(isPending({ role: 'run-notice', id: '7-abc' }, []), false)
  })

  test('an analysis-request is pending the same way, since it always queues', () => {
    assert.equal(isPending({ role: 'analysis-request', id: '9-xyz' }, ['9-xyz']), true)
    assert.equal(isPending({ role: 'analysis-request', id: '9-xyz' }, []), false, 'a poll took it')
  })

  test('a non-array queue is treated as no information, not as empty', () => {
    // The panel only replaces its copy when it receives an array, so this can legitimately be
    // undefined early on. An acknowledged message must not flip to "read" just because the queue is
    // not there yet.
    assert.equal(isPending(user({ id: '7-abc' }), undefined), false,
      'with an id and no queue the honest answer is "not known to be queued"')
    assert.equal(isPending(user({ id: null }), null), true)
  })
})

describe('stampSentId', () => {
  test('stamps the newest un-acknowledged bubble', () => {
    const messages = [user({ id: '1-a' }), { role: 'agent', text: 'ok', id: '2-b' }, user({ id: null })]
    const hit = stampSentId(messages, '3-c')
    assert.equal(hit, messages[2])
    assert.equal(messages[2].id, '3-c')
    assert.equal(messages[0].id, '1-a', 'an already-stamped bubble must not be overwritten')
  })

  // The ordering that matters. Two sends in flight at once: both bubbles exist before either POST
  // resolves, and the responses can land in either order. Oldest-first would consume the *first*
  // id-less bubble twice over and leave the last one permanently un-acknowledged — which renders as a
  // pending tag that can never come down, because nothing else ever supplies an id.
  test('two sends in flight both end up with ids', () => {
    const messages = [user({ id: null }), user({ id: null })]
    stampSentId(messages, 'B')
    stampSentId(messages, 'A')
    assert.deepEqual(messages.map((m) => m.id), ['A', 'B'])
    assert.equal(messages.filter((m) => !m.id).length, 0,
      'a bubble left without an id is a pending tag that never clears')
  })

  test('also stamps the real seq, when the caller has one', () => {
    // message-order.js sorts on `seq`, not on push order — without this, an acknowledged bubble
    // would carry its placeholder seq forever and could sort ahead of a turn it actually followed.
    const messages = [user({ id: null, seq: -1 })]
    stampSentId(messages, '5-a', 5)
    assert.equal(messages[0].seq, 5)
  })

  test('an omitted seq leaves the placeholder alone rather than stamping undefined', () => {
    const messages = [user({ id: null, seq: -1 })]
    stampSentId(messages, '5-a')
    assert.equal(messages[0].seq, -1)
  })

  test('nothing to stamp is a no-op rather than a throw', () => {
    assert.equal(stampSentId([], '1-a'), null)
    assert.equal(stampSentId([user({ id: '1-a' })], '2-b'), null, 'all bubbles already acknowledged')
    assert.equal(stampSentId(null, '1-a'), null)
    assert.equal(stampSentId([user({ id: null })], undefined), null,
      'a response with no id must leave the bubble pending, not stamp undefined over it')
  })
})

describe('the whole lifecycle, as the panel sees it', () => {
  test('pending on send, pending while queued, clear once polled', () => {
    // 1. The user presses Enter. Optimistic bubble, no id, no queue update yet.
    const messages = [user({ id: null, text: 'why is this empty?' })]
    let queue = []
    assert.equal(pendingCount(messages, queue), 1, 'sent but not acknowledged')

    // 2. /api/msg answers. The bridge has it, but nothing is polling.
    stampSentId(messages, '42-abcd')
    queue = ['42-abcd']
    assert.equal(pendingCount(messages, queue), 1, 'acknowledged and still unread')

    // 3. A poll takes it. The delivery flush carries the emptied queue — there is no event of its
    //    own, because eventsSince never returns user messages.
    queue = []
    assert.equal(pendingCount(messages, queue), 0, 'read — the tag comes down')

    // 4. Claude answers. The reply is appended and changes nothing about the tag.
    messages.push({ role: 'agent', text: '## Because…', id: '43-ef01' })
    assert.equal(pendingCount(messages, queue), 0)
  })

  test('a message sent mid-turn is pending even though the status is working', () => {
    // The case that motivated the feature: the user typed while a relaunch was in progress, the loop
    // was not polling, and the panel gave no sign the message had not been seen.
    const messages = [
      user({ id: '10-aa' }),                    // delivered, being worked on
      { role: 'agent', text: 'on it', id: '11-bb' },
      user({ id: '12-cc' })                     // sent since, nothing has polled it
    ]
    const queue = ['12-cc']
    assert.equal(isPending(messages[0], queue), false, 'the in-flight message has been read')
    assert.equal(isPending(messages[2], queue), true, 'the new one has not, working status or no')
    assert.equal(pendingCount(messages, queue), 1)
  })
})
