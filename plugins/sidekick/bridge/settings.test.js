// plugins/sidekick/bridge/settings.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const settings = require('./settings')

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-settings-')), 'state', 'settings.json')

test('SETTINGS_FILE is settings.json in the state dir', () => {
  const { STATE_DIR } = require('./state')
  assert.equal(settings.SETTINGS_FILE, path.join(STATE_DIR, 'settings.json'))
})

test('read: no file → screenRecording true', () => {
  assert.deepEqual(settings.read({ file: tempFile() }), { screenRecording: true })
})

test('write then read round-trips, mode 0600, unknown keys kept', () => {
  const file = tempFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ screenRecording: true, domains: ['a.test'] }))
  assert.deepEqual(settings.write({ screenRecording: false }, { file }), { screenRecording: false })
  assert.deepEqual(settings.read({ file }), { screenRecording: false })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { screenRecording: false, domains: ['a.test'] })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json'], 'no temp file left behind')
})

test('write creates the folder 0700', () => {
  const file = tempFile()
  settings.write({ screenRecording: false }, { file })
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
})

test('a malformed file reads as the default, and the next write replaces it', () => {
  const file = tempFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const bad of ['{not json', '[]', 'null', '{"screenRecording":"no"}']) {
    fs.writeFileSync(file, bad)
    assert.deepEqual(settings.read({ file }), { screenRecording: true }, bad)
  }
  fs.writeFileSync(file, '{not json')
  settings.write({ screenRecording: false }, { file })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { screenRecording: false })
})

test('write ignores keys it does not know and non-boolean values', () => {
  const file = tempFile()
  assert.deepEqual(settings.write({ screenRecording: 'off', other: 1 }, { file }), { screenRecording: true })
})
