// plugins/sidekick/cli/launch/playwright.js
// Where Playwright comes from: Sidekick's own copy, never the project's (spec 2026-10-15 §5). A plugin has
// no install step, so `launch` installs one pinned playwright-core (package.json → sidekick.playwrightCoreVersion)
// and its Chromium under the state dir, once per pin, with its own browsers folder. The browser must be
// Playwright's own Chromium: branded Chrome 137+ ignores --load-extension, so the extension would never load.
// SIDEKICK_PLAYWRIGHT=<a playwright-core directory> replaces all of it, for plugin development.
'use strict'
const fs = require('fs')
const path = require('path')
const { createRequire } = require('module')
const { execFileSync } = require('child_process')
const { STATE_DIR } = require('../../bridge/state')
const { env } = require('../../bridge/env')

const RUNTIME_DIR = path.join(STATE_DIR, 'runtime')
const BROWSERS_DIR = path.join(RUNTIME_DIR, 'browsers')
const PLAYWRIGHT_CORE_VERSION = require('../../package.json').sidekick.playwrightCoreVersion
// Written only once both install steps have succeeded, so a download cut off halfway leaves none.
const STAMP = 'installed.json'

const browsersDir = (runtimeDir) => path.join(runtimeDir, 'browsers')
const defaultRequireFrom = (dir, name) => createRequire(path.join(dir, 'package.json'))(name)
const defaultRequireDir = (dir) => require(dir)

function readStamp(runtimeDir, fsImpl = fs) {
  try {
    return JSON.parse(fsImpl.readFileSync(path.join(runtimeDir, STAMP), 'utf8'))
  } catch {
    return null
  }
}

function loadOverride(dir, { requireDir, fsImpl }) {
  const refuse = (why) => new Error(`[sidekick] SIDEKICK_PLAYWRIGHT=${dir} is not a playwright-core directory: ${why}`)
  let loaded
  try {
    loaded = requireDir(dir)
  } catch (e) {
    throw refuse(e.message)
  }
  if (!loaded || !loaded.chromium) throw refuse('it has no chromium')
  let version = 'unknown'
  try {
    version = JSON.parse(fsImpl.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || version
  } catch {}
  return { chromium: loaded.chromium, version, source: `playwright-core ${version} from SIDEKICK_PLAYWRIGHT (${dir})` }
}

// The stamp decides, not node_modules: no stamp, or another version's, loads nothing, so a stale copy never
// enters the require cache (a reinstall in this process could not replace it).
function resolvePlaywright({
  runtimeDir = RUNTIME_DIR, version = PLAYWRIGHT_CORE_VERSION, override = env('PLAYWRIGHT'),
  requireFrom = defaultRequireFrom, requireDir = defaultRequireDir, fsImpl = fs, envImpl = process.env
} = {}) {
  if (override) return loadOverride(override, { requireDir, fsImpl })
  const stamp = readStamp(runtimeDir, fsImpl)
  if (!stamp || stamp.playwrightCore !== version) return null
  // Read when playwright-core loads, so it must be set first. Ours wins over a user's own setting.
  envImpl.PLAYWRIGHT_BROWSERS_PATH = browsersDir(runtimeDir)
  let loaded
  try {
    loaded = requireFrom(runtimeDir, 'playwright-core')
  } catch {
    return null
  }
  if (!loaded || !loaded.chromium) return null
  return { chromium: loaded.chromium, version, source: `playwright-core ${version} from ${runtimeDir}` }
}

// How to run `npm <args>`. npm's own CLI script, run by the node already running Sidekick, comes first: no
// PATH needed (Claude Code started from the macOS Dock has none with npm on it), and no npm.cmd, which on
// Windows execFile can neither find nor run without a shell. Node ships it beside itself: <dir>/node_modules
// on Windows, <dir>/../lib/node_modules elsewhere (nvm, Homebrew, Volta, the installers). Otherwise `npm`
// from PATH; on Windows through cmd.exe, which knows npm.cmd. The args are fixed words, never user input.
function npmCommand(args, { nodePath = process.execPath, platform = process.platform, exists = fs.existsSync, env = process.env } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const dir = p.dirname(nodePath)
  for (const cli of [p.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), p.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]) {
    if (exists(cli)) return { cmd: nodePath, args: [cli, ...args] }
  }
  if (platform !== 'win32') return { cmd: 'npm', args }
  return { cmd: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', ['npm', ...args].join(' ')] }
}

function installRuntime({
  runtimeDir = RUNTIME_DIR, version = PLAYWRIGHT_CORE_VERSION, exec = execFileSync, fsImpl = fs,
  envImpl = process.env, nodePath = process.execPath, platform = process.platform, log = () => {}
} = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(String(version))) throw new Error(`[sidekick] not a Playwright version: ${version}`)
  fsImpl.mkdirSync(runtimeDir, { recursive: true })
  const stampFile = path.join(runtimeDir, STAMP)
  fsImpl.rmSync(stampFile, { force: true })
  const pkg = path.join(runtimeDir, 'package.json')
  if (!fsImpl.existsSync(pkg)) fsImpl.writeFileSync(pkg, JSON.stringify({ private: true }, null, 2))
  const browsers = browsersDir(runtimeDir)
  try {
    log(`[sidekick] installing playwright-core@${version} into ${runtimeDir} (once)`)
    const npm = npmCommand(['install', '--no-audit', '--no-fund', `playwright-core@${version}`], { nodePath, platform, exists: (f) => fsImpl.existsSync(f), env: envImpl })
    exec(npm.cmd, npm.args, { cwd: runtimeDir, stdio: 'inherit', windowsHide: true })
    log(`[sidekick] downloading its Chromium into ${browsers} (once)`)
    exec(nodePath, [path.join(runtimeDir, 'node_modules', 'playwright-core', 'cli.js'), 'install', 'chromium'],
      { cwd: runtimeDir, stdio: 'inherit', windowsHide: true, env: { ...envImpl, PLAYWRIGHT_BROWSERS_PATH: browsers } })
  } catch (e) {
    throw new Error(
      `[sidekick] installing Playwright failed: ${e.message}\n` +
      '  Usual causes: no network, a proxy (set HTTPS_PROXY), or an npm registry that needs auth (~/.npmrc).\n' +
      '  Retry with: sidekick setup-browser'
    )
  }
  fsImpl.writeFileSync(stampFile, JSON.stringify({ playwrightCore: version, browsersPath: browsers, installedAt: new Date().toISOString() }, null, 2))
}

function getChromium({
  install = false, runtimeDir = RUNTIME_DIR, version = PLAYWRIGHT_CORE_VERSION, override = env('PLAYWRIGHT'),
  requireFrom, requireDir, exec, fsImpl = fs, envImpl = process.env, nodePath, log = () => {}
} = {}) {
  const opts = { runtimeDir, version, override, requireFrom, requireDir, fsImpl, envImpl }
  const found = resolvePlaywright(opts)
  if (found) return found
  if (!install) {
    const stamp = readStamp(runtimeDir, fsImpl)
    throw new Error(stamp
      ? `[sidekick] Sidekick's Playwright is ${stamp.playwrightCore}; this Sidekick needs ${version}. Run \`sidekick setup-browser\` (launch does it by itself).`
      : `[sidekick] Sidekick's Playwright is not installed in ${runtimeDir}. Run \`sidekick setup-browser\` once (launch does it by itself).`)
  }
  installRuntime({ runtimeDir, version, exec, fsImpl, envImpl, nodePath, log })
  const installed = resolvePlaywright(opts)
  if (!installed) throw new Error(`[sidekick] installed playwright-core@${version} into ${runtimeDir} but could not load it`)
  return installed
}

module.exports = { resolvePlaywright, getChromium, installRuntime, npmCommand, RUNTIME_DIR, BROWSERS_DIR, STAMP, PLAYWRIGHT_CORE_VERSION }
