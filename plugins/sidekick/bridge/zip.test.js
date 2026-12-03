// Unit tests for the dependency-free ZIP writer. No external unzip binary: `readZip` below is a
// deliberately separate, minimal reader (local file headers only, ignoring the central directory)
// so the round-trip test does not just check the writer against itself.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const zlib = require('zlib')
const crypto = require('crypto')

const { buildZip, crc32 } = require('./zip')

// A from-scratch reader, independent of buildZip's own bookkeeping, walking local file headers by
// their declared lengths rather than trusting the central directory buildZip wrote.
function readZip(buf) {
  const entries = []
  let pos = 0
  while (pos < buf.length) {
    const sig = buf.readUInt32LE(pos)
    if (sig !== 0x04034b50) break // hit the central directory — done with local entries
    const method = buf.readUInt16LE(pos + 8)
    const crc = buf.readUInt32LE(pos + 14)
    const compSize = buf.readUInt32LE(pos + 18)
    const rawSize = buf.readUInt32LE(pos + 22)
    const nameLen = buf.readUInt16LE(pos + 26)
    const extraLen = buf.readUInt16LE(pos + 28)
    const nameStart = pos + 30
    const dataStart = nameStart + nameLen + extraLen
    const name = buf.slice(nameStart, nameStart + nameLen).toString('utf8')
    const raw = buf.slice(dataStart, dataStart + compSize)
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw
    entries.push({ name, method, crc, rawSize, data })
    pos = dataStart + compSize
  }
  return entries
}

describe('crc32', () => {
  test('matches the standard CRC-32/ISO-HDLC test vector', () => {
    assert.equal(crc32(Buffer.from('The quick brown fox jumps over the lazy dog')), 0x414fa339)
  })

  test('the empty buffer has the well-known zero-length CRC', () => {
    assert.equal(crc32(Buffer.alloc(0)), 0)
  })
})

describe('buildZip', () => {
  test('round-trips a small text entry, stored or deflated, with a matching CRC', () => {
    const zip = buildZip([{ name: 'artifact.json', data: Buffer.from('{"ok":true}') }])
    const entries = readZip(zip)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].name, 'artifact.json')
    assert.equal(entries[0].data.toString('utf8'), '{"ok":true}')
    assert.equal(entries[0].crc, crc32(Buffer.from('{"ok":true}')))
  })

  test('a string entry is coerced to a buffer the same way', () => {
    const zip = buildZip([{ name: 'note.txt', data: 'plain string' }])
    assert.equal(readZip(zip)[0].data.toString('utf8'), 'plain string')
  })

  test('binary data (a PNG-shaped buffer) survives byte for byte', () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 253, 254, 255])
    const zip = buildZip([{ name: 'shot.png', data: bytes }])
    assert.deepEqual(readZip(zip)[0].data, bytes)
  })

  test('an empty file is stored, never deflated, and still round-trips', () => {
    const zip = buildZip([{ name: 'empty.txt', data: Buffer.alloc(0) }])
    const entry = readZip(zip)[0]
    assert.equal(entry.method, 0)
    assert.equal(entry.data.length, 0)
  })

  test('highly compressible data is deflated, not stored, so the archive is actually smaller', () => {
    const repetitive = Buffer.from('x'.repeat(5000))
    const zip = buildZip([{ name: 'big.txt', data: repetitive }])
    assert.equal(readZip(zip)[0].method, 8)
    assert.ok(zip.length < repetitive.length, 'a repetitive file should compress well below its raw size')
  })

  test('multiple entries all round-trip, in order', () => {
    const zip = buildZip([
      { name: 'artifact.json', data: '{"a":1}' },
      { name: '01.png', data: Buffer.from([1, 2, 3]) },
      { name: '01-diff.png', data: Buffer.from([4, 5, 6]) }
    ])
    const entries = readZip(zip)
    assert.deepEqual(entries.map((e) => e.name), ['artifact.json', '01.png', '01-diff.png'])
    assert.deepEqual(entries[1].data, Buffer.from([1, 2, 3]))
    assert.deepEqual(entries[2].data, Buffer.from([4, 5, 6]))
  })

  test('no entries still produces a structurally valid (empty) archive', () => {
    const zip = buildZip([])
    assert.equal(readZip(zip).length, 0)
    // End-of-central-directory signature must still be present.
    assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50)
  })

  test('a filename with non-ASCII characters round-trips', () => {
    const zip = buildZip([{ name: 'café-01.png', data: 'x' }])
    assert.equal(readZip(zip)[0].name, 'café-01.png')
  })
})

describe('readZip', () => {
  const { buildZip, readZip } = require('./zip')

  test('reads back what buildZip wrote — stored and deflated entries alike', () => {
    const big = Buffer.from('x'.repeat(5000))
    const files = readZip(buildZip([{ name: 'recording.json', data: '{"a":1}' }, { name: 'images/4.png', data: big }, { name: 'empty', data: '' }]))
    assert.deepEqual([...files.keys()], ['recording.json', 'images/4.png', 'empty'])
    assert.equal(files.get('recording.json').toString('utf8'), '{"a":1}')
    assert.ok(files.get('images/4.png').equals(big))
    assert.equal(files.get('empty').length, 0)
  })

  test('a damaged, oversized or crowded archive is refused, never half-read', () => {
    const zip = buildZip([{ name: 'a.txt', data: 'hello world hello world' }])
    assert.throws(() => readZip(zip.subarray(0, zip.length - 30)), /not a readable zip/)
    const flipped = Buffer.from(zip)
    flipped[30 + 'a.txt'.length] ^= 0xff // first payload byte
    assert.throws(() => readZip(flipped), /a\.txt is damaged/)
    assert.throws(() => readZip(buildZip([{ name: 'big', data: Buffer.alloc(2048) }]), { maxBytes: 1024 }), /larger than/)
    assert.throws(() => readZip(buildZip([{ name: 'a', data: '1' }, { name: 'b', data: '2' }]), { maxEntries: 1 }), /more than 1 files/)
  })
})

// Plan 21 ruling 1/4: the merged folder-run zip is written one entry at a time and probed selectively.
describe('createZipWriter', () => {
  const { buildZip, readZip, createZipWriter } = require('./zip')
  const DATE = new Date(2026, 9, 26, 12, 0, 0)
  const ENTRIES = [
    { name: 'manifest.json', data: '{"format":2}' },
    { name: 'tests/01-a/replay/events.json', data: Buffer.from('x'.repeat(4000)) },
    { name: 'empty', data: '' }
  ]

  test('entries added one by one give the same bytes as buildZip, and readZip reads them back', () => {
    const writer = createZipWriter({ date: DATE })
    for (const e of ENTRIES) writer.add(e)
    const buf = writer.finish()
    assert.ok(buf.equals(buildZip(ENTRIES, { date: DATE })))
    assert.deepEqual([...readZip(buf).keys()], ENTRIES.map((e) => e.name))
  })

  test('count and bytes grow as entries are added', () => {
    const writer = createZipWriter({ date: DATE })
    assert.equal(writer.count, 0)
    assert.equal(writer.bytes, 0)
    writer.add(ENTRIES[0])
    const after1 = writer.bytes
    assert.equal(writer.count, 1)
    assert.ok(after1 > 0)
    writer.add(ENTRIES[1])
    assert.equal(writer.count, 2)
    assert.ok(writer.bytes > after1)
  })

  test('too many entries or an offset past the limit throws ZIP_TOO_LARGE', () => {
    const few = createZipWriter({ limits: { maxEntries: 2 } })
    few.add({ name: 'a', data: '1' })
    few.add({ name: 'b', data: '2' })
    assert.throws(() => few.add({ name: 'c', data: '3' }), (err) => err.code === 'ZIP_TOO_LARGE')
    const small = createZipWriter({ limits: { maxOffset: 100 } })
    small.add({ name: 'a', data: '1' })
    assert.throws(() => small.add({ name: 'b', data: Buffer.from(crypto.randomBytes(200)) }), (err) => err.code === 'ZIP_TOO_LARGE')
  })
})

describe('readZip filter', () => {
  const { buildZip, readZip } = require('./zip')

  test('only the entries the filter keeps are returned', () => {
    const files = readZip(buildZip([{ name: 'a.txt', data: 'a' }, { name: 'b.txt', data: 'b' }]), { filter: (n) => n === 'b.txt' })
    assert.deepEqual([...files.keys()], ['b.txt'])
    assert.equal(files.get('b.txt').toString(), 'b')
  })

  test('a filtered-out entry does not count toward maxBytes, but does count toward maxEntries', () => {
    const zip = buildZip([{ name: 'big', data: Buffer.alloc(10 * 1024 * 1024) }, { name: 'manifest.json', data: '{}' }])
    const files = readZip(zip, { maxBytes: 1024, filter: (n) => n === 'manifest.json' })
    assert.deepEqual([...files.keys()], ['manifest.json'])
    assert.throws(() => readZip(zip, { maxEntries: 1, filter: (n) => n === 'manifest.json' }), /more than 1 files/)
  })
})
