// plugins/sidekick/bridge/replay-store.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { createReplayStore, GAP_REASONS, hashOfSheet, MAX_FONT_BYTES, MAX_FONTS_BYTES } = require('./replay-store')

const T0 = 1_700_000_080_000 // 40 s past a minute boundary (a multiple of 60000)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sk-replay-'))

function store(over = {}) {
  let t = T0
  // A replay/ folder inside a temp dir, as on disk: the blobs default to its sibling (Plan 16a).
  const dir = over.dir || path.join(tmp(), 'replay')
  const s = createReplayStore({ dir, now: () => t, ...over })
  return { s, dir, at: (ms) => { t = ms }, now: () => t }
}

// rrweb's shapes, just enough of them: a meta then a full snapshot is a checkout.
const meta = (ts) => ({ type: 4, timestamp: ts, data: { href: 'http://a/', width: 800, height: 600 } })
const full = (ts, css) => ({ type: 2, timestamp: ts, data: { node: { type: 0, id: 1, childNodes: css ? [{ type: 2, tagName: 'style', id: 2, attributes: { _cssText: css }, childNodes: [] }] : [] } } })
const move = (ts) => ({ type: 3, timestamp: ts, data: { source: 1, positions: [{ x: 1, y: 1, id: 1, timeOffset: 0 }] } })
const batch = (docId, seq, events, sheets = []) => ({ recId: 'rec_a_0001', docId, seq, events, sheets })

const sheet = (text) => ({ hash: hashOfSheet(text), gz: zlib.gzipSync(Buffer.from(text)) })

test('begin deletes earlier launches\' folders', () => {
  const { s, dir } = store()
  fs.mkdirSync(path.join(dir, 'rec_old_0000'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'rec_old_0000', 'x'), 'x')
  s.begin('rec_a_0001')
  assert.equal(s.current(), 'rec_a_0001')
  assert.deepEqual(fs.readdirSync(dir), ['rec_a_0001'])
})

test('batches land in per-minute gzip files and read back in order across two documents', () => {
  const { s, dir, at } = store()
  s.begin('rec_a_0001')
  assert.deepEqual(s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1), move(T0 + 30000)])), { ok: true })
  // The new document starts before the old one's last batch (flushed at pagehide) arrives.
  assert.deepEqual(s.addBatch(batch('d2', 0, [meta(T0 + 40000), full(T0 + 40001), move(T0 + 45000)])), { ok: true })
  assert.deepEqual(s.addBatch(batch('d1', 1, [move(T0 + 39000)])), { ok: true })
  at(T0 + 50000)
  const files = fs.readdirSync(path.join(dir, 'rec_a_0001')).filter((f) => f.endsWith('.ndjson.gz')).sort()
  assert.deepEqual(files, [`${Math.floor(T0 / 60000)}.ndjson.gz`, `${Math.floor(T0 / 60000) + 1}.ndjson.gz`])
  const mode = fs.statSync(path.join(dir, 'rec_a_0001', files[0])).mode & 0o777
  assert.equal(mode, 0o600)
  const w = s.readWindow({ fromTs: T0, toTs: T0 + 50000 })
  assert.deepEqual(w.events.map((e) => e.timestamp), [T0, T0 + 1, T0 + 30000, T0 + 39000, T0 + 40000, T0 + 40001, T0 + 45000])
  assert.equal(w.startedAt, T0)
  assert.deepEqual(w.gaps, [], 'a late pagehide batch is not a gap')
})

test('a seq jump is a "missed batches" gap; a restart is a "bridge restarted" gap', () => {
  const { s, dir } = store()
  s.begin('rec_a_0001')
  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1)]))
  s.addBatch(batch('d1', 3, [move(T0 + 9000)]))
  assert.deepEqual(s.readWindow({ fromTs: T0, toTs: T0 + 10000 }).gaps, [{ from: T0 + 1, to: T0 + 9000, reason: 'missed batches', doc: 'd1' }])
  // A repeated seq (a retried post) is dropped, not stored twice and not a gap.
  assert.deepEqual(s.addBatch(batch('d1', 3, [move(T0 + 9000)])), { ok: true })
  assert.equal(s.readWindow({ fromTs: T0, toTs: T0 + 10000 }).events.length, 3)

  const again = createReplayStore({ dir, now: () => T0 + 20000 })
  again.begin('rec_a_0001')
  again.addBatch(batch('d1', 4, [move(T0 + 20000)]))
  const gaps = again.readWindow({ fromTs: T0, toTs: T0 + 21000 }).gaps
  assert.deepEqual(gaps[1], { from: T0 + 9000, to: T0 + 20000, reason: 'bridge restarted' })
  assert.equal(gaps.length, 2, 'the restart does not also count as missed batches')
  assert.equal(again.readWindow({ fromTs: T0, toTs: T0 + 21000 }).events.length, 4, 'the earlier events survive the restart')
})

test('another launch\'s recId is refused', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  assert.deepEqual(s.addBatch({ ...batch('d1', 0, [meta(T0)]), recId: 'rec_b_0002' }), { ok: false, reason: 'not this launch\'s recording' })
  assert.equal(s.addSheet({ recId: 'rec_b_0002', ...sheet('x') }).ok, false)
})

test('a sheet is stored once, checked against its hash, and listed as known', () => {
  const { s, dir } = store()
  s.begin('rec_a_0001')
  const css = '.a{color:red}'.repeat(1000)
  const one = sheet(css)
  assert.match(one.hash, /^[0-9a-f]{32}$/)
  assert.equal(one.hash, crypto.createHash('sha256').update(css).digest('hex').slice(0, 32))
  assert.deepEqual(s.addSheet({ recId: 'rec_a_0001', ...one }), { ok: true })
  assert.deepEqual(s.addSheet({ recId: 'rec_a_0001', ...one }), { ok: true })
  assert.deepEqual(s.knownSheets(), [one.hash])
  assert.equal(fs.statSync(path.join(dir, 'rec_a_0001', 'sheets', `${one.hash}.css.gz`)).mode & 0o777, 0o600)
  assert.deepEqual(s.addSheet({ recId: 'rec_a_0001', hash: one.hash, gz: zlib.gzipSync('something else') }),
    { ok: false, reason: 'the stylesheet does not match its hash' })
  assert.equal(s.addSheet({ recId: 'rec_a_0001', hash: one.hash, gz: Buffer.from('not gzip') }).ok, false)
  assert.equal(s.addSheet({ recId: 'rec_a_0001', hash: '../x', gz: one.gz }).ok, false)

  // Two checkouts reference it; the window carries it once, gzipped.
  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1, `@sheet:${one.hash}`), meta(T0 + 60000), full(T0 + 60001, `@sheet:${one.hash}`)], [one.hash]))
  const w = s.readWindow({ fromTs: T0, toTs: T0 + 61000 })
  assert.deepEqual([...w.sheets.keys()], [one.hash])
  assert.equal(zlib.gunzipSync(w.sheets.get(one.hash)).toString(), css)
})

test('a sheet that unzips past 64 MB is refused', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  const huge = Buffer.alloc(65 * 1024 * 1024, 0x61)
  const gz = zlib.gzipSync(huge)
  const hash = crypto.createHash('sha256').update(huge).digest('hex').slice(0, 32)
  assert.deepEqual(s.addSheet({ recId: 'rec_a_0001', hash, gz }), { ok: false, reason: 'stylesheet too large' })
})

test('the rolling window keeps from the newest full copy at or before now − 5 min', () => {
  const { s, dir, at } = store()
  s.begin('rec_a_0001')
  // A checkout every minute for 8 minutes, a move in between.
  for (let m = 0; m < 8; m++) {
    const ts = T0 + m * 60000
    at(ts + 30000)
    s.addBatch(batch('d1', m, [meta(ts), full(ts + 1), move(ts + 30000)]))
  }
  // now = T0 + 7.5 min; now − 5 min = T0 + 2.5 min; the newest checkout at or before it is T0 + 2 min.
  const minutes = fs.readdirSync(path.join(dir, 'rec_a_0001')).filter((f) => f.endsWith('.ndjson.gz')).map((f) => Number(f.split('.')[0])).sort()
  assert.equal(minutes[0], Math.floor((T0 + 2 * 60000) / 60000))
  const w = s.readWindow({ fromTs: T0 + 3 * 60000 - 1000, toTs: T0 + 8 * 60000 })
  assert.equal(w.startedAt, T0 + 2 * 60000)
  assert.equal(w.events[0].type, 4)
})

test('a pin keeps a 20-minute recording whole while the rolling window prunes after unpin', () => {
  const { s, dir, at } = store()
  s.begin('rec_a_0001')
  s.pin('rec', T0 + 5000)
  for (let m = 0; m < 20; m++) {
    const ts = T0 + m * 60000
    at(ts + 10000)
    s.addBatch(batch('d1', m, [meta(ts), full(ts + 1), move(ts + 10000)]))
  }
  const count = () => fs.readdirSync(path.join(dir, 'rec_a_0001')).filter((f) => f.endsWith('.ndjson.gz')).length
  assert.equal(count(), 20)
  const w = s.readWindow({ fromTs: T0 + 5000, toTs: T0 + 20 * 60000 })
  assert.equal(w.startedAt, T0, 'the last checkout at or before the pin')
  assert.equal(w.events.length, 60)
  s.unpin('rec')
  at(T0 + 20 * 60000)
  s.prune()
  assert.ok(count() <= 7, `kept ${count()} minutes`)
})

test('over the ceiling the oldest unpinned minute goes, with a "disk ceiling" gap', () => {
  const { s, dir, at } = store({ maxBytes: 3000, windowMs: 60 * 60000 })
  s.begin('rec_a_0001')
  const pad = (ts) => ({ type: 3, timestamp: ts, data: { source: 5, text: crypto.randomBytes(600).toString('hex'), id: 3 } })
  for (let m = 0; m < 4; m++) {
    const ts = T0 + m * 60000
    at(ts + 1000)
    s.addBatch(batch('d1', m, [meta(ts), full(ts + 1), pad(ts + 500)]))
  }
  const minutes = fs.readdirSync(path.join(dir, 'rec_a_0001')).filter((f) => f.endsWith('.ndjson.gz'))
  assert.ok(minutes.length < 4, `still ${minutes.length} minutes`)
  const w = s.readWindow({ fromTs: T0, toTs: T0 + 4 * 60000 })
  assert.ok(w.gaps.some((g) => g.reason === 'disk ceiling' && g.from === Math.floor(T0 / 60000) * 60000), JSON.stringify(w.gaps))
})

test('readWindow before the first full copy starts at it, with a "before the recording" gap', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  s.addBatch(batch('d1', 0, [meta(T0 + 60000), full(T0 + 60001), move(T0 + 70000)]))
  const w = s.readWindow({ fromTs: T0, toTs: T0 + 80000 })
  assert.equal(w.startedAt, T0 + 60000)
  assert.deepEqual(w.gaps, [{ from: T0, to: T0 + 60000, reason: 'before the recording' }])
  assert.equal(w.events.length, 3)
  assert.deepEqual(store().s.readWindow({ fromTs: T0, toTs: T0 + 1 }).events, [], 'nothing recorded: no events')
})

test('gaps: only the closed list; an open one closes at the next batch, and reads as ending at toTs until then', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  assert.ok(GAP_REASONS.includes('recorder did not start') && GAP_REASONS.length === 8)
  assert.equal(s.addGap({ recId: 'rec_a_0001', from: T0, reason: 'something else' }).ok, false)
  s.addBatch(batch('d0', 0, [meta(T0 - 5000), full(T0 - 4999)]))
  assert.deepEqual(s.addGap({ recId: 'rec_a_0001', docId: null, from: T0, reason: 'recorder did not start' }), { ok: true })
  assert.deepEqual(s.readWindow({ fromTs: T0 - 5000, toTs: T0 + 5000 }).gaps, [{ from: T0, to: T0 + 5000, reason: 'recorder did not start' }])
  s.addBatch(batch('d1', 0, [meta(T0 + 8000), full(T0 + 8001)]))
  assert.deepEqual(s.readWindow({ fromTs: T0 - 5000, toTs: T0 + 9000 }).gaps, [{ from: T0, to: T0 + 8000, reason: 'recorder did not start' }])
})

test('a "panel never connected" gap advances the document\'s seq, so its batches are not also missed', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  s.addGap({ recId: 'rec_a_0001', reason: 'panel never connected', from: T0, to: T0 + 3000, docId: 'd1', lastSeq: 4 })
  s.addBatch(batch('d1', 5, [meta(T0 + 4000), full(T0 + 4001)]))
  const gaps = s.readWindow({ fromTs: T0, toTs: T0 + 5000 }).gaps.filter((g) => g.reason !== 'before the recording')
  assert.deepEqual(gaps, [{ from: T0, to: T0 + 3000, reason: 'panel never connected', doc: 'd1' }])
})

test('copyWindow → readCopy round trip, files 0600', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  const one = sheet('.b{}'.repeat(3000))
  s.addSheet({ recId: 'rec_a_0001', ...one })
  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1, `@sheet:${one.hash}`), move(T0 + 2000)], [one.hash]))
  s.addBatch(batch('d1', 2, [move(T0 + 5000)]))
  const dest = tmp()
  assert.deepEqual(s.copyWindow(dest, { fromTs: T0 + 1000, toTs: T0 + 6000 }), { events: 4 })
  for (const f of ['replay/events.ndjson.gz', `replay/sheets/${one.hash}.css.gz`, 'replay/gaps.json', 'replay/meta.json']) {
    assert.equal(fs.statSync(path.join(dest, f)).mode & 0o777, 0o600, f)
  }
  const copy = s.readCopy(dest)
  const w = s.readWindow({ fromTs: T0 + 1000, toTs: T0 + 6000 })
  assert.deepEqual(copy.events, w.events)
  assert.deepEqual(copy.gaps, w.gaps)
  assert.equal(copy.startedAt, T0)
  assert.equal(zlib.gunzipSync(copy.sheets.get(one.hash)).toString(), '.b{}'.repeat(3000))
  assert.equal(s.readCopy(tmp()), null)
})

test('removeAll deletes the folder; nothing is current after it', () => {
  const { s, dir } = store()
  s.begin('rec_a_0001')
  s.addBatch(batch('d1', 0, [meta(T0)]))
  s.removeAll()
  assert.equal(fs.existsSync(dir), false)
  assert.equal(s.current(), null)
})

// Final review I1: the worker posts each batch as its own fetch, so a big batch can land after a small later
// one. A late lower seq is stored, and the gap it seemed to leave goes away; only an exact repeat is skipped.
test('a batch that arrives after a later one is stored, and its "missed batches" gap is withdrawn', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  s.addBatch(batch('d1', 1, [move(T0 + 3000)]))
  assert.deepEqual(s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1)])), { ok: true })
  const w = s.readWindow({ fromTs: T0, toTs: T0 + 4000 })
  assert.deepEqual(w.events.map((e) => e.timestamp), [T0, T0 + 1, T0 + 3000])
  assert.deepEqual(w.gaps, [])
  // Two missing, one arrives: the gap stays until the other does too.
  s.addBatch(batch('d1', 4, [move(T0 + 9000)]))
  s.addBatch(batch('d1', 2, [move(T0 + 5000)]))
  assert.equal(s.readWindow({ fromTs: T0, toTs: T0 + 10000 }).gaps.length, 1)
  s.addBatch(batch('d1', 3, [move(T0 + 7000)]))
  assert.deepEqual(s.readWindow({ fromTs: T0, toTs: T0 + 10000 }).gaps, [])
  // An exact repeat is still not stored twice.
  s.addBatch(batch('d1', 3, [move(T0 + 7000)]))
  assert.equal(s.readWindow({ fromTs: T0, toTs: T0 + 10000 }).events.length, 6)
})

// Final review I2: a recorder that never started leaves no full copy at all, and its gap is the only
// thing that says why the export has no screen recording.
test('readWindow with no full copy still returns the gaps in the window', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  s.addGap({ recId: 'rec_a_0001', docId: null, from: T0 + 1000, reason: 'recorder did not start' })
  const w = s.readWindow({ fromTs: T0, toTs: T0 + 5000 })
  assert.deepEqual(w.events, [])
  assert.deepEqual(w.gaps, [{ from: T0 + 1000, to: T0 + 5000, reason: 'recorder did not start' }])
})

// Plan 15b: the launch's fonts, kept once each, carried by every window (ruling 4).
const FONT_A = 'https://app.test/static/media/a.woff2'
const FONT_B = 'https://app.test/static/media/a-copy.woff2'
const fontBytes = (n, fill = 1) => Buffer.alloc(n, fill)

test('fonts: one is stored once by URL and once by content; readWindow, copyWindow and readCopy all carry it', () => {
  const { s, dir } = store()
  s.begin('rec_a_0001')
  const data = fontBytes(2048)
  assert.deepEqual(s.addFont({ recId: 'rec_a_0001', url: FONT_A, contentType: 'font/woff2', data }), { ok: true })
  assert.deepEqual(s.addFont({ recId: 'rec_a_0001', url: FONT_A, contentType: 'font/woff2', data }), { ok: true })
  assert.deepEqual(s.addFont({ recId: 'rec_a_0001', url: FONT_B, contentType: 'font/woff2', data }), { ok: true })
  const files = fs.readdirSync(path.join(dir, 'rec_a_0001', 'fonts'))
  assert.equal(files.length, 1)
  const hash = files[0]
  assert.equal(hash, crypto.createHash('sha256').update(data).digest('hex').slice(0, 32))
  assert.equal(fs.statSync(path.join(dir, 'rec_a_0001', 'fonts', hash)).mode & 0o777, 0o600)
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'rec_a_0001', 'index.json'), 'utf8'))
  assert.equal(index.fontBytes, 2048)

  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1)]))
  const w = s.readWindow({ fromTs: T0, toTs: T0 + 1000 })
  assert.deepEqual(w.fonts.map((f) => [f.url, f.hash, f.contentType]), [[FONT_A, hash, 'font/woff2'], [FONT_B, hash, 'font/woff2']])
  assert.ok(w.fonts.every((f) => f.data.equals(data)))

  const copy = tmp()
  s.copyWindow(copy, { fromTs: T0, toTs: T0 + 1000 })
  const back = s.readCopy(copy)
  assert.deepEqual(back.fonts.map((f) => [f.url, f.hash, f.contentType]), [[FONT_A, hash, 'font/woff2'], [FONT_B, hash, 'font/woff2']])
  assert.ok(back.fonts.every((f) => f.data.equals(data)))
})

test('fonts: a font over 1 MiB is refused as "font too large"; past 8 MiB in all as "fonts are full"; another launch\'s recId is refused; a bad body as "a font is { url, contentType, data }"', () => {
  const { s } = store()
  s.begin('rec_a_0001')
  const add = (url, data, over = {}) => s.addFont({ recId: 'rec_a_0001', url, contentType: 'font/woff', data, ...over })
  assert.deepEqual(add('https://a.test/big.woff', fontBytes(MAX_FONT_BYTES + 1)), { ok: false, reason: 'font too large' })
  for (let i = 0; i < MAX_FONTS_BYTES / MAX_FONT_BYTES; i++) {
    assert.deepEqual(add(`https://a.test/${i}.woff`, fontBytes(MAX_FONT_BYTES, i + 1)), { ok: true })
  }
  assert.deepEqual(add('https://a.test/one-more.woff', fontBytes(10, 99)), { ok: false, reason: 'fonts are full' })
  // The same bytes under another URL cost nothing, so they still fit.
  assert.deepEqual(add('https://a.test/alias.woff', fontBytes(MAX_FONT_BYTES, 1)), { ok: true })
  assert.deepEqual(s.addFont({ recId: 'rec_b_0002', url: FONT_A, contentType: 'font/woff2', data: fontBytes(4) }),
    { ok: false, reason: 'not this launch\'s recording' })
  const bad = { ok: false, reason: 'a font is { url, contentType, data }' }
  assert.deepEqual(add('ftp://a.test/x.woff', fontBytes(4)), bad)
  assert.deepEqual(add(`https://a.test/${'x'.repeat(2048)}`, fontBytes(4)), bad)
  assert.deepEqual(add('https://a.test/x.woff', Buffer.alloc(0)), bad)
  assert.deepEqual(add('https://a.test/x.woff', 'not a buffer'), bad)
  assert.deepEqual(add('https://a.test/x.woff', fontBytes(4), { contentType: 'x'.repeat(101) }), bad)
})

test('fonts: a copy made before fonts existed reads back with fonts: []; pruning never touches fonts/', () => {
  const { s, dir, at } = store()
  s.begin('rec_a_0001')
  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1)]))
  const copy = tmp()
  s.copyWindow(copy, { fromTs: T0, toTs: T0 + 1000 })
  fs.rmSync(path.join(copy, 'replay', 'fonts.json'), { force: true })
  fs.rmSync(path.join(copy, 'replay', 'fonts'), { recursive: true, force: true })
  assert.deepEqual(s.readCopy(copy).fonts, [])

  s.addFont({ recId: 'rec_a_0001', url: FONT_A, contentType: 'font/woff2', data: fontBytes(8) })
  at(T0 + 30 * 60000)
  s.addBatch(batch('d1', 1, [meta(T0 + 30 * 60000), full(T0 + 30 * 60000 + 1)]))
  s.prune()
  assert.equal(fs.readdirSync(path.join(dir, 'rec_a_0001', 'fonts')).length, 1)
  assert.equal(s.readWindow({ fromTs: T0 + 30 * 60000, toTs: T0 + 30 * 60000 + 5 }).fonts.length, 1)
})

// Plan 16a Task 8 (ruling 14): a copy links its stylesheets and fonts to one blob each instead of copying them.
function linkedStore(over = {}) {
  const { s, dir } = store(over)
  s.begin('rec_a_0001')
  const one = sheet('.big{}'.repeat(4000))
  s.addSheet({ recId: 'rec_a_0001', ...one })
  const data = fontBytes(4096, 7)
  s.addFont({ recId: 'rec_a_0001', url: FONT_A, contentType: 'font/woff2', data })
  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1, `@sheet:${one.hash}`), move(T0 + 2000)], [one.hash]))
  const fontHash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 32)
  return { s, dir, one, fontHash, blobs: path.join(path.dirname(dir), 'blobs') }
}

test('copyWindow: two copies of one window share the stylesheet\'s inode', () => {
  const { s, one, fontHash, blobs } = linkedStore()
  const a = tmp()
  const b = tmp()
  s.copyWindow(a, { fromTs: T0, toTs: T0 + 3000 })
  s.copyWindow(b, { fromTs: T0, toTs: T0 + 3000 })
  const sheetA = fs.statSync(path.join(a, 'replay', 'sheets', `${one.hash}.css.gz`))
  const sheetB = fs.statSync(path.join(b, 'replay', 'sheets', `${one.hash}.css.gz`))
  assert.equal(sheetA.ino, sheetB.ino)
  assert.equal(sheetA.nlink, 3, 'the blob plus two copies')
  assert.equal(fs.statSync(path.join(blobs, 'sheets', `${one.hash}.css.gz`)).ino, sheetA.ino)
  const fontA = fs.statSync(path.join(a, 'replay', 'fonts', fontHash))
  assert.equal(fontA.ino, fs.statSync(path.join(b, 'replay', 'fonts', fontHash)).ino)
  assert.equal(fontA.nlink, 3)
  assert.equal(fs.statSync(path.join(blobs, 'sheets', `${one.hash}.css.gz`)).mode & 0o777, 0o600)
  assert.equal(fs.statSync(blobs).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(blobs, 'sheets')).mode & 0o777, 0o700)
})

test('copyWindow: readCopy reads a linked copy exactly as before', () => {
  const { s } = linkedStore()
  const linked = tmp()
  s.copyWindow(linked, { fromTs: T0, toTs: T0 + 3000 })
  const { s: plain } = linkedStore({ linkImpl: () => { throw Object.assign(new Error('no links here'), { code: 'EPERM' }) } })
  const copied = tmp()
  plain.copyWindow(copied, { fromTs: T0, toTs: T0 + 3000 })
  assert.deepEqual(s.readCopy(linked), plain.readCopy(copied))
})

test('copyWindow: falls back to a copy when linking fails', () => {
  const { s, one, fontHash } = linkedStore({ linkImpl: () => { throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }) } })
  const a = tmp()
  s.copyWindow(a, { fromTs: T0, toTs: T0 + 3000 })
  const file = path.join(a, 'replay', 'sheets', `${one.hash}.css.gz`)
  assert.equal(fs.statSync(file).nlink, 1)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(zlib.gunzipSync(s.readCopy(a).sheets.get(one.hash)).toString(), '.big{}'.repeat(4000))
  assert.equal(s.readCopy(a).fonts[0].hash, fontHash)
})

test('copyWindow: a second copy into the same folder still links, never writes through the blob', () => {
  const { s, one, blobs } = linkedStore()
  const a = tmp()
  s.copyWindow(a, { fromTs: T0, toTs: T0 + 3000 })
  s.copyWindow(a, { fromTs: T0, toTs: T0 + 3000 })
  assert.equal(fs.statSync(path.join(blobs, 'sheets', `${one.hash}.css.gz`)).nlink, 2)
})

test('sweepBlobs: removes blobs nothing links to', () => {
  const { s, one, fontHash, blobs } = linkedStore()
  const a = tmp()
  const b = tmp()
  s.copyWindow(a, { fromTs: T0, toTs: T0 + 3000 })
  s.copyWindow(b, { fromTs: T0, toTs: T0 + 3000 })
  const blob = path.join(blobs, 'sheets', `${one.hash}.css.gz`)
  fs.rmSync(a, { recursive: true, force: true })
  assert.equal(s.sweepBlobs(), 0, 'b still links to both')
  assert.ok(fs.existsSync(blob))
  fs.rmSync(b, { recursive: true, force: true })
  assert.equal(s.sweepBlobs(), 2, 'the sheet and the font')
  assert.equal(fs.existsSync(blob), false)
  assert.equal(fs.existsSync(path.join(blobs, 'fonts', fontHash)), false)
})

test('copyWindow sweeps first: a blob left by deleted runs goes before the next copy', () => {
  const { s, blobs } = linkedStore()
  const a = tmp()
  s.copyWindow(a, { fromTs: T0, toTs: T0 + 3000 })
  fs.mkdirSync(path.join(blobs, 'sheets'), { recursive: true })
  const stale = path.join(blobs, 'sheets', `${'f'.repeat(32)}.css.gz`)
  fs.writeFileSync(stale, 'old')
  s.copyWindow(tmp(), { fromTs: T0, toTs: T0 + 3000 })
  assert.equal(fs.existsSync(stale), false)
})

// Plan 17 ruling 15: the stretch the user turned recording off in Settings.
test('an "off in Settings" gap is accepted, and closeGaps closes only open ones of that reason', () => {
  const { s, dir } = store()
  assert.ok(GAP_REASONS.includes('off in Settings'))
  s.begin('rec_a_0001')
  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1)]))
  assert.deepEqual(s.addGap({ recId: 'rec_a_0001', from: T0 + 1000, to: T0 + 2000, reason: 'off in Settings' }), { ok: true })
  assert.deepEqual(s.addGap({ recId: 'rec_a_0001', from: T0 + 3000, reason: 'off in Settings' }), { ok: true })
  assert.deepEqual(s.addGap({ recId: 'rec_a_0001', from: T0 + 3500, reason: 'recorder did not start' }), { ok: true })
  assert.equal(s.closeGaps('off in Settings', T0 + 5000), 1)
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'rec_a_0001', 'index.json'), 'utf8'))
  assert.deepEqual(index.gaps, [
    { from: T0 + 1000, to: T0 + 2000, reason: 'off in Settings' },
    { from: T0 + 3000, to: T0 + 5000, reason: 'off in Settings' },
    { from: T0 + 3500, reason: 'recorder did not start' }
  ])
  assert.equal(s.closeGaps('off in Settings', T0 + 6000), 0, 'nothing open is left to close')
})

test('Review Focus 5: an open "off in Settings" gap is opened once, whatever asks again', () => {
  const { s, dir } = store()
  s.begin('rec_a_0001')
  s.addGap({ recId: 'rec_a_0001', from: T0, reason: 'off in Settings' })
  s.addGap({ recId: 'rec_a_0001', from: T0 + 10, reason: 'off in Settings' })
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'rec_a_0001', 'index.json'), 'utf8'))
  assert.deepEqual(index.gaps, [{ from: T0, reason: 'off in Settings' }])
})

test('a late batch does not close an "off in Settings" gap; only turning it on does', () => {
  const { s, dir } = store()
  s.begin('rec_a_0001')
  s.addBatch(batch('d1', 0, [meta(T0), full(T0 + 1)]))
  s.addGap({ recId: 'rec_a_0001', from: T0 + 1000, reason: 'off in Settings' })
  // The page's held batch, flushed as it stopped, lands after the switch.
  s.addBatch(batch('d1', 1, [move(T0 + 900)]))
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'rec_a_0001', 'index.json'), 'utf8'))
  assert.deepEqual(index.gaps, [{ from: T0 + 1000, reason: 'off in Settings' }])
})

test('closeGaps with no recording is 0', () => {
  const { s } = store()
  assert.equal(s.closeGaps('off in Settings', T0), 0)
})

