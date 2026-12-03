'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { render, markerOf } = require('./render')
const { checkKeys, resolveSession } = require('../launch/config')
const { FIELDS, keyOf } = require('./schema')

const FIX = path.join(__dirname, 'fixtures')
const NAMES = ['minimal', 'custom-host', 'next-like']
const answers = (name) => JSON.parse(fs.readFileSync(path.join(FIX, `answers-${name}.json`), 'utf8'))

// Loads text as a module from a temp .sidekick/, the way loadConfig does.
function load(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-render-'))
  const file = path.join(dir, 'config.js')
  fs.writeFileSync(file, text)
  try {
    return require(file)
  } finally {
    delete require.cache[require.resolve(file)]
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// A catalogue holding every probe a config names, so these tests need none of the real ones.
function catalogueFor(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-cat-'))
  for (const p of config.probes || []) if (p.startsWith('sidekick:')) fs.writeFileSync(path.join(dir, `${p.slice(9)}.js`), '')
  return dir
}

const KEYS = new Set(FIELDS.map((f) => keyOf(f.path)))
// Every commented `// key: value,` field line switched on, the way a user turns a field on.
const uncommentAll = (text) => text.split('\n').map((l) => {
  const m = l.match(/^(\s*)\/\/ ([A-Za-z_$][\w$]*): (.*)$/)
  return m && KEYS.has(m[2]) ? `${m[1]}${m[2]}: ${m[3]}` : l
}).join('\n')

for (const name of NAMES) {
  test(`${name}: the file matches its golden`, () => {
    const a = answers(name)
    const text = render(a.config, { style: a.style, version: '0.28.0' })
    const golden = path.join(FIX, `config-${name}.golden.js`)
    if (process.env.UPDATE_GOLDENS === '1') fs.writeFileSync(golden, text)
    assert.equal(text, fs.readFileSync(golden, 'utf8'))
  })
  test(`${name}: the file requires back to the answers`, () => {
    const a = answers(name)
    assert.deepEqual(load(render(a.config, { style: a.style })), a.config)
  })
}

test('with every commented field switched on, the file still validates', () => {
  for (const name of NAMES) {
    const a = answers(name)
    const config = load(uncommentAll(render(a.config, { style: { ...a.style, trailingComma: 'all' } })))
    checkKeys(config)
    const catalogueDir = catalogueFor(config)
    for (const envName of Object.keys(config.envs)) {
      resolveSession({ projectRoot: '/p', config, configFile: '/p/.sidekick/config.js', envName, catalogueDir })
    }
  }
})

test('the marker sits in the header and names the Sidekick version', () => {
  const text = render(answers('minimal').config, { version: '0.28.0' })
  assert.deepEqual(markerOf(text), { markerVersion: 1, sidekickVersion: '0.28.0' })
  assert.equal(markerOf('module.exports = {}\n'), null)
})

test("trailingComma 'none' leaves no comma before a closing brace or bracket", () => {
  const code = render(answers('custom-host').config).split('\n').filter((l) => l.trim() && !/^\s*\/\//.test(l))
  code.forEach((l, i) => {
    if (/^\s*[}\]]/.test(code[i + 1] || '')) assert.ok(!l.endsWith(','), `"${l}" before "${code[i + 1]}"`)
  })
})

test('double quotes, four-space or tab indent, semicolons', () => {
  const config = { defaultEnv: 'local', envs: { local: { url: "http://localhost:3000/it's" } } }
  const four = render(config, { style: { quote: 'double', indent: 4, semi: true } })
  assert.match(four, /^ {4}defaultEnv: "local",$/m)
  assert.match(four, /^ {12}url: "http:\/\/localhost:3000\/it's"$/m)
  assert.match(four, /^};$/m)
  assert.match(render(config, { style: { indent: 'tab' } }), /^\t\t\turl: 'http:\/\/localhost:3000\/it\\'s'$/m)
  assert.throws(() => render(config, { style: { quote: 'backtick' } }), /style\.quote/)
})

// Review Focus 4: an env name that is not an identifier.
test('an env named staging-2 is quoted, and its anchors carry the name', () => {
  const text = render({ defaultEnv: 'staging-2', envs: { 'staging-2': { url: 'https://staging2.example.com/' } } })
  assert.match(text, /^ {4}'staging-2': \{$/m)
  assert.match(text, /^ {6}\/\/ envs\.staging-2\.url — /m)
  assert.deepEqual(load(text).envs['staging-2'], { url: 'https://staging2.example.com/' })
  assert.throws(() => render({ envs: { 'my env': { url: 'https://x.example/' } } }), /env names of letters, digits, - and _/)
})

test('a long array goes one item per line', () => {
  const probes = ['./probes/a-very-long-probe-name.js', './probes/another-long-probe-name.js', './probes/third.js']
  const text = render({ defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/' } }, probes })
  assert.match(text, /^ {2}probes: \[\n {4}'\.\/probes\/a-very-long-probe-name\.js',\n/m)
  assert.deepEqual(load(text).probes, probes)
})

test('a value that is not plain data is refused, naming the field', () => {
  assert.throws(() => render({ envs: { local: { url: 'http://x/', devServer: { command: () => 'x' } } } }),
    /cannot write envs\.local\.devServer\.command \(function\)/)
})
