// plugins/sidekick/extension/replay-record.test.js
'use strict'
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { MessageChannel } = require('node:worker_threads')
const rules = require('./replay-rules')
const { start, HOLD_BYTES, MAX_SHEET_GZ_BYTES } = require('./replay-record')

// A window with just what the recorder touches: listeners, the launcher's mark, a ready document.
function fakeWin({ launcher = true, readyState = 'complete' } = {}) {
  const listeners = {}
  const win = {
    __SIDEKICK_LAUNCHER_PAGE__: launcher ? true : undefined,
    document: {
      readyState,
      addEventListener: (type, fn) => { (listeners[`doc:${type}`] = listeners[`doc:${type}`] || []).push(fn) },
      dispatched: [],
      dispatchEvent (event) { this.dispatched.push(event); return true }
    },
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn) },
    fire: (type, event) => (listeners[type] || []).forEach((fn) => fn(event)),
    fireDoc: (type) => (listeners[`doc:${type}`] || []).forEach((fn) => fn())
  }
  return win
}

// rrweb's record(): keeps the emit it was given, returns a stop function.
function fakeRecord() {
  const seen = { options: null, stopped: false, calls: 0 }
  const record = (options) => { seen.calls += 1; seen.options = options; return () => { seen.stopped = true } }
  return { record, seen, emit: (event) => seen.options.emit(event) }
}

function deps(over = {}) {
  const counts = { digest: 0, gzip: 0 }
  const rec = fakeRecord()
  let t = 1_700_000_000_000
  return {
    rec,
    counts,
    opts: {
      win: fakeWin(),
      record: rec.record,
      rules,
      config: { enabled: true, mask: [], block: [], recId: 'rec_x_0000' },
      digest: async (text) => { counts.digest += 1; return `h${text.length}` },
      gzip: async (text) => { counts.gzip += 1; return new ArrayBuffer(Math.ceil(text.length / 10)) },
      now: () => t,
      setTimer: () => null,
      clearTimer: () => {},
      ...over
    },
    tick: (ms) => { t += ms }
  }
}

// The recorder listens on the port it's handed (Plan 17's stop/start), which keeps Node running until the
// channel closes — so every channel a test opened is closed after it, even one whose assertion failed.
const channels = []
afterEach(() => { for (const c of channels.splice(0)) { c.port1.close(); c.port2.close() } })

// Say hello the way the panel does: a transferred port, from our own window.
function hello(win, { knownSheets = [] } = {}) {
  const channel = new MessageChannel()
  channels.push(channel)
  const got = []
  channel.port1.on('message', (m) => got.push(m))
  win.fire('message', { source: win, data: { channel: 'devchat', type: 'replay-hello', token: 't1', knownSheets }, ports: [channel.port2] })
  return { got, port: channel.port1, close: () => channel.port1.close() }
}

const settle = () => new Promise((r) => setTimeout(r, 20))
// For a round trip over a real MessagePort (Plan 17's stop/start): a fixed settle flaked under the suite's load.
async function until(predicate, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) return
    await new Promise((r) => setTimeout(r, 5))
  }
}
const ev = (type, timestamp, data = {}) => ({ type, timestamp, data })
const styleSnapshot = (ts, css) => ev(2, ts, { node: { type: 0, id: 1, childNodes: [{ type: 2, tagName: 'style', id: 2, attributes: { _cssText: css }, childNodes: [] }] } })

test('start: not the launcher\'s page → never records, and a hello is answered launcherPage: false', async () => {
  const d = deps({ win: fakeWin({ launcher: false }) })
  start(d.opts)
  assert.equal(d.rec.seen.calls, 0)
  const h = hello(d.opts.win)
  await settle()
  assert.deepEqual(h.got, [{ type: 'hello', launcherPage: false, running: false }])
  h.close()
})

test('start: replay.enabled false → answered running: false with the reason', async () => {
  const d = deps({ config: { enabled: false, mask: [], block: [], recId: 'rec_x_0000' } })
  start(d.opts)
  assert.equal(d.rec.seen.calls, 0)
  const h = hello(d.opts.win)
  await settle()
  assert.deepEqual(h.got, [{ type: 'hello', launcherPage: true, running: false, reason: 'replay.enabled is false' }])
  h.close()
})

test('start: waits for DOMContentLoaded while the document is loading, and reads the mark then', async () => {
  const win = fakeWin({ launcher: false, readyState: 'loading' })
  const d = deps({ win })
  start(d.opts)
  assert.equal(d.rec.seen.calls, 0)
  win.__SIDEKICK_LAUNCHER_PAGE__ = true // the init script and the content script race at document_start
  win.fireDoc('DOMContentLoaded')
  assert.equal(d.rec.seen.calls, 1)
  assert.equal(d.rec.seen.options.blockSelector, '#dev-chat-host')
})

test('start: rrweb throwing is a reason, never an exception in the page', async () => {
  const d = deps({ record: () => { throw new Error('boom') } })
  assert.doesNotThrow(() => start(d.opts))
  const h = hello(d.opts.win)
  await settle()
  assert.equal(h.got[0].running, false)
  assert.match(h.got[0].reason, /rrweb failed to start: boom/)
  h.close()
})

test('events are held until the hello, then sent in order with seq 0, 1…', async () => {
  const d = deps()
  const handle = start(d.opts)
  assert.match(handle.docId, /^d[a-z0-9]+[0-9a-f]{4}$/)
  d.rec.emit(ev(4, 1, { href: 'http://a/', width: 1, height: 1 }))
  d.rec.emit(ev(3, 2, { source: 1, positions: [] }))
  await handle.idle()
  handle.flush()
  d.rec.emit(ev(3, 3, { source: 2, type: 2, id: 5 }))
  await handle.idle()
  handle.flush()
  const h = hello(d.opts.win)
  await settle()
  assert.deepEqual(h.got.map((m) => m.type), ['hello', 'batch', 'batch'])
  assert.deepEqual(h.got[0], { type: 'hello', launcherPage: true, running: true })
  assert.deepEqual(h.got.slice(1).map((m) => [m.docId, m.seq, m.events.map((e) => e.timestamp)]),
    [[handle.docId, 0, [1, 2]], [handle.docId, 1, [3]]])
  // After the hello, batches go straight to the port.
  d.rec.emit(ev(3, 4, { source: 1, positions: [] }))
  await handle.idle()
  handle.flush()
  await settle()
  assert.deepEqual(h.got[3].seq, 2)
  h.close()
})

test('a 38 MB sheet is hashed once, sent once, and referenced by hash in a second full snapshot', async () => {
  const d = deps()
  const handle = start(d.opts)
  const h = hello(d.opts.win)
  const big = 'a'.repeat(38 * 1024 * 1024)
  d.rec.emit(styleSnapshot(1, big))
  d.tick(60000)
  d.rec.emit(styleSnapshot(60001, `${'a'.repeat(38 * 1024 * 1024 - 1)}a`)) // equal text, another string
  await handle.idle()
  handle.flush()
  await settle()
  assert.equal(d.counts.digest, 1, 'the memo answers the second checkout')
  assert.equal(d.counts.gzip, 1)
  const sheets = h.got.filter((m) => m.type === 'sheet')
  assert.equal(sheets.length, 1)
  assert.equal(sheets[0].hash, `h${big.length}`)
  assert.ok(sheets[0].gz instanceof ArrayBuffer)
  const batch = h.got.find((m) => m.type === 'batch')
  assert.deepEqual(batch.events.map((e) => e.data.node.childNodes[0].attributes._cssText), [`@sheet:h${big.length}`, `@sheet:h${big.length}`])
  assert.deepEqual(batch.sheets, [`h${big.length}`])
  assert.ok(h.got.indexOf(sheets[0]) < h.got.indexOf(batch), 'the sheet is posted before the batch that references it')
  h.close()
})

test('a sheet the hello lists as known is never sent', async () => {
  const d = deps()
  const handle = start(d.opts)
  const css = 'b'.repeat(9000)
  const h = hello(d.opts.win, { knownSheets: [`h${css.length}`] })
  d.rec.emit(styleSnapshot(1, css))
  await handle.idle()
  handle.flush()
  await settle()
  assert.equal(d.counts.gzip, 0)
  assert.deepEqual(h.got.map((m) => m.type), ['hello', 'batch'])
  assert.deepEqual(h.got[1].sheets, [`h${css.length}`])
  h.close()
})

test('a gzipped sheet over 16 MB is not sent: a "stylesheet too large" gap instead', async () => {
  const d = deps({ gzip: async () => new ArrayBuffer(MAX_SHEET_GZ_BYTES + 1) })
  const handle = start(d.opts)
  const h = hello(d.opts.win)
  d.rec.emit(styleSnapshot(5, 'c'.repeat(9000)))
  await handle.idle()
  handle.flush()
  await settle()
  assert.deepEqual(h.got.map((m) => m.type), ['hello', 'gap', 'batch'])
  assert.deepEqual(h.got[1], { type: 'gap', reason: 'stylesheet too large', from: 5, to: 5, docId: handle.docId })
  h.close()
})

// Final review I7: a port message sent in pagehide is delivered in a later task, which dies with the
// document. The last batch is handed over at once instead, as a DOM event both worlds see.
test('pagehide hands the unsent batch to the document synchronously, not to the port', async () => {
  const d = deps()
  const handle = start(d.opts)
  const h = hello(d.opts.win)
  try {
    d.rec.emit(ev(3, 7, { source: 1, positions: [] }))
    await handle.idle()
    await settle()
    assert.deepEqual(h.got.map((m) => m.type), ['hello'], 'nothing sent before 2 s or 256 KB')
    d.opts.win.fire('pagehide', {})
    const [event] = d.opts.win.document.dispatched
    assert.ok(event, 'dispatched before pagehide returned')
    assert.equal(event.type, 'sidekick-replay-final')
    const msg = JSON.parse(event.detail)
    assert.equal(msg.type, 'batch')
    assert.equal(msg.docId, handle.docId)
    assert.deepEqual(msg.events.map((e) => e.timestamp), [7])
    await settle()
    assert.deepEqual(h.got.map((m) => m.type), ['hello'], 'not also on the port')
  } finally {
    h.close()
  }
})

test('more than 8 MB before any hello → oldest dropped, then a "panel never connected" gap', async () => {
  assert.equal(HOLD_BYTES, 8 * 1024 * 1024)
  const d = deps()
  const handle = start(d.opts)
  const pad = 'x'.repeat(300 * 1024) // over 256 KB: each event is a batch of its own
  for (let i = 0; i < 30; i++) d.rec.emit(ev(3, 1000 + i, { source: 5, text: pad, id: i }))
  await handle.idle()
  const h = hello(d.opts.win)
  await settle()
  assert.equal(h.got[0].type, 'hello')
  assert.equal(h.got[1].type, 'gap')
  const batches = h.got.filter((m) => m.type === 'batch')
  const dropped = 30 - batches.length
  assert.ok(dropped >= 3 && dropped < 30, `dropped ${dropped}`)
  assert.deepEqual(h.got[1], { type: 'gap', reason: 'panel never connected', from: 1000, to: 1000 + dropped - 1, docId: handle.docId, lastSeq: dropped - 1 })
  assert.deepEqual(batches.map((b) => b.seq), Array.from({ length: batches.length }, (_, i) => dropped + i))
  h.close()
})

test('the hello listener ignores other windows, other channels and a hello with no port; a second hello replaces the port', async () => {
  const d = deps()
  const handle = start(d.opts)
  const channel = new MessageChannel()
  const got = []
  channel.port1.on('message', (m) => got.push(m))
  const win = d.opts.win
  win.fire('message', { source: {}, data: { channel: 'devchat', type: 'replay-hello' }, ports: [channel.port2] })
  win.fire('message', { source: win, data: { channel: 'other', type: 'replay-hello' }, ports: [channel.port2] })
  win.fire('message', { source: win, data: { channel: 'devchat', type: 'replay-hello' }, ports: [] })
  await settle()
  assert.deepEqual(got, [])
  channel.port1.close()

  const first = hello(win)
  const second = hello(win)
  d.rec.emit(ev(3, 9, { source: 1, positions: [] }))
  await handle.idle()
  handle.flush()
  await settle()
  assert.deepEqual(first.got.map((m) => m.type), ['hello'])
  assert.deepEqual(second.got.map((m) => m.type), ['hello', 'batch'])
  first.close()
  second.close()
})

test('digestText: SHA-256 hex, first 32, the same with crypto.subtle and without it (a plain-http page has no subtle)', async () => {
  const { digestText } = require('./replay-record')
  const nodeCrypto = require('node:crypto')
  for (const text of ['', 'abc', 'é€😀'.repeat(50), '.a{color:red}'.repeat(10000), 'x'.repeat(55), 'y'.repeat(64), 'z'.repeat(3 * 1024 * 1024 + 5)]) {
    const want = nodeCrypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32)
    assert.equal(await digestText(text, { subtle: null }), want, `fallback, ${text.length} chars`)
    assert.equal(await digestText(text, { subtle: globalThis.crypto.subtle }), want, `subtle, ${text.length} chars`)
  }
})

// Final review I6: rrweb's mirror says which text node sits in a <style>; a hot update's 9 KB text goes as a sheet.
test('a big text change inside a <style> is sent as a sheet and referenced by hash', async () => {
  const style = { nodeName: 'STYLE' }
  const nodes = new Map([[20, style], [21, { nodeName: '#text', parentNode: style }]])
  const d = deps()
  d.rec.record.mirror = { getNode: (id) => nodes.get(id) || null }
  const handle = start(d.opts)
  const h = hello(d.opts.win)
  try {
    const css = 'c'.repeat(9000)
    d.rec.emit(ev(3, 9, { source: 0, removes: [], attributes: [], adds: [], texts: [{ id: 21, value: css }] }))
    await handle.idle()
    handle.flush()
    await settle()
    assert.deepEqual(h.got.map((m) => m.type), ['hello', 'sheet', 'batch'])
    assert.equal(h.got[2].events[0].data.texts[0].value, `@sheet:h${css.length}`)
  } finally {
    h.close()
  }
})

// ---- Plan 17: Settings → Screen recording off (rulings 16 and 17) ----

test('the page flag keeps rrweb from starting; the hello says "off in Settings"', async () => {
  const d = deps()
  d.opts.win.__SIDEKICK_REPLAY_OFF__ = true
  start(d.opts)
  assert.equal(d.rec.seen.calls, 0)
  const h = hello(d.opts.win)
  await settle()
  assert.deepEqual(h.got, [{ type: 'hello', launcherPage: true, running: false, reason: 'off in Settings' }])
  h.close()
})

test('stop over the port: rrweb\'s stop runs, the held batch is flushed, the next hello says off', async () => {
  const d = deps()
  start(d.opts)
  const h = hello(d.opts.win)
  await settle()
  assert.deepEqual(h.got, [{ type: 'hello', launcherPage: true, running: true }])
  d.rec.emit(ev(3, 1_700_000_000_500, { source: 1, positions: [] }))
  await settle()
  h.port.postMessage({ type: 'stop' })
  await until(() => h.got.some((m) => m.type === 'batch'))
  assert.equal(d.rec.seen.stopped, true)
  const batches = h.got.filter((m) => m.type === 'batch')
  assert.equal(batches.length, 1, 'the held event went out')
  assert.equal(batches[0].events[0].timestamp, 1_700_000_000_500)
  h.close()
  const again = hello(d.opts.win)
  await until(() => again.got.length > 0)
  assert.deepEqual(again.got, [{ type: 'hello', launcherPage: true, running: false, reason: 'off in Settings' }])
  again.close()
})

test('start over the port: records even with the page flag set, and a full snapshot follows', async () => {
  const d = deps()
  d.opts.win.__SIDEKICK_REPLAY_OFF__ = true
  start(d.opts)
  const h = hello(d.opts.win)
  await settle()
  h.port.postMessage({ type: 'start' })
  await until(() => h.got.some((m) => m.type === 'started'))
  assert.equal(d.rec.seen.calls, 1)
  assert.deepEqual(h.got.filter((m) => m.type === 'started'), [{ type: 'started', running: true }])
  // rrweb's own first emit on record(): a meta then a full snapshot.
  d.rec.emit(ev(4, 1_700_000_001_000, { href: 'http://a/', width: 1, height: 1 }))
  d.rec.emit(ev(2, 1_700_000_001_001, { node: { type: 0, id: 1, childNodes: [] } }))
  await settle()
  h.port.postMessage({ type: 'stop' }) // flushes
  await until(() => h.got.some((m) => m.type === 'batch'))
  const batch = h.got.find((m) => m.type === 'batch')
  assert.ok(batch, 'a batch arrives')
  assert.deepEqual(batch.events.map((e) => e.type), [4, 2])
  h.close()
})

test('start while already running does nothing', async () => {
  const d = deps()
  start(d.opts)
  const h = hello(d.opts.win)
  await settle()
  h.port.postMessage({ type: 'start' })
  await until(() => h.got.some((m) => m.type === 'started'))
  assert.equal(d.rec.seen.calls, 1)
  assert.deepEqual(h.got.filter((m) => m.type === 'started'), [{ type: 'started', running: true }])
  h.close()
})

test('start still honours replay.enabled false and the launcher mark', async () => {
  const off = deps({ config: { enabled: false, mask: [], block: [], recId: 'rec_x_0000' } })
  start(off.opts)
  const h = hello(off.opts.win)
  await settle()
  h.port.postMessage({ type: 'start' })
  await until(() => h.got.some((m) => m.type === 'started'))
  assert.equal(off.rec.seen.calls, 0)
  assert.deepEqual(h.got.filter((m) => m.type === 'started'), [{ type: 'started', running: false, reason: 'replay.enabled is false' }])
  h.close()
})

