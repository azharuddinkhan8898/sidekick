// plugins/sidekick/cli/launch/browser.js
// The Chromium the panel lives in. Persistent profile (the unpacked extension needs somewhere durable
// for chrome.storage, and a manual login on a deployed env should survive a relaunch), extension
// loaded explicitly (launch() passes --disable-extensions), auth headers on authOrigins only.
'use strict'
const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const routeTiming = require('../../bridge/route-timing')
const winProcs = require('../win-procs')

const VERSION_MARKER = '.sidekick-extension-version'

function needsAuthHeaders(url, authOrigins = []) {
  try {
    return authOrigins.includes(new URL(String(url)).origin)
  } catch {
    return false
  }
}

// Chromium's Local Network Access (on by Chromium 15x): a document served through route.fulfill has no IP
// address space, so its requests to loopback (a dev server's HMR socket, an asset server on localhost:3001) are
// refused, or wait on a prompt when headed. Granted per fulfilled origin, never context-wide: Playwright's grant
// denies every permission it doesn't list (clipboard, geolocation, notifications…) on the origins it covers.
const FULFILLED_ORIGIN_PERMISSIONS = ['local-network-access']

// The grant above only takes in a secure context. A dev app on plain http (http://local.todoapp.test:3000)
// is not one, so headed Chromium refuses the grant and blocks every loopback request outright ("the request
// client is not a secure context and the resource is in more-private address space `loopback`"). So the check
// is switched off, as in every Chromium before 15x. Chromium honours only the last --disable-features, and ours
// comes after Playwright's, so it carries Playwright's list too: alone it re-enabled HttpsUpgrades (an https://
// attempt before every http navigation). The list is playwright-core 1.64.1's (chromiumSwitches.ts);
// browser.engine.test.js fails if the pinned copy drifts from it.
const PLAYWRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync', 'DestroyProfileOnBrowserClose', 'DialMediaRouteProvider', 'GlobalMediaControls',
  'HttpsUpgrades', 'LensOverlay', 'MediaRouter', 'PaintHolding', 'ThirdPartyStoragePartitioning',
  'BlockOriginHeaderModificationOnRedirect', 'AvoidCorsURLLoaderRestartOnRedirect', 'Translate', 'AutoDeElevate',
  'OptimizationHints', 'NetworkTimeServiceQuerying', 'AimEnabled', 'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion'
]
const DISABLED_FEATURES = [...PLAYWRIGHT_DISABLED_FEATURES, 'LocalNetworkAccessChecks']

// Session replay records only this page (replay spec §3, ruling 2): an init script is per page, so a tab the
// user opens has no mark and its recorder never starts. Runs in the page's MAIN world, before its scripts.
const LAUNCHER_MARK = () => { globalThis.__SIDEKICK_LAUNCHER_PAGE__ = true }
// Plan 17 ruling 16: Settings → Screen recording off. Read by replay-record.js before rrweb starts, so off
// means rrweb never runs in the page. The launcher adds one at open when off, and the control client one
// more per toggle (the last added runs last, so it wins on the next load).
const REPLAY_FLAG = (off) => { globalThis.__SIDEKICK_REPLAY_OFF__ = off }

async function openBrowser({ chromium, url, extensionPath, profileDir, headers = null, authOrigins = [], onDisconnect, log = () => {}, replayOff = false }) {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: null,
    args: [
      '--start-maximized',
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      `--disable-features=${DISABLED_FEATURES.join(',')}`
    ]
  })
  if (onDisconnect) context.on('close', onDisconnect)
  if (headers && Object.keys(headers).length) await installAuthRoute(context, { headers, authOrigins, log })
  const page = (context.pages && context.pages()[0]) || (await context.newPage())
  await useChromiumDownloads(context, page, { log })
  await page.addInitScript(LAUNCHER_MARK)
  if (replayOff) await page.addInitScript(REPLAY_FLAG, true)
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  return { context, page }
}

// Playwright's default (acceptDownloads) takes over every download: it saves the file under a UUID, with
// no extension, in a temp playwright-artifacts folder it deletes when the browser closes. The panel's
// download buttons (a run, a recording, a spec) are for a person, so hand downloads back to Chromium:
// the filename is kept and the file lands in the profile's download folder (~/Downloads unless the
// profile says otherwise). Browser-wide, so one call covers the extension's service worker too. A
// failure costs only the downloads, never the launch.
async function useChromiumDownloads(context, page, { log = () => {} } = {}) {
  try {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' })
    return true
  } catch (err) {
    log(`[sidekick] downloads stay with Playwright (saved under a UUID in a temp folder): ${String(err && err.message)}`)
    return false
  }
}

// Only with headers, and only for the auth origins: a context-wide route would disable the browser
// cache for every request, and extraHTTPHeaders would send the token to every third party.
// Fetched here with redirects off, then handed to the browser as-is — not route.continue({ headers }):
// newer Playwright applies those headers to every redirect the request initiates, so an auth origin
// that 302s to an identity provider would hand it the tokens. Handed back, a redirect is followed by
// the browser as a new request, which goes through the origin check again.
//
// The fetch is timed (route-timing.js): Chromium reports no breakdown for a fulfilled request, so this
// interval is the HAR's wait for every call that went through here.
async function installAuthRoute(context, { headers, authOrigins = [], log = () => {}, now = Date.now }) {
  // These origins' documents are fulfilled below, so they need the permission (see FULFILLED_ORIGIN_PERMISSIONS).
  // Best-effort: headed Chromium 1248 refuses this grant outright ("Permission can't be granted in current
  // context") where headless accepts it, and a missing grant costs at most the loopback requests, never the launch.
  for (const origin of authOrigins) {
    try {
      await context.grantPermissions(FULFILLED_ORIGIN_PERMISSIONS, { origin })
    } catch (err) {
      log(`[sidekick] local-network-access not granted to ${origin}: ${String(err && err.message).split('\n')[0]}`)
    }
  }
  await context.route(
    (u) => needsAuthHeaders(u && u.href ? u.href : u, authOrigins),
    async (route) => {
      const request = route.request()
      let response
      try {
        routeTiming.noteStart(request, now())
        response = await route.fetch({ headers: { ...request.headers(), ...headers }, maxRedirects: 0 })
        routeTiming.noteEnd(request, now())
      } catch {
        // Unreachable server or a closed page: fail the request as the network would have.
        return route.abort('failed').catch(() => {})
      }
      await route.fulfill({ response }).catch(() => {})
    }
  )
  log(`[sidekick] auth headers go to ${authOrigins.join(', ')} only`)
}

// Windows: whether a command line passes exactly this profile. Paths compare without case and with either
// slash, and the path must end there (a quote, a space or the end): /p/profile is not /p/profile-old.
function ownsProfile(commandLine, profileDir) {
  const norm = (s) => String(s).replace(/\//g, '\\').toLowerCase()
  const line = norm(commandLine)
  const needle = `--user-data-dir=${norm(profileDir).replace(/\\+$/, '')}`
  for (let at = line.indexOf(needle); at !== -1; at = line.indexOf(needle, at + 1)) {
    const next = line[at + needle.length]
    if (next === undefined || next === '"' || next === '\\' && line[at + needle.length + 1] === '"' || /\s/.test(next)) return true
  }
  return false
}

// The profile can be held by one Chromium at a time; a relaunch closes the previous one first rather
// than failing with Playwright's bare "Browser closed".
function findProfileOwnerPids(profileDir, {
  execFileImpl = execFile, platform = process.platform, listProcessesImpl = winProcs.listProcesses
} = {}) {
  if (platform === 'win32') {
    return listProcessesImpl().then((rows) => rows.filter((r) => ownsProfile(r.commandLine, profileDir)).map((r) => r.pid), () => [])
  }
  return new Promise((resolve) => {
    // pgrep -f takes an extended regex: escape the path and anchor it, or /p/profile matches /p/profile-old.
    // `--` first: the pattern starts with `--`, which macOS pgrep otherwise rejects as an option.
    const escaped = String(profileDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    execFileImpl('pgrep', ['-f', '--', `--user-data-dir=${escaped}( |$)`], (err, stdout) => {
      if (err || !stdout) return resolve([])
      resolve(String(stdout).split('\n').map((s) => s.trim()).filter(Boolean).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))
    })
  })
}

// macOS/Linux: SIGTERM, then SIGKILL. Windows has no signals Chromium answers: `taskkill /T` (no /F) asks its
// windows to close, which is Chromium's clean exit, then /F ends what is left.
async function closeExistingProfileOwner({
  profileDir, execFileImpl = execFile, killImpl = process.kill, log = () => {},
  waitMs = 3000, pollIntervalMs = 100, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  platform = process.platform, listProcessesImpl = winProcs.listProcesses, killTreeImpl = winProcs.killTree
} = {}) {
  const find = () => findProfileOwnerPids(profileDir, { execFileImpl, platform, listProcessesImpl })
  const stop = async (pids, hard) => {
    for (const pid of pids) {
      if (platform === 'win32') await killTreeImpl(pid, { force: hard })
      else try { killImpl(pid, hard ? 'SIGKILL' : 'SIGTERM') } catch { /* already gone */ }
    }
  }
  const pids = await find()
  if (pids.length === 0) return false
  log(`[sidekick] closing the previous Sidekick browser (pid${pids.length > 1 ? 's' : ''} ${pids.join(', ')}) so this one can use the profile…`)
  await stop(pids, false)
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if ((await find()).length === 0) return true
    await sleepImpl(pollIntervalMs)
  }
  await stop(await find(), true)
  return true
}

// Chromium caches an extension's service-worker script under Default/Service Worker (ScriptCache) and
// does not always re-read it from disk. When the extension's code changed — `version` is
// extensionStamp(), not just plugin.json's version — clear just that, keeping cookies and
// chrome.storage. A cached worker with no stamp at all (a profile migrate-state brought over from
// dev-chat, same extension id) is cleared too.
function prepareProfile({ profileDir, version, fsImpl = fs, log = () => {} }) {
  fsImpl.mkdirSync(profileDir, { recursive: true })
  const marker = path.join(profileDir, VERSION_MARKER)
  const swDir = path.join(profileDir, 'Default', 'Service Worker')
  const previous = fsImpl.existsSync(marker) ? fsImpl.readFileSync(marker, 'utf8').trim() : null
  const cleared = previous !== version && fsImpl.existsSync(swDir)
  if (cleared) {
    fsImpl.rmSync(swDir, { recursive: true, force: true })
    log(`[sidekick] extension code changed (${previous || 'no stamp'} → ${version}): cleared the cached service worker`)
  }
  fsImpl.writeFileSync(marker, version)
  return { cleared }
}

module.exports = { FULFILLED_ORIGIN_PERMISSIONS, PLAYWRIGHT_DISABLED_FEATURES, DISABLED_FEATURES, LAUNCHER_MARK, REPLAY_FLAG, needsAuthHeaders, installAuthRoute, openBrowser, useChromiumDownloads, ownsProfile, findProfileOwnerPids, closeExistingProfileOwner, prepareProfile, VERSION_MARKER }
