// plugins/sidekick/verify/live-check-next.js
// Sidekick against a real Next.js project's `next dev` (spec §17.3): what the unit tests' captured strings stand
// in for. Picks that name the file that rendered them — Client Component and Server Component — the build line,
// a panel that outlives a hydration error, and a recorded <Link> navigation that replays.
//
// Opt-in: it needs a Next project on this machine, and it never installs or vendors Next. Like live-check.js it
// uses only its own ports, state dir and profile — never 3000/3001, 4599 or 4698 — so it can run next to a real
// session. It changes nothing in the project but what `next dev` itself writes (.next/).
// It refuses to start while the project's own `next dev` is running (found by its command line; one started
// through a symlinked path to the project is not seen), because the two would share .next/.
//
//   SIDEKICK_NEXT_PROJECT=~/projects/todo-next SIDEKICK_NEXT_ROUTE=/setup SIDEKICK_NEXT_LINK_ROUTE=/settings \
//     node verify/live-check-next.js
//   SIDEKICK_NEXT_BUNDLER=webpack …   # Next 16's `next dev --webpack`; Next 15 and older run webpack already
//
// Optional: SIDEKICK_NEXT_ROUTE (the page the picks happen on, default /), SIDEKICK_NEXT_CLIENT (a Client
// Component's element there, default `main h1`), SIDEKICK_NEXT_SERVER (a Server Component's, App Router only,
// default `body`), SIDEKICK_NEXT_LINK_ROUTE (the page with a <Link>, default the pick route) and
// SIDEKICK_NEXT_LINK (default `a[href^="/"]`; none there → that check is skipped, not failed).
'use strict'
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile, spawn } = require('child_process')

const home = (p) => (p && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p)
const ASKED = home(process.env.SIDEKICK_NEXT_PROJECT || '')
if (!ASKED) {
  process.stdout.write('live-check-next is opt-in: set SIDEKICK_NEXT_PROJECT to a Next.js project whose node_modules are installed,\n' +
    'e.g. SIDEKICK_NEXT_PROJECT=~/projects/todo-next SIDEKICK_NEXT_ROUTE=/setup. Nothing was run.\n')
  process.exit(0)
}
let NEXT_PROJECT = ''
let NEXT_VERSION = ''
try {
  NEXT_PROJECT = fs.realpathSync(ASKED)
  NEXT_VERSION = String(JSON.parse(fs.readFileSync(path.join(NEXT_PROJECT, 'node_modules', 'next', 'package.json'), 'utf8')).version)
} catch {
  process.stderr.write(`${ASKED} has no node_modules/next: install the project first.\n`)
  process.exit(2)
}
const NEXT_MAJOR = Number(NEXT_VERSION.split('.')[0])
const WEBPACK_FLAG = process.env.SIDEKICK_NEXT_BUNDLER === 'webpack' && NEXT_MAJOR >= 16
const TURBOPACK = process.env.SIDEKICK_NEXT_BUNDLER !== 'webpack' && NEXT_MAJOR >= 16 // 16 made it the dev default
const ROUTE = process.env.SIDEKICK_NEXT_ROUTE || '/'
const CLIENT = process.env.SIDEKICK_NEXT_CLIENT || 'main h1'
const SERVER = process.env.SIDEKICK_NEXT_SERVER || 'body'
const LINK_ROUTE = process.env.SIDEKICK_NEXT_LINK_ROUTE || ROUTE
const LINK = process.env.SIDEKICK_NEXT_LINK || 'a[href^="/"]'

// This run's own everything, chosen before any Sidekick module reads the env (live-check.js does the same).
// The run dir is real-pathed: the bridge keys its project by real path.
// Sidekick's own Playwright is the caller's (`sidekick setup-browser`), read before the state dir is ours.
const CALLER_RUNTIME = require('./caller-runtime').callerRuntimeDir()
const RUN_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-next-')))
process.env.SIDEKICK_PORT = String(4800 + (process.pid % 90))
process.env.SIDEKICK_STATE_DIR = path.join(RUN_DIR, 'state')
process.env.SIDEKICK_PROFILE_DIR = path.join(RUN_DIR, 'state', 'profile')
process.env.CLAUDE_PROJECT_DIR = NEXT_PROJECT // source paths resolve against the Next project
const NEXT_PORT = 3400 + (process.pid % 90)
const ORIGIN = `http://localhost:${NEXT_PORT}`

const { PORT: BRIDGE_PORT } = require('../bridge/constants')
const { STATE_DIR } = require('../bridge/state')
const { attach: attachControl } = require('../bridge/control-client')
const { generateExtension } = require('../cli/launch/extension')
// Plan 8 (spec §7.2): the catalogue's Next.js probe rides along on every run.
const NEXT_ROUTER_PROBE = path.join(__dirname, '..', 'probes', 'catalogue', 'next-router.js')
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const { resolveSession } = require('../cli/launch/config')
const { bridgePayload } = require('../cli/launch/run')
const sessionOrigins = require('../bridge/session-origins')

const CLI = path.join(__dirname, '../cli/sidekick.js')
const NEXT_LOG = path.join(RUN_DIR, 'next.log')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  process.stdout.write(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}\n`)
  return ok
}
const skip = (name, why) => {
  results.push({ name, ok: true, skipped: true })
  process.stdout.write(`  SKIP  ${name} — ${why}\n`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (args) => new Promise((resolve) => {
  const child = execFile(process.execPath, [CLI, ...args], { env: process.env, timeout: 30000 },
    (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, stdout, stderr }))
  child.stdin.end()
})
const bridgeFetch = (p, opts) => fetch(`http://127.0.0.1:${BRIDGE_PORT}${p}`, opts)
  .then(async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) }))
const postJson = (p, body) => bridgeFetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const logTail = () => {
  try { return fs.readFileSync(NEXT_LOG, 'utf8').trim().split('\n').slice(-8).join(' | ') } catch { return 'no log' }
}

// A `next dev` already serving this project would share its .next/ with ours. Next 16 refuses a second server
// itself (its dev lockfile); 14 and 15 do not, and two servers writing one .next/ can break the user's. npm, npx
// and a plain `next dev` all run `<project>/node_modules/.bin/next dev`; ours runs `…/next/dist/bin/next dev`.
// `--` before the pattern: macOS pgrep reads a leading `-` as an option.
function nextDevPids(projectDir) {
  const escaped = String(projectDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = `${escaped}/node_modules/(\\.bin/next|next/dist/bin/next) dev( |$)`
  return new Promise((resolve) => execFile('pgrep', ['-f', '--', pattern], (err, stdout) => {
    if (err || !stdout) return resolve([])
    resolve(String(stdout).split('\n').map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))
  }))
}

// `next dev` in its own process group, so the whole tree (Next forks a worker) goes at the end. Run with this
// Node (22): Next 16 refuses anything under 20.9, which an older machine default may be.
function startNext() {
  const log = fs.openSync(NEXT_LOG, 'a')
  const args = [path.join(NEXT_PROJECT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-p', String(NEXT_PORT), ...(WEBPACK_FLAG ? ['--webpack'] : [])]
  const child = spawn(process.execPath, args, {
    cwd: NEXT_PROJECT, detached: true, stdio: ['ignore', log, log],
    env: { ...process.env, PORT: String(NEXT_PORT), NEXT_TELEMETRY_DISABLED: '1' }
  })
  child.exitCode_ = null
  child.on('exit', (code) => { child.exitCode_ = code === null ? 'signal' : code })
  return child
}
const stopNext = (child) => { try { process.kill(-child.pid, 'SIGTERM') } catch { /* already gone */ } }

async function waitForNext(child, timeoutMs = 120000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode_ !== null) throw new Error(`next dev exited (${child.exitCode_}): ${logTail()}`)
    if (await fetch(`${ORIGIN}${ROUTE}`, { redirect: 'manual' }).then(() => true, () => false)) return Date.now() - started
    await sleep(500)
  }
  throw new Error(`next dev did not answer on ${ORIGIN} within ${timeoutMs} ms: ${logTail()}`)
}

async function main() {
  const running = await nextDevPids(NEXT_PROJECT)
  if (running.length) {
    process.stderr.write(`next dev is already running in ${NEXT_PROJECT} (pid ${running.join(', ')}). ` +
      'live-check-next would share its .next/ — stop it and try again.\n')
    fs.rmSync(RUN_DIR, { recursive: true, force: true })
    process.exit(2)
  }
  if (process.argv.includes('--plan')) {
    process.stdout.write(`${JSON.stringify({
      bridgePort: BRIDGE_PORT, nextPort: NEXT_PORT, stateDir: STATE_DIR, profileDir: process.env.SIDEKICK_PROFILE_DIR,
      projectRoot: NEXT_PROJECT, nextVersion: NEXT_VERSION, bundler: TURBOPACK ? 'turbopack' : 'webpack'
    })}\n`)
    fs.rmSync(RUN_DIR, { recursive: true, force: true })
    process.exit(0)
  }
  process.stdout.write(`\nsidekick live check — Next.js ${NEXT_VERSION}${WEBPACK_FLAG ? ' --webpack' : ''} in ${NEXT_PROJECT}\n\n`)

  // Both ports are this run's own (pid-derived): something already there is a leftover, a reason to stop.
  const busy = async (url) => fetch(url, { redirect: 'manual' }).then(() => true, () => false)
  if (await busy(`http://127.0.0.1:${BRIDGE_PORT}/health`) || await busy(ORIGIN)) {
    process.stderr.write(`127.0.0.1:${BRIDGE_PORT} or ${ORIGIN} already answers. Stop it yourself and try again.\n`)
    process.exit(2)
  }
  const { chromium } = require('../cli/launch/playwright').getChromium({ runtimeDir: CALLER_RUNTIME })

  const next = startNext()
  try {
    process.stdout.write(`next dev answered in ${await waitForNext(next)} ms on ${ORIGIN}\n`)
    const { ensureBridge, setPanelCollapsed } = require('../cli/sidekick')
    process.stdout.write(`bridge ${await ensureBridge({ log: () => {}, projectRoot: NEXT_PROJECT })} on 127.0.0.1:${BRIDGE_PORT}\n`)
    // What `sidekick launch --url` tells the bridge (ruling 13).
    const session = resolveSession({ projectRoot: NEXT_PROJECT, url: `${ORIGIN}${ROUTE}` })
    const configured = await postJson('/api/session-config', bridgePayload(session))
    if (configured.status !== 200) throw new Error(`session config refused: ${JSON.stringify(configured.body)}`)
    sessionOrigins.configure({ origins: session.origins })
    await setPanelCollapsed(false, { log: () => {} }) // the labelled Pick is hidden when collapsed
    const EXTENSION_DIR = generateExtension({ origins: session.origins, port: BRIDGE_PORT, name: 'live-check-next', probes: [...session.probes, NEXT_ROUTER_PROBE], page: session.page })

    let context
    let launcher = { stop: () => {} }
    try {
      context = await chromium.launchPersistentContext(process.env.SIDEKICK_PROFILE_DIR, {
        headless: false, viewport: null,
        args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`]
      })
      const page = context.pages()[0] || (await context.newPage())
      const consoleErrors = []
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
      page.on('pageerror', (err) => consoleErrors.push(String(err.message)))
      launcher = attachControl({ page, account: 'live-check-next@example.com', log: () => {} })

      // A point inside `selector` where it is the topmost element: the pick pill sits over the top of the page
      // in pick mode (HANDOFF Backlog), and a container like <body> is topmost only between its children.
      const pointOn = (selector) => page.evaluate((sel) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const r = el.getBoundingClientRect()
        for (let y = Math.max(r.top + 2, 0); y < Math.min(r.bottom, innerHeight); y += 16) {
          for (let x = Math.max(r.left + 2, 0); x < Math.min(r.right, innerWidth); x += 16) {
            if (document.elementFromPoint(x, y) === el) return { x: Math.round(x), y: Math.round(y) }
          }
        }
        return null
      }, selector)
      const pickAndPoll = async (selector, text) => {
        await page.locator('#dev-chat-host [data-el="pick"]').click()
        await sleep(200)
        const at = await pointOn(selector)
        if (!at) {
          await page.keyboard.press('Escape')
          return { stdout: '', why: `no point on ${selector} where it is the topmost element` }
        }
        await page.mouse.click(at.x, at.y)
        await page.locator('#dev-chat-host .chip').first().waitFor({ timeout: 5000 })
        await page.locator('#dev-chat-host [data-el="input"]').fill(text)
        await page.locator('#dev-chat-host [data-el="send"]').click()
        const got = await run(['poll', '--timeout', '15000'])
        await run(['reply', '--text', 'ok'])
        return got
      }
      const lineOf = (got, label) => ((got.stdout.match(new RegExp(`${label}:.*`)) || [got.why || '(none)'])[0]).trim()

      // ---- 1. the panel on a Next page (a first visit compiles the route: seconds, spec §17.1 #9) --------
      await page.goto(`${ORIGIN}${ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 90000 })
      await page.locator(CLIENT).first().waitFor({ timeout: 60000 })
      await page.locator('#dev-chat-host .wrap').waitFor({ timeout: 15000 })
      check('the panel mounts on a Next.js page', true)
      const pickPath = new URL(page.url()).pathname
      if (pickPath !== ROUTE) process.stdout.write(`  note  ${ROUTE} redirected to ${pickPath}; that page is used below\n`)
      // Under webpack a cold route's client JS can land after the SSR'd element and the panel. Reading the router
      // or picking before hydration finds no React (and stamps data-devchat-pick into HTML React then hydrates).
      await page.waitForFunction((sel) => {
        const el = document.querySelector(sel)
        return Boolean(el && Object.keys(el).some((k) => k.startsWith('__reactFiber$')))
      }, CLIENT, { timeout: 60000 })
      const appRouter = await page.evaluate(() => Boolean(window.next && window.next.appDir === true))
      process.stdout.write(`  ${appRouter ? 'App' : 'Pages'} Router · ${TURBOPACK ? 'Turbopack' : 'webpack'}\n`)

      // ---- 2. a Client Component pick, and the build line -------------------------------------------------
      const client = await pickAndPoll(CLIENT, 'which file is this?')
      const clientSource = lineOf(client, 'source')
      const build = lineOf(client, 'build')
      check('a Client Component pick names a project file', /source:\s+src\/\S+:\d+/.test(clientSource) && !/no source map/.test(clientSource), clientSource)
      if (TURBOPACK) check('under Turbopack the line is exact, not path only', !/path only/.test(clientSource), clientSource)
      check('the build line names Next.js and its version', build.includes(`Next.js ${NEXT_VERSION}`), build)
      check('the build line names the router', build.includes(appRouter ? 'App Router' : 'Pages Router'), build)
      check(TURBOPACK ? 'the build line names Turbopack' : 'the build line names no bundler under webpack', build.includes('Turbopack') === TURBOPACK, build)
      // ---- 2b. sidekick:next-router on the same pick (spec §7.2) ----------------------------------------
      const routed = (await run(['context', '--extra', 'next-router'])).stdout
      const routedOk = appRouter
        ? /"router":\s*"app"/.test(routed) && new RegExp(`"pathname":\\s*"${escapeRe(pickPath)}"`).test(routed)
        : /"router":\s*"pages"/.test(routed) && new RegExp(`"asPath":\\s*"${escapeRe(pickPath)}`).test(routed)
      check("sidekick:next-router names the router and the picked page's path", routedOk, routed.slice(0, 240))

      // ---- 3. a Server Component pick (App Router only) ---------------------------------------------------
      if (appRouter) {
        const server = await pickAndPoll(SERVER, 'and this one?')
        const serverSource = lineOf(server, 'source')
        check('a Server Component pick names its file, marked Server Component',
          /source:\s+src\/\S+:\d+ \(via _debugStack[^)]*, Server Component\)/.test(serverSource), serverSource)
        check('the component chain names the Server Component', /\(Server\)/.test(lineOf(server, 'components')), lineOf(server, 'components'))
      } else {
        skip('a Server Component pick', 'Pages Router: no Server Components')
      }

      // ---- 4. a forced hydration error (ruling 14) --------------------------------------------------------
      const target = `${ORIGIN}${pickPath}`
      // The mismatched document is fulfilled, so it needs Sidekick's fulfilled-origin grant (cli/launch/browser.js).
      await context.grantPermissions(require('../cli/launch/browser').FULFILLED_ORIGIN_PERMISSIONS, { origin: ORIGIN })
      await page.route(target, async (route) => {
        const res = await route.fetch()
        const html = await res.text()
        const body = appRouter
          ? html.replace(/<body([^>]*)>/, '<body$1>sk-hydration-mismatch')
          : html.replace('<div id="__next">', '<div id="__next">sk-hydration-mismatch')
        const headers = { ...res.headers() }
        delete headers['content-encoding']
        delete headers['content-length']
        await route.fulfill({ status: res.status(), headers, body })
      })
      // React's root regeneration (clearContainerSparingly) removes the host only if the panel is already
      // there: a warm dev server hydrates before the panel mounts at document_idle, and the race is lost the
      // other way (measured 2026-10-14). Holding Next's JS chunks back puts hydration after the mount, every
      // time. JS only: a held stylesheet blocks the page's inline scripts, the parser and the panel with them.
      const CHUNKS = (url) => url.origin === ORIGIN && url.pathname.startsWith('/_next/static/chunks/') && url.pathname.endsWith('.js')
      await page.route(CHUNKS, async (route) => { await sleep(1500); await route.continue() })
      const errorsBefore = consoleErrors.length
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await sleep(3500)
      await page.unroute(target)
      await page.unroute(CHUNKS)
      const after = await page.evaluate(() => {
        const h = document.querySelector('#dev-chat-host')
        return { attached: Boolean(h && h.isConnected), wrap: Boolean(h && h.shadowRoot && h.shadowRoot.querySelector('.wrap')), reattached: Number((h && h.dataset.devchatReattached) || 0) }
      })
      const hydration = consoleErrors.slice(errorsBefore).filter((e) => /hydrat/i.test(e))
      check('the forced mismatch is a hydration error', hydration.length > 0, (hydration[0] || `${consoleErrors.length - errorsBefore} other errors`).slice(0, 160))
      check('the panel survives the hydration error', after.attached && after.wrap, JSON.stringify(after))
      if (appRouter) check('on the App Router it survived by re-attaching (spec §17.1 #2)', after.reattached >= 1, JSON.stringify(after))
      const dot = await page.locator('#dev-chat-host [data-el="dot"]').getAttribute('class')
      check('and it is still connected to the bridge', !String(dot).includes('down'), `dot="${dot}"`)

      // ---- 5. a recorded <Link> navigation replays ----------------------------------------------------------
      await page.goto(`${ORIGIN}${LINK_ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 90000 })
      await page.locator('#dev-chat-host .wrap').waitFor({ timeout: 15000 })
      const link = page.locator(LINK).first()
      if (!(await link.waitFor({ timeout: 15000 }).then(() => true, () => false))) {
        skip('a recorded <Link> navigation replays', `no ${LINK} on ${LINK_ROUTE}`)
      } else {
        // The target is visited once first: under webpack, a route's first compile (and its API routes') ends in
        // "Fast Refresh had to perform a full reload" — Next's, not ours — which would turn the <Link> into a page
        // load (measured on todo-next, 2026-10-14). Warm, it navigates client-side as it would for a user.
        const href = await link.getAttribute('href')
        await page.goto(new URL(href, `${ORIGIN}${LINK_ROUTE}`).href, { waitUntil: 'load', timeout: 90000 }).catch(() => {})
        await sleep(3000)
        await page.goto(`${ORIGIN}${LINK_ROUTE}`, { waitUntil: 'domcontentloaded', timeout: 90000 })
        await page.locator('#dev-chat-host .wrap').waitFor({ timeout: 15000 })
        await link.waitFor({ timeout: 15000 })
        const startPath = new URL(page.url()).pathname
        await page.locator('#dev-chat-host [data-el="rec"]').click()
        await page.waitForFunction(() => {
          const el = document.querySelector('#dev-chat-host')
          return !!(el && el.shadowRoot && el.shadowRoot.querySelector('.recbar.on'))
        }, null, { timeout: 5000 }).catch(() => {})
        await page.evaluate(() => { window.__skSamePage = true }) // survives a client-side navigation only
        await link.click()
        await page.waitForURL((u) => u.pathname !== startPath, { timeout: 60000 }).catch(() => {})
        const landed = new URL(page.url()).pathname
        const clientSide = await page.evaluate(() => window.__skSamePage === true)
        check('the <Link> navigated client-side', landed !== startPath && clientSide, `${startPath} → ${landed}${clientSide ? '' : ' (a full page load)'}`)
        await page.waitForFunction(() => {
          const el = document.querySelector('#dev-chat-host')
          const bar = el && el.shadowRoot && el.shadowRoot.querySelector('.recbar-counts')
          return bar && /\d+ step/.test(bar.textContent)
        }, null, { timeout: 5000 }).catch(() => {})
        await page.locator('#dev-chat-host .recbar-stop').click()
        await page.waitForFunction(() => {
          const el = document.querySelector('#dev-chat-host')
          return !!(el && el.shadowRoot && el.shadowRoot.querySelector('.savecard'))
        }, null, { timeout: 5000 }).catch(() => {})
        const name = 'live check next link'
        await page.locator('#dev-chat-host .savecard-name').fill(name)
        await page.locator('#dev-chat-host .savecard-save').click()
        await page.waitForFunction(() => {
          const el = document.querySelector('#dev-chat-host')
          return !!(el && el.shadowRoot && !el.shadowRoot.querySelector('.modalhost.on'))
        }, null, { timeout: 5000 }).catch(() => {})
        const row = ((await bridgeFetch('/api/recordings')).body.recordings || []).find((r) => r.name === name)
        check('the recording holds the click', Boolean(row) && row.steps >= 1, JSON.stringify(row))
        const started = await postJson('/api/run', { id: row && row.id })
        let artifact = null
        for (let i = 0; i < 240 && !artifact && started.body.runId; i += 1) {
          await sleep(500)
          const polled = await bridgeFetch(`/api/run?runId=${encodeURIComponent(started.body.runId)}`)
          if (polled.body.artifact && polled.body.artifact.outcome !== 'running') artifact = polled.body.artifact
        }
        check('the recorded <Link> navigation replays and passes', Boolean(artifact) && artifact.outcome === 'passed',
          JSON.stringify(artifact ? { outcome: artifact.outcome, steps: (artifact.steps || []).map((s) => s.verb) } : started.body).slice(0, 300))
      }

      // ---- 6. no damage -------------------------------------------------------------------------------------
      const ours = consoleErrors.filter((e) => /devchat|dev-chat|sidekick/i.test(e))
      check('no page errors from the extension', ours.length === 0, ours.slice(0, 2).join(' | '))
      if (results.some((r) => !r.ok)) {
        await page.screenshot({ path: path.join(RUN_DIR, 'live-check-next.png') })
        process.stdout.write(`\nscreenshot: ${path.join(RUN_DIR, 'live-check-next.png')}\n`)
      }
    } finally {
      launcher.stop()
      if (context && !process.env.KEEP_OPEN) await context.close().catch(() => {})
    }
  } finally {
    if (!process.env.KEEP_OPEN) {
      await run(['stop'])
      stopNext(next)
    }
  }

  const failed = results.filter((r) => !r.ok)
  const skipped = results.filter((r) => r.skipped).length
  process.stdout.write(`\n${results.length - failed.length - skipped}/${results.length - skipped} checks passed${skipped ? `, ${skipped} skipped` : ''}\n`)
  if (!failed.length && !process.env.KEEP_OPEN) fs.rmSync(RUN_DIR, { recursive: true, force: true })
  else process.stdout.write(`kept ${RUN_DIR} for inspection (next dev's output: ${NEXT_LOG})\n`)
  if (failed.length) process.exit(1)
}

main().catch((err) => { process.stderr.write(`\n${err.stack}\n`); process.exit(1) })
