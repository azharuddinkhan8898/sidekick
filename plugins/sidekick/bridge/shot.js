// plugins/sidekick/bridge/shot.js
// Taking the picture. Runs inside the `sidekick launch` process, which already holds a live
// Playwright page for the whole session — there is no second browser and no new window.
//
// Why a locator on the extension's nonce rather than a selector or a saved rectangle: those are the
// two ways to get a confident picture of the wrong element. A generated selector can match any of
// six identical todo cards; a rectangle captured at pick time is stale the moment the page reflows.
// The nonce is unique by construction and travels *with* the node, so scroll and reflow stop
// mattering — and if React replaced the node, the marker went with it and we capture nothing.
//
// Every failure path returns { ok: false, reason } instead of throwing. A missing screenshot the
// agent is told about is recoverable; a plausible screenshot of the wrong thing is not.
'use strict'

const PICK_ATTR = 'data-devchat-pick'
const HOST_ID = 'dev-chat-host' // the panel's shadow host, from extension/panel.js
const SHOT_TIMEOUT_MS = 3000

// Is the panel currently on screen? The answer decides whether this capture needs to touch the page
// at all — and touching the page is the entire source of the flicker.
const isHostHidden = (page) => page.evaluate((id) => {
  const host = document.getElementById(id)
  if (!host) return true // nothing to get in the way
  return getComputedStyle(host).display === 'none'
}, HOST_ID)

// The panel is `position: fixed` (panel-css.js), so hiding it cannot reflow the app — the pixels
// are exactly what the user saw, minus the panel that was sitting on top of them.
const setHostHidden = (page, hidden) => page.evaluate(({ id, hide }) => {
  const host = document.getElementById(id)
  if (host) host.style.display = hide ? 'none' : ''
}, { id: HOST_ID, hide: hidden })

async function capture({ page, pickId, timeoutMs = SHOT_TIMEOUT_MS }) {
  if (!page || !pickId) return { ok: false, reason: 'capture needs page and pickId' }

  const locator = page.locator(`[${PICK_ATTR}="${pickId}"]`)

  let count
  try {
    count = await locator.count()
  } catch (err) {
    return { ok: false, reason: `could not query the page: ${err.message}` }
  }
  if (count === 0) {
    return { ok: false, reason: 'element re-rendered after selection — nothing on the page carries that marker any more' }
  }
  if (count > 1) {
    return { ok: false, reason: `marker matched ${count} nodes — refusing to guess which one the user picked` }
  }

  // Correctness must not depend on the panel having hidden itself in time. This check is what makes
  // the panel's head start a pure optimisation: if it lost the race, we hide the panel ourselves and
  // the user sees the old flicker — but never a screenshot with our own chat UI in it.
  const alreadyHidden = await isHostHidden(page)
  if (!alreadyHidden) await setHostHidden(page, true)
  try {
    // Playwright scrolls the element into view and captures all of it, including the part below the
    // fold — which is the whole reason capture lives out here and not in the extension.
    //
    // No `path`: the bytes go to the launcher's memory, because at pick time there is no message id
    // yet and therefore no filename to write to.
    const buffer = await locator.screenshot({ timeout: timeoutMs })
    return { ok: true, buffer, hidPanel: !alreadyHidden }
  } catch (err) {
    return { ok: false, reason: `capture failed: ${err.message}` }
  } finally {
    // Only undo what we did. Restoring a panel the *user* hid would fight the picker — and during a
    // pick-time capture the user is mid-pick, with the panel deliberately out of the way.
    if (!alreadyHidden) await setHostHidden(page, false).catch(() => {})
  }
}

// The agent's own screenshot — of the viewport or of one element — as opposed to `capture`, which is
// the pick-time picture of what the *user* pointed at. JPEG at CSS scale: a 2x viewport PNG can pass
// the bridge's 2MB body limit on its way back, and the agent is reading layout, not pixels.
const AGENT_SHOT = { type: 'jpeg', quality: 70, scale: 'css' }

async function captureForAgent({ page, locator = null, timeoutMs = SHOT_TIMEOUT_MS }) {
  let alreadyHidden = true
  try {
    alreadyHidden = await isHostHidden(page)
  } catch {
    alreadyHidden = true // cannot tell — do not touch the page
  }
  if (!alreadyHidden) await setHostHidden(page, true).catch(() => {})
  try {
    const opts = { ...AGENT_SHOT, timeout: timeoutMs }
    const buffer = locator ? await locator.screenshot(opts) : await page.screenshot(opts)
    return { ok: true, mimeType: 'image/jpeg', base64: Buffer.from(buffer).toString('base64') }
  } catch (err) {
    return { ok: false, reason: `screenshot failed: ${err.message}` }
  } finally {
    if (!alreadyHidden) await setHostHidden(page, false).catch(() => {})
  }
}

module.exports = { capture, captureForAgent, isHostHidden, setHostHidden, AGENT_SHOT, PICK_ATTR, HOST_ID, SHOT_TIMEOUT_MS }
