'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const { runLaunch, cliLaunch, bridgePayload } = require('./run')

const APP_CONFIG = {
  name: 'Todo App', defaultEnv: 'local',
  envs: { local: { url: 'http://local.todoapp.test:3000/en/app/overview', assetOrigins: ['http://localhost:3001'], devServer: { command: 'npm run dev' }, auth: './auth.js', hostsCheck: true } }
}
const AUTH = { headers: { authorization: 'Bearer A', 'x-id-token': 'I' }, account: 'a@b.com', subject: 's1', expiresAt: '2026-10-11T10:00:00.000Z' }

// Every external effect is a stub, by default. The launcher's real seams reach the user's live bridge,
// Terminal and browser — a test that forgot one would act on the developer's machine.
function deps(over = {}) {
  const order = []
  const seen = { posts: [], terminal: [], detached: [], browser: null, attach: null, panel: [], resets: 0, logs: [], files: [], signals: {} }
  const opts = {
    projectRoot: '/work/app',
    loadConfigImpl: () => ({ file: '/work/app/.sidekick/config.js', config: APP_CONFIG }),
    readHosts: () => '127.0.0.1 local.todoapp.test',
    platform: 'darwin',
    probeImpl: async () => '403',
    launchTerminalImpl: async (cmd) => { order.push('terminal'); seen.terminal.push(cmd); return '/dev/ttys009' },
    startDetachedImpl: (o) => { order.push('detached'); seen.detached.push(o); return 1 },
    writeMarkerImpl: (o) => { seen.marker = o; seen.markerAfterStart = order.includes('terminal') || order.includes('detached') },
    loadAuthImpl: () => async () => { order.push('auth'); return AUTH },
    ensureBridgeImpl: async (o) => { order.push('bridge'); seen.bridgeOpts = o; return 'started' },
    requestImpl: async (p, o = {}) => {
      if (p === '/api/session-config') { order.push('config'); seen.posts.push(o.body); return { status: 200, body: { ok: true, configHash: 'abc' } } }
      if (p === '/health') return { status: 200, body: { status: 'idle' } }
      return { status: 200, body: {} }
    },
    resetChatImpl: async () => { order.push('reset'); seen.resets += 1 },
    setPanelImpl: async (c) => { seen.panel.push(c) },
    getChromiumImpl: () => ({ chromium: { fake: true }, source: 'fake' }),
    closeProfileOwnerImpl: async () => { order.push('close-profile-owner'); return false },
    prepareProfileImpl: () => { order.push('prepare-profile'); return { cleared: false } },
    generateExtensionImpl: (o) => { order.push('generate-extension'); seen.extension = o; return '/state/extension' },
    openBrowserImpl: async (o) => { order.push('browser'); seen.browser = o; return { page: { fake: 'page' } } },
    attachControlImpl: (o) => { order.push('attach'); seen.attach = o; return { stop () {} } },
    configureRedactionImpl: () => {},
    configureOriginsImpl: (o) => { seen.origins = o },
    keepConfigImpl: () => ({ stop () {} }),
    // launcher.json and the kill tombstone: recorded, never written to the real state dir.
    sessionFilesImpl: {
      writeLauncher: (o) => { order.push('write-launcher'); seen.files.push(['writeLauncher', o]) },
      removeLauncher: (o) => { seen.files.push(['removeLauncher', o]); return true },
      clearKilled: (o) => { order.push('clear-killed'); seen.files.push(['clearKilled', o]) }
    },
    launcherFile: '/state/launcher.json',
    killedFile: '/state/killed.json',
    pid: 777,
    onExitImpl: (fn) => { seen.onExit = fn },
    onSignalImpl: (sig, fn) => { seen.signals[sig] = fn },
    listenerCountImpl: () => 0,
    profileDir: '/state/profile',
    serverLog: '/state/server.log',
    pollIntervalMs: 1,
    exit: () => {},
    log: (m) => seen.logs.push(m),
    user: 'a@b.com',
    password: 'pw',
    ...over
  }
  return { opts, seen, order }
}

test('no config and no --url: an error naming --url, and nothing starts', async () => {
  const d = deps({ loadConfigImpl: () => ({ file: null, config: {} }) })
  await assert.rejects(runLaunch(d.opts), /--url/)
  assert.deepEqual(d.order, [])
})

test('a missing /etc/hosts entry fails before anything is launched', async () => {
  const d = deps({ readHosts: () => '127.0.0.1 localhost' })
  await assert.rejects(runLaunch(d.opts), /not in \/etc\/hosts/)
  assert.deepEqual(d.order, [])
})

test('the full local launch, in order: server and auth, the old browser, bridge, config, chat, profile, extension, browser, attach', async () => {
  const d = deps({ probeImpl: (() => { let n = 0; return async () => (++n === 1 ? '000' : '403') })() })
  const result = await runLaunch(d.opts)
  assert.deepEqual(d.order, ['clear-killed', 'write-launcher', 'terminal', 'auth', 'close-profile-owner', 'bridge', 'config', 'reset', 'prepare-profile', 'generate-extension', 'browser', 'attach'])
  assert.match(d.seen.terminal[0], /npm run dev 2>&1 \| tee -a '\/state\/server\.log'/)
  assert.deepEqual(d.seen.bridgeOpts.projectRoot, '/work/app')
  assert.deepEqual(d.seen.posts[0], bridgePayload(result.session, { recId: result.recId }))
  assert.deepEqual(d.seen.extension.origins, ['http://local.todoapp.test:3000'])
  assert.deepEqual(d.seen.browser.headers, AUTH.headers)
  assert.deepEqual(d.seen.browser.authOrigins, ['http://local.todoapp.test:3000'])
  assert.equal(d.seen.browser.extensionPath, '/state/extension')
  assert.equal(d.seen.browser.url, 'http://local.todoapp.test:3000/en/app/overview')
  assert.deepEqual(d.seen.origins, { origins: ['http://local.todoapp.test:3000'], assetOrigins: ['http://localhost:3001'] })
  assert.equal(d.seen.attach.account, 'a@b.com')
  assert.equal(d.seen.attach.replayRecId, result.recId, 'the launcher keeps fonts for this launch\'s replay (Plan 15b)')
  const logs = d.seen.logs.join('\n')
  assert.match(logs, /\[sidekick\] READY/)
  assert.match(logs, /sidekick poll/)
  assert.doesNotMatch(logs, /Bearer A/, 'headers are never printed on success')
})

// A project's .sidekick/NOTES.md is what only that app knows; the line is how a session finds it.
test('READY is followed by the project notes line when .sidekick/NOTES.md exists, and only then', async () => {
  const notes = '/work/app/.sidekick/NOTES.md'
  const withNotes = deps({ existsImpl: (p) => p === notes })
  await runLaunch(withNotes.opts)
  const logs = withNotes.seen.logs
  const ready = logs.indexOf('[sidekick] READY')
  assert.equal(logs[ready + 1], `[sidekick] project notes: ${notes} — read it once before your first reply.`)
  const without = deps({ existsImpl: () => false })
  await runLaunch(without.opts)
  assert.ok(!without.seen.logs.some((l) => /project notes/.test(l)))
})

test('a server that is already up is reused — no Terminal', async () => {
  const d = deps()
  await runLaunch(d.opts)
  assert.equal(d.seen.terminal.length, 0)
})

test('off macOS the dev server runs detached instead of in Terminal', async () => {
  const d = deps({ platform: 'linux', probeImpl: (() => { let n = 0; return async () => (++n === 1 ? '000' : '200') })() })
  await runLaunch(d.opts)
  assert.equal(d.seen.detached[0].command, 'npm run dev')
  assert.equal(d.seen.detached[0].cwd, '/work/app')
})

test('an auth failure leaves the server alone and opens no browser, no bridge', async () => {
  const d = deps({ loadAuthImpl: () => async () => { throw new Error('bad password') } })
  await assert.rejects(runLaunch(d.opts), /bad password/)
  assert.ok(!d.order.includes('bridge') && !d.order.includes('browser'))
})

test('a server timeout prints the headers only when the adapter allows it', async () => {
  const down = async () => '000'
  const quiet = deps({ probeImpl: down, readyTimeoutMs: 5 })
  await assert.rejects(runLaunch(quiet.opts), /did not answer/)
  assert.doesNotMatch(quiet.seen.logs.join('\n'), /Bearer A/)
  const loud = deps({ probeImpl: down, readyTimeoutMs: 5, loadAuthImpl: () => async () => ({ ...AUTH, printOnFailure: true }) })
  await assert.rejects(runLaunch(loud.opts), /did not answer/)
  assert.match(loud.seen.logs.join('\n'), /authorization: Bearer A/)
})

test('--url: no auth, no dev server, no headers — and the session origin is the URL origin', async () => {
  const d = deps({ url: 'https://staging.example.com:443/path?x=1' })
  await runLaunch(d.opts)
  assert.ok(!d.order.includes('auth') && !d.order.includes('terminal'))
  assert.equal(d.seen.browser.headers, null)
  assert.deepEqual(d.seen.extension.origins, ['https://staging.example.com'])
})

test('the previous browser is closed before the extension dir is rewritten', async () => {
  const d = deps()
  await runLaunch(d.opts)
  assert.ok(d.order.indexOf('close-profile-owner') < d.order.indexOf('generate-extension'))
  assert.ok(d.order.indexOf('generate-extension') < d.order.indexOf('browser'))
})

test('a bridge that refuses the session config stops the launch before any browser', async () => {
  const d = deps({ requestImpl: async (p) => (p === '/api/session-config' ? { status: 409, body: { error: 'this bridge serves /x' } } : { status: 200, body: { status: 'idle' } }) })
  await assert.rejects(runLaunch(d.opts), /this bridge serves \/x/)
  assert.ok(!d.order.includes('browser'))
})

test('chat setup: clear by default, --keep-chat keeps, an in-flight turn is never cleared', async () => {
  const fresh = deps(); await runLaunch(fresh.opts); assert.equal(fresh.seen.resets, 1)
  const keep = deps({ keepChat: true }); await runLaunch(keep.opts); assert.equal(keep.seen.resets, 0)
  const busy = deps({ requestImpl: async (p, o = {}) => (p === '/health' ? { status: 200, body: { status: 'working' } } : { status: 200, body: { ok: true } }) })
  await runLaunch(busy.opts)
  assert.equal(busy.seen.resets, 0)
})

test('the panel opens collapsed by default, expanded on request; failures do not sink the launch', async () => {
  const a = deps(); await runLaunch(a.opts); assert.deepEqual(a.seen.panel, [true])
  const b = deps({ panelCollapsed: false }); await runLaunch(b.opts); assert.deepEqual(b.seen.panel, [false])
  const c = deps({ setPanelImpl: async () => { throw new Error('nope') }, resetChatImpl: async () => { throw new Error('nah') } })
  await runLaunch(c.opts)
  const logs = c.seen.logs.join('\n')
  assert.match(logs, /could not set the panel's open state \(nope\)/)
  assert.match(logs, /could not clear the transcript \(nah\)/)
})

test('closing the window exits the process', async () => {
  let code = null
  const d = deps({ exit: (c) => { code = c } })
  await runLaunch(d.opts)
  d.seen.browser.onDisconnect()
  assert.equal(code, 0)
})

test('cliLaunch refuses --collapsed and --expanded together', async () => {
  await assert.rejects(cliLaunch({ collapsed: true, expanded: true }, []), /contradict/)
})

// parseArgs gives a flag the next word as its value, so `--expanded staging` arrives as
// { expanded: 'staging' } and no env. Launching defaultEnv then would start a dev server and mint a
// token for an env nobody asked for.
test('cliLaunch: a switch that swallowed the env name gives it back', async () => {
  let got
  await cliLaunch({ expanded: 'staging' }, [], { runLaunchImpl: async (o) => { got = o } })
  assert.equal(got.envName, 'staging')
  assert.equal(got.panelCollapsed, false)
  await cliLaunch({ 'keep-chat': 'staging' }, [], { runLaunchImpl: async (o) => { got = o } })
  assert.deepEqual([got.envName, got.keepChat], ['staging', true])
})

test('cliLaunch: a swallowed word next to an env is refused rather than guessed', async () => {
  await assert.rejects(cliLaunch({ collapsed: 'staging' }, ['local'], { runLaunchImpl: async () => {} }), /--collapsed takes no value/)
})

test('cliLaunch: --url, --user and --password without a value are errors, not ignored', async () => {
  for (const name of ['url', 'user', 'password']) {
    await assert.rejects(cliLaunch({ [name]: true }, [], { runLaunchImpl: async () => {} }), new RegExp(`--${name} needs a value`))
  }
})

// The old launcher refused missing credentials before starting anything. With the check inside the
// adapter, the next best thing is not waiting on a cold build (up to 180s) to report it.
test('an auth failure is reported at once, not after the dev server is ready or times out', async () => {
  const d = deps({
    probeImpl: async () => '000', readyTimeoutMs: 60000, pollIntervalMs: 5,
    loadAuthImpl: () => async () => { throw new Error('needs --user <email>') }
  })
  const started = Date.now()
  await assert.rejects(runLaunch(d.opts), /needs --user/)
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`)
  assert.match(d.seen.logs.join('\n'), /dev server keeps (building|running)/)
})

// The bridge holds the session config in memory. After a restart (a version bump, `sidekick stop` and
// a later poll) it has none, and only the launcher still knows the session — so it posts it again.
describe('keepSessionConfig', () => {
  const { keepSessionConfig } = require('./run')
  const bridge = (configHash, postStatus = 200) => {
    const posts = []
    return {
      posts,
      requestImpl: async (p, o = {}) => {
        if (p === '/health') return { status: 200, body: { configHash } }
        posts.push(o.body)
        return postStatus === 200 ? { status: 200, body: { ok: true, configHash: 'new' } } : { status: postStatus, body: { error: 'this bridge serves /x' } }
      }
    }
  }
  const keep = (b, logs = []) => keepSessionConfig({ requestImpl: b.requestImpl, payload: { name: 'P' }, hash: 'abc', log: (m) => logs.push(m), setIntervalImpl: () => null })

  test('a bridge that lost its config gets it again', async () => {
    const b = bridge('')
    await keep(b).tick()
    assert.deepEqual(b.posts, [{ name: 'P' }])
  })

  test('a bridge with this config, or another launch\'s, is left alone', async () => {
    for (const hash of ['abc', 'someone-else']) {
      const b = bridge(hash)
      await keep(b).tick()
      assert.deepEqual(b.posts, [])
    }
  })

  test('a refusal is said once, not every tick', async () => {
    const b = bridge('', 409)
    const logs = []
    const k = keep(b, logs)
    await k.tick(); await k.tick()
    assert.equal(logs.filter((l) => /refuses this session/.test(l)).length, 1)
  })
})

test('runLaunch keeps the session config posted for as long as it runs', async () => {
  let kept
  const d = deps({ keepConfigImpl: (o) => { kept = o; return { stop () {} } } })
  const result = await runLaunch(d.opts)
  assert.deepEqual(kept.payload, bridgePayload(result.session, { recId: result.recId }))
  assert.equal(kept.hash, 'abc')
})

test('the project\'s probes and page config reach the generated extension', async () => {
  const config = { ...APP_CONFIG, probes: ['./probes/flags.js'], dataLayers: ['appDataLayer'] }
  const d = deps({ loadConfigImpl: () => ({ file: '/work/app/.sidekick/config.js', config }), existsImpl: () => true })
  await runLaunch(d.opts)
  assert.deepEqual(d.seen.extension.probes, ['/work/app/.sidekick/probes/flags.js'])
  assert.deepEqual(d.seen.extension.page.dataLayers, ['appDataLayer'])
})

test('a probe file that does not exist is refused before the dev server, auth or the browser', async () => {
  const config = { ...APP_CONFIG, probes: ['./probes/flgs.js'] }
  const d = deps({ loadConfigImpl: () => ({ file: '/work/app/.sidekick/config.js', config }), existsImpl: () => false })
  await assert.rejects(runLaunch(d.opts), /probe not found: \/work\/app\/\.sidekick\/probes\/flgs\.js/)
  assert.deepEqual(d.order, [], 'nothing started, and the user\'s browser was not closed')
})

test('the project redact lists reach the bridge and are applied in the launcher (snapshots are sanitised here)', async () => {
  const config = { ...APP_CONFIG, redact: { dropKeys: ['otp'] } }
  let applied
  const d = deps({ loadConfigImpl: () => ({ file: '/work/app/.sidekick/config.js', config }), configureRedactionImpl: (o) => { applied = o } })
  await runLaunch(d.opts)
  assert.deepEqual(d.seen.posts[0].redact, { dropKeys: ['otp'], maskKeys: [] })
  assert.deepEqual(applied, { dropKeys: ['otp'], maskKeys: [] })
})

test('an export template that does not exist is refused before the dev server, auth or the browser', async () => {
  const config = { ...APP_CONFIG, export: { template: './missing-template.js' } }
  const d = deps({ loadConfigImpl: () => ({ file: '/work/app/.sidekick/config.js', config }), existsImpl: () => false })
  await assert.rejects(runLaunch(d.opts), /export template not found: \/work\/app\/\.sidekick\/missing-template\.js/)
  assert.deepEqual(d.order, [])
})

const coldServer = () => (() => { let n = 0; return async () => (++n === 1 ? '000' : '403') })()

// sidekick kill reads the owner to stop exactly this server, so the marker is written once the
// Terminal tab (its tty) or the detached group (its pid) exists.
test('starting the dev server writes the log marker with its Terminal tab, after the tab opens; reusing a running one leaves it alone', async () => {
  const d = deps({ probeImpl: coldServer() })
  await runLaunch(d.opts)
  assert.deepEqual(d.seen.marker, { serverLog: '/state/server.log', origin: 'http://local.todoapp.test:3000', startedBy: 'sidekick launch', owner: { kind: 'terminal', tty: '/dev/ttys009' } })
  assert.equal(d.seen.markerAfterStart, true)
  const reused = deps()
  await runLaunch(reused.opts)
  assert.equal(reused.seen.marker, undefined)
})

test('the detached path records its process group', async () => {
  const d = deps({ probeImpl: coldServer(), platform: 'linux', startDetachedImpl: (o) => { d.order.push('detached'); return 4242 } })
  await runLaunch(d.opts)
  assert.deepEqual(d.seen.marker.owner, { kind: 'process-group', pgid: 4242 })
  assert.equal(d.seen.markerAfterStart, true)
})

test('a Terminal that reports no tty gets a marker with no owner', async () => {
  const d = deps({ probeImpl: coldServer(), launchTerminalImpl: async () => '' })
  await runLaunch(d.opts)
  assert.equal(d.seen.marker.owner, undefined)
  assert.equal(d.seen.marker.origin, 'http://local.todoapp.test:3000')
})

// Carried from Plan 2's review: a relaunch that failed after reconfiguring the bridge, but before closing
// the old browser, left the old launcher attached to the new session. Resolve Playwright and close the
// old browser first; then nothing changes on the bridge unless the new browser can follow.
test('a launch whose Playwright cannot be resolved changes nothing: old browser and bridge config untouched', async () => {
  const d = deps({ getChromiumImpl: () => { throw new Error('no chromium') } })
  await assert.rejects(runLaunch(d.opts), /no chromium/)
  assert.ok(!d.order.includes('close-profile-owner'))
  assert.ok(!d.order.includes('config'))
})

test('the profile is stamped with the extension code, not just the version', async () => {
  let stamped = null
  const d = deps({ prepareProfileImpl: (o) => { stamped = o.version; return { cleared: false } }, extensionStampImpl: () => '9.9.9+abc' })
  await runLaunch(d.opts)
  assert.equal(stamped, '9.9.9+abc')
})

// sidekick kill (Plan 9): kill finds the launcher through launcher.json, and a new launch clears the tombstone
// a previous kill left, so poll works again.
test('launch clears the tombstone and records itself before the dev server starts', async () => {
  const d = deps({ probeImpl: coldServer() })
  await runLaunch(d.opts)
  assert.deepEqual(d.seen.files.slice(0, 2), [
    ['clearKilled', { file: '/state/killed.json' }],
    ['writeLauncher', { file: '/state/launcher.json', pid: 777, projectRoot: '/work/app' }]
  ])
  assert.ok(d.order.indexOf('write-launcher') < d.order.indexOf('terminal'))
})

test('a request error writes no launcher file', async () => {
  const d = deps({ loadConfigImpl: () => ({ file: null, config: {} }) })
  await assert.rejects(runLaunch(d.opts), /--url/)
  assert.deepEqual(d.seen.files, [])
  assert.equal(d.seen.onExit, undefined)
})

test('on exit the launcher removes its own file', async () => {
  const d = deps()
  await runLaunch(d.opts)
  d.seen.onExit()
  assert.deepEqual(d.seen.files.at(-1), ['removeLauncher', { file: '/state/launcher.json', pid: 777 }])
})

test('SIGINT and SIGTERM exit through exit(), so the cleanup runs', async () => {
  const codes = []
  const d = deps({ exit: (c) => codes.push(c) })
  await runLaunch(d.opts)
  d.seen.signals.SIGTERM()
  d.seen.signals.SIGINT()
  assert.deepEqual(codes, [143, 130])
})

// Final review #2: Playwright registers its own SIGINT/SIGTERM handlers once the browser is up, to close
// Chromium gracefully. Exiting first made its exit handler SIGKILL Chromium's group instead.
test('a signal with another listener (Playwright closing the browser) is left to it', async () => {
  const codes = []
  const d = deps({ exit: (c) => codes.push(c), listenerCountImpl: (sig) => (sig === 'SIGINT' || sig === 'SIGTERM' ? 1 : 0) })
  await runLaunch(d.opts)
  d.seen.signals.SIGTERM()
  d.seen.signals.SIGINT()
  assert.deepEqual(codes, [])
})

test('launch mints one recId and gives the same one to the extension and the bridge', async () => {
  const d = deps()
  const result = await runLaunch(d.opts)
  assert.match(result.recId, /^rec_[a-z0-9]+_[0-9a-f]{4}$/)
  assert.deepEqual(d.seen.extension.replay, { enabled: true, mask: [], block: [], recId: result.recId })
  assert.deepEqual(d.seen.posts[0].replay, { enabled: true, recId: result.recId })
  assert.equal(d.seen.posts[0].local, true, 'this env has a devServer')
  const second = deps()
  assert.notEqual((await runLaunch(second.opts)).recId, result.recId, 'a new id per launch')
})

test('replay.enabled false still sends replay { enabled: false }', async () => {
  const config = { ...APP_CONFIG, replay: { enabled: false } }
  const d = deps({ loadConfigImpl: () => ({ file: '/work/app/.sidekick/config.js', config }) })
  const result = await runLaunch(d.opts)
  assert.deepEqual(d.seen.posts[0].replay, { enabled: false, recId: result.recId })
  assert.equal(d.seen.extension.replay.enabled, false)
  assert.equal(d.seen.attach.replayRecId, '', 'no fonts kept when replay is off (Plan 15b)')
})

test('bridgePayload: local is whether the launch has a dev server', () => {
  assert.equal(bridgePayload({ origins: [], devServer: null, replay: { enabled: true } }, { recId: 'rec_x_0000' }).local, false)
  assert.equal(bridgePayload({ origins: [], devServer: { command: 'x' }, replay: { enabled: true } }, { recId: 'rec_x_0000' }).local, true)
})

// Plan 17: Settings → Screen recording, read from the machine-wide settings file at each launch.
test('a launch reads the settings file and passes replayOff', async () => {
  const off = deps({ readSettingsImpl: () => ({ screenRecording: false }) })
  await runLaunch(off.opts)
  assert.equal(off.seen.browser.replayOff, true)
  const on = deps({ readSettingsImpl: () => ({ screenRecording: true }) })
  await runLaunch(on.opts)
  assert.equal(on.seen.browser.replayOff, false)
})

test('an unreadable settings file never stops a launch: recording stays on', async () => {
  const d = deps({ readSettingsImpl: () => { throw new Error('EACCES') } })
  await runLaunch(d.opts)
  assert.equal(d.seen.browser.replayOff, false)
})


// Windows: no Terminal and no process groups. The server starts detached (cmd.exe) and the marker names the
// root of its process tree, which `sidekick kill` ends with taskkill /T.
test('on Windows the dev server runs detached and the marker records its process tree', async () => {
  const d = deps({ probeImpl: coldServer(), platform: 'win32', startDetachedImpl: (o) => { d.order.push('detached'); d.seen.detached.push(o); return 5150 } })
  await runLaunch(d.opts)
  assert.equal(d.seen.terminal.length, 0)
  assert.equal(d.seen.detached[0].platform, 'win32')
  assert.deepEqual(d.seen.marker.owner, { kind: 'process-tree', pid: 5150 })
})

test('hostsCheck names the hosts file the OS reads', async () => {
  const d = deps({ platform: 'win32', readHosts: () => '127.0.0.1 localhost\r\n' })
  await assert.rejects(runLaunch(d.opts), (e) => /System32\\drivers\\etc\\hosts/.test(e.message) && /127\.0\.0\.1 local\.todoapp\.test/.test(e.message))
  const mac = deps({ readHosts: () => '127.0.0.1 localhost' })
  await assert.rejects(runLaunch(mac.opts), /not in \/etc\/hosts/)
})
