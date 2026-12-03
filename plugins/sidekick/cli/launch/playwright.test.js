'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { resolvePlaywright, getChromium, installRuntime, npmCommand, PLAYWRIGHT_CORE_VERSION, RUNTIME_DIR, BROWSERS_DIR, STAMP } = require('./playwright')
const { STATE_DIR } = require('../../bridge/state')

const RT = '/home/.claude-sidekick/runtime'
const BROWSERS = path.join(RT, 'browsers')
const STAMP_FILE = path.join(RT, STAMP)
const PIN = PLAYWRIGHT_CORE_VERSION

// An in-memory fs: only what playwright.js touches.
function memFs(files = {}) {
  const f = { ...files }
  return {
    files: f,
    readFileSync: (p) => {
      if (!(p in f)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
      return f[p]
    },
    writeFileSync: (p, s) => { f[p] = String(s) },
    existsSync: (p) => p in f,
    mkdirSync: () => {},
    rmSync: (p) => { delete f[p] }
  }
}
const stamp = (version) => ({ [STAMP_FILE]: JSON.stringify({ playwrightCore: version }) })

// requireFrom(dir, name) is the only way the resolver loads the runtime copy. It records every ask.
function fakeRequire(available) {
  const asked = []
  const fn = (dir, name) => {
    asked.push(`${dir}::${name}`)
    if (!(`${dir}::${name}` in available)) throw Object.assign(new Error(`Cannot find module '${name}'`), { code: 'MODULE_NOT_FOUND' })
    return available[`${dir}::${name}`]
  }
  fn.asked = asked
  return fn
}
const core = (label) => ({ chromium: { label } })
const rtCore = (label = 'rt') => ({ [`${RT}::playwright-core`]: core(label) })

test('the runtime and browsers dirs live under the state dir, and the pin is 1.64.1', () => {
  assert.equal(RUNTIME_DIR, path.join(STATE_DIR, 'runtime'))
  assert.equal(BROWSERS_DIR, path.join(STATE_DIR, 'runtime', 'browsers'))
  assert.equal(PIN, '1.64.1')
})

test("a stamped install of the pin loads from the runtime dir — and nothing else is ever asked", () => {
  const requireFrom = fakeRequire(rtCore())
  const found = resolvePlaywright({ runtimeDir: RT, override: null, requireFrom, fsImpl: memFs(stamp(PIN)), envImpl: {} })
  assert.equal(found.chromium.label, 'rt')
  assert.equal(found.version, PIN)
  assert.equal(found.source, `playwright-core ${PIN} from ${RT}`)
  assert.deepEqual(requireFrom.asked, [`${RT}::playwright-core`])
})

// Review Focus 1
test("Sidekick's browsers folder wins over a PLAYWRIGHT_BROWSERS_PATH the user set for their own Playwright", () => {
  const envImpl = { PLAYWRIGHT_BROWSERS_PATH: '/Users/me/pw-browsers' }
  resolvePlaywright({ runtimeDir: RT, override: null, requireFrom: fakeRequire(rtCore()), fsImpl: memFs(stamp(PIN)), envImpl })
  assert.equal(envImpl.PLAYWRIGHT_BROWSERS_PATH, BROWSERS)
})

// Review Focus 3: every install made before this change (1.37, no stamp), and every pin bump
test('no stamp, or a stamp of another version, loads nothing — a stale copy never enters the require cache', () => {
  for (const files of [{}, stamp('1.37.0')]) {
    const requireFrom = fakeRequire(rtCore())
    assert.equal(resolvePlaywright({ runtimeDir: RT, override: null, requireFrom, fsImpl: memFs(files), envImpl: {} }), null)
    assert.deepEqual(requireFrom.asked, [])
  }
})

test('without install, get says what to run — naming both versions when the pin moved', () => {
  const opts = { runtimeDir: RT, override: null, requireFrom: fakeRequire({}), envImpl: {} }
  assert.throws(() => getChromium({ ...opts, fsImpl: memFs({}) }), /not installed[\s\S]*sidekick setup-browser/)
  assert.throws(() => getChromium({ ...opts, fsImpl: memFs(stamp('1.37.0')) }), /1\.37\.0[\s\S]*1\.64\.1[\s\S]*sidekick setup-browser/)
})

test('install: true installs the pin and its Chromium into the browsers folder, stamps it, then loads it', () => {
  const fsImpl = memFs({})
  const available = {}
  const calls = []
  const exec = (cmd, args, opts) => {
    calls.push({ cmd: path.basename(cmd), args, cwd: opts.cwd, browsers: opts.env && opts.env.PLAYWRIGHT_BROWSERS_PATH })
    if (args[1] === 'install' && args[2] === 'chromium') Object.assign(available, rtCore('fresh'))
  }
  const found = getChromium({ runtimeDir: RT, override: null, install: true, requireFrom: fakeRequire(available), exec, fsImpl, envImpl: {}, nodePath: '/bin/node' })
  assert.equal(found.chromium.label, 'fresh')
  assert.equal(calls[0].cmd, 'npm')
  assert.deepEqual(calls[0].args, ['install', '--no-audit', '--no-fund', `playwright-core@${PIN}`])
  assert.equal(calls[0].cwd, RT)
  assert.equal(calls[1].cmd, 'node')
  assert.deepEqual(calls[1].args, [path.join(RT, 'node_modules', 'playwright-core', 'cli.js'), 'install', 'chromium'])
  assert.equal(calls[1].browsers, BROWSERS)
  const written = JSON.parse(fsImpl.files[STAMP_FILE])
  assert.equal(written.playwrightCore, PIN)
  assert.equal(written.browsersPath, BROWSERS)
})

// Review Focus 2 and 4
test('a failed step leaves no stamp, and the error names the usual causes and the retry', () => {
  for (const failAt of ['npm', 'node']) {
    const fsImpl = memFs(stamp('1.37.0'))
    const exec = (cmd) => { if (path.basename(cmd) === failAt) throw new Error(`${failAt} exited 1`) }
    assert.throws(() => installRuntime({ runtimeDir: RT, exec, fsImpl, envImpl: {}, nodePath: '/bin/node' }), (e) =>
      /installing Playwright failed/.test(e.message) && /HTTPS_PROXY/.test(e.message) &&
      /\.npmrc/.test(e.message) && /sidekick setup-browser/.test(e.message))
    assert.equal(STAMP_FILE in fsImpl.files, false, `no stamp after a failed ${failAt} step`)
  }
})

test('installRuntime writes a package.json first, so npm installs into the runtime dir', () => {
  const fsImpl = memFs({})
  installRuntime({ runtimeDir: RT, exec: () => {}, fsImpl, envImpl: {} })
  assert.ok(path.join(RT, 'package.json') in fsImpl.files)
})

// Review Focus 5
test('SIDEKICK_PLAYWRIGHT loads that playwright-core, needs no stamp, and leaves the browsers path alone', () => {
  const dir = '/dev/pw-1.62'
  const envImpl = {}
  const found = resolvePlaywright({
    runtimeDir: RT, override: dir, requireDir: (d) => (d === dir ? core('override') : null),
    fsImpl: memFs({ [path.join(dir, 'package.json')]: JSON.stringify({ version: '1.62.0' }) }), envImpl
  })
  assert.equal(found.chromium.label, 'override')
  assert.equal(found.version, '1.62.0')
  assert.equal(found.source, `playwright-core 1.62.0 from SIDEKICK_PLAYWRIGHT (${dir})`)
  assert.equal(envImpl.PLAYWRIGHT_BROWSERS_PATH, undefined)
})

test('a SIDEKICK_PLAYWRIGHT that is not a playwright-core fails naming the variable — never a quiet fallback', () => {
  const opts = { runtimeDir: RT, install: true, fsImpl: memFs(stamp(PIN)), envImpl: {}, requireFrom: fakeRequire(rtCore()) }
  assert.throws(() => getChromium({ ...opts, override: '/nope', requireDir: () => { throw new Error("Cannot find module '/nope'") } }),
    /SIDEKICK_PLAYWRIGHT=\/nope is not a playwright-core directory/)
  assert.throws(() => getChromium({ ...opts, override: '/empty', requireDir: () => ({}) }),
    /SIDEKICK_PLAYWRIGHT=\/empty is not a playwright-core directory/)
})

// npm on Windows is npm.cmd, which execFile neither finds nor runs without a shell; and Claude Code started
// from the macOS Dock has no npm on PATH. npm's own CLI, run by the node already running, needs neither.
test('npmCommand: npm-cli.js beside node first (Windows and Unix layouts), then npm (cmd.exe on Windows)', () => {
  const args = ['install', 'playwright-core@1.2.3']
  const has = (file) => (f) => f === file
  assert.deepEqual(npmCommand(args, { nodePath: 'C:\\Program Files\\nodejs\\node.exe', platform: 'win32', exists: has('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js') }),
    { cmd: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', ...args] })
  assert.deepEqual(npmCommand(args, { nodePath: '/n/v22/bin/node', platform: 'darwin', exists: has('/n/v22/lib/node_modules/npm/bin/npm-cli.js') }),
    { cmd: '/n/v22/bin/node', args: ['/n/v22/lib/node_modules/npm/bin/npm-cli.js', ...args] })
  assert.deepEqual(npmCommand(args, { nodePath: '/n/node', platform: 'darwin', exists: () => false }), { cmd: 'npm', args })
  assert.deepEqual(npmCommand(args, { nodePath: 'C:\\n\\node.exe', platform: 'win32', exists: () => false, env: { ComSpec: 'C:\\W\\cmd.exe' } }),
    { cmd: 'C:\\W\\cmd.exe', args: ['/d', '/s', '/c', 'npm install playwright-core@1.2.3'] })
})

test('installRuntime runs npm through npmCommand, hidden on Windows, and refuses a version that is not one', () => {
  const fsImpl = memFs({ '/n/lib/node_modules/npm/bin/npm-cli.js': '' })
  const calls = []
  installRuntime({ runtimeDir: RT, exec: (cmd, args, opts) => calls.push({ cmd, args, hide: opts.windowsHide }), fsImpl, envImpl: {}, nodePath: '/n/bin/node', platform: 'darwin' })
  assert.equal(calls[0].cmd, '/n/bin/node')
  assert.deepEqual(calls[0].args.slice(0, 2), ['/n/lib/node_modules/npm/bin/npm-cli.js', 'install'])
  assert.ok(calls.every((c) => c.hide === true))
  assert.throws(() => installRuntime({ runtimeDir: RT, version: '1.0.0 && calc', exec: () => {}, fsImpl, envImpl: {} }), /not a Playwright version/)
})
