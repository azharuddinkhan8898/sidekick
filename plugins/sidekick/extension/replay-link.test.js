// plugins/sidekick/extension/replay-link.test.js
'use strict'
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { MessageChannel } = require('node:worker_threads')
const { connect, toBase64 } = require('./replay-link')

// The page side: whoever answers the panel's hello. `answer(data, port)` plays the recorder.
function fakeWin(answer) {
  const hellos = []
  const docListeners = {}
  return {
    hellos,
    document: { addEventListener: (type, fn) => { (docListeners[type] = docListeners[type] || []).push(fn) } },
    fireDoc: (type, event) => (docListeners[type] || []).forEach((fn) => fn(event)),
    performance: { timeOrigin: 1_700_000_000_123.4 },
    postMessage: (data, target, transfer) => {
      hellos.push({ data, target, ports: transfer })
      if (answer) answer(data, transfer[0])
    }
  }
}

function link(win, over = {}) {
  const sent = []
  const calls = []
  let injects = 0
  return {
    sent,
    calls,
    injects: () => injects,
    run: () => connect({
      win,
      send: (type, body) => sent.push([type, body]),
      // Everything but the sheet list is a post to forward: recorded as sent, in the order it went.
      call: async (type, body) => {
        if (type !== 'replay-sheets') { sent.push([type, body]); return { ok: true, body: { ok: true } } }
        calls.push([type, body])
        return { ok: true, body: { ok: true, known: ['k1'] } }
      },
      inject: async () => { injects += 1; return true },
      recId: 'rec_x_0000',
      timeoutMs: 50,
      startTimeoutMs: 200,
      MessageChannelImpl: TrackedChannel,
      ...over
    })
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20))

// A port left open (the link keeps it while recording, as it should in a page) keeps Node running.
const channels = []
class TrackedChannel extends MessageChannel {
  constructor () { super(); channels.push(this) }
}
afterEach(() => { for (const c of channels.splice(0)) { c.port1.close(); c.port2.close() } })

test('forwards batches, sheets as base64, and gaps with the recId', async () => {
  const win = fakeWin((data, port) => {
    port.postMessage({ type: 'hello', launcherPage: true, running: true })
    port.postMessage({ type: 'sheet', hash: 'h1', gz: Uint8Array.from([1, 2, 250]).buffer, bytes: 9000 })
    port.postMessage({ type: 'batch', docId: 'd1', seq: 0, events: [{ type: 4, timestamp: 1 }], sheets: ['h1'] })
    port.postMessage({ type: 'gap', reason: 'stylesheet too large', from: 5, to: 5, docId: 'd1' })
  })
  const l = link(win)
  assert.equal((await l.run()).state, 'recording')
  await settle()
  assert.deepEqual(l.calls, [['replay-sheets', { recId: 'rec_x_0000' }]])
  assert.deepEqual(win.hellos[0].data.knownSheets, ['k1'], 'the bridge\'s known sheets ride the hello')
  assert.equal(win.hellos[0].data.channel, 'devchat')
  assert.equal(win.hellos[0].data.type, 'replay-hello')
  assert.equal(win.hellos[0].ports.length, 1)
  assert.deepEqual(l.sent, [
    ['replay-sheet', { recId: 'rec_x_0000', hash: 'h1', base64: Buffer.from([1, 2, 250]).toString('base64') }],
    ['replay-batch', { recId: 'rec_x_0000', docId: 'd1', seq: 0, events: [{ type: 4, timestamp: 1 }], sheets: ['h1'] }],
    ['replay-gap', { recId: 'rec_x_0000', reason: 'stylesheet too large', from: 5, to: 5, docId: 'd1' }]
  ])
})

test('no answer → inject → answered: recording', async () => {
  let n = 0
  const win = fakeWin((data, port) => {
    n += 1
    if (n === 2) port.postMessage({ type: 'hello', launcherPage: true, running: true })
  })
  const l = link(win)
  assert.equal((await l.run()).state, 'recording')
  assert.equal(l.injects(), 1)
  assert.equal(win.hellos.length, 2)
  assert.deepEqual(l.sent, [])
})

test('no answer even after inject → a "recorder did not start" gap and state missing', async () => {
  const win = fakeWin(null)
  const l = link(win)
  assert.equal((await l.run()).state, 'missing')
  assert.equal(l.injects(), 1)
  assert.deepEqual(l.sent, [['replay-gap', { recId: 'rec_x_0000', docId: null, from: 1_700_000_000_123, reason: 'recorder did not start' }]])
})

test('the launcher page answering running: false for any other reason is a gap too', async () => {
  const win = fakeWin((data, port) => port.postMessage({ type: 'hello', launcherPage: true, running: false, reason: 'rrweb failed to start: boom' }))
  const l = link(win)
  assert.equal((await l.run()).state, 'missing')
  assert.equal(l.sent[0][0], 'replay-gap')
  assert.equal(l.sent[0][1].reason, 'recorder did not start')
})

test('not-launcher and disabled answers send no gap', async () => {
  const other = link(fakeWin((data, port) => port.postMessage({ type: 'hello', launcherPage: false, running: false })))
  assert.equal((await other.run()).state, 'not-launcher')
  assert.deepEqual(other.sent, [])
  assert.equal(other.injects(), 0)
  const off = link(fakeWin((data, port) => port.postMessage({ type: 'hello', launcherPage: true, running: false, reason: 'replay.enabled is false' })))
  assert.equal((await off.run()).state, 'disabled')
  assert.deepEqual(off.sent, [])
})

test('a bridge that can\'t list its sheets still says hello, with none known', async () => {
  const win = fakeWin((data, port) => port.postMessage({ type: 'hello', launcherPage: true, running: true }))
  const l = link(win, { call: async (type) => (type === 'replay-sheets' ? { ok: false, body: {} } : { ok: true, body: {} }) })
  assert.equal((await l.run()).state, 'recording')
  assert.deepEqual(win.hellos[0].data.knownSheets, [])
})

test('toBase64 handles a buffer larger than one argument list', () => {
  const bytes = new Uint8Array(200000).map((_, i) => i % 256)
  assert.equal(toBase64(bytes.buffer), Buffer.from(bytes).toString('base64'))
})

// Final review I1: one batch at a time, in order — the worker would otherwise race separate fetches.
test('batches, sheets and gaps go to the bridge one at a time, each after the last was answered', async () => {
  const order = []
  let release
  const win = fakeWin((data, port) => {
    port.postMessage({ type: 'hello', launcherPage: true, running: true })
    port.postMessage({ type: 'batch', docId: 'd1', seq: 0, events: [{ type: 4, timestamp: 1 }], sheets: [] })
    port.postMessage({ type: 'batch', docId: 'd1', seq: 1, events: [{ type: 3, timestamp: 2 }], sheets: [] })
  })
  const l = link(win, {
    call: async (type, body) => {
      if (type === 'replay-sheets') return { ok: true, body: { ok: true, known: [] } }
      order.push(['start', body.seq])
      if (body.seq === 0) await new Promise((r) => { release = r })
      order.push(['end', body.seq])
      return { ok: true, body: { ok: true } }
    }
  })
  await l.run()
  await settle()
  assert.deepEqual(order, [['start', 0]], 'seq 1 waits for seq 0')
  release()
  await settle()
  assert.deepEqual(order, [['start', 0], ['end', 0], ['start', 1], ['end', 1]])
})

// Final review I3: a recorder busy at load answers the first hello late, and flushes everything it held
// into that first port. The port stays open and forwarding, so nothing it carries is lost.
test('a hello answered after the timeout still delivers what the recorder flushed into it', async () => {
  let n = 0
  const win = fakeWin((data, port) => {
    n += 1
    if (n === 1) {
      setTimeout(() => {
        port.postMessage({ type: 'hello', launcherPage: true, running: true })
        port.postMessage({ type: 'sheet', hash: 'h1', gz: Uint8Array.from([7]).buffer, bytes: 9000 })
        port.postMessage({ type: 'batch', docId: 'd1', seq: 0, events: [{ type: 2, timestamp: 1 }], sheets: ['h1'] })
      }, 80)
    } else {
      port.postMessage({ type: 'hello', launcherPage: true, running: true })
    }
  })
  const l = link(win)
  assert.equal((await l.run()).state, 'recording')
  await new Promise((r) => setTimeout(r, 150))
  assert.deepEqual(l.sent.map(([type, body]) => [type, body.seq === undefined ? body.hash : body.seq]), [['replay-sheet', 'h1'], ['replay-batch', 0]])
})

// Final review I7: the page's last batch arrives in pagehide as a DOM event, and goes out through the
// extension port at once — never queued behind a promise the unloading page won't run.
test('a final batch from pagehide is sent at once', async () => {
  const win = fakeWin((data, port) => port.postMessage({ type: 'hello', launcherPage: true, running: true }))
  const l = link(win)
  await l.run()
  const before = l.sent.length
  win.fireDoc('sidekick-replay-final', { detail: JSON.stringify({ type: 'batch', docId: 'd1', seq: 4, events: [{ type: 3, timestamp: 9 }], sheets: [] }) })
  assert.deepEqual(l.sent.slice(before), [['replay-batch', { recId: 'rec_x_0000', docId: 'd1', seq: 4, events: [{ type: 3, timestamp: 9 }], sheets: [] }]])
  win.fireDoc('sidekick-replay-final', { detail: 'not json' })
  win.fireDoc('sidekick-replay-final', { detail: null })
  assert.equal(l.sent.length, before + 1, 'anything else is ignored')
})

// ---- Plan 17: Settings → Screen recording (ruling 18) ----

test('an "off in Settings" answer: state off, no gap, the port stays open', async () => {
  let pagePort = null
  const win = fakeWin((data, port) => { pagePort = port; port.postMessage({ type: 'hello', launcherPage: true, running: false, reason: 'off in Settings' }) })
  const l = link(win)
  const got = await l.run()
  assert.equal(got.state, 'off')
  assert.equal(l.injects(), 0)
  await settle()
  assert.deepEqual(l.sent, [])
  // Open: what the recorder sends later still arrives.
  pagePort.postMessage({ type: 'gap', reason: 'stylesheet too large', from: 1, to: 1, docId: 'd1' })
  await settle()
  assert.deepEqual(l.sent, [['replay-gap', { recId: 'rec_x_0000', reason: 'stylesheet too large', from: 1, to: 1, docId: 'd1' }]])
})

test('stop() and start() post to the recorder\'s port', async () => {
  const fromPanel = []
  const win = fakeWin((data, port) => {
    port.on('message', (m) => {
      fromPanel.push(m)
      if (m.type === 'start') port.postMessage({ type: 'started', running: true })
    })
    port.postMessage({ type: 'hello', launcherPage: true, running: true })
  })
  const l = link(win)
  const got = await l.run()
  assert.equal(got.state, 'recording')
  got.stop()
  await settle()
  assert.equal(await got.start(), 'recording')
  assert.deepEqual(fromPanel, [{ type: 'stop' }, { type: 'start' }])
  assert.deepEqual(l.sent, [])
})

test('start() that the recorder can\'t honour is a gap and state missing', async () => {
  const win = fakeWin((data, port) => {
    port.on('message', (m) => { if (m.type === 'start') port.postMessage({ type: 'started', running: false, reason: 'rrweb failed to start: boom' }) })
    port.postMessage({ type: 'hello', launcherPage: true, running: false, reason: 'off in Settings' })
  })
  const l = link(win)
  const got = await l.run()
  assert.equal(await got.start(), 'missing')
  await settle()
  assert.equal(l.sent.length, 1)
  assert.equal(l.sent[0][0], 'replay-gap')
  assert.equal(l.sent[0][1].reason, 'recorder did not start')
})

test('start() with no port injects and says hello again', async () => {
  let n = 0
  const win = fakeWin((data, port) => {
    n += 1
    if (n < 3) return // the first hello and the one after the inject go unanswered
    port.postMessage({ type: 'hello', launcherPage: true, running: true })
  })
  const l = link(win)
  const got = await l.run()
  assert.equal(got.state, 'missing')
  assert.equal(l.injects(), 1)
  assert.equal(await got.start(), 'recording')
  assert.equal(l.injects(), 2)
  assert.equal(win.hellos.length, 3, 'hello, hello after inject; then inject and hello again')
})

test('stop() with no port does nothing', async () => {
  const l = link(fakeWin(null))
  const got = await l.run()
  assert.doesNotThrow(() => got.stop())
})

// Final review I2: a start that isn't answered must not mark the stretch this document did record.
test('final I2: an unanswered start() posts a gap from the moment it was asked, not from page load', async () => {
  const win = fakeWin((data, port) => port.postMessage({ type: 'hello', launcherPage: true, running: true }))
  const l = link(win)
  const got = await l.run()
  got.stop()
  const asked = Date.now()
  assert.equal(await got.start(), 'missing')
  await settle()
  const gap = l.sent.find(([type]) => type === 'replay-gap')
  assert.ok(gap, 'a gap is posted')
  assert.ok(gap[1].from >= asked, `from ${gap[1].from} is before the start (${asked}); page load was ${win.performance.timeOrigin}`)
  assert.equal(gap[1].reason, 'recorder did not start')
})

test('final I2: start() waits longer than a hello — a slow full snapshot still counts as started', async () => {
  const win = fakeWin((data, port) => {
    port.on('message', (m) => { if (m.type === 'start') setTimeout(() => port.postMessage({ type: 'started', running: true }), 120) })
    port.postMessage({ type: 'hello', launcherPage: true, running: false, reason: 'off in Settings' })
  })
  const l = link(win, { startTimeoutMs: 1000 })
  const got = await l.run()
  assert.equal(await got.start(), 'recording', 'answered after the 50 ms hello timeout, inside the start wait')
  assert.equal(got.state, 'recording', 'state reads live')
  assert.deepEqual(l.sent, [])
})

test('final I2: on, off, on inside one wait — each start gets an answer', async () => {
  const win = fakeWin((data, port) => {
    port.on('message', (m) => { if (m.type === 'start') setTimeout(() => port.postMessage({ type: 'started', running: true }), 30) })
    port.postMessage({ type: 'hello', launcherPage: true, running: false, reason: 'off in Settings' })
  })
  const l = link(win, { startTimeoutMs: 1000 })
  const got = await l.run()
  const first = got.start()
  got.stop()
  const second = got.start()
  assert.deepEqual(await Promise.all([first, second]), ['recording', 'recording'])
  assert.deepEqual(l.sent, [])
})

