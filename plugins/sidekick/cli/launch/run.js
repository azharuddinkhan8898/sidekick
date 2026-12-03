// plugins/sidekick/cli/launch/run.js
// `sidekick launch`: resolve the session, bring up what it needs, open the browser with the panel.
// Long-lived — Playwright closes the browser when this process exits — so it runs as a background
// command and exits when the window closes. Every external effect is an injectable seam.
'use strict'
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { loadConfig, resolveSession } = require('./config')
const ds = require('./dev-server')
const serverLogMarker = require('./server-log')
const sessionFiles = require('./session-files')
const browser = require('./browser')
const { loadAuthAdapter, runAuth, formatHeaders } = require('./auth')
const { generateExtension, extensionStamp } = require('./extension')
const { getChromium } = require('./playwright')
const { resolveProjectRoot } = require('../../bridge/project-root')
const { STATE_DIR } = require('../../bridge/state')
const { PORT } = require('../../bridge/constants')
const { VERSION } = require('../../bridge/version')
const { env } = require('../../bridge/env')
const sessionOrigins = require('../../bridge/session-origins')
const { configureRedaction } = require('../../bridge/redact')
const settingsStore = require('../../bridge/settings')
const { attach } = require('../../bridge/control-client')
// Looked up when called, never captured at load: ../sidekick requires this file lazily from main(), and
// when bin/sidekick runs it as the main module, a reference taken here would be its still-empty
// exports object (`ensureBridgeImpl is not a function`, 2026-10-16).
const cli = () => require('../sidekick')

const PROFILE_DIR = env('PROFILE_DIR') || path.join(STATE_DIR, 'profile')
const SERVER_LOG = path.join(STATE_DIR, 'server.log')

// Session replay (replay spec §5.5): the bridge's session key outlives launches, so each launch names its
// own recording, and the extension and the bridge get the same name.
const mintRecId = ({ now = Date.now, randomBytes = crypto.randomBytes } = {}) => `rec_${now().toString(36)}_${randomBytes(2).toString('hex')}`

// `local`: the launch has a dev server, so the running code is this repo's tree (manifest.app, ruling 10).
const bridgePayload = (s, { recId } = {}) => ({
  projectRoot: s.projectRoot, name: s.name, envName: s.envName, url: s.url,
  origins: s.origins, assetOrigins: s.assetOrigins, export: s.export, redact: s.redact,
  ...(s.confirmWords && s.confirmWords.length ? { confirmWords: s.confirmWords } : {}),
  replay: { enabled: !s.replay || s.replay.enabled !== false, recId }, local: Boolean(s.devServer)
})

// The bridge holds the session config in memory only. After it restarts (a version bump, `sidekick
// stop` and a later poll) it has none, and this launcher is the one process that still knows the
// session — so it posts it again. Only into an empty bridge: a different config means another launch
// owns the bridge now, and fighting it would flip the session back and forth.
function keepSessionConfig({ requestImpl, payload, hash, log = () => {}, intervalMs = 5000, setIntervalImpl = setInterval }) {
  let refused = false
  const tick = async () => {
    try {
      const { body } = await requestImpl('/health')
      if (!body || body.configHash !== '') return
      const res = await requestImpl('/api/session-config', { method: 'POST', body: payload })
      if (res.status === 200) {
        refused = false
        log('[sidekick] the bridge restarted without this session — posted its config again.')
      } else if (!refused) {
        refused = true
        log(`[sidekick] the bridge on this port refuses this session (${res.body && res.body.error}) — close this window and relaunch.`)
      }
    } catch {
      // The bridge is down; the next tick tries again.
    }
  }
  const timer = setIntervalImpl(tick, intervalMs)
  if (timer && timer.unref) timer.unref()
  return { tick, hash, stop: () => clearInterval(timer) }
}

async function runLaunch({
  envName, url, user, password, keepChat = false, panelCollapsed = true,
  projectRoot = resolveProjectRoot(),
  loadConfigImpl = loadConfig, platform = process.platform, readHosts = () => fs.readFileSync(ds.hostsFile({ platform }), 'utf8'),
  probeImpl = ds.probeStatus, launchTerminalImpl = ds.launchTerminal, startDetachedImpl = ds.startDetached, writeMarkerImpl = serverLogMarker.writeMarker,
  loadAuthImpl = loadAuthAdapter, ensureBridgeImpl = (o) => cli().ensureBridge(o), requestImpl = (...a) => cli().request(...a),
  resetChatImpl = (...a) => cli().resetSession(...a), setPanelImpl = (...a) => cli().setPanelCollapsed(...a), getChromiumImpl = getChromium,
  closeProfileOwnerImpl = browser.closeExistingProfileOwner, prepareProfileImpl = browser.prepareProfile,
  generateExtensionImpl = generateExtension, extensionStampImpl = () => extensionStamp(), openBrowserImpl = browser.openBrowser, attachControlImpl = attach,
  configureOriginsImpl = (o) => sessionOrigins.configure(o), configureRedactionImpl = configureRedaction, keepConfigImpl = keepSessionConfig,
  profileDir = PROFILE_DIR, serverLog = SERVER_LOG, readyTimeoutMs, pollIntervalMs = 2000, existsImpl = fs.existsSync,
  sessionFilesImpl = sessionFiles, launcherFile = sessionFiles.LAUNCHER_FILE, killedFile = sessionFiles.KILLED_FILE,
  pid = process.pid, onExitImpl = (fn) => process.on('exit', fn), onSignalImpl = (sig, fn) => process.once(sig, fn),
  listenerCountImpl = (sig) => process.listenerCount(sig),
  readSettingsImpl = () => settingsStore.read(),
  exit = (code) => process.exit(code), log = (m) => process.stdout.write(`${m}\n`)
} = {}) {
  // 1. Everything that can be wrong with the request is found before anything starts.
  const { file, config } = loadConfigImpl(projectRoot)
  const session = resolveSession({ projectRoot, config, configFile: file, envName, url })
  // Before the dev server, auth and the browser: launching closes the profile's existing browser, and a
  // typo in .sidekick/config.js must not cost the user that.
  for (const probe of session.probes || []) {
    if (!existsImpl(probe)) throw new Error(`[sidekick] probe not found: ${probe} (from .sidekick/config.js probes)`)
  }
  if (session.export.template && !existsImpl(session.export.template)) {
    throw new Error(`[sidekick] export template not found: ${session.export.template} (from .sidekick/config.js export.template)`)
  }
  if (session.hostsCheck) ds.checkHosts({ url: session.url, hostsContents: readHosts(), file: ds.hostsFile({ platform }) })
  const adapter = session.auth ? loadAuthImpl(session.auth) : null
  // The request is good: from here this process is the launcher. A new launch ends a previous kill (poll
  // works again), and records its pid so `sidekick kill` can stop it even before a browser exists. Node's
  // default death on a signal skips 'exit', so a signal goes through exit() and the cleanup runs — unless
  // another handler is listening: once the browser is up, Playwright closes Chromium gracefully and exits
  // itself (still through 'exit'); exiting first would make its exit handler SIGKILL Chromium instead.
  sessionFilesImpl.clearKilled({ file: killedFile })
  sessionFilesImpl.writeLauncher({ file: launcherFile, pid, projectRoot })
  onExitImpl(() => sessionFilesImpl.removeLauncher({ file: launcherFile, pid }))
  onSignalImpl('SIGINT', () => { if (listenerCountImpl('SIGINT') === 0) exit(130) })
  onSignalImpl('SIGTERM', () => { if (listenerCountImpl('SIGTERM') === 0) exit(143) })

  // 2. The dev server (if this env has one) and auth, overlapping: the first build is the slow part.
  let alreadyUp = true
  if (session.devServer) {
    alreadyUp = ds.isUp(await probeImpl({ url: session.devServer.readyUrl }))
    if (alreadyUp) {
      log(`[sidekick] ${session.devServer.readyUrl} is already serving — reusing it.`)
    } else {
      // The marker is written once the server's tab or group exists: its owner is what `sidekick kill` stops.
      const origin = new URL(session.devServer.readyUrl).origin
      if (platform === 'darwin') {
        const tty = await launchTerminalImpl(ds.terminalCommand({ command: session.devServer.command, cwd: projectRoot, serverLog }))
        writeMarkerImpl({ serverLog, origin, startedBy: 'sidekick launch', owner: tty ? { kind: 'terminal', tty } : undefined })
        log('[sidekick] dev server starting in a new Terminal window.')
      } else {
        // Windows has no process groups to signal: the marker names the tree's root, which kill ends whole.
        const pid = startDetachedImpl({ command: session.devServer.command, cwd: projectRoot, serverLog, platform })
        const owner = platform === 'win32' ? { kind: 'process-tree', pid } : { kind: 'process-group', pgid: pid }
        writeMarkerImpl({ serverLog, origin, startedBy: 'sidekick launch', owner })
        log(`[sidekick] dev server starting (pid ${pid}); output in ${serverLog}.`)
      }
    }
  }
  //    Auth is awaited first: a failure there (a missing --user, a bad password) is reported at once,
  //    not after a cold build. The server's outcome is kept, never left as an unhandled rejection.
  const stopWaiting = new AbortController()
  const notReady = (alreadyUp ? Promise.resolve(true) : ds.waitForServer({
    probeImpl, url: session.devServer.readyUrl, timeoutMs: readyTimeoutMs || session.devServer.timeoutMs,
    intervalMs: pollIntervalMs, signal: stopWaiting.signal
  })).then(() => null, (err) => err)
  let auth = null
  try {
    auth = adapter ? await runAuth(adapter, { env: session.envName, url: session.url, user, password, log }) : null
  } catch (err) {
    stopWaiting.abort()
    log(`[sidekick] auth failed — no browser opened.${alreadyUp ? '' : ' The dev server keeps building in its own window.'}`)
    throw err
  }
  const readyError = await notReady
  if (readyError) {
    if (auth && auth.printOnFailure) log(`\n${formatHeaders(auth.headers)}\n`)
    throw readyError
  }

  // 3a. Before the bridge learns about this session: Playwright, then the previous browser. If either
  //     fails, the old session is untouched; once the bridge is reconfigured, nothing is left attached to
  //     it but this launch (carried from Plan 2's review).
  const { chromium, source } = getChromiumImpl({ install: true, log })
  log(`[sidekick] Playwright: ${source}`)
  await closeProfileOwnerImpl({ profileDir, log })

  // 3. The bridge for this project, told about this session.
  const bridge = await ensureBridgeImpl({ log, projectRoot })
  log(`[sidekick] bridge ${bridge} on 127.0.0.1:${PORT}.`)
  const recId = mintRecId()
  const payload = bridgePayload(session, { recId })
  const configured = await requestImpl('/api/session-config', { method: 'POST', body: payload })
  if (configured.status !== 200) throw new Error(`[sidekick] the bridge refused the session config: ${configured.body && configured.body.error}`)

  // 4. Chat setup. Only an idle session is cleared, unless --keep-chat.
  if (keepChat) {
    log('[sidekick] --keep-chat: previous transcript left in place.')
  } else {
    let working = false
    try { working = (await requestImpl('/health')).body.status === 'working' } catch { /* nothing in flight to protect */ }
    if (working) {
      log('[sidekick] a turn is still in progress — leaving the transcript in place. Pass --keep-chat to silence this.')
    } else {
      try { await resetChatImpl({ log }); log('[sidekick] previous transcript cleared — the panel starts empty.') } catch (e) { log(`[sidekick] could not clear the transcript (${e.message}).`) }
    }
  }
  try { await setPanelImpl(panelCollapsed, { log }); log(`[sidekick] panel will open ${panelCollapsed ? 'collapsed' : 'expanded'}.`) } catch (e) { log(`[sidekick] could not set the panel's open state (${e.message}).`) }

  // 5. The browser: the profile, the extension, the window. The previous browser is already closed — the
  //    extension dir must never be rewritten under a running Chromium.
  prepareProfileImpl({ profileDir, version: extensionStampImpl(), log })
  const extensionPath = generateExtensionImpl({
    origins: session.origins, port: PORT, version: VERSION, name: session.name, probes: session.probes, page: session.page,
    replay: { ...session.replay, recId }
  })
  const headers = auth && Object.keys(auth.headers).length ? auth.headers : null
  // Plan 17: Settings → Screen recording, machine-wide. A file that can't be read never stops a launch.
  let replayOff = false
  try { replayOff = readSettingsImpl().screenRecording === false } catch { /* recording stays on */ }
  const opened = (await openBrowserImpl({
    chromium, url: session.url, extensionPath, profileDir, headers, authOrigins: session.authOrigins,
    onDisconnect: () => exit(0), log, replayOff
  })) || {}

  // 6. This process is the launcher: it holds the page, so it is where act/replay/snapshot run.
  configureOriginsImpl({ origins: session.origins, assetOrigins: session.assetOrigins })
  configureRedactionImpl(session.redact)
  keepConfigImpl({ requestImpl, payload, hash: configured.body.configHash, log })
  const account = (auth && auth.account) || user || ''
  if (opened.page) {
    try { attachControlImpl({ page: opened.page, account, replayRecId: payload.replay.enabled ? recId : '', log }) } catch (e) { log(`[sidekick] screenshots unavailable (${e.message}) — the chat panel still works.`) }
  }

  log(`[sidekick] Ready: ${session.url} open${account ? ` as ${account}` : ''}${auth && auth.subject ? ` (sub ${auth.subject})` : ''} — ${session.name} / ${session.envName}.`)
  if (headers) log(`[sidekick] auth headers go to ${session.authOrigins.join(', ')} only.`)
  if (auth && auth.expiresAt) log(`[sidekick] token expires ${new Date(auth.expiresAt).toLocaleString()} local — re-run to refresh.`)
  if (session.devServer) log('[sidekick] closing the browser ends this process; the dev server keeps running.')
  log('[sidekick] READY')
  // What only the project knows (launch quirks, its probes, its test harness): the skill can't, so say where.
  const notes = path.join(projectRoot, '.sidekick', 'NOTES.md')
  if (existsImpl(notes)) log(`[sidekick] project notes: ${notes} — read it once before your first reply.`)
  log('[sidekick] NEXT STEP — the panel is UNATTENDED until you start the loop. Run this now, as a background task, and re-run it after every reply:')
  log('[sidekick]   sidekick poll')
  return { session, bridge, auth, page: opened.page, recId }
}

const SWITCHES = ['keep-chat', 'expanded', 'collapsed']
const VALUED = ['url', 'user', 'password']

async function cliLaunch(flags = {}, positional = [], { runLaunchImpl = runLaunch } = {}) {
  flags = { ...flags }
  for (const name of VALUED) {
    if (flags[name] === true) throw new Error(`[sidekick] --${name} needs a value`)
  }
  // parseArgs hands a flag the next word, so `--expanded staging` is { expanded: 'staging' } and no
  // env. Give the word back as the env; next to an env already given, refuse rather than guess.
  let envName = positional[0]
  for (const name of SWITCHES) {
    if (typeof flags[name] !== 'string') continue
    if (envName) throw new Error(`[sidekick] --${name} takes no value (got "${flags[name]}")`)
    envName = flags[name]
    flags[name] = true
  }
  if (flags.collapsed && flags.expanded) throw new Error('[sidekick] --collapsed and --expanded contradict each other; pass one')
  await runLaunchImpl({
    envName,
    url: flags.url,
    user: flags.user,
    password: flags.password,
    keepChat: flags['keep-chat'] === true,
    panelCollapsed: flags.expanded !== true
  })
  return 0
}

module.exports = { runLaunch, cliLaunch, bridgePayload, mintRecId, keepSessionConfig, PROFILE_DIR, SERVER_LOG }
