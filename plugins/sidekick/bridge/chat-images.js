// plugins/sidekick/bridge/chat-images.js
// User-attached chat images: pasted or dropped into the composer. Distinct from evidence.js's
// element screenshots — those are the app rendering itself, these are content the human put into
// the conversation on purpose (a design comp, a screenshot from elsewhere, a photo of a receipt).
//
// That difference is why this is its own store rather than a corner of evidence.js: an evidence
// bundle is prunable and disposable (the last 20 messages' worth of page state), but an attached
// image has to survive exactly as long as the message referencing it does — for this transcript,
// that is "until the human clears the chat", not "until 20 more messages arrive". So there is no
// count-based prune here at all; `clear()` is the only way anything leaves, and it takes the whole
// session's worth at once, the same moment `reset` empties the transcript.
'use strict'
const fs = require('fs')
const path = require('path')
const { STATE_DIR } = require('./state')

const CHAT_IMAGES_DIR = path.join(STATE_DIR, 'chat-images')

// Base64 costs ~33% over raw bytes. Generous enough for a full-page screenshot pasted in for
// comparison, well short of turning the composer into a file-upload widget.
const MAX_CHAT_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_IMAGES_PER_MESSAGE = 4
// Same reasoning as MAX_RECORD_CHECKPOINT_BODY_BYTES in server.js: comfortably above the worst-case
// base64 payload for every image one message can carry, so an oversized upload reaches
// decodeChatImage() and gets a friendly reason instead of readBody's own cap severing the connection
// outright (a bare `fetch failed`, not a 400).
const MAX_MSG_BODY_BYTES = Math.ceil(MAX_CHAT_IMAGE_BYTES * MAX_IMAGES_PER_MESSAGE * 1.4) + 65536

// Sniffed rather than trusted from the client's declared mime type — a browser can be asked to lie,
// the bytes cannot. Only magic bytes are checked, not a full decode: this process has no image
// library, the same reason replay-exec.js's diffImages leans on the browser's own decoder instead.
const MAGIC = [
  { ext: 'png', mime: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { ext: 'jpg', mime: 'image/jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff]) },
  { ext: 'gif', mime: 'image/gif', bytes: Buffer.from('GIF8', 'ascii') },
  // RIFF is a shared container header (WAV uses it too), so a match only counts once bytes 8-11
  // spell WEBP — checked below rather than folded into this table's simple prefix compare.
  { ext: 'webp', mime: 'image/webp', bytes: Buffer.from('RIFF', 'ascii') }
]

function sniff(buffer) {
  for (const candidate of MAGIC) {
    if (buffer.length < candidate.bytes.length) continue
    if (!buffer.subarray(0, candidate.bytes.length).equals(candidate.bytes)) continue
    if (candidate.ext === 'webp' && (buffer.length < 12 || buffer.toString('ascii', 8, 12) !== 'WEBP')) continue
    return candidate
  }
  return null
}

function decodeChatImage(raw) {
  const base64 = String(raw || '').replace(/^data:image\/[\w+.-]+;base64,/, '')
  let buffer
  try {
    buffer = Buffer.from(base64, 'base64')
  } catch {
    throw new Error('image is not valid base64')
  }
  if (!buffer.length) throw new Error('image is empty')
  if (buffer.length > MAX_CHAT_IMAGE_BYTES) {
    throw new Error(`image is too large (${Math.round(buffer.length / 1024 / 1024)}MB, max ${MAX_CHAT_IMAGE_BYTES / 1024 / 1024}MB)`)
  }
  const kind = sniff(buffer)
  if (!kind) throw new Error('image is not a recognised PNG, JPEG, GIF or WebP')
  return { buffer, ext: kind.ext, mime: kind.mime }
}

const dirFor = (sessionKey, { root = CHAT_IMAGES_DIR } = {}) => path.join(root, sessionKey)
const pathFor = (sessionKey, messageId, n, ext, opts) => path.join(dirFor(sessionKey, opts), `${messageId}.img${n}.${ext}`)

// 0600, and 0700 on the directory — the same discipline evidence.js uses, for the same reason: this
// can hold whatever the user had on screen when they pasted it in.
function write(sessionKey, messageId, n, buffer, ext, opts = {}) {
  const dir = dirFor(sessionKey, opts)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = pathFor(sessionKey, messageId, n, ext, opts)
  fs.writeFileSync(file, buffer, { mode: 0o600 })
  return file
}

function readDataUrl(sessionKey, messageId, n, ext, mime, opts = {}) {
  const buffer = fs.readFileSync(pathFor(sessionKey, messageId, n, ext, opts))
  return `data:${mime};base64,${buffer.toString('base64')}`
}

// The whole session's worth, in one go. This is the entirety of the retention policy: no count cap,
// no age-out — only `reset` calls this, and it is meant to feel like clearing a chat app's history.
function clear(sessionKey, opts = {}) {
  try {
    fs.rmSync(dirFor(sessionKey, opts), { recursive: true, force: true })
  } catch {
    /* nothing to clear */
  }
}

module.exports = {
  CHAT_IMAGES_DIR, MAX_CHAT_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE, MAX_MSG_BODY_BYTES,
  decodeChatImage, dirFor, pathFor, write, readDataUrl, clear
}
