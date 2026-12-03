// plugins/sidekick/bridge/zip.js
// A minimal, dependency-free ZIP writer — used by GET /api/run/download to package a run's
// artifact.json with its screenshots. No archiver/adm-zip: this bridge is deliberately
// dependency-free (see server.js's header comment), and a store-or-deflate ZIP is small enough to
// write by hand against the format spec.
//
// zlib.deflateRawSync (raw DEFLATE, no zlib wrapper) is what the ZIP "deflate" method expects, and
// it has shipped in Node's zlib since long before this repo's minimum version. zlib.crc32 has not —
// it is Node 22+, and the bridge is routinely started under whatever `node` is first on PATH, which
// may well be 20.x — so CRC-32 is computed with a small table of our own rather than
// reaching for the newer zlib API and failing silently the moment someone launches the bridge under
// an older Node.
'use strict'
const zlib = require('zlib')

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

// DOS date/time, which is what the ZIP format stores timestamps as (2-second resolution, years
// from 1980). Cosmetic only — nothing here reads it back — but a 0 timestamp shows as 1980-00-00
// in most archive tools, which looks like a bug the first time someone opens the file.
function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date()
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f)
  const dosDate = (((Math.max(0, d.getFullYear() - 1980)) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f)
  return { dosTime, dosDate }
}

// Plan 21 ruling 1: buildZip has no Zip64, and readZip refuses 0xffff entries, so a writer stops short of both.
const MAX_ZIP_OFFSET = 0xffffffff
const MAX_ZIP_ENTRIES = 0xfffe

function tooLarge(why) {
  const err = new Error(`the zip would be too large (${why})`)
  err.code = 'ZIP_TOO_LARGE'
  return err
}

// One entry at a time (Plan 21: a folder run's zip holds one test's unpacked files at a time, plus the
// compressed zip so far). `limits` lets a test trip the guard without writing 4 GB.
function createZipWriter({ date, limits = {} } = {}) {
  const { dosTime, dosDate } = dosDateTime(date)
  const maxOffset = Number.isFinite(limits.maxOffset) ? limits.maxOffset : MAX_ZIP_OFFSET
  const maxEntries = Number.isFinite(limits.maxEntries) ? limits.maxEntries : MAX_ZIP_ENTRIES
  const localParts = []
  const centralParts = []
  let offset = 0
  let count = 0

  function add(entry) {
    if (count + 1 > maxEntries) throw tooLarge(`more than ${maxEntries} files`)
    const nameBuf = Buffer.from(String(entry.name), 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data == null ? '' : entry.data)
    const crc = crc32(data)

    // Store empty files outright — deflating zero bytes is pointless, and some readers choke on a
    // compressed size of 0 for method 8.
    let method = 0
    let payload = data
    if (data.length) {
      const deflated = zlib.deflateRawSync(data)
      if (deflated.length < data.length) {
        method = 8
        payload = deflated
      }
    }
    const next = offset + 30 + nameBuf.length + payload.length
    if (next >= maxOffset) throw tooLarge('past 4 GB')

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed to extract
    localHeader.writeUInt16LE(0, 6) // general purpose bit flag
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(data.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28) // extra field length
    localParts.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4) // version made by
    centralHeader.writeUInt16LE(20, 6) // version needed to extract
    centralHeader.writeUInt16LE(0, 8) // general purpose bit flag
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(data.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30) // extra field length
    centralHeader.writeUInt16LE(0, 32) // file comment length
    centralHeader.writeUInt16LE(0, 34) // disk number start
    centralHeader.writeUInt16LE(0, 36) // internal file attributes
    centralHeader.writeUInt32LE(0, 38) // external file attributes
    centralHeader.writeUInt32LE(offset, 42) // relative offset of local header
    centralParts.push(centralHeader, nameBuf)

    offset = next
    count += 1
  }

  function finish() {
    const centralDir = Buffer.concat(centralParts)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4) // number of this disk
    eocd.writeUInt16LE(0, 6) // disk where central directory starts
    eocd.writeUInt16LE(count, 8)
    eocd.writeUInt16LE(count, 10)
    eocd.writeUInt32LE(centralDir.length, 12)
    eocd.writeUInt32LE(offset, 16)
    eocd.writeUInt16LE(0, 20) // comment length
    return Buffer.concat([...localParts, centralDir, eocd])
  }

  return {
    add,
    finish,
    get count() { return count },
    get bytes() { return offset }
  }
}

// entries: [{ name, data: Buffer|string }]. Returns a Buffer holding a complete, valid .zip —
// local file headers + central directory + end-of-central-directory record, per the APPNOTE.TXT
// layout every unzip tool (Finder, Explorer, `unzip`, Python's zipfile) reads.
function buildZip(entries, { date } = {}) {
  const writer = createZipWriter({ date })
  for (const entry of Array.isArray(entries) ? entries : []) writer.add(entry)
  return writer.finish()
}

// The reader for what buildZip writes — and for a zip someone made by hand around a recording.json.
// Read through the central directory (sizes are there even when an entry used a data descriptor),
// bounded before anything is inflated, and every entry's CRC checked: an import is a file from
// someone else, and a half-read archive must fail whole. Plan 21 ruling 4: `filter(name)` keeps an entry;
// one it skips is never inflated and doesn't count toward maxBytes (it still counts toward maxEntries).
function readZip(buffer, { maxBytes = 64 * 1024 * 1024, maxEntries = 256, filter = null } = {}) {
  const bad = (why) => new Error(`not a readable zip (${why})`)
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw bad('no end-of-archive record')
  const count = buf.readUInt16LE(eocd + 10)
  const dirSize = buf.readUInt32LE(eocd + 12)
  const dirOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || dirOffset === 0xffffffff) throw bad('Zip64 archives are not supported')
  if (count > maxEntries) throw new Error(`the zip holds more than ${maxEntries} files`)
  if (dirOffset + dirSize > eocd) throw bad('truncated central directory')
  const files = new Map()
  let total = 0
  let at = dirOffset
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > eocd || buf.readUInt32LE(at) !== 0x02014b50) throw bad('broken central directory')
    const flags = buf.readUInt16LE(at + 8)
    const method = buf.readUInt16LE(at + 10)
    const crc = buf.readUInt32LE(at + 16)
    const packed = buf.readUInt32LE(at + 20)
    const size = buf.readUInt32LE(at + 24)
    const nameLen = buf.readUInt16LE(at + 28)
    const skip = nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32)
    const localAt = buf.readUInt32LE(at + 42)
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen)
    at += 46 + skip
    if (flags & 1) throw new Error(`${name} is encrypted — not supported`)
    if (method !== 0 && method !== 8) throw new Error(`${name} uses an unsupported compression method (${method})`)
    if (filter && !filter(name)) continue
    total += size
    if (total > maxBytes) throw new Error(`the zip unpacks to larger than ${Math.round(maxBytes / 1024 / 1024)} MB`)
    if (localAt + 30 > buf.length || buf.readUInt32LE(localAt) !== 0x04034b50) throw bad(`no local header for ${name}`)
    const start = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28)
    if (start + packed > buf.length) throw bad(`${name} is cut short`)
    const raw = buf.subarray(start, start + packed)
    let data
    try {
      data = method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, size) }) : Buffer.from(raw)
    } catch {
      throw new Error(`${name} is damaged`)
    }
    if (data.length !== size || crc32(data) !== crc) throw new Error(`${name} is damaged`)
    files.set(name, data)
  }
  return files
}

module.exports = { buildZip, createZipWriter, readZip, crc32 }
