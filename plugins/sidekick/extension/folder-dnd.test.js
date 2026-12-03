// plugins/sidekick/extension/folder-dnd.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const { dropIntent } = require('./folder-dnd')

// F holds a, b, c; G is empty; x is at the top level.
const folders = [{ id: 'F', recordingIds: ['a', 'b', 'c'] }, { id: 'G', recordingIds: [] }]
const folderOf = (id) => (folders.find((f) => f.recordingIds.includes(id)) || { id: null }).id
const intent = (dragged, over, half) => dropIntent({ dragged, over, half, folders, folderOf })

describe('dropIntent (Plan 20, ruling 13)', () => {
  test('over a folder head: into it, at its end', () => {
    assert.deepEqual(intent('a', { type: 'folder', id: 'G' }), { folderId: 'G', index: 0 })
    assert.deepEqual(intent('x', { type: 'folder', id: 'F' }), { folderId: 'F', index: 3 })
  })

  test('over a row in a folder: at that row, counted without the dragged one; after is one further', () => {
    assert.deepEqual(intent('a', { type: 'row', id: 'c' }, 'after'), { folderId: 'F', index: 2 })
    assert.deepEqual(intent('x', { type: 'row', id: 'b' }, 'before'), { folderId: 'F', index: 1 })
    assert.deepEqual(intent('c', { type: 'row', id: 'a' }, 'before'), { folderId: 'F', index: 0 })
  })

  test('a drop that leaves it where it is is null (Review Focus 4)', () => {
    assert.equal(intent('b', { type: 'row', id: 'b' }, 'before'), null)
    assert.equal(intent('b', { type: 'row', id: 'b' }, 'after'), null)
    assert.equal(intent('b', { type: 'row', id: 'a' }, 'after'), null)
    assert.equal(intent('b', { type: 'row', id: 'c' }, 'before'), null)
    assert.equal(intent('c', { type: 'folder', id: 'F' }), null, 'already last in F')
  })

  test('the top level: out of a folder, or nothing for one already there', () => {
    assert.deepEqual(intent('a', { type: 'top' }), { folderId: null })
    assert.deepEqual(intent('a', { type: 'row', id: 'x' }, 'after'), { folderId: null })
    assert.equal(intent('x', { type: 'top' }), null)
    assert.equal(intent('x', { type: 'row', id: 'y' }, 'before'), null)
  })

  test('nothing dragged, or over nothing: null', () => {
    assert.equal(intent('', { type: 'folder', id: 'F' }), null)
    assert.equal(intent('a', null), null)
    assert.equal(intent('a', { type: 'folder', id: 'nope' }), null)
  })
})
