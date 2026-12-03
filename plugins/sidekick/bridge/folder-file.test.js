// plugins/sidekick/bridge/folder-file.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { packFolder, readShared, FOLDER_FORMAT, FOLDER_VERSION } = require('./folder-file')
const { pack, MAX_FILE_BYTES } = require('./recording-file')
const { buildZip, readZip } = require('./zip')

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('ref-3')])
const overview = { id: 'r_0000aaaa', name: 'Overview loads', slug: 'overview-loads', startUrl: '/en', projectRoot: '/a', steps: [{ n: 1, verb: 'navigate', url: '/en' }] }
const todos = {
  id: 'r_0000bbbb', name: 'Todos (inputs)', slug: 'todos-inputs', startUrl: '/en', projectRoot: '/a',
  steps: [{ n: 1, verb: 'navigate', url: '/en' }, { n: 2, verb: 'click', target: { text: 'Add' } }, { n: 3, verb: 'checkpoint', label: 'Cart', referenceImage: true }]
}
const readReferenceImage = (id, n) => (id === todos.id && n === 3 ? PNG : null)
const FOLDER = { id: 'f_00000001', name: 'Add todo regression', recordingIds: [overview.id, todos.id] }
const folderDoc = (recordings) => JSON.stringify({ format: FOLDER_FORMAT, version: FOLDER_VERSION, name: 'F', recordings })
const recJson = (name) => JSON.stringify({ format: 'sidekick-recording', version: 1, name, steps: [] })

test('packFolder: <slug>.folder.zip with folder.json listing each recording in order, each as pack() writes it', () => {
  const file = packFolder(FOLDER, [overview, todos], { readReferenceImage })
  assert.equal(file.filename, 'add-todo-regression.folder.zip')
  assert.equal(file.type, 'application/zip')
  const files = readZip(file.buffer)
  assert.deepEqual(JSON.parse(files.get('folder.json').toString('utf8')), {
    format: 'sidekick-folder', version: 1, name: 'Add todo regression',
    recordings: [
      { path: 'recordings/01-overview-loads/', name: 'Overview loads', originId: overview.id },
      { path: 'recordings/02-todos-inputs/', name: 'Todos (inputs)', originId: todos.id }
    ]
  })
  assert.ok(files.get('recordings/02-todos-inputs/images/3.png').equals(PNG))
  assert.ok(files.get('recordings/01-overview-loads/recording.json').equals(pack(overview).buffer), 'exactly what pack() writes')
  assert.deepEqual([...files.keys()], ['folder.json', 'recordings/01-overview-loads/recording.json', 'recordings/02-todos-inputs/recording.json', 'recordings/02-todos-inputs/images/3.png'])
})

test('packFolder: positions are two digits, three past 99', () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ ...overview, id: `r_${String(i).padStart(8, '0')}`, slug: 'x' }))
  const doc = JSON.parse(readZip(packFolder({ name: 'Big' }, many).buffer, { maxEntries: 1024 }).get('folder.json').toString('utf8'))
  assert.equal(doc.recordings[8].path, 'recordings/09-x/')
  assert.equal(doc.recordings[99].path, 'recordings/100-x/')
})

test('readShared of a folder zip: kind folder, the name, the entries in order with their origin ids and images', () => {
  const file = packFolder(FOLDER, [overview, todos], { readReferenceImage })
  const shared = readShared(file.buffer, { filename: file.filename })
  assert.equal(shared.kind, 'folder')
  assert.equal(shared.name, 'Add todo regression')
  assert.deepEqual(shared.entries.map((e) => [e.recording.name, e.recording.originId]), [['Overview loads', overview.id], ['Todos (inputs)', todos.id]])
  assert.ok(shared.entries[1].images.get(3).equals(PNG))
  assert.equal(shared.entries[0].images.size, 0)
})

test('readShared of a .recording.json and a lean .recording.zip: kind recording, one entry', () => {
  const json = pack(overview)
  assert.deepEqual(readShared(json.buffer, { filename: json.filename }).entries.map((e) => e.recording.name), ['Overview loads'])
  assert.equal(readShared(json.buffer, { filename: json.filename }).kind, 'recording')
  const zip = pack(todos, { readReferenceImage })
  const shared = readShared(zip.buffer, { filename: zip.filename })
  assert.equal(shared.kind, 'recording')
  assert.ok(shared.entries[0].images.get(3).equals(PNG))
})

test('readShared refuses a whole folder zip in one line', () => {
  const zip = (files) => buildZip(Object.entries(files).map(([name, data]) => ({ name, data })))
  const refuse = (buffer, message) => assert.throws(() => readShared(buffer, { filename: 'f.folder.zip' }), { message })
  refuse(zip({ 'folder.json': JSON.stringify({ format: 'sidekick-folder', version: 2, name: 'F', recordings: [] }) }),
    'f.folder.zip is folder format version 2; this Sidekick reads version 1 — update the plugin')
  refuse(zip({
    'folder.json': folderDoc([{ path: 'recordings/01-a/', name: 'A' }, { path: 'recordings/02-b/', name: 'Todos (inputs)' }]),
    'recordings/01-a/recording.json': recJson('A')
  }), 'f.folder.zip: recording 2 ("Todos (inputs)") has no recording.json')
  refuse(zip({ 'folder.json': folderDoc([{ path: 'recordings/../x/', name: 'A' }]), 'x/recording.json': recJson('A') }), 'f.folder.zip: recording 1 has a bad path')
  refuse(zip({ 'folder.json': folderDoc([{ path: '/etc/', name: 'A' }]) }), 'f.folder.zip: recording 1 has a bad path')
  refuse(zip({ 'folder.json': folderDoc([{ path: 'recordings/01-a/', name: 'A' }]), 'recordings/01-a/recording.json': '{"format":"other"}' }),
    'f.folder.zip: recording 1 ("A"): its recording.json is not a Sidekick recording ("format": "other")')
  refuse(zip({ 'folder.json': '{not json' }), 'f.folder.zip: folder.json can\'t be read')
  refuse(zip({ 'folder.json': JSON.stringify({ format: 'sidekick-folder', version: 1, name: 'F' }) }), 'f.folder.zip: folder.json lists no recordings')
})

test('size: 20 recordings with two 1 MB reference images each pack to more than the 32 MB an import takes', (t) => {
  const random = (n) => Buffer.concat([PNG, require('crypto').randomBytes(1024 * 1024)])
  const images = new Map()
  const many = Array.from({ length: 20 }, (_, i) => {
    const id = `r_${String(i).padStart(8, '0')}`
    images.set(`${id}:1`, random())
    images.set(`${id}:2`, random())
    return { ...overview, id, slug: `rec-${i}`, steps: [{ n: 1, verb: 'checkpoint', label: 'a', referenceImage: true }, { n: 2, verb: 'checkpoint', label: 'b', referenceImage: true }] }
  })
  const file = packFolder({ name: 'Big' }, many, { readReferenceImage: (id, n) => images.get(`${id}:${n}`) })
  assert.ok(file.buffer.length > MAX_FILE_BYTES)
  t.diagnostic(`20 recordings × 2 × 1 MB images: ${(file.buffer.length / 1024 / 1024).toFixed(1)} MB`)
})
