'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { pack, unpack, MAX_FILE_BYTES, MAX_UNZIPPED_BYTES } = require('./recording-file')
const { buildZip } = require('./zip')
const { readZip } = require('./zip')

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('img')])
const stored = (over = {}) => ({
  id: 'r_abc', name: 'Pay with card', slug: 'pay-with-card', createdAt: '2026-10-13T10:00:00.000Z',
  startUrl: '/en/app/billing', startOrigin: 0, viewport: { w: 1536, h: 864 }, lang: 'en',
  recordedAs: 'demo.user@example.com', projectRoot: '/Users/someone/app', env: 'local',
  steps: [
    { n: 1, verb: 'fill', field: 'cardNumber', value: '4111111111111111', secret: true, target: { candidates: [{ kind: 'testid', css: '[data-testid="card"]' }] } },
    { n: 2, verb: 'checkpoint', label: 'Receipt', referenceImage: true, target: { candidates: [{ kind: 'testid', css: '[data-testid="r"]' }] } }
  ],
  lastRun: { runId: 'run_1', passed: 2, failed: 0, usedCandidates: { 1: { kind: 'testid', css: '[data-testid="card"]' } } },
  ...over
})

test('no reference images: one raw .json — every typed value kept, the local path and id left out', () => {
  const file = pack(stored({ steps: [stored().steps[0]] }))
  assert.equal(file.filename, 'pay-with-card.recording.json')
  assert.equal(file.type, 'application/json')
  const doc = JSON.parse(file.buffer.toString('utf8'))
  assert.equal(doc.format, 'sidekick-recording')
  assert.equal(doc.version, 1)
  assert.equal(doc.steps[0].value, '4111111111111111', 'raw on purpose: the importer must replay what was typed')
  assert.equal(doc.id, undefined)
  assert.equal(doc.projectRoot, undefined)
  assert.equal(doc.env, 'local')
})

test('with reference images: a .zip of recording.json and images/<n>.png, which unpack reads back', () => {
  const file = pack(stored(), { readReferenceImage: (id, n) => (id === 'r_abc' && n === 2 ? PNG : null) })
  assert.equal(file.filename, 'pay-with-card.recording.zip')
  assert.deepEqual([...readZip(file.buffer).keys()], ['recording.json', 'images/2.png'])
  const { recording, images } = unpack(file.buffer, { filename: file.filename })
  assert.equal(recording.name, 'Pay with card')
  assert.ok(images.get(2).equals(PNG))
})

test('a bare store file (a dev-chat or Sidekick recordings/r_*.json) imports too', () => {
  const { recording } = unpack(Buffer.from(JSON.stringify(stored())), { filename: 'r_abc.json' })
  assert.equal(recording.steps.length, 2)
})

test('anything else is refused with a reason the user can act on', () => {
  assert.throws(() => unpack(Buffer.alloc(0)), /empty/)
  assert.throws(() => unpack(Buffer.from('not json'), { filename: 'x.json' }), /x\.json is not a Sidekick recording/)
  assert.throws(() => unpack(Buffer.from(JSON.stringify({ format: 'sidekick-recording', version: 3, name: 'a', steps: [] }))), /version 3; this Sidekick reads versions 1 and 2 — update the plugin/)
  assert.throws(() => unpack(Buffer.from(JSON.stringify({ format: 'sidekick-recording', version: 1, name: '', steps: [] }))), /no name/)
  assert.throws(() => unpack(Buffer.from(JSON.stringify({ format: 'sidekick-recording', version: 1, name: 'a', steps: Array(201).fill({ verb: 'click' }) }))), /200 steps/)
  assert.throws(() => unpack(Buffer.alloc(MAX_FILE_BYTES + 1, 0x20)), /larger than 32 MB/)
})

// Carried from Plan 3b's final review (cosmetic): a JPEG reference image was stored as images/<n>.png.
test('a JPEG reference image keeps its type in the zip, and unpacks', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  const packed = pack({ name: 'j', steps: [{ n: 1, verb: 'checkpoint', referenceImage: true }] }, { readReferenceImage: () => jpeg })
  const files = readZip(packed.buffer, { maxBytes: 1e6, maxEntries: 5 })
  assert.ok(files.has('images/1.jpg'))
  assert.deepEqual(unpack(packed.buffer).images.get(1), jpeg)
})

// Plan 20 (F26, ruling 9): a recording's download is the recording and its reference images, nothing else.
test('pack writes the origin id: its own id, or the originId it was imported with (F29)', () => {
  const own = JSON.parse(pack(stored({ id: 'r_0000abcd', steps: [stored().steps[0]] })).buffer.toString('utf8'))
  assert.equal(own.originId, 'r_0000abcd')
  assert.equal(own.id, undefined)
  const imported = JSON.parse(pack(stored({ originId: 'r_1111aaaa', steps: [stored().steps[0]] })).buffer.toString('utf8'))
  assert.equal(imported.originId, 'r_1111aaaa')
})

test('pack is lean: a .recording.json without images; a zip of exactly recording.json and its images with them', () => {
  assert.equal(pack(stored({ steps: [stored().steps[0]] })).filename, 'pay-with-card.recording.json')
  const steps = [stored().steps[0], { ...stored().steps[1], n: 3 }]
  const file = pack(stored({ steps }), { readReferenceImage: (id, n) => (n === 3 ? PNG : null) })
  assert.deepEqual([...readZip(file.buffer).keys()], ['recording.json', 'images/3.png'])
})

test('unpack of a Plan 14 full export takes recording/ and its images only — no har, no kept', () => {
  const doc = { format: 'sidekick-recording', version: 1, name: 'travels', steps: [{ n: 3, verb: 'checkpoint', label: 'x', referenceImage: true }] }
  const zip = buildZip([
    { name: 'manifest.json', data: '{"format":1,"kind":"recording"}' },
    { name: 'recording/recording.json', data: JSON.stringify(doc) },
    { name: 'recording/images/3.png', data: PNG },
    { name: 'replay/events.json', data: '[]' },
    { name: 'network.har', data: '{"log":{}}' }
  ])
  const got = unpack(zip, { filename: 'travels.recording.zip' })
  assert.equal(got.recording.name, 'travels')
  assert.deepEqual(got.images.get(3), PNG)
  assert.deepEqual(Object.keys(got).sort(), ['images', 'recording'])
})

test('unpack still reads the old JSON file and the old zip with a network.har', () => {
  const json = pack(stored({ steps: [stored().steps[0]] }))
  assert.equal(unpack(json.buffer).recording.name, 'Pay with card')
  const old = buildZip([
    { name: 'recording.json', data: json.buffer },
    { name: 'network.har', data: '{"log":{}}' },
    { name: 'images/2.png', data: PNG }
  ])
  const got = unpack(old, { filename: 'pay-with-card.recording.zip' })
  assert.ok(got.images.get(2).equals(PNG))
  assert.deepEqual(Object.keys(got).sort(), ['images', 'recording'])
})

test('256 MB unzipped is accepted, more is refused', () => {
  assert.equal(MAX_UNZIPPED_BYTES, 256 * 1024 * 1024)
  const doc = JSON.stringify({ format: 'sidekick-recording', version: 1, name: 'big', steps: [] })
  const zip = buildZip([{ name: 'manifest.json', data: '{}' }, { name: 'recording/recording.json', data: doc }, { name: 'replay/events.json', data: Buffer.alloc(4000, 0x20) }])
  const total = 2 + doc.length + 4000
  assert.equal(unpack(zip, { maxUnzippedBytes: total }).recording.name, 'big')
  assert.throws(() => unpack(zip, { maxUnzippedBytes: total - 1 }), /larger than/)
})

test('a recording with inputs is version 2; one without stays version 1 (Plan 18)', () => {
  const plain = JSON.parse(pack(stored({ steps: [stored().steps[0]] })).buffer.toString('utf8'))
  assert.equal(plain.version, 1)
  const withInputs = JSON.parse(pack(stored({ inputs: [{ name: 'todo', default: 'A' }], steps: [stored().steps[0]] })).buffer.toString('utf8'))
  assert.equal(withInputs.version, 2)
  assert.deepEqual(withInputs.inputs, [{ name: 'todo', default: 'A' }])
  assert.equal(JSON.parse(pack(stored({ inputs: [] })).buffer.toString('utf8')).version, 1)
  const back = unpack(pack(stored({ inputs: [{ name: 'todo', default: 'A' }] })).buffer)
  assert.deepEqual(back.recording.inputs, [{ name: 'todo', default: 'A' }])
})

test('versionFor: 2 only with inputs', () => {
  const { versionFor } = require('./recording-file')
  assert.equal(versionFor({ inputs: [{ name: 'a', default: '' }] }), 2)
  assert.equal(versionFor({ inputs: [] }), 1)
  assert.equal(versionFor({}), 1)
})

test('rows travel in the file (Plan 19)', () => {
  const rows = [{ todo: 'B' }, {}]
  const doc = JSON.parse(pack(stored({ inputs: [{ name: 'todo', default: 'A' }], rows, steps: [stored().steps[0]] })).buffer.toString('utf8'))
  assert.deepEqual(doc.rows, rows)
  assert.deepEqual(unpack(Buffer.from(JSON.stringify(doc))).recording.rows, rows)
})
