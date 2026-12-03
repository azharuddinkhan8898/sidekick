'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { FIELDS, SECTIONS, childKeys, exampleConfig, didYouMean } = require('./schema')
const { resolveSession } = require('../launch/config')

test('every field has a known section, a comment, an example and a default text', () => {
  for (const f of FIELDS) {
    assert.ok(SECTIONS.includes(f.section), `${f.path}: section ${f.section}`)
    assert.ok(Array.isArray(f.comment) && f.comment.length && f.comment.every((l) => typeof l === 'string' && l.trim()), `${f.path}: comment`)
    assert.ok(f.example !== undefined, `${f.path}: example`)
    assert.equal(typeof f.default, 'string', `${f.path}: default is the --fields text`)
  }
})

test('fields come in section order, each path once', () => {
  const order = FIELDS.map((f) => SECTIONS.indexOf(f.section))
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  assert.equal(new Set(FIELDS.map((f) => f.path)).size, FIELDS.length)
})

// render.js switches a field on by uncommenting its `// key: value,` line, and update.js finds blocks by
// their `// <field> — ` anchor. A comment line that looked like either would be mistaken for one.
test('no comment line reads as a field line or an anchor', () => {
  for (const f of FIELDS) {
    for (const line of f.comment) {
      assert.doesNotMatch(line, /^['"]?[A-Za-z_$][\w$-]*['"]?: /, `${f.path}: "${line}"`)
      assert.doesNotMatch(line, /^\S+ — /, `${f.path}: "${line}"`)
      assert.ok(!line.includes('\n'), `${f.path}: one line per entry`)
    }
  }
})

test("the allowed keys at each level are the loader's", () => {
  assert.deepEqual(childKeys(''), ['name', 'defaultEnv', 'confirmWords', 'envs', 'dataLayers', 'serverGlobals', 'testIdAttribute', 'probes', 'redact', 'replay', 'export'])
  assert.deepEqual(childKeys('envs.*'), ['url', 'extraOrigins', 'assetOrigins', 'authOrigins', 'hostsCheck', 'devServer', 'auth'])
  assert.deepEqual(childKeys('envs.*.devServer'), ['command', 'readyUrl', 'timeoutMs'])
  assert.deepEqual(childKeys('redact'), ['dropKeys', 'maskKeys'])
  assert.deepEqual(childKeys('replay'), ['enabled', 'mask', 'block'])
  assert.deepEqual(childKeys('export'), ['dir', 'template', 'quote'])
})

// Spec §7.2 "Schema ↔ loader": every example is a value the loader accepts, and each one reaches the session.
test('a config with every field set to its example resolves, and every value reaches the session', () => {
  const session = resolveSession({ projectRoot: '/p', config: exampleConfig(), configFile: '/p/.sidekick/config.js' })
  // One check per leaf: a field added to the schema without one fails the key comparison below.
  const reached = {
    name: (s) => s.name === 'My App',
    defaultEnv: (s) => s.envName === 'local',
    confirmWords: (s) => JSON.stringify(s.confirmWords) === '["delete now","unsubscribe"]',
    'envs.*.url': (s) => s.url === 'http://localhost:3000/',
    'envs.*.extraOrigins': (s) => s.origins.includes('http://localhost:4000'),
    'envs.*.assetOrigins': (s) => s.assetOrigins.includes('http://localhost:3001'),
    'envs.*.authOrigins': (s) => s.authOrigins.includes('http://localhost:8080'),
    'envs.*.hostsCheck': (s) => s.hostsCheck === true,
    'envs.*.devServer.command': (s) => s.devServer.command === 'npm run dev',
    'envs.*.devServer.readyUrl': (s) => s.devServer.readyUrl === 'http://localhost:3000/',
    'envs.*.devServer.timeoutMs': (s) => s.devServer.timeoutMs === 60000,
    'envs.*.auth': (s) => s.auth === '/p/.sidekick/auth.js',
    dataLayers: (s) => s.page.dataLayers.includes('digitalData'),
    serverGlobals: (s) => JSON.stringify(s.page.serverGlobals) === '["__NEXT_DATA__"]',
    testIdAttribute: (s) => s.page.testIdAttribute === 'data-test',
    probes: (s) => JSON.stringify(s.probes) === '["/p/.sidekick/probes/app-state.js"]',
    'redact.dropKeys': (s) => JSON.stringify(s.redact.dropKeys) === '["sessionId"]',
    'redact.maskKeys': (s) => JSON.stringify(s.redact.maskKeys) === '["accountNumber"]',
    'replay.enabled': (s) => s.replay.enabled === false,
    'replay.mask': (s) => JSON.stringify(s.replay.mask) === '["input[name=\\"otp\\"]"]',
    'replay.block': (s) => JSON.stringify(s.replay.block) === '["iframe[id^=\\"card_\\"]"]',
    'export.dir': (s) => s.export.dir === 'e2e/tests',
    'export.template': (s) => s.export.template === '/p/.sidekick/export-template.js',
    'export.quote': (s) => s.export.quote === 'double'
  }
  const leaves = FIELDS.filter((f) => f.path !== 'envs' && !FIELDS.some((g) => g.path.startsWith(`${f.path}.`))).map((f) => f.path)
  assert.deepEqual(Object.keys(reached).sort(), leaves.sort())
  for (const [p, ok] of Object.entries(reached)) assert.ok(ok(session), `${p} did not reach the session`)
})

test('didYouMean finds a sibling within two edits, ignoring case, and nothing further', () => {
  assert.equal(didYouMean('assetOrigin', childKeys('envs.*')), 'assetOrigins')
  assert.equal(didYouMean('ASSETORIGINS', childKeys('envs.*')), 'assetOrigins')
  assert.equal(didYouMean('devserver', childKeys('envs.*')), 'devServer')
  assert.equal(didYouMean('origins', childKeys('envs.*')), null)
})
