// Spec §4.0, with Plan 4 ruling 2: the in-repo copy's state folder becomes Sidekick's, once, at the
// cutover. Nothing is ever deleted: a non-empty target is set aside, and its recordings stay importable.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { migrateState, LEGACY_PORT } = require('./migrate-state')

const home = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-migrate-')))
const put = (file, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
const quiet = { answersImpl: async () => false, profileOwnersImpl: async () => [], now: () => new Date('2026-10-13T09:15:00Z') }

test('moves the dev-chat folder into place, whole: transcript, recordings, runs, profile', async () => {
  const h = home()
  const source = path.join(h, '.claude-devchat')
  const target = path.join(h, '.claude-sidekick')
  put(path.join(source, 'state.json'), '{"messages":[]}')
  put(path.join(source, 'recordings', 'r_1.json'))
  put(path.join(source, 'profile', 'Default', 'Cookies'), 'logins')
  const result = await migrateState({ source, target, ports: [4698, LEGACY_PORT], ...quiet })
  assert.equal(result.moved, true)
  assert.equal(result.setAside, null)
  assert.equal(fs.existsSync(source), false)
  assert.equal(fs.readFileSync(path.join(target, 'profile', 'Default', 'Cookies'), 'utf8'), 'logins')
  assert.ok(fs.existsSync(path.join(target, 'recordings', 'r_1.json')))
})

test('a target with its own recordings is set aside, never merged or deleted; runtime/ comes along', async () => {
  const h = home()
  const source = path.join(h, '.claude-devchat')
  const target = path.join(h, '.claude-sidekick')
  put(path.join(source, 'recordings', 'r_old.json'))
  put(path.join(target, 'recordings', 'r_smoke.json'))
  put(path.join(target, 'runtime', 'node_modules', 'playwright-core', 'package.json'), '{}')
  const result = await migrateState({ source, target, ...quiet })
  const aside = path.join(h, '.claude-sidekick.before-migrate-20261013-091500')
  assert.equal(result.setAside, aside)
  assert.ok(fs.existsSync(path.join(target, 'recordings', 'r_old.json')))
  assert.ok(fs.existsSync(path.join(aside, 'recordings', 'r_smoke.json')), 'kept, not deleted')
  assert.ok(fs.existsSync(path.join(target, 'runtime', 'node_modules', 'playwright-core', 'package.json')), 'runtime moved in')
  assert.equal(fs.existsSync(path.join(aside, 'runtime')), false)
  assert.deepEqual(result.recordingsLeft, [path.join(aside, 'recordings', 'r_smoke.json')])
})

test('a target holding nothing but .DS_Store is replaced, not set aside', async () => {
  const h = home()
  const source = path.join(h, '.claude-devchat')
  const target = path.join(h, '.claude-sidekick')
  put(path.join(source, 'state.json'))
  put(path.join(target, '.DS_Store'))
  const result = await migrateState({ source, target, ...quiet })
  assert.equal(result.setAside, null)
  assert.ok(fs.existsSync(path.join(target, 'state.json')))
})

// Review Focus 4: the in-repo bridge listens on 4599 whatever SIDEKICK_PORT says.
test('refuses while any bridge answers — on SIDEKICK_PORT or on 4599 — and moves nothing', async () => {
  const h = home()
  const source = path.join(h, '.claude-devchat')
  const target = path.join(h, '.claude-sidekick')
  put(path.join(source, 'state.json'))
  await assert.rejects(
    migrateState({ source, target, ports: [4698, LEGACY_PORT], ...quiet, answersImpl: async (port) => port === LEGACY_PORT }),
    /a bridge answers on 127\.0\.0\.1:4599 — stop it first \(`SIDEKICK_PORT=4599 sidekick stop`\)/)
  assert.ok(fs.existsSync(source))
  assert.equal(fs.existsSync(target), false)
})

test('refuses while a Chromium holds either profile', async () => {
  const h = home()
  const source = path.join(h, '.claude-devchat')
  const target = path.join(h, '.claude-sidekick')
  put(path.join(source, 'profile', 'Default', 'Cookies'))
  const profileOwnersImpl = async (dir) => (dir === path.join(source, 'profile') ? [4242] : [])
  await assert.rejects(migrateState({ source, target, ...quiet, profileOwnersImpl }), /a Chromium \(pid 4242\) holds .*\.claude-devchat\/profile — close that browser window first/)
  assert.ok(fs.existsSync(source))
})

test('nothing to migrate is not an error', async () => {
  const h = home()
  const result = await migrateState({ source: path.join(h, 'nope'), target: path.join(h, 't'), ...quiet })
  assert.equal(result.moved, false)
  assert.match(result.why, /nothing to migrate: .*nope does not exist/)
})

test('the same folder twice is refused', async () => {
  const h = home()
  put(path.join(h, 'same', 'state.json'))
  await assert.rejects(migrateState({ source: path.join(h, 'same'), target: path.join(h, 'same'), ...quiet }), /same folder/)
})
