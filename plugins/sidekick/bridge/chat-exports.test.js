// plugins/sidekick/bridge/chat-exports.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const har = require('./har')
const { buildBundle } = require('./bundle')
const { buildZip } = require('./zip')
const chatExports = require('./chat-exports')

const opts = () => ({ root: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-chat-exports-')), 'chat-exports') })
const T = Date.UTC(2026, 9, 21, 9, 0, 0)
const runZip = () => buildBundle({ kind: 'run', name: 'run_x', title: 'Add todo', startedAt: T, endedAt: T + 1000, har: har.toHar([]) }).buffer

test('save: a Sidekick export is kept and described', () => {
  const o = opts()
  const zip = runZip()
  const saved = chatExports.save('s1', 'run_x.zip', zip, o)
  assert.match(saved.id, /^[0-9a-f]{16}$/)
  assert.deepEqual({ ...saved, id: 'x' }, { id: 'x', filename: 'run_x.zip', kind: 'run', title: 'Add todo', bytes: zip.length, ext: '.zip' })
  const file = chatExports.pathFor('s1', saved.id, o)
  assert.deepEqual(fs.readFileSync(file), zip)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
  assert.equal(fs.statSync(o.root).mode & 0o777, 0o700)
  const got = chatExports.get('s1', saved.id, o)
  assert.equal(got.path, file)
  assert.equal(got.filename, 'run_x.zip')
  assert.equal(got.kind, 'run')
})

test('save: over 32 MB still throws the terminal hint, and keeps nothing', () => {
  const o = opts()
  const big = Buffer.alloc(chatExports.MAX_ATTACHED_EXPORT_BYTES + 1)
  big.writeUInt32LE(0x04034b50, 0)
  assert.throws(() => chatExports.save('s1', 'big.zip', big, o), /larger than 32 MB — give Claude its path in the terminal instead/)
  assert.equal(fs.existsSync(path.join(o.root, 's1')) && fs.readdirSync(path.join(o.root, 's1')).length, false, 'nothing kept')
})

// Plan 17 ruling 2: what readExport refuses is kept as a plain file, never refused for its type.
test('save: a PDF is kept as a file with its extension', () => {
  const o = opts()
  const bytes = Buffer.from('%PDF-1.4 x')
  const saved = chatExports.save('k', 'Report.PDF', bytes, o)
  assert.equal(saved.kind, 'file')
  assert.equal(saved.ext, '.pdf')
  assert.equal(saved.filename, 'Report.PDF')
  const got = chatExports.get('k', saved.id, o)
  assert.ok(got.path.endsWith(`${saved.id}.pdf`), got.path)
  assert.equal(fs.statSync(got.path).mode & 0o777, 0o600)
  assert.deepEqual(fs.readFileSync(got.path), bytes)
  assert.equal(got.kind, 'file')
  assert.equal(got.ext, '.pdf')
})

test('save: a zip that is not an export is a file, not an error', () => {
  const o = opts()
  for (const [name, buffer] of [
    ['a.zip', buildZip([{ name: 'a.txt', data: 'hello' }])],
    ['old.zip', buildZip([{ name: 'recording.json', data: '{}' }])],
    ['ext.zip', buildZip([{ name: 'manifest.json', data: '{"manifest_version":3}' }])],
    ['x.zip', Buffer.from('random bytes, not a zip at all')],
    ['empty.zip', Buffer.alloc(0)]
  ]) {
    const saved = chatExports.save('s1', name, buffer, o)
    assert.equal(saved.kind, 'file', name)
    assert.equal(saved.ext, '.zip', name)
    assert.equal(saved.title, '', name)
    assert.deepEqual(fs.readFileSync(chatExports.get('s1', saved.id, o).path), buffer, name)
  }
})

test('save: an export is still an export', () => {
  const o = opts()
  const zip = require('./fixtures/session').sessionZip()
  const saved = chatExports.save('s1', 'session.zip', zip, o)
  assert.equal(saved.kind, 'session')
  assert.equal(saved.ext, '.zip')
  assert.ok(chatExports.get('s1', saved.id, o).path.endsWith(`${saved.id}.zip`))
})

test('Review Focus 1: odd names stay out of the path', () => {
  const o = opts()
  for (const name of ['../../etc/passwd', 'report', 'x'.repeat(300) + '.txt', '.env', '<img onerror=1>.pdf']) {
    const saved = chatExports.save('s1', name, Buffer.from('data'), o)
    const file = chatExports.get('s1', saved.id, o).path
    assert.equal(path.dirname(file), path.join(o.root, 's1'), name)
    assert.match(path.basename(file), /^[0-9a-f]{16}(\.[a-z0-9]{1,10})?$/, name)
  }
  assert.equal(chatExports.extOf('report'), '')
  assert.equal(chatExports.extOf('.env'), '')
  assert.equal(chatExports.extOf('a.tar.GZ'), '.gz')
  assert.equal(chatExports.extOf('x.' + 'a'.repeat(11)), '', 'too long')
  assert.equal(chatExports.extOf('x.p df'), '', 'not [a-z0-9]')
  assert.equal(chatExports.pathFor('s1', '0123456789abcdef', { ...o, ext: '.pdf' }), path.join(o.root, 's1', '0123456789abcdef.pdf'))
  assert.equal(chatExports.pathFor('s1', '0123456789abcdef', o), path.join(o.root, 's1', '0123456789abcdef.zip'), 'defaults to .zip')
})

test('get: only well-formed ids inside the store', () => {
  const o = opts()
  const saved = chatExports.save('s1', 'run_x.zip', runZip(), o)
  assert.equal(chatExports.get('s1', '../x', o), null)
  assert.equal(chatExports.get('s1', 'ABC', o), null)
  assert.equal(chatExports.get('s1', saved.id.toUpperCase(), o), null)
  assert.equal(chatExports.get('s1', '0123456789abcdef', o), null, 'well-formed but never saved')
  assert.equal(chatExports.get('s2', saved.id, o), null, 'another session\'s')
})

test('clear removes the session\'s exports', () => {
  const o = opts()
  const saved = chatExports.save('s1', 'run_x.zip', runZip(), o)
  chatExports.clear('s1', o)
  assert.equal(chatExports.get('s1', saved.id, o), null)
  assert.equal(fs.existsSync(path.join(o.root, 's1')), false)
})

test('the limits', () => {
  assert.equal(chatExports.MAX_ATTACHED_EXPORT_BYTES, 32 * 1024 * 1024)
  assert.equal(chatExports.MAX_EXPORTS_PER_MESSAGE, 4)
  assert.equal(chatExports.MAX_EXPORT_BODY_BYTES, Math.ceil(32 * 1024 * 1024 * 4 / 3) + 65536)
})

// Final review C1: the sidecar was `<id>.json`, so an attached .json file was overwritten by its own metadata.
test('final C1: an attached .json file keeps its bytes; the sidecar never shares its name', () => {
  const o = opts()
  const bytes = Buffer.from('{"user":"real content"}')
  const saved = chatExports.save('s1', 'config.json', bytes, o)
  assert.equal(saved.ext, '.json')
  const got = chatExports.get('s1', saved.id, o)
  assert.deepEqual(fs.readFileSync(got.path), bytes)
  assert.equal(got.filename, 'config.json')
  assert.equal(got.kind, 'file')
  assert.equal(fs.readdirSync(path.join(o.root, 's1')).length, 2, 'the file and its sidecar')
})

test('final C1: a Plan 16a entry (zip + <id>.json sidecar) still resolves', () => {
  const o = opts()
  const id = '0123456789abcdef'
  const dir = path.join(o.root, 's1')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${id}.zip`), 'zipbytes')
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, filename: 'run_x.zip', kind: 'run', title: 'T', bytes: 8 }))
  const got = chatExports.get('s1', id, o)
  assert.equal(got.path, path.join(dir, `${id}.zip`))
  assert.equal(got.kind, 'run')
  assert.equal(got.filename, 'run_x.zip')
})


test('save: a folder-run zip is described as kind folder-run, titled by its folder (Plan 21)', async () => {
  const { folderRunZip } = require('./fixtures/folder-run')
  const { buffer } = await folderRunZip()
  const saved = chatExports.save('s1', 'f.zip', buffer, opts())
  assert.equal(saved.kind, 'folder-run')
  assert.equal(saved.title, 'Add todo regression')
  assert.equal(saved.ext, '.zip')
})
