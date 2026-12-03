'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { render } = require('./render')
const { update } = require('./update')

const CONFIG = {
  defaultEnv: 'local',
  envs: { local: { url: 'http://localhost:3000/', devServer: { command: 'npm run dev' } } },
  export: { dir: 'e2e/tests' }
}
const fresh = (style) => render(CONFIG, { version: '0.28.0', style })

function load(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-update-'))
  const file = path.join(dir, 'config.js')
  fs.writeFileSync(file, text)
  try {
    return require(file)
  } finally {
    delete require.cache[require.resolve(file)]
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Removes one unset field's whole block: its anchor through its commented `// key:` line, and, for a
// top-level block between two others, the blank line before it.
function dropBlock(text, label) {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => l.includes(`// ${label} — `))
  assert.ok(at >= 0, `${label} is in the file`)
  const key = label.slice(label.lastIndexOf('.') + 1)
  const end = lines.findIndex((l, i) => i > at && l.trim().startsWith(`// ${key}: `))
  const gap = lines[at - 1] === '' && lines[end + 1] === '' ? 1 : 0
  lines.splice(at - gap, end - at + 1 + gap)
  return lines.join('\n')
}

test('only the missing block goes in; edited values, added comments, env reads and requires stay byte for byte', () => {
  let text = dropBlock(fresh(), 'envs.local.hostsCheck')
  text = text.replace("url: 'http://localhost:3000/'", "url: 'http://localhost:4000/'")
  text = text.replace("  defaultEnv: 'local',", "  defaultEnv: 'local', // my note")
  text = text.replace("  // name: 'My App',", "  name: process.env.APP_NAME || 'Mine',")
  text = text.replace('module.exports = {', "const path = require('path')\nmodule.exports = {")
  const result = update(text, { config: { ...CONFIG, name: 'Mine' } })
  assert.deepEqual(result.inserted, ['envs.local.hostsCheck'])
  assert.deepEqual(result.skipped, [])
  // Taking the inserted block back out gives exactly the edited input.
  assert.equal(dropBlock(result.text, 'envs.local.hostsCheck'), text)
  // It sits where render puts it: after authOrigins' block, before devServer's anchor.
  const lines = result.text.split('\n')
  const hosts = lines.findIndex((l) => l.includes('// envs.local.hostsCheck — '))
  assert.match(lines[hosts - 1], /^ {6}\/\/ authOrigins: /)
  assert.match(lines[hosts + 2], /^ {6}\/\/ hostsCheck: true,$/)
  assert.match(lines[hosts + 3], /^ {6}\/\/ envs\.local\.devServer — /)
})

test('a run with nothing missing changes nothing, so twice is the same as once', () => {
  const once = update(dropBlock(fresh(), 'serverGlobals'), { config: CONFIG })
  assert.deepEqual(once.inserted, ['serverGlobals'])
  assert.equal(once.text, fresh())
  const twice = update(once.text, { config: CONFIG })
  assert.deepEqual(twice.inserted, [])
  assert.equal(twice.text, once.text)
})

test('the first top-level field goes in before the second, with the blank line between', () => {
  const result = update(dropBlock(fresh(), 'name').replace('module.exports = {\n\n', 'module.exports = {\n'), { config: CONFIG })
  assert.deepEqual(result.inserted, ['name'])
  assert.equal(result.text, fresh())
})

test('the children of a set devServer and export are checked; an unset one has none to check', () => {
  const result = update(dropBlock(dropBlock(fresh(), 'envs.local.devServer.timeoutMs'), 'export.quote'), { config: CONFIG })
  assert.deepEqual(result.inserted, ['envs.local.devServer.timeoutMs', 'export.quote'])
  assert.equal(result.text, fresh())
})

test('a field whose siblings all lost their anchors goes in under the opening line of its object', () => {
  const stripped = fresh().split('\n').filter((l) => !/^\s*\/\/ envs\.local\./.test(l)).join('\n')
  const result = update(stripped, { config: CONFIG })
  assert.ok(result.inserted.includes('envs.local.url'), 'a deleted anchor counts as missing')
  assert.deepEqual(load(result.text), CONFIG)
})

// Review Focus 1: the user ran their formatter over init's file.
test('a reformatted file (4 spaces, double quotes, trailing commas) still takes the insert at its siblings\' indent', () => {
  const reformatted = fresh({ quote: 'double', indent: 4, trailingComma: 'all', semi: true })
  const result = update(dropBlock(reformatted, 'envs.local.assetOrigins'), { config: CONFIG })
  assert.deepEqual(result.inserted, ['envs.local.assetOrigins'])
  assert.match(result.text, /^ {12}\/\/ envs\.local\.assetOrigins — /m)
  assert.match(result.text, /^ {12}\/\/ assetOrigins: \["http:\/\/localhost:3001"\],$/m)
  assert.deepEqual(load(result.text), CONFIG)
})

// Review Focus 4
test('an env named staging-2 is found and filled', () => {
  const config = { defaultEnv: 'staging-2', envs: { 'staging-2': { url: 'https://staging2.example.com/' } } }
  const text = render(config, { version: '0.28.0' })
  const result = update(dropBlock(text, 'envs.staging-2.auth'), { config })
  assert.deepEqual(result.inserted, ['envs.staging-2.auth'])
  assert.equal(result.text, text)
})

test('CRLF line endings are kept', () => {
  const crlf = dropBlock(fresh(), 'probes').replace(/\n/g, '\r\n')
  const result = update(crlf, { config: CONFIG })
  assert.ok(!/[^\r]\n/.test(result.text), 'every newline is CRLF')
  assert.equal(result.text, fresh().replace(/\n/g, '\r\n'))
})

test('an unmarked file is refused, naming --suggest', () => {
  assert.throws(() => update('module.exports = {}\n', { config: {} }), /not written by `sidekick init`.*--suggest/)
})
