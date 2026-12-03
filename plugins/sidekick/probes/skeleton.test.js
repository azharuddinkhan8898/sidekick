'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { renderSkeleton } = require('./skeleton')

test('the skeleton probe registers itself on the page and matches a value by its keys', () => {
  const { probe } = renderSkeleton({ name: 'chat-session', matchKeys: ['sessionId', 'messages'] })
  const contributed = []
  const win = { DEV_CHAT_PROBE: { contribute: (name, opts) => contributed.push({ name, ...opts }) } }
  new Function('window', 'module', probe)(win, undefined)
  assert.equal(contributed.length, 1)
  assert.equal(contributed[0].name, 'chat-session')
  assert.equal(contributed[0].scope, 'element')
  const value = { sessionId: 's1', messages: [] }
  assert.equal(contributed[0].collect({ contextValues: [{ other: 1 }, value] }), value)
  assert.equal(contributed[0].collect({ contextValues: [{ sessionId: 's1' }] }), undefined)
})

test("the skeleton's own test passes as written", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-skel-'))
  const { probe, test: testText } = renderSkeleton({ name: 'chat-session', matchKeys: ['sessionId', 'messages'] })
  fs.writeFileSync(path.join(dir, 'chat-session.js'), probe)
  fs.writeFileSync(path.join(dir, 'chat-session.test.js'), testText)
  const run = spawnSync(process.execPath, ['--test', path.join(dir, 'chat-session.test.js')], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stdout + run.stderr)
})
