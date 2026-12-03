// plugins/sidekick/bridge/folders.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createFolders, MAX_FOLDER_NAME } = require('./folders')

// A temp file per test, so nothing here can touch a real session's folders.
function tmpFolders({ log } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-folders-')), 'folders.json')
  return { file, store: createFolders({ file, ...(log ? { log } : {}) }) }
}

describe('folder store (Plan 20)', () => {
  test('create returns the folder, trims its name, and writes the file 0600 with no .tmp left', () => {
    const { file, store } = tmpFolders()
    const f = store.create({ name: ' Payments ', projectRoot: '/a' })
    assert.match(f.id, /^f_[0-9a-f]{8}$/)
    assert.deepStrictEqual({ ...f, id: 'x', createdAt: 'x' }, { id: 'x', name: 'Payments', projectRoot: '/a', recordingIds: [], createdAt: 'x', lastRun: null })
    assert.ok(!Number.isNaN(Date.parse(f.createdAt)))
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600)
    assert.ok(!fs.existsSync(`${file}.tmp`))
    assert.deepStrictEqual(store.get(f.id), f)
  })

  test('names are unique per project ignoring case; empty and too-long names are refused', () => {
    const { store } = tmpFolders()
    store.create({ name: 'Payments', projectRoot: '/a' })
    assert.throws(() => store.create({ name: 'payments', projectRoot: '/a' }), { message: 'a folder called "payments" already exists' })
    assert.ok(store.create({ name: 'payments', projectRoot: '/b' }))
    assert.throws(() => store.create({ name: '   ', projectRoot: '/a' }), { message: 'a folder needs a name' })
    assert.strictEqual(MAX_FOLDER_NAME, 80)
    assert.throws(() => store.create({ name: 'x'.repeat(81), projectRoot: '/a' }), { message: 'a folder name is at most 80 characters' })
    assert.ok(store.create({ name: 'y'.repeat(80), projectRoot: '/a' }))
  })

  test('rename refuses a taken name and accepts its own name in another case', () => {
    const { store } = tmpFolders()
    const a = store.create({ name: 'Alpha', projectRoot: '/a' })
    store.create({ name: 'Beta', projectRoot: '/a' })
    assert.throws(() => store.rename(a.id, 'beta'), { message: 'a folder called "beta" already exists' })
    assert.strictEqual(store.rename(a.id, 'ALPHA').name, 'ALPHA')
    assert.strictEqual(store.rename('f_gone', 'x'), null)
  })

  test('list is one project\'s folders sorted by name ignoring case; byName finds one', () => {
    const { store } = tmpFolders()
    for (const name of ['gamma', 'Beta', 'alpha']) store.create({ name, projectRoot: '/a' })
    store.create({ name: 'other', projectRoot: '/b' })
    assert.deepStrictEqual(store.list({ projectRoot: '/a' }).map((f) => f.name), ['alpha', 'Beta', 'gamma'])
    assert.strictEqual(store.byName('BETA', '/a').name, 'Beta')
    assert.strictEqual(store.byName('beta', '/b'), null)
  })

  test('place takes a recording out of every folder first, inserts at index (clamped), and null is the top level', () => {
    const { store } = tmpFolders()
    const A = store.create({ name: 'A', projectRoot: '/a' }).id
    const B = store.create({ name: 'B', projectRoot: '/a' }).id
    store.place('r_1', A)
    store.place('r_2', A)
    store.place('r_3', A, { index: 0 })
    assert.deepStrictEqual(store.get(A).recordingIds, ['r_3', 'r_1', 'r_2'])
    store.place('r_1', B)
    assert.deepStrictEqual(store.get(A).recordingIds, ['r_3', 'r_2'])
    assert.deepStrictEqual(store.get(B).recordingIds, ['r_1'])
    assert.strictEqual(store.place('r_2', null), null)
    assert.deepStrictEqual(store.get(A).recordingIds, ['r_3'])
    assert.strictEqual(store.folderOf('r_2'), null)
    store.place('r_4', A, { index: 99 })
    assert.deepStrictEqual(store.get(A).recordingIds, ['r_3', 'r_4'])
    assert.strictEqual(store.folderOf('r_3').id, A)
  })

  test('forget takes a recording out; remove returns the folder with its ids and get is null after', () => {
    const { store } = tmpFolders()
    const A = store.create({ name: 'A', projectRoot: '/a' }).id
    store.place('r_1', A)
    store.place('r_3', A)
    store.forget('r_3')
    assert.deepStrictEqual(store.get(A).recordingIds, ['r_1'])
    assert.deepStrictEqual(store.remove(A).recordingIds, ['r_1'])
    assert.strictEqual(store.get(A), null)
    assert.strictEqual(store.remove(A), null)
  })

  test('setOrder writes the ids as given; setLastRun reads back; an unknown folder is null', () => {
    const { store } = tmpFolders()
    const B = store.create({ name: 'B', projectRoot: '/a' }).id
    assert.deepStrictEqual(store.setOrder(B, ['r_2', 'r_1']).recordingIds, ['r_2', 'r_1'])
    const lastRun = { batchId: 'batch_x', at: '2026-10-25T10:00:00.000Z', of: 3, passed: 2, failed: 1 }
    store.setLastRun(B, lastRun)
    assert.deepStrictEqual(store.get(B).lastRun, lastRun)
    assert.strictEqual(store.setLastRun('f_gone', lastRun), null)
    assert.strictEqual(store.setOrder('f_gone', []), null)
  })

  test('freeFolderName adds (copy), then (copy 2)', () => {
    const { store } = tmpFolders()
    store.create({ name: 'Payments', projectRoot: '/a' })
    assert.strictEqual(store.freeFolderName('Payments', '/a'), 'Payments (copy)')
    store.create({ name: 'Payments (copy)', projectRoot: '/a' })
    assert.strictEqual(store.freeFolderName('payments', '/a'), 'payments (copy 2)')
    assert.strictEqual(store.freeFolderName('Fresh', '/a'), 'Fresh')
  })

  test('a folders.json that does not parse is set aside and read as empty; the next create writes a good file (Review Focus 5)', () => {
    const logged = []
    const { file, store } = tmpFolders({ log: (line) => logged.push(line) })
    fs.writeFileSync(file, '{"folders": [')
    assert.deepStrictEqual(store.list({}), [])
    const aside = fs.readdirSync(path.dirname(file)).filter((n) => /^folders\.json\.bad-\d+$/.test(n))
    assert.strictEqual(aside.length, 1)
    assert.strictEqual(fs.readFileSync(path.join(path.dirname(file), aside[0]), 'utf8'), '{"folders": [')
    assert.strictEqual(logged.length, 1)
    store.create({ name: 'F', projectRoot: '/a' })
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).folders[0].name, 'F')
    assert.strictEqual(logged.length, 1)
  })

  test('no file yet: list is empty and nothing is logged or written', () => {
    const logged = []
    const { file, store } = tmpFolders({ log: (line) => logged.push(line) })
    assert.deepStrictEqual(store.list({ projectRoot: '/a' }), [])
    assert.strictEqual(store.folderOf('r_1'), null)
    assert.ok(!fs.existsSync(file))
    assert.deepStrictEqual(logged, [])
  })
})

// Final review I1 and I3.
describe('folder store, after the final review (Plan 20)', () => {
  test('I1: a hand-edited folder with no recordingIds list reads as an empty folder, and every call works on it', () => {
    const { file, store } = tmpFolders()
    fs.writeFileSync(file, JSON.stringify({ version: 1, folders: [{ id: 'f_x', name: 'F', projectRoot: '/a' }, { id: 'f_y', name: 7, projectRoot: '/a', recordingIds: ['r_1', 3, null] }] }))
    assert.deepEqual(store.get('f_x').recordingIds, [])
    assert.deepEqual(store.get('f_y').recordingIds, ['r_1'])
    assert.equal(store.get('f_y').name, '7')
    assert.equal(store.folderOf('r_2'), null)
    store.forget('r_2')
    assert.deepEqual(store.place('r_2', 'f_x').recordingIds, ['r_2'])
  })

  test('I3: a name\'s runs of whitespace and control characters become one space', () => {
    const { store } = tmpFolders()
    assert.equal(store.create({ name: ' a\nb\u0007c   d ', projectRoot: '/a' }).name, 'a b c d')
  })

  test('I3: freeFolderName keeps the (copy) name within 80 characters', () => {
    const { store } = tmpFolders()
    const long = 'x'.repeat(78)
    store.create({ name: long, projectRoot: '/a' })
    const copy = store.freeFolderName(long, '/a')
    assert.ok(copy.length <= 80, `${copy.length}`)
    assert.match(copy, / \(copy\)$/)
    store.create({ name: copy, projectRoot: '/a' })
    const second = store.freeFolderName(long, '/a')
    assert.ok(second.length <= 80)
    assert.match(second, / \(copy 2\)$/)
  })
})
