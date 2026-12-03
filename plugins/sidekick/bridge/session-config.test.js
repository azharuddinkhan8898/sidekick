'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { validateSessionConfig, hashOf } = require('./session-config')

const good = () => ({ projectRoot: '/fake/repo', name: 'App', envName: 'local', url: 'http://a.test:3000/', origins: ['http://a.test:3000'], assetOrigins: [], export: { dir: 'e2e/tests' } })

test('confirmWords: a list of words, validated and part of the hash (Plan 18)', () => {
  assert.equal(validateSessionConfig({ ...good(), confirmWords: ['delete now', 'unsubscribe'] }), null)
  assert.match(validateSessionConfig({ ...good(), confirmWords: 'delete now' }), /confirmWords must be a list of words/)
  assert.match(validateSessionConfig({ ...good(), confirmWords: [''] }), /confirmWords must be a list of words/)
  assert.notEqual(hashOf({ ...good(), confirmWords: ['delete now'] }), hashOf(good()))
})

test('a complete config is valid', () => {
  assert.equal(validateSessionConfig(good()), null)
})

test('each missing or malformed field is named', () => {
  for (const [patch, re] of [
    [{ projectRoot: '' }, /projectRoot/],
    [{ origins: [] }, /origins/],
    [{ origins: ['ftp://x'] }, /origins/],
    [{ assetOrigins: 'x' }, /assetOrigins/],
    [{ url: '' }, /url/],
    [{ export: { dir: 7 } }, /export\.dir/]
  ]) {
    assert.match(validateSessionConfig({ ...good(), ...patch }), re)
  }
  assert.match(validateSessionConfig(null), /object/)
})

test('the hash changes when anything that matters changes, and is empty for no config', () => {
  assert.equal(hashOf(null), '')
  assert.equal(hashOf(good()), hashOf(good()))
  assert.notEqual(hashOf(good()), hashOf({ ...good(), origins: ['https://b.test'] }))
  assert.match(hashOf(good()), /^[0-9a-f]{12}$/)
})

test('redact lists are optional arrays of key names, and they change the hash', () => {
  const base = { projectRoot: '/p', url: 'http://x.test/', origins: ['http://x.test'] }
  assert.equal(validateSessionConfig({ ...base, redact: { dropKeys: ['otp'], maskKeys: [] } }), null)
  assert.match(validateSessionConfig({ ...base, redact: { dropKeys: 'otp' } }), /redact\.dropKeys/)
  assert.match(validateSessionConfig({ ...base, redact: { maskKeys: [''] } }), /redact\.maskKeys/)
  assert.notEqual(hashOf({ ...base, redact: { dropKeys: ['otp'], maskKeys: [] } }), hashOf(base))
})

test('export.template must be absolute; export.quote single or double', () => {
  const base = { projectRoot: '/p', url: 'http://x.test/', origins: ['http://x.test'] }
  assert.equal(validateSessionConfig({ ...base, export: { dir: 'e2e', template: '/p/.sidekick/t.js', quote: 'double' } }), null)
  assert.match(validateSessionConfig({ ...base, export: { template: './t.js' } }), /export\.template/)
  assert.match(validateSessionConfig({ ...base, export: { quote: 'backtick' } }), /export\.quote/)
})

// Carried from Plan 2's review, fixed with D1: `../..` let an export write anywhere the user can.
test('export.dir must be a relative path inside the project', () => {
  for (const dir of ['../x', 'e2e/../../x', '..', '/tmp/x']) {
    assert.equal(validateSessionConfig({ ...good(), export: { dir } }), 'export.dir must be a relative path inside the project', dir)
  }
  for (const dir of ['e2e/tests', 'e2e/../e2e/tests', null]) {
    assert.equal(validateSessionConfig({ ...good(), export: { dir } }), null, String(dir))
  }
})

test('replay and local are optional; a malformed recId is refused; hashOf changes with them', () => {
  assert.equal(validateSessionConfig({ ...good(), replay: { enabled: true, recId: 'rec_mgz1x2_ab12' }, local: true }), null)
  assert.equal(validateSessionConfig({ ...good(), replay: { enabled: false, recId: 'rec_mgz1x2_ab12' } }), null)
  assert.match(validateSessionConfig({ ...good(), replay: { enabled: true, recId: '../x' } }), /replay\.recId/)
  assert.match(validateSessionConfig({ ...good(), replay: { enabled: 'yes', recId: 'rec_a_0000' } }), /replay\.enabled/)
  assert.match(validateSessionConfig({ ...good(), replay: 'on' }), /replay must be/)
  assert.match(validateSessionConfig({ ...good(), local: 'yes' }), /local/)
  const withReplay = { ...good(), replay: { enabled: true, recId: 'rec_a_0000' } }
  assert.notEqual(hashOf(withReplay), hashOf(good()))
  assert.notEqual(hashOf(withReplay), hashOf({ ...withReplay, replay: { enabled: true, recId: 'rec_b_0000' } }))
  assert.notEqual(hashOf({ ...good(), local: true }), hashOf(good()))
})
