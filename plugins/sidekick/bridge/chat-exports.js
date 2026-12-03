// plugins/sidekick/bridge/chat-exports.js
// Files the user attached in the composer (HANDOFF decisions 34 and 36): dropped, pasted or picked with 📎.
// A Sidekick export (a run, recording or session zip) is described from its manifest; anything else — a
// PDF, an image picked with 📎, a zip that isn't an export — is kept as a plain file with its extension
// (Plan 17 ruling 2). A browser never gives the page a file's path, so the bytes come up on their own
// route and are kept here; the agent's prompt gets this store's path (and, for an export, the
// `investigate` command). Like chat-images.js, nothing leaves until the chat is cleared.
//
// A message carries ids, never paths (Plan 16a ruling 12): get() only resolves a well-formed id inside
// this session's folder, so the panel can't point the agent at an arbitrary file. A file is stored as
// `<id><ext>` (Plan 17 ruling 3); the original name is display-only. The zip is untrusted — it's read in
// memory by bridge/investigate.js's readExport (bounded by bundle.readBundle), never unpacked.
'use strict'
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { STATE_DIR } = require('./state')
const { readExport } = require('./investigate')

const CHAT_EXPORTS_DIR = path.join(STATE_DIR, 'chat-exports')
// Ruling 11: Import's cap. Base64 of more than this risks MV3's 64 MiB message limit through the worker.
const MAX_ATTACHED_EXPORT_BYTES = 32 * 1024 * 1024
const MAX_EXPORTS_PER_MESSAGE = 4
const MAX_EXPORT_BODY_BYTES = Math.ceil(MAX_ATTACHED_EXPORT_BYTES * 4 / 3) + 65536
const ID = /^[0-9a-f]{16}$/
const EXT = /^\.[a-z0-9]{1,10}$/

// Ruling 3: a short, plain extension or none, so the stored name stays `<id><ext>`.
function extOf(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase()
  return EXT.test(ext) ? ext : ''
}

const dirFor = (sessionKey, { root = CHAT_EXPORTS_DIR } = {}) => path.join(root, String(sessionKey))
const pathFor = (sessionKey, id, opts = {}) => path.join(dirFor(sessionKey, opts), `${id}${opts.ext === undefined ? '.zip' : opts.ext}`)
// `.meta.json`, never `<id>.json`: extOf only ever yields `.json`, so an attached JSON file can't share the
// sidecar's name and be overwritten by it (final review C1). Plan 16a's sidecar was `<id>.json`.
const metaFor = (sessionKey, id, opts) => path.join(dirFor(sessionKey, opts), `${id}.meta.json`)
const legacyMetaFor = (sessionKey, id, opts) => path.join(dirFor(sessionKey, opts), `${id}.json`)

function writePrivate(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600 })
  fs.chmodSync(file, 0o600)
}

// Checked whole before anything is written: a refused file leaves nothing behind.
function save(sessionKey, filename, buffer, opts = {}) {
  const name = path.basename(String(filename || 'export.zip')).slice(0, 200) || 'export.zip'
  if (buffer.length > MAX_ATTACHED_EXPORT_BYTES) throw new Error(`${name} is larger than 32 MB — give Claude its path in the terminal instead`)
  let manifest = null
  try { manifest = readExport(buffer, name).manifest } catch { /* not an export: kept as a file */ }
  const root = (opts && opts.root) || CHAT_EXPORTS_DIR
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  fs.chmodSync(root, 0o700)
  const dir = dirFor(sessionKey, opts)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  const id = crypto.randomBytes(8).toString('hex')
  const described = manifest
    ? { id, filename: name, kind: String(manifest.kind || 'export'), title: String(manifest.title || ''), bytes: buffer.length, ext: '.zip' }
    : { id, filename: name, kind: 'file', title: '', bytes: buffer.length, ext: extOf(name) }
  writePrivate(pathFor(sessionKey, id, { ...opts, ext: described.ext }), buffer)
  writePrivate(metaFor(sessionKey, id, opts), JSON.stringify(described))
  return described
}

function get(sessionKey, id, opts = {}) {
  if (typeof id !== 'string' || !ID.test(id)) return null
  let meta = {}
  try {
    meta = JSON.parse(fs.readFileSync(metaFor(sessionKey, id, opts), 'utf8'))
  } catch {
    // A Plan 16a entry: always a zip, with its sidecar at <id>.json. Taken only when it names this id, so a
    // user's own JSON file is never read as metadata.
    try {
      const legacy = JSON.parse(fs.readFileSync(legacyMetaFor(sessionKey, id, opts), 'utf8'))
      if (legacy && legacy.id === id) meta = { ...legacy, ext: '.zip' }
    } catch { /* the zip alone */ }
  }
  // The sidecar's ext only if it's one extOf could have written: it names a file on disk.
  const ext = typeof meta.ext === 'string' && (meta.ext === '' || EXT.test(meta.ext)) ? meta.ext : '.zip'
  const file = pathFor(sessionKey, id, { ...opts, ext })
  if (!fs.existsSync(file)) return null
  const described = { id, filename: `${id}${ext}`, kind: 'export', title: '', bytes: fs.statSync(file).size, ...meta, ext, id }
  return { ...described, path: file }
}

function clear(sessionKey, opts = {}) {
  try {
    fs.rmSync(dirFor(sessionKey, opts), { recursive: true, force: true })
  } catch {
    /* nothing to clear */
  }
}

module.exports = {
  CHAT_EXPORTS_DIR, MAX_ATTACHED_EXPORT_BYTES, MAX_EXPORTS_PER_MESSAGE, MAX_EXPORT_BODY_BYTES,
  save, get, pathFor, extOf, clear
}
