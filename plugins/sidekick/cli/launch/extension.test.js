'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { generateExtension, buildManifest, matchPattern, SOURCE_EXTENSION_DIR } = require('./extension')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ext-'))
const SOURCE = JSON.parse(fs.readFileSync(path.join(SOURCE_EXTENSION_DIR, 'manifest.json'), 'utf8'))

test('match patterns are the normalised origin plus /*', () => {
  assert.equal(matchPattern('https://staging.example.com'), 'https://staging.example.com/*')
  assert.equal(matchPattern('http://local.test:3000'), 'http://local.test:3000/*')
})

test('the manifest carries the session origins, the bridge port and the plugin version — and keeps the key', () => {
  const m = buildManifest(SOURCE, { origins: ['https://staging.example.com', 'https://sso.example.com'], port: 4698, version: '0.25.0' })
  assert.equal(m.version, '0.25.0')
  assert.equal(m.key, SOURCE.key, 'the pinned key is what keeps the extension id — and the bridge allow-list — stable')
  assert.deepEqual(m.host_permissions, ['http://127.0.0.1:4698/*', 'https://staging.example.com/*', 'https://sso.example.com/*'])
  for (const cs of m.content_scripts) assert.deepEqual(cs.matches, ['https://staging.example.com/*', 'https://sso.example.com/*'])
  assert.deepEqual(m.content_scripts.map((cs) => cs.js), SOURCE.content_scripts.map((cs) => cs.js), 'load order is untouched')
  assert.doesNotMatch(JSON.stringify(m), /localhost:3000/)
})

test('the generated dir is the source minus tests, plus session.json, written atomically', () => {
  const outDir = path.join(tmp(), 'extension')
  fs.mkdirSync(outDir)
  fs.writeFileSync(path.join(outDir, 'stale.js'), 'old')
  generateExtension({ origins: ['http://127.0.0.1:5555'], port: 4698, version: '0.25.0', name: 'Fixture', outDir })
  const files = fs.readdirSync(outDir)
  assert.ok(files.includes('sw.js') && files.includes('panel.js') && files.includes('session.js'))
  assert.ok(!files.some((f) => f.endsWith('.test.js')), 'no test files ship')
  assert.ok(!files.includes('stale.js'), 'the previous generation is replaced, not merged')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'session.json'), 'utf8')),
    { port: 4698, name: 'Fixture', origins: ['http://127.0.0.1:5555'], version: '0.25.0', recId: '' })
  assert.equal(fs.readFileSync(path.join(outDir, 'sw.js'), 'utf8'), fs.readFileSync(path.join(SOURCE_EXTENSION_DIR, 'sw.js'), 'utf8'),
    'code files are byte-identical to the source — per-session values live only in manifest.json and session.json')
  assert.ok(!fs.readdirSync(path.dirname(outDir)).some((f) => f.includes('.tmp-')), 'no temp dir left behind')
})

test('a bad origin is refused before anything is written', () => {
  const outDir = path.join(tmp(), 'extension')
  assert.throws(() => generateExtension({ origins: ['file:///x'], port: 4698, outDir }), /http\(s\)/)
  assert.equal(fs.existsSync(outDir), false)
})

test('session-config.js carries the session\'s page values; everything else stays byte-identical', () => {
  const outDir = path.join(tmp(), 'extension')
  generateExtension({
    origins: ['http://127.0.0.1:5555'], port: 4698, version: '0.25.0', name: 'Fixture', outDir,
    page: { dataLayers: ['appDataLayer'], serverGlobals: ['__APP_DATA__'], testIdAttribute: 'data-qa' }
  })
  const sandbox = {}
  new Function('globalThis', fs.readFileSync(path.join(outDir, 'session-config.js'), 'utf8'))(sandbox)
  assert.deepEqual(sandbox.DEV_CHAT_SESSION_CONFIG,
    { project: 'Fixture', dataLayers: ['appDataLayer'], serverGlobals: ['__APP_DATA__'], testIdAttribute: 'data-qa', replay: { enabled: true, mask: [], block: [], recId: '' } })
  for (const file of ['panel.js', 'probe.js', 'runtime.js', 'plain.js']) {
    assert.equal(fs.readFileSync(path.join(outDir, file), 'utf8'), fs.readFileSync(path.join(SOURCE_EXTENSION_DIR, file), 'utf8'), file)
  }
})

test('with no page config the generated session-config.js holds the defaults', () => {
  const outDir = path.join(tmp(), 'extension')
  generateExtension({ origins: ['http://127.0.0.1:5555'], port: 4698, outDir })
  const sandbox = {}
  new Function('globalThis', fs.readFileSync(path.join(outDir, 'session-config.js'), 'utf8'))(sandbox)
  assert.deepEqual(sandbox.DEV_CHAT_SESSION_CONFIG,
    { project: '', dataLayers: ['dataLayer'], serverGlobals: [], testIdAttribute: 'data-testid', replay: { enabled: true, mask: [], block: [], recId: '' } })
})

test('session-config.js carries replay with recId; session.json carries recId', () => {
  const outDir = path.join(tmp(), 'extension')
  const replay = { enabled: true, mask: ['input[name="otp"]'], block: ['iframe[id^="iframe_"]'], recId: 'rec_mgz1_ab12' }
  generateExtension({ origins: ['http://127.0.0.1:5555'], port: 4698, version: '0.25.0', name: 'Fixture', outDir, replay })
  const sandbox = {}
  new Function('globalThis', fs.readFileSync(path.join(outDir, 'session-config.js'), 'utf8'))(sandbox)
  assert.deepEqual(sandbox.DEV_CHAT_SESSION_CONFIG.replay, replay)
  assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'session.json'), 'utf8')).recId, 'rec_mgz1_ab12')
})

test('the source session-config.js has the same shape as a generated one', () => {
  const sandbox = {}
  new Function('globalThis', fs.readFileSync(path.join(SOURCE_EXTENSION_DIR, 'session-config.js'), 'utf8'))(sandbox)
  assert.deepEqual(sandbox.DEV_CHAT_SESSION_CONFIG.replay, { enabled: true, mask: [], block: [], recId: '' })
})

test('probe files are copied in and listed right after probe.js, in config order', () => {
  const dir = tmp()
  const a = path.join(dir, 'flags.js')
  const b = path.join(dir, 'store.js')
  fs.writeFileSync(a, '/* a */')
  fs.writeFileSync(b, '/* b */')
  const outDir = path.join(dir, 'extension')
  generateExtension({ origins: ['http://127.0.0.1:5555'], port: 4698, outDir, probes: [a, b] })
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'))
  const entry = manifest.content_scripts.find((cs) => cs.js.includes('probe.js'))
  const at = entry.js.indexOf('probe.js')
  assert.deepEqual(entry.js.slice(at + 1, at + 3), ['probes/01-flags.js', 'probes/02-store.js'])
  assert.equal(fs.readFileSync(path.join(outDir, 'probes', '01-flags.js'), 'utf8'), '/* a */')
})

test('a missing probe file is refused, naming it, before anything is written', () => {
  const outDir = path.join(tmp(), 'extension')
  assert.throws(() => generateExtension({ origins: ['http://127.0.0.1:5555'], port: 4698, outDir, probes: ['/nope/flags.js'] }),
    /probe not found: \/nope\/flags\.js/)
  assert.equal(fs.existsSync(outDir), false)
})

// The stale-worker clear keyed on plugin.json's version, which stayed 0.24.0 from Plan 1 to Plan 3b, so
// the fixed sw.js never reached the user's browser (found in the Plan 3b smoke). Key it on the code.
test('extensionStamp changes with any code file, not with tests, and leads with the version', () => {
  const { extensionStamp } = require('./extension')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-stamp-'))
  fs.writeFileSync(path.join(dir, 'sw.js'), 'a')
  fs.mkdirSync(path.join(dir, 'vendor'))
  fs.writeFileSync(path.join(dir, 'vendor', 'x.js'), 'v')
  const first = extensionStamp({ sourceDir: dir, version: '1.0.0' })
  assert.match(first, /^1\.0\.0\+[0-9a-f]{12}$/)
  fs.writeFileSync(path.join(dir, 'sw.test.js'), 'tests do not ship')
  assert.equal(extensionStamp({ sourceDir: dir, version: '1.0.0' }), first)
  fs.writeFileSync(path.join(dir, 'vendor', 'x.js'), 'w')
  assert.notEqual(extensionStamp({ sourceDir: dir, version: '1.0.0' }), first)
  assert.equal(extensionStamp().split('+')[0], require('../../bridge/version').VERSION, 'the real extension')
})

test('renameWithRetry: on Windows a held folder (EPERM/EBUSY) is retried; elsewhere, and for other errors, it throws at once', () => {
  const { renameWithRetry } = require('./extension')
  const failing = (codes) => { let n = 0; return () => { const code = codes[n++]; if (code) throw Object.assign(new Error(code), { code }) } }
  renameWithRetry('a', 'b', { platform: 'win32', waitMs: 1, renameImpl: failing(['EPERM', 'EBUSY']) })
  assert.throws(() => renameWithRetry('a', 'b', { platform: 'darwin', waitMs: 1, renameImpl: failing(['EPERM']) }), /EPERM/)
  assert.throws(() => renameWithRetry('a', 'b', { platform: 'win32', waitMs: 1, renameImpl: failing(['ENOENT']) }), /ENOENT/)
  assert.throws(() => renameWithRetry('a', 'b', { platform: 'win32', waitMs: 1, tries: 2, renameImpl: failing(['EPERM', 'EPERM']) }), /EPERM/)
})
