'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const sf = require('./session-files')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sk-files-'))

test('writeLauncher then readLauncher round-trips pid, projectRoot and startedAt', () => {
  const file = path.join(tmp(), 'launcher.json')
  sf.writeLauncher({ file, pid: 4321, projectRoot: '/work/app', now: () => new Date('2026-10-17T10:00:00.000Z') })
  assert.deepEqual(sf.readLauncher({ file }), { pid: 4321, projectRoot: '/work/app', startedAt: '2026-10-17T10:00:00.000Z' })
})

test('readLauncher: missing, garbage, or a non-integer pid → null', () => {
  const dir = tmp()
  assert.equal(sf.readLauncher({ file: path.join(dir, 'none.json') }), null)
  fs.writeFileSync(path.join(dir, 'bad.json'), '{not json')
  assert.equal(sf.readLauncher({ file: path.join(dir, 'bad.json') }), null)
  for (const pid of [0, -3, 1.5, '12', null]) {
    fs.writeFileSync(path.join(dir, 'pid.json'), JSON.stringify({ pid, projectRoot: '/x', startedAt: 'y' }))
    assert.equal(sf.readLauncher({ file: path.join(dir, 'pid.json') }), null, String(pid))
  }
})

// A second launch closes the first one's browser; the first launcher's exit must not delete the
// second one's file, or kill would lose track of the launcher that is actually running.
test('removeLauncher removes its own file and leaves another pid\'s alone', () => {
  const file = path.join(tmp(), 'launcher.json')
  sf.writeLauncher({ file, pid: 100, projectRoot: '/a' })
  assert.equal(sf.removeLauncher({ file, pid: 200 }), false)
  assert.ok(fs.existsSync(file))
  assert.equal(sf.removeLauncher({ file, pid: 100 }), true)
  assert.equal(fs.existsSync(file), false)
  assert.equal(sf.removeLauncher({ file, pid: 100 }), false)
})

test('the tombstone: writeKilled → isKilled true; clearKilled → false; clearKilled twice is fine', () => {
  const file = path.join(tmp(), 'nested', 'killed.json')
  assert.equal(sf.isKilled({ file }), false)
  sf.writeKilled({ file })
  assert.equal(sf.isKilled({ file }), true)
  sf.clearKilled({ file })
  assert.equal(sf.isKilled({ file }), false)
  sf.clearKilled({ file })
})

test('both files live in the state dir', () => {
  const { STATE_DIR } = require('../../bridge/state')
  assert.equal(sf.LAUNCHER_FILE, path.join(STATE_DIR, 'launcher.json'))
  assert.equal(sf.KILLED_FILE, path.join(STATE_DIR, 'killed.json'))
})
