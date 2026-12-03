'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const b = require('./browser')

test('needsAuthHeaders: exact origin match against authOrigins only', () => {
  const auth = ['https://app.test']
  assert.equal(b.needsAuthHeaders('https://app.test/api/x', auth), true)
  assert.equal(b.needsAuthHeaders('https://app.test:8443/api/x', auth), false)
  assert.equal(b.needsAuthHeaders('https://cdn.app.test/x.js', auth), false)
  assert.equal(b.needsAuthHeaders('https://sso.test/login', auth), false)
  assert.equal(b.needsAuthHeaders('not a url', auth), false)
  assert.equal(b.needsAuthHeaders('https://app.test/x', []), false)
})

function fakeChromium() {
  const seen = { routes: [], goto: [], closeHandlers: [], order: [], initScripts: [] }
  const page = {
    goto: async (u, o) => { seen.order.push('goto'); seen.goto.push([u, o.waitUntil]) },
    addInitScript: async (script, arg) => { seen.order.push('addInitScript'); seen.initScripts.push(script); (seen.initArgs = seen.initArgs || []).push(arg) }
  }
  const context = {
    route: async (matcher, handler) => seen.routes.push({ matcher, handler }),
    grantPermissions: async (permissions, opts) => (seen.grants = seen.grants || []).push({ permissions, ...opts }),
    pages: () => [page],
    newPage: async () => page,
    on: (ev, fn) => { if (ev === 'close') seen.closeHandlers.push(fn) },
    newCDPSession: async (target) => ({ send: async (method, params) => { (seen.cdp = seen.cdp || []).push({ target, method, params }); return {} } })
  }
  return {
    seen, page,
    chromium: { launchPersistentContext: async (dir, opts) => { seen.launch = { dir, opts }; return context } }
  }
}

test('openBrowser loads the extension under a persistent profile, maximised, and opens the URL', async () => {
  const f = fakeChromium()
  const { page } = await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/ext', profileDir: '/prof', onDisconnect: () => {} })
  assert.equal(page, f.page)
  assert.equal(f.seen.launch.dir, '/prof')
  assert.equal(f.seen.launch.opts.headless, false)
  assert.equal(f.seen.launch.opts.viewport, null)
  assert.deepEqual(f.seen.launch.opts.args, ['--start-maximized', '--disable-extensions-except=/ext', '--load-extension=/ext', `--disable-features=${b.DISABLED_FEATURES.join(',')}`])
  // One --disable-features carrying Playwright's list as well: Chromium keeps only the last one it is given.
  const features = f.seen.launch.opts.args.find((a) => a.startsWith('--disable-features=')).split('=')[1].split(',')
  assert.ok(features.includes('LocalNetworkAccessChecks'))
  for (const name of b.PLAYWRIGHT_DISABLED_FEATURES) assert.ok(features.includes(name), name)
  // No context-wide permissions: Playwright's `permissions` grants the listed ones and denies every other
  // (clipboard, geolocation, notifications…) on every origin, so the user's app would break silently.
  assert.equal(f.seen.launch.opts.permissions, undefined)
  assert.deepEqual(f.seen.goto, [['https://app.test/', 'domcontentloaded']])
  assert.equal(f.seen.closeHandlers.length, 1)
})

test('openBrowser hands downloads back to Chromium, so a download keeps its name and lands in Downloads', async () => {
  // Playwright's default (acceptDownloads) saves every download under a UUID in a temp folder it
  // deletes on close — the panel's download buttons produced nothing a person could find.
  const f = fakeChromium()
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/ext', profileDir: '/prof' })
  assert.deepEqual(f.seen.cdp, [{ target: f.page, method: 'Browser.setDownloadBehavior', params: { behavior: 'default' } }])
})

test('useChromiumDownloads: a CDP failure is logged, never fatal to the launch', async () => {
  const logs = []
  const context = { newCDPSession: async () => { throw new Error('no CDP here') } }
  assert.equal(await b.useChromiumDownloads(context, {}, { log: (m) => logs.push(m) }), false)
  assert.match(logs[0], /downloads stay with Playwright.*no CDP here/)
})

test('no headers → no route at all (normal caching for no-auth sessions)', async () => {
  const f = fakeChromium()
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/e', profileDir: '/p', headers: {} })
  assert.equal(f.seen.routes.length, 0)
  assert.equal(f.seen.grants, undefined, 'nothing fulfilled, nothing granted')
})

// Chromium 15x Local Network Access: a document the auth route fulfils has no address space, so its loopback
// requests are refused. Only those origins get the permission. See browser.engine.test.js.
test('the auth route grants local-network-access to each auth origin, and to nothing else', async () => {
  const f = fakeChromium()
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/e', profileDir: '/p', headers: { authorization: 'Bearer X' }, authOrigins: ['https://app.test', 'https://api.test'] })
  assert.deepEqual(f.seen.grants, [
    { permissions: ['local-network-access'], origin: 'https://app.test' },
    { permissions: ['local-network-access'], origin: 'https://api.test' }
  ])
})

// Headed Chromium 1248 refuses the grant ("Permission can't be granted in current context"); headless accepts it.
test('a refused local-network-access grant is logged, and the auth route still installs', async () => {
  const f = fakeChromium()
  const logs = []
  const context = await f.chromium.launchPersistentContext()
  context.grantPermissions = async () => { throw new Error("browserContext.grantPermissions: Protocol error (Browser.grantPermissions): Permission can't be granted in current context.") }
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/e', profileDir: '/p', headers: { authorization: 'Bearer X' }, authOrigins: ['https://app.test'], log: (m) => logs.push(m) })
  assert.equal(f.seen.routes.length, 1)
  assert.match(logs.join('\n'), /local-network-access not granted to https:\/\/app\.test: .*can't be granted/)
})

test('headers reach authOrigins only — never asset origins, SSO or third parties', async () => {
  const f = fakeChromium()
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/e', profileDir: '/p', headers: { authorization: 'Bearer X' }, authOrigins: ['https://api.test'] })
  assert.equal(f.seen.routes.length, 1)
  const { matcher, handler } = f.seen.routes[0]
  assert.equal(matcher(new URL('https://api.test/v1')), true)
  assert.equal(matcher(new URL('https://app.test/')), false)
  assert.equal(matcher(new URL('http://localhost:3001/static/js/x.js')), false)
  // Fetched with redirects off and fulfilled as-is (browser.engine.test.js shows why, in a real engine).
  let fetched
  let fulfilled
  const response = { status: 302 }
  await handler({
    request: () => ({ headers: () => ({ accept: '*/*' }) }),
    fetch: async (o) => { fetched = o; return response },
    fulfill: async (o) => { fulfilled = o }
  })
  assert.deepEqual(fetched, { headers: { accept: '*/*', authorization: 'Bearer X' }, maxRedirects: 0 })
  assert.equal(fulfilled.response, response)
  let aborted
  await handler({ request: () => ({ headers: () => ({}) }), fetch: async () => { throw new Error('ECONNREFUSED') }, abort: async (why) => { aborted = why } })
  assert.equal(aborted, 'failed', 'an unreachable server fails the request rather than hanging it')
})

test('findProfileOwnerPids parses pgrep output, and nothing found is []', async () => {
  const run = (out, err) => (cmd, args, cb) => cb(err, out)
  assert.deepEqual(await b.findProfileOwnerPids('/p', { execFileImpl: run('12\n 34 \n\n') }), [12, 34])
  assert.deepEqual(await b.findProfileOwnerPids('/p', { execFileImpl: run('', new Error('no match')) }), [])
})

test('closeExistingProfileOwner: SIGTERM, wait, SIGKILL a straggler; no-op when nothing holds it', async () => {
  assert.equal(await b.closeExistingProfileOwner({ profileDir: '/p', execFileImpl: (c, a, cb) => cb(new Error('none')) }), false)
  const kills = []
  let alive = true
  const result = await b.closeExistingProfileOwner({
    profileDir: '/p', waitMs: 5, pollIntervalMs: 1, sleepImpl: async () => {},
    execFileImpl: (c, a, cb) => cb(alive ? null : new Error('none'), alive ? '42\n' : ''),
    killImpl: (pid, sig) => { kills.push([pid, sig]); if (sig === 'SIGKILL') alive = false }
  })
  assert.equal(result, true)
  assert.deepEqual(kills, [[42, 'SIGTERM'], [42, 'SIGKILL']])
})

test('prepareProfile clears the cached service worker whenever the stamp changed — including a profile with none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-prof-'))
  const swDir = path.join(dir, 'Default', 'Service Worker')
  const cookies = path.join(dir, 'Default', 'Cookies')
  const cache = () => fs.mkdirSync(path.join(swDir, 'ScriptCache'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true })
  fs.writeFileSync(cookies, 'keep me')

  assert.deepEqual(b.prepareProfile({ profileDir: dir, version: '0.25.0+aaa' }), { cleared: false }, 'a fresh profile: nothing cached')
  cache()
  assert.deepEqual(b.prepareProfile({ profileDir: dir, version: '0.25.0+aaa' }), { cleared: false }, 'same code')
  assert.deepEqual(b.prepareProfile({ profileDir: dir, version: '0.25.0+bbb' }), { cleared: true }, 'same version, other code')
  assert.equal(fs.existsSync(swDir), false)
  assert.equal(fs.readFileSync(cookies, 'utf8'), 'keep me', 'logins survive')
  assert.equal(fs.readFileSync(path.join(dir, b.VERSION_MARKER), 'utf8'), '0.25.0+bbb')

  // A profile migrate-state brought over from dev-chat: same extension id, its worker cached, no stamp.
  fs.rmSync(path.join(dir, b.VERSION_MARKER))
  cache()
  assert.deepEqual(b.prepareProfile({ profileDir: dir, version: '0.25.0+bbb' }), { cleared: true })
})

// Carried from Plan 2's review: pgrep -f takes a regex, so a profile path with `.` or `+` matched other
// paths, and `/p/profile` matched `/p/profile-old`. The pattern starts with `--`, so it goes after `--`:
// macOS pgrep otherwise rejects it as an option (exit 2), and every profile would look unowned.
test('findProfileOwnerPids anchors and escapes the profile path', async () => {
  let args = null
  await b.findProfileOwnerPids('/a.b/pro+file', { execFileImpl: (cmd, a, cb) => { args = a; cb(null, '') } })
  assert.deepEqual(args, ['-f', '--', '--user-data-dir=/a\\.b/pro\\+file( |$)'])
})

// The pattern must work against the real pgrep, not just look right: a node process carrying the flag.
test('findProfileOwnerPids finds a real process by its exact profile, not by a prefix', { skip: process.platform === 'win32' }, async (t) => {
  const { spawn } = require('child_process')
  const dir = path.join(os.tmpdir(), `sk-pgrep-${process.pid}.x+y`)
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '--', `--user-data-dir=${dir}`, '--other'], { stdio: 'ignore' })
  t.after(() => child.kill())
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(await b.findProfileOwnerPids(dir), [child.pid])
  assert.deepEqual(await b.findProfileOwnerPids(dir.slice(0, -2)), [], 'a prefix of the path is another profile')
})

test('installAuthRoute notes route start and end around route.fetch', async () => {
  const routeTiming = require('../../bridge/route-timing')
  let clock = 1000
  let handler
  const context = { grantPermissions: async () => {}, route: async (matcher, fn) => { handler = fn } }
  await b.installAuthRoute(context, { headers: { authorization: 'Bearer X' }, authOrigins: ['https://api.test'], now: () => clock })
  const request = { headers: () => ({}) }
  await handler({
    request: () => request,
    fetch: async () => { clock += 25; return { status: 200 } },
    fulfill: async () => {}
  })
  assert.deepEqual(routeTiming.of(request), { start: 1000, end: 1025 })
})

test('openBrowser marks its page before the first goto', async () => {
  const f = fakeChromium()
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/ext', profileDir: '/prof' })
  assert.deepEqual(f.seen.order, ['addInitScript', 'goto'])
  assert.equal(f.seen.initScripts[0], b.LAUNCHER_MARK)
  const win = {}
  new Function('globalThis', `(${b.LAUNCHER_MARK})()`)(win)
  assert.equal(win.__SIDEKICK_LAUNCHER_PAGE__, true)
})

// Plan 17 ruling 16: Settings → Screen recording off reaches the page before any of its scripts.
test('openBrowser with replayOff adds the flag before goto', async () => {
  const f = fakeChromium()
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/ext', profileDir: '/prof', replayOff: true })
  assert.deepEqual(f.seen.order, ['addInitScript', 'addInitScript', 'goto'])
  assert.equal(f.seen.initScripts[1], b.REPLAY_FLAG)
  assert.equal(f.seen.initArgs[1], true)
  const win = {}
  new Function('globalThis', 'arg', `(${b.REPLAY_FLAG})(arg)`)(win, true)
  assert.equal(win.__SIDEKICK_REPLAY_OFF__, true)
})

test('openBrowser without replayOff adds no flag script', async () => {
  const f = fakeChromium()
  await b.openBrowser({ chromium: f.chromium, url: 'https://app.test/', extensionPath: '/ext', profileDir: '/prof' })
  assert.deepEqual(f.seen.order, ['addInitScript', 'goto'])
  assert.ok(!f.seen.initScripts.includes(b.REPLAY_FLAG))
})


// Windows has no pgrep: the profile's owner is found in the process table, by its --user-data-dir argument.
test('ownsProfile: the exact profile, any case or slash, quoted or not; never a longer path', () => {
  const dir = 'C:\\Users\\Jo Smith\\.claude-sidekick\\profile'
  assert.equal(b.ownsProfile(`"C:\\pw\\chrome.exe" --no-first-run "--user-data-dir=${dir}" --remote-debugging-pipe`, dir), true)
  assert.equal(b.ownsProfile(`chrome.exe --user-data-dir=${dir.toLowerCase()} --x`, dir), true)
  assert.equal(b.ownsProfile(`chrome.exe --user-data-dir=${dir.replace(/\\/g, '/')}`, dir), true)
  assert.equal(b.ownsProfile(`chrome.exe --user-data-dir=${dir}-old --x`, dir), false)
  assert.equal(b.ownsProfile(`chrome.exe --user-data-dir=${dir}\\sub`, dir), false)
  assert.equal(b.ownsProfile('node.exe sidekick.js launch', dir), false)
})

test('findProfileOwnerPids on Windows reads the process table, and a failed read is []', async () => {
  const rows = [
    { pid: 10, ppid: 1, commandLine: 'chrome.exe "--user-data-dir=C:\\p\\profile"' },
    { pid: 11, ppid: 10, commandLine: 'chrome.exe --type=renderer "--user-data-dir=C:\\p\\profile"' },
    { pid: 12, ppid: 1, commandLine: 'chrome.exe "--user-data-dir=C:\\p\\profile-old"' }
  ]
  assert.deepEqual(await b.findProfileOwnerPids('C:\\p\\profile', { platform: 'win32', listProcessesImpl: async () => rows }), [10, 11])
  assert.deepEqual(await b.findProfileOwnerPids('C:\\p\\profile', { platform: 'win32', listProcessesImpl: async () => { throw new Error('no powershell') } }), [])
})

test('closeExistingProfileOwner on Windows: taskkill /T to close its windows, then /F for what is left', async () => {
  const kills = []
  let alive = true
  const result = await b.closeExistingProfileOwner({
    profileDir: 'C:\\p\\profile', platform: 'win32', waitMs: 5, pollIntervalMs: 1, sleepImpl: async () => {},
    listProcessesImpl: async () => (alive ? [{ pid: 42, ppid: 1, commandLine: 'chrome.exe --user-data-dir=C:\\p\\profile' }] : []),
    killTreeImpl: async (pid, { force }) => { kills.push([pid, force]); if (force) alive = false },
    killImpl: () => { throw new Error('no signals on Windows') }
  })
  assert.equal(result, true)
  assert.deepEqual(kills, [[42, false], [42, true]])
})
