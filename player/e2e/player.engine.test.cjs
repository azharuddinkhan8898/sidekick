// The built player end to end (Plan 15), in Sidekick's own runtime Chromium, headless. It opens the file the
// plugin ships, plugins/sidekick/vendor/player.html, from disk (and once over http, as a static host serves it).
'use strict'
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { pathToFileURL } = require('url')
const { chromium } = require('../../plugins/sidekick/cli/launch/playwright').getChromium()
const { readBundle } = require('../../plugins/sidekick/bridge/bundle')
const make = require('../fixtures/make.cjs')

const PLAYER = path.resolve(__dirname, '..', '..', 'plugins', 'sidekick', 'vendor', 'player.html')
const PLAYER_URL = pathToFileURL(PLAYER).href
const SESSION_ZIP = path.join(make.GENERATED, 'session.zip')
const RUN_ZIP = path.join(make.GENERATED, 'run.zip')
const RECORDING_ZIP = path.join(make.GENERATED, 'recording.zip')
const DROP_COPY = 'Drop a Sidekick export (.zip) here, or choose a file. Nothing is uploaded.'
const T = make.T

let browser
let tmp
before(async () => {
  await make.writeFixtures()
  browser = await chromium.launch({ headless: true })
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-player-'))
})
after(async () => {
  await browser.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function open({ url = PLAYER_URL, initScript } = {}) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true })
  const page = await context.newPage()
  if (initScript) await page.addInitScript(initScript)
  const requests = []
  const failed = new Map()
  page.on('request', (r) => requests.push(r.url()))
  page.on('requestfailed', (r) => failed.set(r.url(), r.failure() && r.failure().errorText))
  await page.goto(url)
  return { context, page, requests, failed }
}

async function drop(page, zip) {
  await page.setInputFiles('[data-testid=file-input]', zip)
  await page.locator('header').waitFor({ timeout: 10000 })
}

const frame = (page) => page.frameLocator('[data-testid=replay] iframe')
const playhead = async (page) => Number(await page.getByTestId('timeline').getAttribute('data-playhead-ts'))
const writeZip = (name, { buffer }) => { const file = path.join(tmp, name); fs.writeFileSync(file, buffer); return file }
const isCurrent = (page, id) => page.waitForFunction((rowId) => document.querySelector(`[data-row-id="${rowId}"]`)?.getAttribute('aria-current') === 'true', id, { timeout: 2000 })

// Seek by pressing on the track and releasing at the time's position (ruling 13: seeks happen on release).
async function seekTo(page, ts, range) {
  const box = await page.getByTestId('track').boundingBox()
  const x = box.x + box.width * ((ts - range.startTs) / (range.endTs - range.startTs))
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.up()
}

test('player: from file:// it shows the drop zone copy and makes no request besides its own file', async () => {
  const { context, page, requests } = await open()
  try {
    await page.getByText(DROP_COPY).waitFor({ timeout: 5000 })
    await page.waitForTimeout(300)
    assert.deepEqual(requests, [PLAYER_URL])
  } finally {
    await context.close()
  }
})

test('player: the session fixture opens; the frame shows "Overview"; Problems → Go to p1 puts data-playhead-ts at 1792490402050 and, on the Network tab, row c2 is aria-current', async () => {
  const { context, page } = await open()
  try {
    await drop(page, SESSION_ZIP)
    await frame(page).getByText('Overview').waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: '2 problems' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Go to' }).first().click()
    assert.equal(await playhead(page), T + 2050)
    await page.getByRole('tab', { name: 'Network 2' }).click()
    await isCurrent(page, 'c2')
  } finally {
    await context.close()
  }
})

// A load action is dated at navigation start, and the new page's first frame comes after it (1 ms here,
// seconds on a large app): seeking to the action shows the page as it was then, and playing on shows the new one.
test('player: seeking to action 3\'s mark and playing on shows "Edit Todo" in the frame, and console row k2 is current', async () => {
  const { context, page } = await open()
  try {
    await drop(page, SESSION_ZIP)
    await page.locator('[data-mark="action:3"]').click()
    assert.equal(await playhead(page), T + 9000)
    await page.getByRole('button', { name: 'Play' }).click()
    await frame(page).getByText('Edit Todo').waitFor({ timeout: 5000 })
    await isCurrent(page, 'k2')
  } finally {
    await context.close()
  }
})

test('player: the run fixture — step 4 reads fail with its reason; the blocked iframe is a box reading "not recorded"; .b\'s computed color is rgb(0, 0, 255) (the adopted sheet restored)', async () => {
  const { context, page } = await open()
  try {
    await drop(page, RUN_ZIP)
    const step4 = page.locator('[data-row-id="step:4"]')
    assert.match(await step4.innerText(), /fail/)
    assert.match(await step4.innerText(), /expected "Todo added" but the page shows "Something went wrong"/)
    await page.locator('[data-row-id="step:3"] button[data-seek]').click()
    const box = frame(page).locator('[data-sk-blocked="not recorded"]')
    await box.waitFor({ timeout: 5000 })
    assert.equal(await box.evaluate((el) => getComputedStyle(el, '::after').content), '"not recorded"')
    const color = await frame(page).locator('p.b').evaluate((el) => getComputedStyle(el).color)
    assert.equal(color, 'rgb(0, 0, 255)')
  } finally {
    await context.close()
  }
})

test('player: Download HAR saves the zip\'s network.har byte for byte as session.har', async () => {
  const { context, page } = await open()
  try {
    await drop(page, SESSION_ZIP)
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download HAR' }).click()])
    assert.equal(download.suggestedFilename(), 'session.har')
    const saved = fs.readFileSync(await download.path())
    assert.ok(saved.equals(readBundle(fs.readFileSync(SESSION_ZIP)).files.get('network.har')))
  } finally {
    await context.close()
  }
})

test('player: replaying makes no request — a counting server gets 0 hits after open, a seek and 1 s of play, from file:// and from an http origin; every other request the page attempts is refused', async () => {
  const hits = []
  const probe = http.createServer((req, res) => { hits.push(req.url); res.end('') })
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${probe.address().port}`
  const html = fs.readFileSync(PLAYER)
  const host = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(html) })
  await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve))
  const hostUrl = `http://127.0.0.1:${host.address().port}/`
  const zip = writeZip('privacy.zip', make.privacyExport(origin))
  try {
    for (const url of [PLAYER_URL, hostUrl]) {
      const { context, page, requests, failed } = await open({ url })
      try {
        await drop(page, zip)
        await frame(page).getByText('Privacy probe').waitFor({ timeout: 5000 })
        await page.keyboard.press('ArrowRight')
        await page.getByRole('button', { name: 'Play' }).click()
        await page.waitForTimeout(1000)
        assert.deepEqual(hits, [], `${url}: the replay fetched ${hits.join(', ')}`)
        // Chromium reports a request the CSP refused as a request that failed; nothing else may be asked for.
        const others = requests.filter((r) => r !== url)
        assert.ok(others.length > 0, 'the probe page asked for its image, stylesheet and font')
        assert.deepEqual(others.filter((r) => !failed.has(r)), [], `${url}: requests that weren't refused`)
        assert.ok(others.every((r) => r.startsWith(origin)), others.join(', '))
      } finally {
        await context.close()
      }
    }
  } finally {
    probe.close()
    host.close()
  }
})

test('player: a 20-minute export with an 8 MB sheet, 5,000 console entries and 1,000 calls opens in ≤ 5 s; seeks to minutes 3, 17 and 9 each show "minute N" in ≤ 2 s; 3 s of 4× play has no long task over 250 ms', async () => {
  const zip = writeZip('long.zip', make.longExport())
  const range = { startTs: T, endTs: T + 20 * 60000 }
  const { context, page } = await open({
    initScript: () => {
      window.__longTasks = []
      new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__longTasks.push(e.duration) }).observe({ type: 'longtask', buffered: true })
    }
  })
  try {
    const t0 = Date.now()
    await drop(page, zip)
    await frame(page).getByText('minute 0', { exact: true }).waitFor({ timeout: 10000 })
    const opened = Date.now() - t0
    const seeks = []
    for (const minute of [3, 17, 9]) {
      const t = Date.now()
      await seekTo(page, T + minute * 60000 + 30000, range)
      await frame(page).getByText(`minute ${minute}`, { exact: true }).waitFor({ timeout: 10000 })
      seeks.push(Date.now() - t)
    }
    await page.getByRole('tab', { name: /^Network/ }).click()
    await page.getByRole('radio', { name: '4×' }).click()
    await page.evaluate(() => { window.__longTasks = [] })
    await page.getByRole('button', { name: 'Play' }).click()
    await page.waitForTimeout(3000)
    const longest = Math.max(0, ...(await page.evaluate(() => window.__longTasks)))
    console.log(`# long export: opened ${opened} ms, seeks ${seeks.join('/')} ms, longest task while playing ${Math.round(longest)} ms`)
    assert.ok(opened <= 5000, `opened in ${opened} ms`)
    assert.ok(seeks.every((ms) => ms <= 2000), `seeks took ${seeks.join(', ')} ms`)
    assert.ok(longest <= 250, `a long task of ${Math.round(longest)} ms while playing`)
  } finally {
    await context.close()
  }
})

// Plan 15b Task 1: the side list and the bottom tabs resize by dragging, and the sizes stay across a reload.
test('player: dragging the side splitter 200 px left widens the side list by 200 px and the replay\'s scale changes; dragging the bottom splitter 100 px up makes the bottom 100 px taller; both survive a reload; a double-click resets the side to 320 px', async () => {
  const { context, page } = await open()
  const drag = async (testId, dx, dy) => {
    const box = await page.getByTestId(testId).boundingBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx / 2, y + dy / 2)
    await page.mouse.move(x + dx, y + dy)
    await page.mouse.up()
  }
  const sizes = async () => ({
    side: (await page.getByTestId('side').boundingBox()).width,
    bottom: (await page.getByTestId('bottom').boundingBox()).height,
    transform: await page.locator('.replayer-wrapper').evaluate((el) => el.style.transform)
  })
  try {
    await drop(page, SESSION_ZIP)
    await frame(page).getByText('Overview').waitFor({ timeout: 5000 })
    const before = await sizes()
    assert.equal(before.side, 320)
    await drag('split-side', -200, 0)
    await drag('split-bottom', 0, -100)
    const after = await sizes()
    assert.equal(after.side, 520)
    assert.ok(Math.abs(after.bottom - (before.bottom + 100)) <= 1, `bottom ${before.bottom} → ${after.bottom}`)
    assert.notEqual(after.transform, before.transform)
    await page.reload()
    await drop(page, SESSION_ZIP)
    const reloaded = await sizes()
    assert.equal(reloaded.side, 520)
    assert.ok(Math.abs(reloaded.bottom - after.bottom) <= 1)
    await page.getByTestId('split-side').dblclick()
    assert.equal((await page.getByTestId('side').boundingBox()).width, 320)
  } finally {
    await context.close()
  }
})

// Plan 15b Task 5: the export's fonts reach the replay as blob: URLs. No font file is committed: the bytes come
// from a system font at run time, and the test skips without one.
function systemFont() {
  const dir = '/System/Library/Fonts'
  if (fs.existsSync(path.join(dir, 'Geneva.ttf'))) return fs.readFileSync(path.join(dir, 'Geneva.ttf'))
  let names = []
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.ttf')) } catch { /* none */ }
  return names.length ? fs.readFileSync(path.join(dir, names[0])) : null
}

test('player: an export\'s own font is used by the replay — SkFont is loaded in the frame and @font-face\'s src is a blob: URL; the player still makes no request', async (t) => {
  const bytes = systemFont()
  if (!bytes) { t.skip('no system .ttf to build the font export from'); return }
  const zip = writeZip('font.zip', make.fontExport(bytes))
  const { context, page, requests } = await open()
  try {
    await drop(page, zip)
    await frame(page).getByText('Font probe').waitFor({ timeout: 5000 })
    const iframe = page.frames().find((f) => f !== page.mainFrame())
    const got = await iframe.evaluate(async () => {
      const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\n')
      await document.fonts.ready
      const face = [...document.fonts].find((f) => f.family.replace(/"/g, '') === 'SkFont')
      if (face && face.status === 'unloaded') await face.load().catch(() => {})
      return { css, status: face ? face.status : 'none', check: document.fonts.check('16px SkFont') }
    })
    assert.match(got.css, /src: url\("blob:/)
    assert.equal(got.status, 'loaded')
    assert.equal(got.check, true)
    assert.deepEqual(requests.filter((r) => !r.startsWith('blob:') && r !== PLAYER_URL), [], 'nothing but the player and blob: URLs')
  } finally {
    await context.close()
  }
})

// Plan 15b Task 8: Inspect, in the real replay frame (rrweb keeps it at pointer-events: none).
async function inspectAt(page, locator) {
  const box = await locator.boundingBox()
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.move(x + 1, y + 1)
  return { x: x + 1, y: y + 1 }
}

test('player: Inspect picks the frame\'s h1 through rrweb\'s pointer-events: none — the hover label reads "h1", a click opens Elements with the h1 selected and font-size 24px in its Box list', async () => {
  const { context, page } = await open()
  try {
    await drop(page, RECORDING_ZIP)
    await frame(page).getByText('Todos').waitFor({ timeout: 5000 })
    assert.equal(await page.locator('[data-testid=replay] iframe').evaluate((el) => getComputedStyle(el).pointerEvents), 'none')
    await page.getByRole('button', { name: 'Inspect element' }).click()
    const at = await inspectAt(page, frame(page).locator('h1'))
    await page.getByTestId('inspect-label').waitFor({ timeout: 2000 })
    assert.match(await page.getByTestId('inspect-label').innerText(), /^h1 · /)
    await page.mouse.click(at.x, at.y)
    assert.equal(await page.getByRole('tab', { name: 'Elements' }).getAttribute('aria-selected'), 'true')
    assert.equal(await page.getByRole('treeitem', { selected: true }).getAttribute('data-label'), 'h1')
    assert.match(await page.getByTestId('el-box').innerText(), /font-size: 24px/)
    assert.equal(await page.getByTestId('el-selector').innerText(), 'body > h1:nth-of-type(1)')
  } finally {
    await context.close()
  }
})

test('player: the selection survives a seek within the same full snapshot and reports "isn\'t on the page at this time" after a seek past the next one', async () => {
  const zip = writeZip('long3.zip', make.longExport({ minutes: 3, sheetBytes: 64 * 1024, consoleEntries: 10, calls: 10 }))
  const range = { startTs: T, endTs: T + 3 * 60000 }
  const { context, page } = await open()
  try {
    await drop(page, zip)
    await frame(page).getByText('minute 0', { exact: true }).waitFor({ timeout: 10000 })
    await seekTo(page, T + 10000, range)
    await page.getByRole('button', { name: 'Inspect element' }).click()
    const at = await inspectAt(page, frame(page).getByText('minute 0', { exact: true }))
    await page.getByTestId('inspect-label').waitFor({ timeout: 2000 })
    await page.mouse.click(at.x, at.y)
    await page.getByTestId('el-selector').waitFor({ timeout: 2000 })
    await seekTo(page, T + 40000, range)
    await page.waitForTimeout(300)
    assert.equal(await page.getByRole('treeitem', { selected: true }).getAttribute('data-label'), 'h1')
    await seekTo(page, T + 90000, range)
    await frame(page).getByText('minute 1', { exact: true }).waitFor({ timeout: 5000 })
    await page.getByText("That element isn't on the page at this time.").waitFor({ timeout: 2000 })
  } finally {
    await context.close()
  }
})

test('player: picking draws nothing inside the replayed document — the frame\'s element count is the same before and after hover and pick', async () => {
  const { context, page } = await open()
  try {
    await drop(page, SESSION_ZIP)
    await frame(page).getByText('Overview').waitFor({ timeout: 5000 })
    const count = () => page.locator('[data-testid=replay] iframe').evaluate((el) => el.contentDocument.getElementsByTagName('*').length)
    const before = await count()
    await page.getByRole('button', { name: 'Inspect element' }).click()
    const at = await inspectAt(page, frame(page).locator('h1'))
    await page.getByTestId('inspect-label').waitFor({ timeout: 2000 })
    await page.mouse.click(at.x, at.y)
    await page.getByTestId('el-selector').waitFor({ timeout: 2000 })
    assert.equal(await count(), before)
  } finally {
    await context.close()
  }
})

// Final review I1: rrweb's ids restart at an F5; the pick must not become the new page's element with its id.
test('player: after an F5 in the recording, the pick reads "isn\'t on the page at this time" instead of the new page\'s element with the same rrweb id', async () => {
  const zip = writeZip('reload.zip', make.reloadExport())
  const range = { startTs: T, endTs: T + 9000 }
  const { context, page } = await open()
  try {
    await drop(page, zip)
    await frame(page).getByText('Before reload').waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: 'Inspect element' }).click()
    const at = await inspectAt(page, frame(page).locator('h1'))
    await page.getByTestId('inspect-label').waitFor({ timeout: 2000 })
    await page.mouse.click(at.x, at.y)
    assert.equal(await page.getByRole('treeitem', { selected: true }).getAttribute('data-label'), 'h1')
    await page.keyboard.press('Escape')
    await seekTo(page, T + 7000, range)
    await frame(page).getByText('After reload').waitFor({ timeout: 5000 })
    await page.getByText("That element isn't on the page at this time.").waitFor({ timeout: 2000 })
  } finally {
    await context.close()
  }
})

// The user's feedback (2026-10-21): the Elements tab's HTML and CSS are coloured, and a pick ends the picker.
test('player: the Elements tab colours tags, attribute names and values, and CSS properties differently; a pick turns Inspect off', async () => {
  const { context, page } = await open()
  try {
    await drop(page, RECORDING_ZIP)
    await frame(page).getByText('Todos').waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: 'Inspect element' }).click()
    const at = await inspectAt(page, frame(page).locator('h1'))
    await page.getByTestId('inspect-label').waitFor({ timeout: 2000 })
    await page.mouse.click(at.x, at.y)
    await page.getByTestId('el-box').waitFor({ timeout: 2000 })
    assert.equal(await page.getByRole('button', { name: 'Inspect element' }).getAttribute('aria-pressed'), 'false')
    const colour = (sel) => page.locator(sel).first().evaluate((el) => getComputedStyle(el).color)
    const [tag, punct, prop, plain] = await Promise.all([colour('[role=tree] [data-syn=tag]'), colour('[role=tree] [data-syn=punct]'), colour('[data-testid=el-box] [data-syn=prop]'), colour('[data-testid=el-box] [data-syn=css-value]')])
    assert.notEqual(tag, punct)
    assert.notEqual(prop, plain)
    assert.notEqual(tag, prop)
  } finally {
    await context.close()
  }
})
