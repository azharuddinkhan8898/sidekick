'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { initCommand } = require('./command')
const { markerOf } = require('./render')
const { FIELDS } = require('./schema')

const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
function project(files = {}) {
  const root = tmp('sk-init-')
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), content)
  }
  return root
}
function catalogue() {
  const dir = tmp('sk-cat-')
  for (const n of ['redux', 'next-router']) fs.writeFileSync(path.join(dir, `${n}.js`), `// the ${n} probe\n`)
  return dir
}
function io(root, cat = catalogue()) {
  const lines = []
  return { lines, out: (m) => lines.push(String(m)), projectRoot: root, catalogueDir: cat }
}
function answers(config, style) {
  const file = path.join(tmp('sk-ans-'), 'answers.json')
  fs.writeFileSync(file, JSON.stringify({ config, ...(style ? { style } : {}) }))
  return file
}
const MIN = { defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/' } } }
const configOf = (root) => path.join(root, '.sidekick', 'config.js')
const said = (x) => x.lines.join('\n')

test('no flag prints what init is and points at /sidekick:init', async () => {
  const x = io(project())
  assert.equal(await initCommand({}, [], x), 0)
  assert.match(said(x), /\/sidekick:init/)
  assert.match(said(x), /--scan/)
})

test('--write renders the answers into a marked config; it refuses when config.js exists', async () => {
  const root = project()
  assert.equal(await initCommand({ write: answers({ ...MIN, probes: ['sidekick:redux'] }) }, [], io(root)), 0)
  assert.ok(markerOf(fs.readFileSync(configOf(root), 'utf8')))
  await assert.rejects(initCommand({ write: answers(MIN) }, [], io(root)), /already exists — `sidekick init --update`.*--suggest/)
})

test('--write --dry-run prints the file and writes nothing', async () => {
  const root = project()
  const x = io(root)
  await initCommand({ write: answers(MIN), 'dry-run': true }, [], x)
  assert.match(said(x), /^would write \.sidekick\/config\.js$/m)
  assert.match(said(x), /@sidekick-init 1/)
  assert.equal(fs.existsSync(configOf(root)), false)
})

test('--write refuses answers the loader would refuse, and a bad style', async () => {
  await assert.rejects(initCommand({ write: answers({ ...MIN, dataLayer: [] }) }, [], io(project())), /unknown field dataLayer — did you mean dataLayers\?/)
  await assert.rejects(initCommand({ write: answers({ ...MIN, defaultEnv: 'prod' }) }, [], io(project())), /defaultEnv "prod" is not one of envs: local/)
  await assert.rejects(initCommand({ write: answers({ ...MIN, probes: ['sidekick:nope'] }) }, [], io(project())), /no catalogue probe "sidekick:nope"/)
  await assert.rejects(initCommand({ write: answers(MIN, { quote: 'backtick' }) }, [], io(project())), /style\.quote/)
  await assert.rejects(initCommand({ write: true }, [], io(project())), /need an answers file/)
})

test('--update adds a missing field to a marked config and prints the diff; --dry-run writes nothing', async () => {
  const root = project()
  await initCommand({ write: answers(MIN) }, [], io(root))
  const full = fs.readFileSync(configOf(root), 'utf8')
  const lines = full.split('\n')
  const at = lines.findIndex((l) => l.includes('// serverGlobals — '))
  lines.splice(at - 1, 3) // the blank line before, the anchor, the commented value
  const cut = lines.join('\n')
  fs.writeFileSync(configOf(root), cut)
  const dry = io(root)
  await initCommand({ update: true, 'dry-run': true }, [], dry)
  assert.match(said(dry), /^\+ {2}\/\/ serverGlobals — /m)
  assert.equal(fs.readFileSync(configOf(root), 'utf8'), cut)
  const wet = io(root)
  await initCommand({ update: true }, [], wet)
  assert.equal(fs.readFileSync(configOf(root), 'utf8'), full)
  assert.match(said(wet), /added 1 field\(s\), commented out: serverGlobals/)
  const again = io(root)
  await initCommand({ update: true }, [], again)
  assert.match(said(again), /nothing to add/)
})

// Final review (Plan 8): an env added on one line (a common shape) has no lines to put field blocks on. Say so
// once, by name, never list the fields it already sets, and don't claim nothing is missing.
test('--update names an env written on one line once, and lists none of its fields', async () => {
  const root = project()
  await initCommand({ write: answers(MIN) }, [], io(root))
  const text = fs.readFileSync(configOf(root), 'utf8')
  assert.ok(text.includes('\n    }\n  }'), 'the local env closes, then envs')
  const oneLine = text.replace('\n    }\n  }', "\n    },\n    staging: { url: 'https://staging.example.com/' }\n  }")
  fs.writeFileSync(configOf(root), oneLine)
  const x = io(root)
  await initCommand({ update: true }, [], x)
  const warnings = x.lines.filter((l) => l.includes('⚠'))
  assert.equal(warnings.length, 1, said(x))
  assert.match(warnings[0], /envs\.staging is written on one line/)
  assert.doesNotMatch(said(x), /envs\.staging\.url/)
  assert.doesNotMatch(said(x), /nothing to add: every field/)
  assert.equal(fs.readFileSync(configOf(root), 'utf8'), oneLine)
})

test('--update refuses a hand-written config and names --suggest', async () => {
  const root = project({ '.sidekick/config.js': 'module.exports = { defaultEnv: "local", envs: { local: { url: "http://localhost:3000/" } } }\n' })
  await assert.rejects(initCommand({ update: true }, [], io(root)), /not written by `sidekick init`.*--suggest/)
})

test('--suggest writes config.suggested.js beside an untouched config.js, with the answers merged over it', async () => {
  const hand = 'module.exports = { name: "Mine", defaultEnv: "local", envs: { local: { url: "http://localhost:3000/" } } }\n'
  const root = project({ '.sidekick/config.js': hand })
  const x = io(root)
  await initCommand({ suggest: answers({ probes: ['sidekick:redux'] }) }, [], x)
  assert.equal(fs.readFileSync(configOf(root), 'utf8'), hand)
  const suggested = path.join(root, '.sidekick', 'config.suggested.js')
  assert.deepEqual(require(suggested), { name: 'Mine', defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/' } }, probes: ['sidekick:redux'] })
  assert.match(said(x), /^\+\+\+ \.sidekick\/config\.suggested\.js$/m)
})

test('--fields lists every schema field and the catalogue', async () => {
  const x = io(project())
  await initCommand({ fields: true }, [], x)
  for (const f of FIELDS) assert.ok(said(x).includes(`  ${f.path}  (`), f.path)
  assert.match(said(x), /catalogue probes: 'sidekick:next-router', 'sidekick:redux'/)
})

// Review Focus 5
test('--eject copies the probe byte for byte and switches its entry, in either quote style', async () => {
  for (const q of ["'", '"']) {
    const cat = catalogue()
    const root = project({ '.sidekick/config.js': `module.exports = { probes: [${q}sidekick:redux${q}, ${q}./probes/own.js${q}] }\n` })
    await initCommand({ eject: 'redux' }, [], io(root, cat))
    assert.equal(fs.readFileSync(path.join(root, '.sidekick/probes/redux.js'), 'utf8'), fs.readFileSync(path.join(cat, 'redux.js'), 'utf8'))
    assert.equal(fs.readFileSync(configOf(root), 'utf8'), `module.exports = { probes: [${q}./probes/redux.js${q}, ${q}./probes/own.js${q}] }\n`)
  }
})

test('--eject never overwrites, says when it cannot switch the entry, and refuses an unknown name', async () => {
  const cat = catalogue()
  const root = project({ '.sidekick/probes/redux.js': 'mine', '.sidekick/config.js': "module.exports = { probes: ['sidekick:redux'] }\n" })
  await assert.rejects(initCommand({ eject: 'redux' }, [], io(root, cat)), /already exists — not overwritten/)
  assert.equal(fs.readFileSync(path.join(root, '.sidekick/probes/redux.js'), 'utf8'), 'mine')
  const twice = project({ '.sidekick/config.js': "module.exports = { probes: ['sidekick:redux', 'sidekick:redux'] }\n" })
  const x = io(twice, cat)
  await initCommand({ eject: 'redux' }, [], x)
  assert.match(said(x), /names sidekick:redux 2 times — switch it to '\.\/probes\/redux\.js' by hand/)
  await assert.rejects(initCommand({ eject: 'mobx' }, [], io(project(), cat)), /no catalogue probe "mobx" — one of: next-router, redux/)
})

test('--skeleton writes a probe and a test that passes, and never overwrites', async () => {
  const root = project()
  await initCommand({ skeleton: 'chat-session', keys: 'sessionId,messages' }, [], io(root))
  const run = spawnSync(process.execPath, ['--test', path.join(root, '.sidekick/probes/chat-session.test.js')], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  await assert.rejects(initCommand({ skeleton: 'chat-session', keys: 'a' }, [], io(root)), /already exists/)
  await assert.rejects(initCommand({ skeleton: 'Chat', keys: 'a' }, [], io(project())), /lowercase/)
  await assert.rejects(initCommand({ skeleton: 'chat', keys: 'a-b' }, [], io(project())), /--keys/)
})

test('--scan --json prints the scan with its proposal', async () => {
  const root = project({ 'package.json': JSON.stringify({ name: 'x', scripts: { dev: 'next dev' }, dependencies: { next: '14.2.35', react: '18.2.0' } }) })
  const x = io(root)
  await initCommand({ scan: true, json: true }, [], x)
  assert.equal(JSON.parse(said(x)).proposal.config.envs.local.url, 'http://localhost:3000/')
})

test('init is wired into the CLI, needs no bridge and starts none', async () => {
  const { COMMANDS, HELP, appliesPanelFlags } = require('../sidekick')
  assert.equal(typeof COMMANDS.init, 'function')
  assert.match(HELP, /^ {2}init {13}\S/m)
  assert.equal(appliesPanelFlags('init'), false)
  const env = { ...process.env, SIDEKICK_PORT: '4693', SIDEKICK_STATE_DIR: tmp('sk-state-') }
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'sidekick.js'), 'init', '--fields'], { encoding: 'utf8', env })
  assert.equal(run.status, 0, run.stderr)
  const answered = await fetch('http://127.0.0.1:4693/health').then(() => true, () => false)
  assert.equal(answered, false, 'no bridge on the port init ran with')
})
