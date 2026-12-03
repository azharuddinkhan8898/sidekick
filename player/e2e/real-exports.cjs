// Opens real export zips in the shipped player and seeks to every problem (Plan 15 Task 10); since Plan 15b it
// also prints how many fonts each carries and picks the element at the replay's centre with Inspect. Not part of any
// suite: real exports hold real app data and stay out of the repo.
//   node e2e/real-exports.cjs <zip> [<zip>…]        (HEADED=1 to watch)
'use strict'
const path = require('path')
const { pathToFileURL } = require('url')
const { chromium } = require('../../plugins/sidekick/cli/launch/playwright').getChromium()
const { readBundle } = require('../../plugins/sidekick/bridge/bundle')
const fs = require('fs')

const PLAYER_URL = pathToFileURL(path.resolve(__dirname, '..', '..', 'plugins', 'sidekick', 'vendor', 'player.html')).href

async function check(browser, file) {
  const out = { file: path.basename(file), kind: '', opened: false, error: '', replayRendered: false, problems: 0, seekMs: [], openMs: 0, pageErrors: [], fonts: 0, picked: '' }
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.on('pageerror', (e) => out.pageErrors.push(e.message))
  try {
    const { manifest } = readBundle(fs.readFileSync(file))
    out.kind = manifest.kind
    out.fonts = (manifest.replay && manifest.replay.fonts) || 0
    await page.goto(PLAYER_URL)
    const t0 = Date.now()
    await page.setInputFiles('[data-testid=file-input]', file)
    const opened = await Promise.race([
      page.locator('header').waitFor({ timeout: 30000 }).then(() => true),
      page.locator('[role=alert]').waitFor({ timeout: 30000 }).then(() => false)
    ])
    out.openMs = Date.now() - t0
    if (!opened) { out.error = await page.locator('[role=alert]').innerText(); return out }
    out.opened = true
    // The first full copy can be a genuinely blank page (a client-rendered app's React root is empty at DOMContentLoaded), so a
    // replay counts as rendered when its page shows text at the start or at any problem.
    const body = page.frameLocator('[data-testid=replay] iframe').locator('body')
    const hasReplay = Boolean(manifest.replay && manifest.replay.included)
    const shows = async () => hasReplay && await body.evaluate((el) => el.innerText.trim().length > 0).catch(() => false)
    out.replayRendered = await shows()
    // Before the problem seeks: one can land in a gap, where Inspect picks nothing (ruling 9).
    if (hasReplay) {
      await page.getByRole('button', { name: 'Inspect element' }).click()
      const box = await page.getByTestId('replay').boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2 + 1)
      const label = page.getByTestId('inspect-label')
      out.picked = await label.waitFor({ timeout: 3000 }).then(() => label.innerText(), () => '(nothing under the centre)')
      await page.keyboard.press('Escape')
    }
    const problems = manifest.problems || []
    out.problems = problems.length
    for (let i = 0; i < problems.length; i++) {
      await page.getByRole('button', { name: /problems?$/ }).first().click()
      const t = Date.now()
      await page.getByRole('dialog').getByRole('button', { name: 'Go to' }).nth(i).click()
      await page.waitForFunction((at) => Number(document.querySelector('[data-testid=timeline]').getAttribute('data-playhead-ts')) === at, problems[i].at, { timeout: 10000 })
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))))
      out.seekMs.push(Date.now() - t)
      if (!out.replayRendered) out.replayRendered = await shows()
    }
  } catch (err) {
    out.error = (err && err.message ? err.message : String(err)).split('\n')[0]
  } finally {
    await page.close()
  }
  return out
}

;(async () => {
  const files = process.argv.slice(2)
  if (!files.length) { console.error('usage: node e2e/real-exports.cjs <zip> [<zip>…]'); process.exit(2) }
  const browser = await chromium.launch({ headless: process.env.HEADED !== '1' })
  const results = []
  for (const file of files) results.push(await check(browser, path.resolve(file)))
  await browser.close()
  console.log(JSON.stringify(results, null, 2))
  process.exit(results.every((r) => r.opened && !r.error) ? 0 : 1)
})()
