// plugins/sidekick/bridge/recording-file.js
// A recording as a file someone else can import. Raw on purpose: every
// value the user typed stays, so the importer replays exactly what ran on the recorder's machine —
// redaction would turn a card number into a placeholder the app rejects. Only the machine-local
// parts are left out: the store id (the importer gets a fresh one) and projectRoot (a path on the
// recorder's disk). Reference images make it a zip; otherwise one JSON file, exactly as before.
// Plan 20 (F26): nothing else travels — no calls, console or screen recording "as recorded". The file
// carries an origin id (F29): its own id, or the one it was imported with, so an import can tell it
// already has this recording.
'use strict'
const { buildZip, readZip } = require('./zip')
const { slugify } = require('./recordings')
const { MAX_RECORDING_STEPS } = require('./state')

const FORMAT = 'sidekick-recording'
// Plan 18: a recording with inputs is written as version 2, so an older Sidekick refuses it rather than
// replaying the recorded row and the literal value as if the inputs weren't there. One without inputs is
// still version 1, byte for byte. Both are read.
const VERSION = 2
const READS = [1, 2]
// Chrome caps one runtime message at 64 MiB and the panel sends the file as base64 (~4/3 bigger).
const MAX_FILE_BYTES = 32 * 1024 * 1024
// Plan 14 (ruling 15): an export zip carries the screen recording — a large app's 38 MB stylesheet plus 20
// minutes of events comes close to the old 64 MB — so 256 MB, still a bound against a zip bomb.
const MAX_UNZIPPED_BYTES = 256 * 1024 * 1024
const MAX_ENTRIES = 1024

// A reference image is a PNG or a JPEG screenshot; its name in the zip says which.
const imageExt = (bytes) => (bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg' : 'png')

// The version a recording is written as: 2 only when it uses inputs.
const versionFor = (recording) => (recording && Array.isArray(recording.inputs) && recording.inputs.length ? 2 : 1)

// The files pack() writes for one recording: recording.json, then images/<n>.<ext> for each reference image.
// A folder zip (Plan 20, folder-file.js) holds exactly these under each recording's own folder.
function packEntries(recording, { readReferenceImage = () => null } = {}) {
  const { id, projectRoot, ...portable } = recording || {}
  const originId = portable.originId || id
  const json = `${JSON.stringify({ format: FORMAT, version: versionFor(portable), ...portable, ...(originId ? { originId } : {}) }, null, 2)}\n`
  const images = ((recording && recording.steps) || [])
    .filter((s) => s.referenceImage)
    .map((s) => [s.n, readReferenceImage(id, s.n)])
    .filter(([, bytes]) => bytes)
  return [
    { name: 'recording.json', data: json },
    ...images.map(([n, data]) => ({ name: `images/${n}.${imageExt(data)}`, data }))
  ]
}

function pack(recording, options = {}) {
  const entries = packEntries(recording, options)
  const base = (recording && recording.slug) || slugify(recording && recording.name)
  if (entries.length === 1) return { filename: `${base}.recording.json`, type: 'application/json', buffer: Buffer.from(entries[0].data, 'utf8') }
  return { filename: `${base}.recording.zip`, type: 'application/zip', buffer: buildZip(entries) }
}

// The checks a recording's JSON must pass, in the words every import refuses with.
function parseRecordingJson(json, what) {
  let doc
  try {
    doc = JSON.parse(json)
  } catch {
    throw new Error(`${what} is not a Sidekick recording (not JSON)`)
  }
  if (!doc || typeof doc !== 'object') throw new Error(`${what} is not a Sidekick recording`)
  // A bare store file (recordings/r_*.json from dev-chat or Sidekick) has no envelope: same shape inside.
  if (doc.format !== undefined && doc.format !== FORMAT) throw new Error(`${what} is not a Sidekick recording ("format": ${JSON.stringify(doc.format)})`)
  if (doc.format === FORMAT && !READS.includes(doc.version)) throw new Error(`${what} is recording format version ${doc.version}; this Sidekick reads versions ${READS.join(' and ')} — update the plugin`)
  if (!String(doc.name || '').trim()) throw new Error(`${what}: the recording has no name`)
  if (!Array.isArray(doc.steps)) throw new Error(`${what}: the recording has no steps list`)
  if (doc.steps.length > MAX_RECORDING_STEPS) throw new Error(`${what}: more than ${MAX_RECORDING_STEPS} steps`)
  return doc
}

function unpack(buffer, { filename = '', maxUnzippedBytes = MAX_UNZIPPED_BYTES } = {}) {
  const what = filename || 'the file'
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  if (!buf.length) throw new Error(`${what} is empty`)
  if (buf.length > MAX_FILE_BYTES) throw new Error(`${what} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`)
  let json
  const images = new Map()
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const files = readZip(buf, { maxBytes: maxUnzippedBytes, maxEntries: MAX_ENTRIES })
    // Plan 14: an export zip (a recording's or a run's download) holds the recording under recording/.
    // Plan 20: only the recording and its images are taken; the rest of the export is left behind.
    const exported = files.has('manifest.json') && files.has('recording/recording.json')
    const prefix = exported ? 'recording/' : ''
    if (!files.has(`${prefix}recording.json`)) throw new Error(`${what} has no recording.json — is it a Sidekick recording?`)
    json = files.get(`${prefix}recording.json`).toString('utf8')
    for (const [name, data] of files) {
      const m = new RegExp(`^${prefix}images/(\\d+)\\.(?:png|jpe?g)$`).exec(name)
      if (m) images.set(Number(m[1]), data)
    }
  } else {
    json = buf.toString('utf8')
  }
  return { recording: parseRecordingJson(json, what), images }
}

module.exports = { pack, packEntries, unpack, parseRecordingJson, versionFor, imageExt, FORMAT, VERSION, MAX_FILE_BYTES, MAX_UNZIPPED_BYTES, MAX_ENTRIES }
