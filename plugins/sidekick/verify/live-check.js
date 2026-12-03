// plugins/sidekick/verify/live-check.js
// Drives the whole loop in a real browser with the real extension, against a React 17 fixture.
//
// Everything here is the part that unit tests structurally cannot reach: whether Chromium actually
// loads an unpacked MV3 extension under Playwright, whether a MAIN-world content script can read
// React fibers that an isolated world cannot see, and whether a message typed into the panel comes
// out of `sidekick poll` with a usable source pointer attached.
//
// Deliberately does not need the app, a build, or auth tokens — it serves its own fixture on its own
// 127.0.0.1 port and generates an extension whose content_scripts match that origin.
//
//   node verify/live-check.js            # from plugins/sidekick; needs a display (headed)
//   KEEP_OPEN=1 node verify/live-check.js
'use strict'
const http = require('http')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')

// Everything this check touches is its own: a port, a state dir, a profile and a project root, chosen
// here before any Sidekick module reads them — whatever the caller exported. It must never stop the
// user's bridge, kill their browser, or write into their project. Spawned `serve` children inherit it.
// The run dir is real-pathed: the bridge keys its project by real path (/var → /private/var on macOS),
// and a project root it does not recognise is refused with a 409.
const CALLER_PROJECT = process.env.CLAUDE_PROJECT_DIR || process.cwd()
// Sidekick's own Playwright is the caller's (`sidekick setup-browser`), read before the state dir is ours.
const CALLER_RUNTIME = require('./caller-runtime').callerRuntimeDir()
const RUN_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-live-')))
process.env.SIDEKICK_PORT = String(4900 + (process.pid % 90))
process.env.SIDEKICK_STATE_DIR = path.join(RUN_DIR, 'state')
process.env.SIDEKICK_PROFILE_DIR = path.join(RUN_DIR, 'state', 'profile')
process.env.CLAUDE_PROJECT_DIR = path.join(RUN_DIR, 'project')
fs.mkdirSync(process.env.CLAUDE_PROJECT_DIR, { recursive: true })

// Playwright is resolved inside main(), after the guards: a refusal must not depend on a browser.
const { PORT: BRIDGE_PORT } = require('../bridge/constants')
const { STATE_DIR } = require('../bridge/state')
const { attach: attachControl } = require('../bridge/control-client')
const { generateExtension } = require('../cli/launch/extension')
// Plan 14: this run's recording id, the way `sidekick launch` mints one.
const LIVE_REC = require('../cli/launch/run').mintRecId()
const sessionOrigins = require('../bridge/session-origins')
const { resolveReactDir } = require('./react-umd')
const { resolveReact19Dir, bundleReact19 } = require('./react19')

let APP_ORIGIN = '' // set once the fixture is listening on its own port
const PROJECT_ROOT = process.env.CLAUDE_PROJECT_DIR
const CLI = path.join(__dirname, '../cli/sidekick.js')
const HOOK = path.join(__dirname, '../hooks/activity-hook.js')
const VERIFY_DIR = __dirname

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}\n`)
  return ok
}

const run = (args, env = process.env) => new Promise((resolve) => {
  const child = execFile(process.execPath, [CLI, ...args], { env, timeout: 30000 },
    (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, stdout, stderr }))
  child.stdin.end()
})

// Serve the fixture plus the two React UMD bundles (see react-umd.js for where they come from).
const CSP_HEADER = "style-src 'self'; img-src 'self'; require-trusted-types-for 'script'" // spec §15, verbatim

function serveFixture(reactDir, react19Dir) {
  const react19Bundle = bundleReact19(react19Dir)
  const files = {
    '/': path.join(VERIFY_DIR, 'fixture.html'),
    '/csp': path.join(VERIFY_DIR, 'fixture-csp.html'),
    '/react19': path.join(VERIFY_DIR, 'fixture-react19.html'),
    '/router': path.join(VERIFY_DIR, 'fixture-router.html'),
    // React Router 5's own UMD build, beside the React 17 builds it needs (Plan 8, spec §7.2).
    '/react-router-dom.js': path.join(reactDir, 'react-router-dom/umd/react-router-dom.js'),
    '/react.development.js': path.join(reactDir, 'react/umd/react.development.js'),
    '/react-dom.development.js': path.join(reactDir, 'react-dom/umd/react-dom.development.js')
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid')
    // An SSO-style hop (spec §7.1): 302 to the same server under another origin. `localhost` and
    // `127.0.0.1` are different origins, and only the latter is a session origin.
    if (url.pathname === '/sso') {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/login?state=sk-secret` })
      res.end()
      return
    }
    if (url.pathname === '/react19-bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      res.end(react19Bundle)
      return
    }
    // D4's off-origin hop: out to `localhost` (not a session origin — no panel there), then straight back.
    if (url.pathname === '/hop') {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/back` })
      res.end()
      return
    }
    if (url.pathname === '/back') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(`<!doctype html><title>IdP stand-in</title><script>location.replace('http://127.0.0.1:${server.address().port}/?back=1')</script>`)
      return
    }
    // The fixture fires one request at this path on purpose — a failed call is what the network tail
    // exists to capture, and a 200 would not exercise the response-body branch.
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{"errorMessage":"fixtureFailure"}')
      return
    }
    const file = files[url.pathname] || files['/']
    if (!fs.existsSync(file)) { res.writeHead(404).end('not found'); return }
    res.writeHead(200, {
      'content-type': url.pathname.endsWith('.js') ? 'application/javascript' : 'text/html',
      ...(url.pathname === '/csp' ? { 'content-security-policy': CSP_HEADER } : {})
    })
    fs.createReadStream(file).pipe(res)
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      APP_ORIGIN = `http://127.0.0.1:${server.address().port}`
      resolve(server)
    })
  })
}

async function main() {
  if (process.argv.includes('--plan')) {
    process.stdout.write(`${JSON.stringify({ bridgePort: BRIDGE_PORT, stateDir: STATE_DIR, profileDir: process.env.SIDEKICK_PROFILE_DIR, projectRoot: PROJECT_ROOT })}\n`)
    fs.rmSync(RUN_DIR, { recursive: true, force: true })
    process.exit(0)
  }
  process.stdout.write('\nsidekick live check\n===================\n\n')

  const reactDir = resolveReactDir({
    candidates: [process.env.SIDEKICK_REACT_DIR, path.join(CALLER_PROJECT, 'node_modules')],
    runtimeDir: path.join(os.homedir(), '.claude-sidekick', 'runtime', 'live-check-react'),
    install: process.env.SIDEKICK_INSTALL_REACT === '1'
  })
  // The router check needs react-router-dom 5's UMD build in the same node_modules (5.x ships one).
  const routerBundle = fs.existsSync(path.join(reactDir, 'react-router-dom', 'umd', 'react-router-dom.js'))
  const react19Dir = resolveReact19Dir({
    candidates: [process.env.SIDEKICK_REACT19_DIR],
    runtimeDir: path.join(os.homedir(), '.claude-sidekick', 'runtime', 'live-check-react19'),
    install: process.env.SIDEKICK_INSTALL_REACT === '1'
  })
  // The port is this run's own (pid-derived), so a bridge already there is a leftover from a crashed
  // run with the same pid — a reason to stop, never to shut it.
  const bridgeBusy = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`).then((r) => r.ok).catch(() => false)
  if (bridgeBusy) {
    process.stderr.write(`A bridge is already running on 127.0.0.1:${BRIDGE_PORT}, and live-check would restart it.\n` +
      'Stop it yourself and try again.\n')
    process.exit(2)
  }
  // Sidekick's own Playwright (or SIDEKICK_PLAYWRIGHT). CALLER_PROJECT is only where the React 17 builds come from.
  const { chromium } = require('../cli/launch/playwright').getChromium({ runtimeDir: CALLER_RUNTIME })

  const server = await serveFixture(reactDir, react19Dir)
  process.stdout.write(`fixture serving on ${APP_ORIGIN}\n`)

  // Bring a bridge up *before* Chromium, as `sidekick launch` does — the panel has nothing to connect
  // to otherwise — and tell it about this session, then generate the extension for the fixture origin.
  const { ensureBridge } = require('../cli/sidekick')
  // The outer finally stops the bridge whatever fails after it started (carried from Plan 2: a failure
  // between ensureBridge and the browser's try leaked a detached bridge).
  try {
    const bridgeState = await ensureBridge({ log: (m) => process.stdout.write(`${m}\n`), projectRoot: PROJECT_ROOT })
    process.stdout.write(`bridge ${bridgeState} on 127.0.0.1:${BRIDGE_PORT}\n`)
    const configured = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/api/session-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectRoot: PROJECT_ROOT, name: 'live-check', envName: '--url', url: `${APP_ORIGIN}/`, origins: [APP_ORIGIN], assetOrigins: [], export: { dir: 'e2e/tests' }, replay: { enabled: true, recId: LIVE_REC }, local: false })
    })
    if (!configured.ok) throw new Error(`session config refused: ${await configured.text()}`)
    sessionOrigins.configure({ origins: [APP_ORIGIN] }) // this process is the launcher
    // Expanded, as `sidekick launch --expanded` does: the checks below click the labelled Pick, which a
    // collapsed panel hides (it shows only the rail's icon twin). The default became collapsed after
    // this check was written; set before the browser opens, because the panel reads it once, on hydrate.
    await require('../cli/sidekick').setPanelCollapsed(false, { log: () => {} })
    const EXTENSION_DIR = generateExtension({
      origins: [APP_ORIGIN], port: BRIDGE_PORT, name: 'live-check',
      replay: { enabled: true, mask: [], block: [], recId: LIVE_REC },
      probes: [path.join(VERIFY_DIR, 'fixture-probe.js'), path.join(VERIFY_DIR, '..', 'probes', 'catalogue', 'react-router.js')]
    })

    const profileDir = process.env.SIDEKICK_PROFILE_DIR
    // Downloads land in this run's own folder, not ~/Downloads: Chromium reads its download folder from the
    // profile's Preferences, which must exist before the browser starts.
    const DOWNLOAD_DIR = path.join(RUN_DIR, 'downloads')
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })
    fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true })
    fs.writeFileSync(path.join(profileDir, 'Default', 'Preferences'),
      JSON.stringify({ download: { default_directory: DOWNLOAD_DIR, prompt_for_download: false } }))
    let context
    let launcher = { stop: () => {} }

    try {
      context = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        viewport: null,
        args: [
          `--disable-extensions-except=${EXTENSION_DIR}`,
          `--load-extension=${EXTENSION_DIR}`
        ]
      })

      const consoleErrors = []
      const page = context.pages()[0] || (await context.newPage())
      // What `sidekick launch` does: Chromium, not Playwright, owns downloads (see browser.js).
      await require('../cli/launch/browser').useChromiumDownloads(context, page, { log: (m) => process.stdout.write(`${m}\n`) })
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
      page.on('pageerror', (err) => consoleErrors.push(String(err.message)))

      // The launcher half of the control channel — the same thing `sidekick launch`
      // attaches. Without it `launcherAlive()` on the bridge stays false and /api/run refuses every
      // replay with "no launcher is attached", so the record → run → export section below needs this
      // running for the whole session.
      launcher = attachControl({ page, account: 'live-check@example.com', log: () => {} })

      // What openBrowser does (Plan 14, ruling 2): only the launcher's own page is screen-recorded.
      await page.addInitScript(require('../cli/launch/browser').LAUNCHER_MARK)
      await page.goto(`${APP_ORIGIN}/`, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('[data-testid="board-card"]', { timeout: 10000 })

      // ---- 1. the extension loaded and the panel mounted --------------------------------------
      // The host itself is deliberately zero-area — its shadow content is position:fixed so the panel
      // cannot disturb the app's layout. So wait on the panel inside the shadow root, which has real
      // geometry, and only assert attachment on the host.
      const host = page.locator('#dev-chat-host')
      await host.waitFor({ state: 'attached', timeout: 15000 })
      check('extension loads under launchPersistentContext', await host.count() === 1)

      await page.locator('#dev-chat-host .wrap').waitFor({ timeout: 15000 })
      check('panel is visible and does not occupy page layout',
        (await page.locator('#dev-chat-host').boundingBox()) === null ||
        (await page.locator('#dev-chat-host').evaluate((el) => el.getBoundingClientRect().height)) === 0)

      const title = page.locator('#dev-chat-host .title')
      check('panel mounts inside its shadow root', (await title.textContent()).trim().startsWith('Sidekick'))

      // ---- 2. the bridge came up and the panel is connected -----------------------------------
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        const dot = el && el.shadowRoot && el.shadowRoot.querySelector('[data-el="dot"]')
        return dot && !dot.className.includes('down')
      }, { timeout: 15000 }).catch(() => {})
      const dotClass = await page.locator('#dev-chat-host [data-el="dot"]').getAttribute('class')
      check('service worker reached the bridge', !dotClass.includes('down'), `dot="${dotClass}"`)

      // ---- 1b. the page removes the panel (spec §17.2 item 1): the same host comes back -------
      // Every check after this one runs on the re-attached host, so a re-attach that broke the panel
      // would fail the rest of the run too.
      const reattached = await page.evaluate(async () => {
        const host = document.querySelector('#dev-chat-host')
        host.remove()
        const started = performance.now()
        while (!host.isConnected && performance.now() - started < 500) await new Promise((r) => requestAnimationFrame(r))
        return { back: host.isConnected, same: document.querySelector('#dev-chat-host') === host, ms: Math.round(performance.now() - started) }
      })
      check('a removed panel host is re-attached, the same element, within 500 ms', reattached.back && reattached.same, JSON.stringify(reattached))
      const dotAfter = await page.locator('#dev-chat-host [data-el="dot"]').getAttribute('class')
      check('the re-attached panel is still connected to the bridge', !String(dotAfter).includes('down'), `dot="${dotAfter}"`)

      // ---- 3. THE key one: MAIN-world probe reads a fiber the panel cannot see -----------------
      // First prove the isolated world really is blind to it, so the test below means something.
      const isolatedBlind = await page.evaluate(() => {
        // page-world check for comparison: the expando IS here
        const el = document.querySelector('[data-testid="board-card"]')
        return Object.keys(el).some((k) => k.startsWith('__reactFiber$'))
      })
      check('React fibers exist on the fixture nodes (page world)', isolatedBlind)

      // ---- 3a. picking gets the panel out of the way, and lets you back out ---------------------
      const panelHidden = () => page.evaluate(() => {
        const root = document.querySelector('#dev-chat-host').shadowRoot
        return root.querySelector('.wrap').classList.contains('hidden')
      })
      const pillShown = () => page.evaluate(() => {
        const root = document.querySelector('#dev-chat-host').shadowRoot
        return root.querySelector('.pickbar').classList.contains('on')
      })
      const chipCount = () => page.locator('#dev-chat-host .chip').count()

      await page.locator('#dev-chat-host [data-el="pick"]').click()
      check('picking hides the panel and shows the cancel pill',
        (await panelHidden()) && (await pillShown()))

      // An element under where the panel was docked — unreachable unless the panel really got out of
      // the way. This is the actual complaint the change was made for.
      const behindPanel = await page.evaluate(() => {
        const b = document.querySelector('[data-testid="board-card"]').getBoundingClientRect()
        // Probe a point in the right-hand column the panel normally occupies.
        const el = document.elementFromPoint(window.innerWidth - 120, b.y + 10)
        return el ? (el.id || el.tagName.toLowerCase()) : null
      })
      check('the area under the docked panel is now hit-testable',
        behindPanel !== 'dev-chat-host', `elementFromPoint → ${behindPanel}`)

      // Esc must return the panel without attaching anything.
      await page.keyboard.press('Escape')
      check('Esc leaves picking and restores the panel',
        !(await panelHidden()) && !(await pillShown()))
      check('Esc attaches nothing', (await chipCount()) === 0)

      // The cancel pill must do the same — it is the only affordance while the panel is hidden.
      await page.locator('#dev-chat-host [data-el="pick"]').click()
      await page.locator('#dev-chat-host [data-el="cancelpick"]').click()
      check('the cancel pill leaves picking and restores the panel',
        !(await panelHidden()) && !(await pillShown()))
      check('cancelling attaches nothing', (await chipCount()) === 0)

      // ---- 3b. a real pick ----------------------------------------------------------------------
      await page.locator('#dev-chat-host [data-el="pick"]').click()
      await page.locator('[data-testid="board-card"]').click()
      // Not at once: after a real pick panel.js keeps the panel hidden for CAPTURE_HEADSTART_MS (350ms) so
      // the launcher can screenshot without touching it. Waiting still fails if the panel never returns.
      const restored = await page.waitForFunction(() => {
        const root = document.querySelector('#dev-chat-host').shadowRoot
        return !root.querySelector('.wrap').classList.contains('hidden')
      }, null, { timeout: 3000 }).then(() => true, () => false)
      check('a completed pick restores the panel too', restored)

      const chip = page.locator('#dev-chat-host .chip').first()
      await chip.waitFor({ timeout: 5000 })
      const chipText = (await chip.textContent()).replace(/\s+/g, ' ').trim()
      check('picker attaches the element as a chip', chipText.length > 0, chipText)
      check('probe resolved the component name', /TodoCard/.test(chipText), chipText)
      check('probe resolved _debugSource to file:line', /TodoCard\.js:42/.test(chipText), chipText)

      // ---- 4. send -> poll: does it arrive with a repo-relative path? --------------------------
      await page.locator('#dev-chat-host [data-el="input"]').fill('why is this card misaligned?')
      await page.locator('#dev-chat-host [data-el="send"]').click()

      const polled = await run(['poll', '--timeout', '15000'])
      check('poll receives the message', /why is this card misaligned\?/.test(polled.stdout))
      check('poll receives a repo-relative source path',
        /app\/src\/components\/Todo\/TodoCard\.js:42/.test(polled.stdout),
        (polled.stdout.match(/source:.*/) || ['(none)'])[0].trim())
      check('element data stays fenced as untrusted', /<untrusted-page-content>/.test(polled.stdout))

      // ---- 4b. page context: the half that needs no pick at all ---------------------------------
      check('page context rides along with the message', /url:\s+\//.test(polled.stdout),
        (polled.stdout.match(/url:.*/) || ['(none)'])[0].trim())
      check('viewport and breakpoint are reported', /viewport:\s+\d+x\d+.*\((xs|sm|md|lg|xl|2xl)\)/.test(polled.stdout),
        (polled.stdout.match(/viewport:.*/) || ['(none)'])[0].trim())
      check('the build story is derived from the probe', /build:\s+React found · _debugSource available/.test(polled.stdout),
        (polled.stdout.match(/build:.*/) || ['(none)'])[0].trim())
      check('the pull channel is advertised, or the agent will never use it',
        /evidence:\s+\S+\.json/.test(polled.stdout) && /more:/.test(polled.stdout))
      // Phase 1 captures identity and markup; styles and props arrive with the in-page enrichment.
      // The picker captures the innermost node under the cursor, which for a centred click is a child
      // of the card rather than the card itself — so assert on markup, not on the card's own test id.
      const pulled = await run(['context', '--html', '#1'])
      check('a pull returns the full section from the bundle on disk',
        pulled.code === 0 && /untrusted-page-content/.test(pulled.stdout) && /<\w+[^>]*>/.test(pulled.stdout),
        (pulled.stdout.split('\n')[1] || '').trim().slice(0, 70))

      const listed = await run(['context'])
      check('with no section named, a pull returns an index rather than a dump',
        listed.code === 0 && /Pull one:/.test(listed.stdout) && !/<html/.test(listed.stdout))

      // ---- 4c. the runtime tail ------------------------------------------------------------------
      // Everything above this point passed for a whole session in which console, network, storage and
      // serverData were silently absent from every message: they ride a separate MAIN-world handshake
      // that nothing here had ever exercised. These four checks are that gap.
      const console_ = await run(['context', '--console'])
      check('the console tail reaches the agent',
        console_.code === 0 && /a fixture error the agent should be able to read/.test(console_.stdout),
        (console_.stdout.split('\n')[1] || '').trim().slice(0, 70))

      const network = await run(['context', '--network'])
      check('the network tail reaches the agent',
        network.code === 0 && /deliberately-missing/.test(network.stdout),
        (network.stdout.match(/"status":\s*\d+/) || ['(no status)'])[0])
      check('a failed request keeps its response body — the reason lives there, not in the status',
        /fixtureFailure/.test(network.stdout))

      // The distinction the whole fix turns on: a recorder that answered must never be reported as one
      // that did not, and vice versa.
      check('a working recorder leaves no failure marker on the page block',
        !/recorder:\s+UNAVAILABLE/.test(polled.stdout),
        (polled.stdout.match(/recorder:.*/) || ['(no recorder line — correct)'])[0].trim())

      // ---- 4d. a project's probe contribution travels page → panel → bridge → CLI ------------------
      check('the contribution is listed among the captured sections', /captured:.*extra:fixture/.test(polled.stdout),
        (polled.stdout.match(/captured:.*/) || ['(none)'])[0].trim())
      const pulledExtra = await run(['context', '--extra', 'fixture'])
      check('context --extra pulls it', /"tag":\s*"DIV"/.test(pulledExtra.stdout), pulledExtra.stdout.slice(0, 200))
      // D3: hooks used to be dropped by the panel's allow-list, so --hooks was always empty.
      const pulledHooks = await run(['context', '--hooks'])
      check('hooks reach the bridge now (D3)', /\[\s*false\s*\]/.test(pulledHooks.stdout), pulledHooks.stdout.slice(0, 200))

      // ---- 5. loader + interim note ------------------------------------------------------------
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        return el && el.shadowRoot && !!el.shadowRoot.querySelector('.typing')
      }, { timeout: 10000 }).catch(() => {})
      check('loader appears while the agent works',
        await page.locator('#dev-chat-host .typing').count() > 0)

      await run(['status', '--text', 'reading TodoCard.js'])
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        const notes = el && el.shadowRoot && el.shadowRoot.querySelector('.notes')
        return notes && /reading TodoCard\.js/.test(notes.textContent)
      }, { timeout: 10000 }).catch(() => {})
      check('interim note reaches the panel',
        /reading TodoCard\.js/.test(await page.locator('#dev-chat-host .body').innerText()))

      // ---- 5b. the PostToolUse hook's activity feed ---------------------------------------------
      // Drive the real hook script with real PostToolUse payloads rather than posting to /api/activity
      // directly, so this covers the summarising step the harness actually exercises.
      const fireHook = (payload) => new Promise((resolve) => {
        const child = execFile(process.execPath, [HOOK], { env: process.env, timeout: 5000 },
          () => resolve())
        child.stdin.end(JSON.stringify(payload))
      })
      await fireHook({ tool_name: 'Read', tool_input: { file_path: '/b/app/src/x/TodoCard.js' } })
      await fireHook({ tool_name: 'Read', tool_input: { file_path: '/b/app/src/x/TodoCard.js' } })
      await fireHook({ tool_name: 'Edit', tool_input: { file_path: '/b/app/src/x/TodoCard.js' } })
      await fireHook({ tool_name: 'Bash', tool_input: { command: 'npm test -- TodoCard' } })

      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        return el && el.shadowRoot && !!el.shadowRoot.querySelector('.acts li')
      }, { timeout: 10000 }).catch(() => {})

      const actsText = await page.locator('#dev-chat-host .acts').innerText().catch(() => '')
      check('the hook feed reaches the panel', /TodoCard\.js/.test(actsText), actsText.replace(/\n/g, ' | '))
      check('repeated calls show a count rather than repeating', /×2/.test(actsText), actsText.replace(/\n/g, ' | '))
      check('the bash command appears as its head', /npm test/.test(actsText))
      check('intent notes and tool activity stay visually separate',
        (await page.locator('#dev-chat-host .notes').count()) > 0 &&
        (await page.locator('#dev-chat-host .acts').count()) > 0,
        'notes are Claude’s words; acts are the machine log')

      // The mid-turn state is the one nobody sees in the final screenshot, and it is the whole point
      // of the progress work — capture it while the loader is still up.
      await page.screenshot({ path: path.join(STATE_DIR, 'live-check-working.png') })

      // ---- 6. markdown reply -------------------------------------------------------------------
      await run(['reply', '--text', '## Fixed it\n\nChanged `padding` in:\n\n- TodoCard.js\n\n```js\nconst pad = 16\n```'])
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        return el && el.shadowRoot && !!el.shadowRoot.querySelector('.msg.agent .bubble h2')
      }, { timeout: 10000 }).catch(() => {})

      check('markdown renders as HTML',
        await page.locator('#dev-chat-host .msg.agent .bubble h2').count() > 0)
      check('code fences render', await page.locator('#dev-chat-host .msg.agent .bubble pre code').count() > 0)
      check('loader clears when the reply lands',
        await page.locator('#dev-chat-host .typing').count() === 0)

      // ---- 7. transcript survives a full page load ---------------------------------------------
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.locator('#dev-chat-host .msg.agent').first().waitFor({ timeout: 15000 })
      check('transcript survives a reload (rebuilt from the bridge)',
        /Fixed it/.test(await page.locator('#dev-chat-host .body').innerText()))

      // Exactly one exchange, in order. Without this a stale state file or a double-render reads as
      // a pass — it is how the first run of this check looked fine while showing three bubbles.
      const bubbles = await page.locator('#dev-chat-host .msg').evaluateAll(
        (nodes) => nodes.map((n) => (n.className.match(/msg (\w+)/) || [])[1])
      )
      check('the transcript is exactly one user turn and one reply',
        JSON.stringify(bubbles) === JSON.stringify(['user', 'agent']), bubbles.join(' → '))

      // ---- 6b. React 19 dev (spec §15), and when its owner stacks run out (§16.1) ----------------
      const pickAndPoll = async (selector, text) => {
        await page.locator('#dev-chat-host [data-el="pick"]').click()
        await page.locator(selector).click()
        await page.locator('#dev-chat-host .chip').first().waitFor({ timeout: 5000 })
        await page.locator('#dev-chat-host [data-el="input"]').fill(text)
        await page.locator('#dev-chat-host [data-el="send"]').click()
        const got = await run(['poll', '--timeout', '15000'])
        await run(['reply', '--text', 'ok'])
        return (got.stdout.match(/build:.*/) || ['(none)'])[0].trim()
      }
      await page.goto(`${APP_ORIGIN}/react19`, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('[data-testid="r19-last"]', { timeout: 20000 })
      await page.locator('#dev-chat-host').waitFor({ state: 'attached', timeout: 15000 })
      const firstBuild = await pickAndPoll('[data-testid="r19-first"]', 'react 19 first')
      check('React 19 dev: an element inside the stack cap has a source', /_debugStack available \(React 19 dev\)/.test(firstBuild), firstBuild)
      const lastBuild = await pickAndPoll('[data-testid="r19-last"]', 'react 19 last')
      check("React 19 dev: past 10,000 elements in one render it says so, never 'production'", /past React's stack cap/.test(lastBuild), lastBuild)
      await new Promise((r) => setTimeout(r, 1100)) // §16.1: React resets the counter after a second
      await page.locator('[data-testid="r19-only-last"]').click()
      await page.waitForFunction(() => document.querySelectorAll('li').length === 1, null, { timeout: 5000 })
      const freshBuild = await pickAndPoll('[data-testid="r19-last"]', 'react 19 fresh')
      check('React 19 dev: a render a second later has real stacks again (spec §16.1)', /_debugStack available \(React 19 dev\)/.test(freshBuild), freshBuild)
      await page.goto(`${APP_ORIGIN}/`, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('[data-testid="board-card"]', { timeout: 10000 })

      // ---- 8. record -> run -> export round trip -----------------------------------------------
      //
      // The whole point of this feature, proven end to end against a real page: a click captured for
      // real, a checkpoint appended to the bridge, a replay of the saved recording against the same
      // fixture, and an exported spec that agrees with what replayed.
      //
      // Recording is started and stopped through the real panel buttons rather than raw POSTs to
      // /api/record/start and /api/record/stop. Only `startRecording()` in panel.js installs
      // record.js's content-script listener (see panel.js:215) — a raw POST to /api/record/start would
      // update the bridge's state but never install the listener, so "a real click is captured as a
      // step" would prove nothing. The checkpoint itself IS posted directly to the bridge: the
      // annotation modal's own behaviour already has record-ui.test.js and record-geometry.test.js, and
      // this section exists to prove the record/replay/export handoff, not to re-drive the modal.
      const bridgeFetch = (p, opts) => fetch(`http://127.0.0.1:${BRIDGE_PORT}${p}`, opts)
        .then(async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) }))

      await page.locator('#dev-chat-host [data-el="rec"]').click()
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        return !!(el && el.shadowRoot && el.shadowRoot.querySelector('.recbar.on'))
      }, { timeout: 5000 }).catch(() => {})
      check('the record button starts a recording and shows the bar',
        await page.locator('#dev-chat-host .recbar').evaluate((el) => el.classList.contains('on')))

      await page.locator('[data-testid="add-todo"]').click()
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        const bar = el && el.shadowRoot && el.shadowRoot.querySelector('.recbar-counts')
        return bar && /1 step/.test(bar.textContent)
      }, { timeout: 5000 }).catch(() => {})
      const afterClick = await bridgeFetch('/api/recordings')
      check('a real click is captured as a step by the installed recorder',
        (afterClick.body.inFlight || []).length === 1, JSON.stringify(afterClick.body.inFlight))

      const checkpointRes = await bridgeFetch('/api/record/checkpoint', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label: 'Items left shown',
          note: 'the counter should read 3 left',
          asserts: [{ kind: 'containsText', value: '$34' }],
          screenshot: 'element',
          severity: 'blocking',
          recorded: { text: '$34' },
          target: {
            tag: 'div', text: '$34',
            candidates: [{ kind: 'testid', css: '[data-testid="board-card"]', unique: true }]
          }
        })
      })
      check('the checkpoint is appended to the in-flight recording',
        checkpointRes.status === 200 && checkpointRes.body.recording.checks === 1,
        JSON.stringify(checkpointRes.body))

      await page.locator('#dev-chat-host .recbar-stop').click()
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        return !!(el && el.shadowRoot && el.shadowRoot.querySelector('.savecard'))
      }, { timeout: 5000 }).catch(() => {})
      check('stopping opens the save card with both steps listed',
        await page.locator('#dev-chat-host .rec-step').count() === 2)

      const recordingName = 'live check round trip'
      await page.locator('#dev-chat-host .savecard-name').fill(recordingName)
      await page.locator('#dev-chat-host .savecard-save').click()
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        return !!(el && el.shadowRoot && !el.shadowRoot.querySelector('.modalhost.on'))
      }, { timeout: 5000 }).catch(() => {})
      check('saving closes the card and un-hides the panel',
        !(await page.locator('#dev-chat-host .wrap').evaluate((el) => el.classList.contains('hidden'))))

      const listedAfterSave = await bridgeFetch('/api/recordings')
      const savedRow = (listedAfterSave.body.recordings || []).find((r) => r.name === recordingName)
      check('/api/recordings lists it with the click and the checkpoint',
        Boolean(savedRow) && savedRow.steps === 2 && savedRow.checks === 1, JSON.stringify(savedRow))
      const recordingId = savedRow && savedRow.id

      // The recordings list's ⇩, pressed for real: the worker's saveDownload, chrome.downloads and the
      // launcher's download handling are only ever together here. Expect the named file, not a UUID.
      // Plan 20 (F26): lean — a .recording.json, or a .recording.zip of recording.json and images/ only.
      await page.locator('#dev-chat-host [data-el="reclist"]').click()
      await page.locator(`#dev-chat-host [data-download="${recordingId}"]`).click()
      const slugOf = savedRow && savedRow.slug
      let wantFile = null
      let downloaded = null
      let zipNames = null
      for (let i = 0; i < 40 && !downloaded; i += 1) {
        await new Promise((r) => setTimeout(r, 250))
        for (const ext of ['json', 'zip']) {
          const file = path.join(DOWNLOAD_DIR, `${slugOf}.recording.${ext}`)
          try {
            const bytes = fs.readFileSync(file)
            if (ext === 'json') downloaded = JSON.parse(bytes.toString('utf8'))
            else {
              const files = require('../bridge/zip').readZip(bytes)
              zipNames = [...files.keys()]
              downloaded = JSON.parse(files.get('recording.json').toString('utf8'))
            }
            wantFile = file
          } catch { /* not there yet */ }
        }
      }
      const notice = await page.locator('#dev-chat-host .cpmodal-body').innerText({ timeout: 500 }).catch(() => '')
      check('the recordings list downloads the recording as a named file', Boolean(downloaded) &&
        downloaded.format === 'sidekick-recording' && downloaded.name === recordingName && downloaded.originId === recordingId,
        downloaded ? path.basename(wantFile) : `${notice || 'no file'} — in ${DOWNLOAD_DIR}: ${fs.readdirSync(DOWNLOAD_DIR).join(', ') || 'nothing'}`)
      check('the recording\'s download is lean: no network.har, no manifest, no replay (Plan 20)',
        Boolean(downloaded) && (!zipNames || zipNames.every((name) => name === 'recording.json' || name.startsWith('images/'))),
        zipNames ? zipNames.join(', ') : (wantFile ? path.basename(wantFile) : 'no file'))

      // Plan 20: a folder — made, the recording moved in, ⇩ pressed for real (the worker's download-folder
      // branch), the zip imported back with Keep both, and the list shows "<folder> (copy)".
      const postJson = (p, body) => bridgeFetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const madeFolder = await postJson('/api/folders/create', { name: 'Live check folder' })
      const folderId = madeFolder.body && madeFolder.body.id
      const movedIn = await postJson('/api/recordings/move', { id: recordingId, folderId })
      await page.locator('#dev-chat-host [data-el="reclist"]').click() // close the list…
      await page.locator('#dev-chat-host [data-el="reclist"]').click() // …and open it on the new folder
      await page.locator(`#dev-chat-host [data-folder-download="${folderId}"]`).click()
      const folderFile = path.join(DOWNLOAD_DIR, 'live-check-folder.folder.zip')
      let folderZip = null
      for (let i = 0; i < 40 && !folderZip; i += 1) {
        await new Promise((r) => setTimeout(r, 250))
        try { folderZip = fs.readFileSync(folderFile) } catch { /* not there yet */ }
      }
      const reimported = folderZip
        ? await postJson('/api/recordings/import', { filename: path.basename(folderFile), base64: folderZip.toString('base64'), onConflict: 'keep-both' })
        : { status: 0, body: {} }
      const foldersAfter = ((await bridgeFetch('/api/recordings')).body.folders || []).map((f) => f.name)
      check('a folder downloads from the panel and imports back with Keep both as "<folder> (copy)" (Plan 20)',
        madeFolder.status === 200 && movedIn.status === 200 && Boolean(folderZip) && reimported.status === 200 &&
          foldersAfter.includes('Live check folder') && foldersAfter.includes('Live check folder (copy)'),
        `create ${madeFolder.status}, move ${movedIn.status}, zip ${folderZip ? folderZip.length : 'missing'}, import ${reimported.status} ${JSON.stringify(reimported.body).slice(0, 160)}, folders: ${foldersAfter.join(' | ')}`)
      // The whole session as HAR, through the real launcher: the fixture's own page load is in it.
      const sessionHarRes = await bridgeFetch('/api/har')
      let sessionHar = null
      try { sessionHar = JSON.parse(Buffer.from(sessionHarRes.body.base64, 'base64').toString('utf8')) } catch { /* reported below */ }
      const sessionProblems = sessionHar ? require('../bridge/har').harProblems(sessionHar) : [JSON.stringify(sessionHarRes.body).slice(0, 200)]
      const documents = sessionHar ? sessionHar.log.entries.filter((e) => e._resourceType === 'document') : []
      check('a session HAR from the launcher is valid and holds the page loads (Plan 13)',
        sessionProblems.length === 0 && documents.length > 0,
        sessionProblems.length ? sessionProblems.slice(0, 3).join('; ') : `${sessionHar.log.entries.length} entries, ${documents.length} document(s), timing: ${[...new Set(sessionHar.log.entries.map((e) => (e._sidekick.timing || 'chromium')))].join('/')}`)
      // Plan 14: the launcher's page records itself, and a session export carries it. A batch goes every
      // 2 s, so the page has had well over that by now; the bridge's store says what arrived.
      const exported = await bridgeFetch('/api/session-export')
      let bundle = null
      try { bundle = require('../bridge/bundle').readBundle(fs.readFileSync(exported.body.path)) } catch { /* reported below */ }
      const events = bundle && bundle.files.has('replay/events.json') ? JSON.parse(bundle.files.get('replay/events.json').toString('utf8')) : []
      check('the launcher\'s page records: a batch reaches the bridge and a session export has replay/events.json with a full snapshot (Plan 14)',
        events.some((e) => e.type === 2) && bundle.manifest.replay.included,
        bundle ? `${events.length} events, ${bundle.manifest.replay.sheets} sheet(s), gaps: ${JSON.stringify(bundle.manifest.gaps)}` : JSON.stringify(exported.body).slice(0, 200))
      const exportHar = bundle && bundle.files.has('network.har') ? JSON.parse(bundle.files.get('network.har').toString('utf8')) : null
      const exportProblems = exportHar ? require('../bridge/har').harProblems(exportHar) : ['no network.har']
      check('a session export opens: manifest format 1, network.har passes harProblems (Plan 14)',
        Boolean(bundle) && bundle.manifest.format === 1 && exportProblems.length === 0,
        bundle ? `${[...bundle.files.keys()].join(', ')}${exportProblems.length ? ` — ${exportProblems.slice(0, 2).join('; ')}` : ''}` : 'no export')
      await page.locator('#dev-chat-host [data-notice-ok]').click({ timeout: 500 }).catch(() => {})
      await page.locator('#dev-chat-host [data-list-close]').click({ timeout: 2000 }).catch(() => {})

      const runStarted = await bridgeFetch('/api/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: recordingId })
      })
      check('the run starts against the attached launcher',
        runStarted.status === 200 && Boolean(runStarted.body.runId), JSON.stringify(runStarted.body))
      const runId = runStarted.body.runId

      let finalRun = null
      for (let i = 0; i < 60 && !finalRun; i += 1) {
        await new Promise((r) => setTimeout(r, 500))
        const polled_ = await bridgeFetch(`/api/run?runId=${encodeURIComponent(runId)}`)
        if (polled_.body.artifact && polled_.body.artifact.outcome !== 'running') finalRun = polled_.body
      }
      check('the replay finishes and passes',
        Boolean(finalRun) && finalRun.artifact.outcome === 'passed',
        JSON.stringify(finalRun && finalRun.artifact))

      const checkpointStep = finalRun && finalRun.artifact.steps &&
        finalRun.artifact.steps.find((s) => s.verb === 'checkpoint')
      check('the checkpoint screenshot exists on disk at the path the artifact names',
        Boolean(checkpointStep && checkpointStep.screenshot && fs.existsSync(checkpointStep.screenshot)),
        (checkpointStep && checkpointStep.screenshot) || '(no screenshot path)')

      const exportRes = await bridgeFetch('/api/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: recordingId })
      })
      check('export writes a spec and reports where',
        exportRes.status === 200 && /e2e[\\/]tests[\\/]/.test(exportRes.body.relative || ''),
        JSON.stringify(exportRes.body))
      let exportedSource = ''
      try {
        exportedSource = exportRes.body.path ? fs.readFileSync(exportRes.body.path, 'utf8') : ''
      } finally {
        // Written into this run's own temp project root — removed anyway, so a KEEP_OPEN run leaves nothing behind.
        if (exportRes.body.path) fs.rmSync(exportRes.body.path, { force: true })
      }
      check('the exported spec contains the fixture selector it actually resolved',
        /\[data-testid="add-todo"\]/.test(exportedSource))
      check('the exported spec carries the recording\'s tag',
        exportedSource.includes(exportRes.body.tag || '@devchat-live-check-round-trip'))

      // ---- 7b. a recording across full page loads (D4) ------------------------------------------
      const inFlight = async () => ((await bridgeFetch('/api/recordings')).body.inFlight || [])
      const waitSteps = async (n) => {
        for (let i = 0; i < 40; i += 1) {
          if ((await inFlight()).length >= n) return true
          await new Promise((r) => setTimeout(r, 250))
        }
        return false
      }
      await page.locator('#dev-chat-host [data-el="rec"]').click()
      await page.waitForFunction(() => {
        const el = document.querySelector('#dev-chat-host')
        return !!(el && el.shadowRoot && el.shadowRoot.querySelector('.recbar.on'))
      }, { timeout: 5000 }).catch(() => {})
      await page.locator('[data-testid="full-load"]').click()
      await page.waitForURL(/\?page=2$/, { timeout: 10000 })
      check('after a full page load the recorder re-attaches and records the load (D4)', await waitSteps(2),
        JSON.stringify((await inFlight()).map((s) => [s.verb, s.url || '', s.late || false])))
      // Final review, Important: another tab of the app gets a snapshot too; it must not resume (D4).
      const otherTab = await context.newPage()
      await otherTab.goto(`${APP_ORIGIN}/?other=1`, { waitUntil: 'domcontentloaded' })
      await otherTab.locator('#dev-chat-host').waitFor({ state: 'attached', timeout: 15000 })
      await new Promise((r) => setTimeout(r, 1500))
      const afterOther = await inFlight()
      check('a second tab of the app opened mid-recording records nothing', afterOther.length === 2 && !JSON.stringify(afterOther).includes('other=1'),
        JSON.stringify(afterOther.map((s) => [s.verb, s.url || ''])))
      await otherTab.close()
      await page.bringToFront()
      await page.goto(`${APP_ORIGIN}/hop`, { waitUntil: 'domcontentloaded' })
      await page.waitForURL(/\?back=1$/, { timeout: 10000 })
      await waitSteps(3)
      await page.waitForSelector('[data-testid="add-todo"]', { timeout: 10000 })
      await page.locator('[data-testid="add-todo"]').click()
      await waitSteps(4)
      const d4 = await inFlight()
      check('steps before and after each load are in order', JSON.stringify(d4.map((s) => s.verb)) === JSON.stringify(['click', 'navigate', 'navigate', 'click']),
        JSON.stringify(d4.map((s) => s.verb)))
      check('each load is one navigate, origin-relative and marked late',
        d4[1] && d4[1].url === '/?page=2' && d4[1].late === true && d4[1].originIndex === 0 && d4[2] && d4[2].url === '/?back=1' && d4[2].late === true,
        JSON.stringify(d4.slice(1, 3)))
      check('the off-origin hop left no trace of its own', !JSON.stringify(d4).includes('localhost'))
      await page.locator('#dev-chat-host .recbar-stop').click()
      await page.locator('#dev-chat-host .savecard-name').fill('live check full load')
      await page.locator('#dev-chat-host .savecard-save').click()
      const d4Saved = ((await bridgeFetch('/api/recordings')).body.recordings || []).find((r) => r.name === 'live check full load')
      const d4Run = await bridgeFetch('/api/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: d4Saved && d4Saved.id }) })
      let d4Final = null
      for (let i = 0; i < 60 && !d4Final && d4Run.body.runId; i += 1) {
        await new Promise((r) => setTimeout(r, 500))
        const p = await bridgeFetch(`/api/run?runId=${encodeURIComponent(d4Run.body.runId)}`)
        if (p.body.artifact && p.body.artifact.outcome !== 'running') d4Final = p.body.artifact
      }
      check('the recording replays through both loads', Boolean(d4Final) && d4Final.outcome === 'passed', JSON.stringify(d4Final && d4Final.steps))

      // Plan 21: a folder of the two recordings, run to its end, downloaded as one zip, then read back by
      // investigate — its index, and one test with --test 1.
      const runFolder = await postJson('/api/folders/create', { name: 'Live check run folder' })
      const runFolderId = runFolder.body && runFolder.body.id
      for (const id of [recordingId, d4Saved && d4Saved.id]) await postJson('/api/recordings/move', { id, folderId: runFolderId })
      const folderRun = await postJson('/api/run', { folder: runFolderId })
      const batchId = folderRun.body && folderRun.body.batch && folderRun.body.batch.id
      let folderDone = false
      for (let i = 0; i < 120 && batchId && !folderDone; i += 1) {
        await new Promise((r) => setTimeout(r, 500))
        folderDone = Boolean((await bridgeFetch(`/api/run/batch?batchId=${encodeURIComponent(batchId)}`)).body.done)
      }
      const folderRunZip = folderDone ? await bridgeFetch(`/api/folder-run/download?batchId=${encodeURIComponent(batchId)}&panel=1`) : { body: {} }
      let folderRunManifest = null
      let folderTestOut = ''
      if (folderRunZip.body && folderRunZip.body.base64) {
        const buffer = Buffer.from(folderRunZip.body.base64, 'base64')
        try { folderRunManifest = require('../bridge/investigate').readExport(buffer, 'live.zip').manifest } catch (e) { folderTestOut = String(e.message) }
        const zipFile = path.join(DOWNLOAD_DIR, folderRunZip.body.filename)
        fs.writeFileSync(zipFile, buffer)
        const lines = []
        await require('../cli/investigate/command').investigateCommand({ test: '1' }, [zipFile], { out: (m) => lines.push(m), err: (m) => lines.push(m) })
        folderTestOut = folderTestOut || lines.join('\n')
      }
      check('a folder run downloads as one zip; investigate reads its index and --test 1 (Plan 21)',
        folderRun.status === 200 && folderDone && Boolean(folderRunManifest) && folderRunManifest.totals.tests === 2 && /^Run: /.test(folderTestOut),
        `run ${folderRun.status} ${JSON.stringify(folderRun.body).slice(0, 120)}, done ${folderDone}, zip ${JSON.stringify(folderRunZip.body).slice(0, 120)}, tests ${folderRunManifest && folderRunManifest.totals.tests}, --test 1: ${folderTestOut.split('\n')[0]}`)
      await page.goto(`${APP_ORIGIN}/`, { waitUntil: 'domcontentloaded' })

      // ---- 8b. landing off the session origins (spec §7.1), on a real redirect in real Chromium ---------
      // Driven through act directly: this process is the launcher, and the CLI's navigate would wait for a
      // consent click this script has no business making.
      const act = require('../bridge/act')
      const actCtx = act.createActContext(page)
      const hop = await act.perform(actCtx, { verb: 'navigate', url: '/sso' })
      check('a navigate that redirects off the session origins says where it landed',
        hop.ok === false && /^left session origins: http:\/\/localhost:\d+ — /.test(hop.reason || ''), hop.reason)
      check("…and never echoes the redirect's query", !/sk-secret/.test(hop.reason || ''))
      check('eval is refused off the session origins', /^refused: eval is off on http:\/\/localhost:\d+/.test(act.evalRefusal(page) || ''))
      const offSnap = await act.takeSnapshot(actCtx)
      check('the snapshot names the origin it is on, not the query', /^http:\/\/localhost:\d+$/.test(offSnap.offOrigin || '') && !offSnap.path, JSON.stringify({ path: offSnap.path, offOrigin: offSnap.offOrigin }))
      const back = await act.perform(actCtx, { verb: 'navigate', url: '/' })
      check('back on the session origin, navigate succeeds and eval is allowed again', back.ok === true && act.evalRefusal(page) === null, back.reason)

      // ---- 8c. a strict-CSP page (spec §15) -------------------------------------------------------
      const cspErrorsBefore = consoleErrors.length
      await page.goto(`${APP_ORIGIN}/csp`, { waitUntil: 'domcontentloaded' })
      await page.locator('#dev-chat-host').waitFor({ state: 'attached', timeout: 15000 })
      const styled = await page.waitForFunction(() => {
        const host = document.querySelector('#dev-chat-host')
        const wrap = host && host.shadowRoot && host.shadowRoot.querySelector('.wrap')
        return wrap && getComputedStyle(wrap).position === 'fixed' ? host.dataset.devchatStyles : false
      }, null, { timeout: 5000 }).then((h) => h.jsonValue(), () => false)
      check('the panel is styled under a strict CSP', styled === 'adopted', `styles: ${styled}`)
      const cspViolations = consoleErrors.slice(cspErrorsBefore).filter((e) => /Content Security Policy|Trusted Type/i.test(e))
      check('the panel causes no CSP or Trusted Types violation', cspViolations.length === 0, cspViolations.slice(0, 2).join(' | '))

      const cspRef = (await page.locator('[data-testid="csp-box"]').screenshot()).toString('base64')
      const recStart = await bridgeFetch('/api/record/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ startUrl: `${APP_ORIGIN}/csp` }) })
      await bridgeFetch('/api/record/checkpoint', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label: 'CSP box', asserts: [{ kind: 'visible' }], screenshot: 'element', severity: 'blocking', referenceImage: cspRef,
          target: { tag: 'div', text: 'A box', candidates: [{ kind: 'testid', css: '[data-testid="csp-box"]', unique: true }] }
        })
      })
      const cspSaved = await bridgeFetch('/api/record/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ save: true, name: 'live check csp' }) })
      const cspRun = await bridgeFetch('/api/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: cspSaved.body.id }) })
      let cspFinal = null
      for (let i = 0; i < 60 && !cspFinal && cspRun.body.runId; i += 1) {
        await new Promise((r) => setTimeout(r, 500))
        const p = await bridgeFetch(`/api/run?runId=${encodeURIComponent(cspRun.body.runId)}`)
        if (p.body.artifact && p.body.artifact.outcome !== 'running') cspFinal = p.body.artifact
      }
      const cspDiff = cspFinal && cspFinal.steps && (cspFinal.steps.find((s) => s.verb === 'checkpoint') || {}).imageDiff
      check('a replay on the strict-CSP page compares its reference image', recStart.status === 200 && Boolean(cspDiff) && !cspDiff.error && cspDiff.mismatchPct < 5,
        JSON.stringify(cspDiff || (cspFinal && cspFinal.outcome) || cspRun.body))
      await page.goto(`${APP_ORIGIN}/`, { waitUntil: 'domcontentloaded' })

      // ---- 8d. a catalogue probe on a real router: sidekick:react-router (spec §7.2) ------------------
      if (routerBundle) {
        await page.goto(`${APP_ORIGIN}/router`, { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('[data-testid="router-board"]', { timeout: 10000 })
        await page.locator('#dev-chat-host [data-el="pick"]').click()
        await page.locator('[data-testid="router-board"]').click()
        await page.locator('#dev-chat-host .chip').first().waitFor({ timeout: 5000 })
        await page.locator('#dev-chat-host [data-el="input"]').fill('which route is this?')
        await page.locator('#dev-chat-host [data-el="send"]').click()
        await run(['poll', '--timeout', '15000'])
        await run(['reply', '--text', 'ok'])
        const routed = await run(['context', '--extra', 'react-router'])
        check('sidekick:react-router names the matched route and its params',
          /"path":\s*"\/boards\/:id"/.test(routed.stdout) && /"id":\s*"42"/.test(routed.stdout), routed.stdout.slice(0, 240))
        await page.goto(`${APP_ORIGIN}/`, { waitUntil: 'domcontentloaded' })
      } else {
        process.stdout.write('  SKIP  sidekick:react-router — no react-router-dom 5 UMD build beside the React 17 one\n')
      }

      // ---- 8b. a full page load mid-recording (Plan 14, Review Focus 1; final review I7) -------------
      // The click right before F5 sits in the old document's last, unsent batch. It must reach the export
      // through pagehide, ahead of the new document's Meta.
      await page.goto(`${APP_ORIGIN}/`, { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(3000)
      const clickAt = Date.now()
      await page.mouse.click(20, 20)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(3500)
      const afterReload = await bridgeFetch('/api/session-export')
      let reloadBundle = null
      try { reloadBundle = require('../bridge/bundle').readBundle(fs.readFileSync(afterReload.body.path)) } catch { /* reported below */ }
      const reloadEvents = reloadBundle && reloadBundle.files.has('replay/events.json') ? JSON.parse(reloadBundle.files.get('replay/events.json').toString('utf8')) : []
      const metas = reloadEvents.filter((e) => e.type === 4)
      const newDocAt = metas.length ? metas[metas.length - 1].timestamp : 0
      const lastClick = reloadEvents.filter((e) => e.type === 3 && e.data && e.data.source === 2 && e.timestamp >= clickAt - 50 && e.timestamp < newDocAt)
      check('a full page load: the click just before it reaches the export through pagehide, ahead of the new document (Plan 14)',
        metas.length >= 2 && lastClick.length > 0,
        `${metas.length} meta event(s); click at +${lastClick.length ? lastClick[0].timestamp - clickAt : 'none'} ms; new document at +${newDocAt - clickAt} ms; gaps: ${JSON.stringify(reloadBundle ? reloadBundle.manifest.gaps.filter((g) => g.reason !== 'before the recording') : null)}`)

      // ---- 9. no console damage ----------------------------------------------------------------
      const cors = consoleErrors.filter((e) => /CORS|Access-Control|blocked by/i.test(e))
      check('no CORS errors in the console', cors.length === 0, cors.slice(0, 2).join(' | '))
      check('no page errors from the extension',
        consoleErrors.filter((e) => /devchat|dev-chat|sidekick/i.test(e)).length === 0,
        consoleErrors.filter((e) => /devchat|dev-chat|sidekick/i.test(e)).slice(0, 2).join(' | '))

      // Only worth a look when something failed: the run dir is removed after a clean run.
      if (results.some((r) => !r.ok)) {
        await page.screenshot({ path: path.join(STATE_DIR, 'live-check.png') })
        process.stdout.write(`\nscreenshot: ${path.join(STATE_DIR, 'live-check.png')}\n`)
      }
    } finally {
      launcher.stop()
      if (context && !process.env.KEEP_OPEN) await context.close().catch(() => {})
      server.close()
    }
  } finally {
    if (!process.env.KEEP_OPEN) await run(['stop'])
  }

  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed\n`)
  // The run dir holds the screenshot and the bridge's state: worth keeping only when something failed.
  if (!failed.length && !process.env.KEEP_OPEN) fs.rmSync(RUN_DIR, { recursive: true, force: true })
  else process.stdout.write(`kept ${RUN_DIR} for inspection\n`)
  if (failed.length) {
    process.stdout.write(`\nfailed:\n${failed.map((f) => `  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`).join('\n')}\n`)
    process.exit(1)
  }
}

main().catch((err) => { process.stderr.write(`\n${err.stack}\n`); process.exit(1) })
