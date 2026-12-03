'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const chatImages = require('./chat-images')

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('not a real png body, but the magic bytes are all decodeChatImage checks')
])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('rest of the jpeg')])
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP', 'ascii'), Buffer.from('...')
])

function tempOpts() {
  return { root: fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-chat-images-')) }
}

test('decodeChatImage accepts a PNG and reports its ext/mime', () => {
  const { buffer, ext, mime } = chatImages.decodeChatImage(PNG.toString('base64'))
  assert.ok(buffer.equals(PNG))
  assert.equal(ext, 'png')
  assert.equal(mime, 'image/png')
})

test('decodeChatImage accepts a data: URL prefix', () => {
  const { ext } = chatImages.decodeChatImage(`data:image/png;base64,${PNG.toString('base64')}`)
  assert.equal(ext, 'png')
})

test('decodeChatImage recognises JPEG', () => {
  const { ext, mime } = chatImages.decodeChatImage(JPEG.toString('base64'))
  assert.equal(ext, 'jpg')
  assert.equal(mime, 'image/jpeg')
})

test('decodeChatImage recognises WebP only when the WEBP marker follows RIFF', () => {
  const { ext } = chatImages.decodeChatImage(WEBP.toString('base64'))
  assert.equal(ext, 'webp')
})

test('decodeChatImage rejects a RIFF file that is not actually WebP', () => {
  const wav = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0, 0, 0, 0]), Buffer.from('WAVE', 'ascii')])
  assert.throws(() => chatImages.decodeChatImage(wav.toString('base64')), /not a recognised/)
})

test('decodeChatImage rejects garbage that is not base64-decodable image bytes', () => {
  // Node's base64 decoder is lenient — it never throws on invalid characters, it just decodes what
  // it can — so garbage input falls through to the magic-byte check rather than the base64 branch.
  // decodeChatImage still has to reject it; which message it rejects with is an implementation detail.
  assert.throws(() => chatImages.decodeChatImage('%%%not-base64%%%'), /image is not/)
})

test('decodeChatImage rejects an empty payload', () => {
  assert.throws(() => chatImages.decodeChatImage(''), /empty/)
})

test('decodeChatImage rejects bytes over the size cap', () => {
  const big = Buffer.concat([PNG, Buffer.alloc(chatImages.MAX_CHAT_IMAGE_BYTES)])
  assert.throws(() => chatImages.decodeChatImage(big.toString('base64')), /too large/)
})

test('decodeChatImage rejects unrecognised magic bytes', () => {
  assert.throws(() => chatImages.decodeChatImage(Buffer.from('not an image').toString('base64')), /not a recognised/)
})

test('write/pathFor/readDataUrl round-trip the bytes', () => {
  const opts = tempOpts()
  const file = chatImages.write('sess1', 'msg1', 1, PNG, 'png', opts)
  assert.equal(file, chatImages.pathFor('sess1', 'msg1', 1, 'png', opts))
  assert.ok(fs.existsSync(file))
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const dataUrl = chatImages.readDataUrl('sess1', 'msg1', 1, 'png', 'image/png', opts)
  assert.equal(dataUrl, `data:image/png;base64,${PNG.toString('base64')}`)
})

test('write keeps images from different messages in the same session apart', () => {
  const opts = tempOpts()
  chatImages.write('sess1', 'msg1', 1, PNG, 'png', opts)
  chatImages.write('sess1', 'msg2', 1, JPEG, 'jpg', opts)
  assert.ok(fs.readFileSync(chatImages.pathFor('sess1', 'msg1', 1, 'png', opts)).equals(PNG))
  assert.ok(fs.readFileSync(chatImages.pathFor('sess1', 'msg2', 1, 'jpg', opts)).equals(JPEG))
})

test('clear wipes only the named session', () => {
  const opts = tempOpts()
  chatImages.write('sess1', 'msg1', 1, PNG, 'png', opts)
  chatImages.write('sess2', 'msg1', 1, PNG, 'png', opts)
  chatImages.clear('sess1', opts)
  assert.equal(fs.existsSync(chatImages.dirFor('sess1', opts)), false)
  assert.ok(fs.existsSync(chatImages.dirFor('sess2', opts)))
})

test('clear on a session with nothing written does not throw', () => {
  const opts = tempOpts()
  assert.doesNotThrow(() => chatImages.clear('never-written', opts))
})
