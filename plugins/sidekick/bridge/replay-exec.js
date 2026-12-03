// plugins/sidekick/bridge/replay-exec.js
// The launcher's executor: a step program in, a run artifact out.
//
// It reports facts and never verdicts. A checkpoint's machine checks pass or fail here, but its English
// note comes back `review: 'pending'` for the agent to judge — so this module can be re-run, is
// deterministic, and needs no model. That split is what lets a tester get a real pass/fail in seconds
// with no agent polling.
//
// `page` is injected rather than required, which is what makes every branch here testable against a
// fake: an ambiguous selector, a 10-second resolution timeout, a run that exceeds its cap.
'use strict'
const rank = require('./selector-rank')
const sessionOrigins = require('./session-origins')
const runResponses = require('./run-responses')
const assertVocab = require('./asserts')
const conditions = require('./conditions')
const callMatch = require('./call-match')
const { readPath, parseNumber } = require('./values')
const { createConsoleLog } = require('./console-log')
const { pageContext } = require('./page-context')

// How different two pixels have to be, in per-channel Euclidean distance (0 - ~441), before they
// count as "changed". Loose enough to shrug off anti-aliasing and PNG re-encoding noise, tight
// enough to still catch a genuine colour, spacing or size regression. Not meant to be text-content
// aware — that judgment is the agent's, from the note review, same as every other checkpoint note;
// this number is a quick "how much moved" signal alongside it, not a pass/fail gate.
const IMAGE_DIFF_CHANNEL_THRESHOLD = 40

// How long a checkpoint's networkIdle wait treats silence as "settled" rather than "between requests".
// Tight enough not to add meaningful wait time on top of a genuinely idle page, loose enough to survive
// the gap between one XHR finishing and the next one a recalculation chains off starting.
const NETWORK_IDLE_QUIET_MS = 300
// What DEV_CHAT_RUNTIME's own network tap watches (see extension/runtime.js) — kept the same here so
// "network activity" means one thing across this whole tool, not "everything the browser fetches"
// (images, fonts, analytics beacons) which would make idle detection noisy for no benefit.
const NETWORK_RESOURCE_TYPES = ['fetch', 'xhr']

const ACTION_TIMEOUT_MS = 10000
// Bumped from 10000: a step right after a fresh navigation is racing the app's own hydration and its
// data fetches, not just a DOM query — on a cold local dev build 10s can run out before either
// finishes, failing a step that would have resolved a couple of seconds later.
// Then from 20000: a cold dev build can take well over 20s to compile and fetch the data that renders
// a first step's target. A step only waits
// as long as it needs, so the cost is a genuinely missing target failing after 90s instead of 20s.
// Still well inside MAX_RUN_MS, and the CLI's run poll outlasts that.
const RESOLVE_TIMEOUT_MS = 90000
const RESOLVE_POLL_MS = 250
// Plan 4 ruling 9: how long a resumed page-load step waits for the page to be there already.
const RESUMED_LOAD_GRACE_MS = 3000
const MAX_RUN_MS = 5 * 60 * 1000 // a hung run must not hold the control grant open indefinitely
const CLICK_INSET_PX = 12
// A checkpoint screenshot crops the viewport, so whatever is drawn over the element lands in it — and the
// panel docks over the right of the page, where headers often put a menu or a cart. A run collapses the panel once when
// its grant opens, but a panel the user expands mid-run (during a slow first step, say) stays open, and
// even the collapsed 44px rail clips the right edge. Playwright injects this for the one capture only.
const HIDE_SIDEKICK_CSS = '#dev-chat-host { visibility: hidden !important; }'
const MAX_OBSERVED_TEXT = 200

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clip = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_OBSERVED_TEXT)

// `within` (Plan 11): `page` is a card's Locator, not the page, and an element is looked for inside it.
// The card is already inside <body>, so text is the card's own getByText.
function locatorFor(page, candidate, { within = false } = {}) {
  if (!candidate) return null
  if (candidate.kind === 'role') {
    if (!candidate.role) return null
    return page.getByRole(candidate.role, { name: candidate.name })
  }
  if (candidate.kind === 'text') {
    if (!candidate.text) return null
    // Inside <body>, because the Sidekick panel is not: its host hangs off <html> in an open shadow root
    // that a page-wide getByText pierces, and its transcript quotes page text straight back.
    const body = within ? page : page.locator('body')
    // A clipped name is only the start of the text, so it matches as an anchored prefix; anything else
    // matches exactly, because a substring match across a whole page routinely hits several nodes and
    // would be rejected as ambiguous a moment later anyway.
    if (candidate.prefix) return body.getByText(new RegExp(rank.prefixPattern(candidate.text)))
    return body.getByText(candidate.text, { exact: true })
  }
  if (!candidate.css) return null
  return page.locator(candidate.css)
}

// Exactly one match, or move on. Never first-of-many: that is the "wrong board tile out of six identical
// ones" failure, and it fails silently with a crisp screenshot of the wrong thing.
async function resolveOnce(page, candidates, { within = false } = {}) {
  for (const candidate of candidates) {
    const locator = locatorFor(page, candidate, { within })
    if (!locator) continue
    let count
    try {
      count = await locator.count()
    } catch {
      continue // a malformed selector is one bad candidate, not a failed step
    }
    if (count === 1) return { locator, candidate }
  }
  return null
}

// Retried, because count() does not wait and most apps fetch after mount constantly. A single attempt
// the instant the previous step finished is the difference between usable and flaky.
async function resolve({
  page, candidates, preferred, timeoutMs = RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now, within = false
} = {}) {
  const ordered = rank.order(candidates || [])
  const tryOrder = preferred
    ? [preferred, ...ordered.filter((c) => !rank.sameCandidate(c, preferred))]
    : ordered
  if (!tryOrder.length) return null
  const deadline = now() + timeoutMs
  for (;;) {
    const hit = await resolveOnce(page, tryOrder, { within })
    if (hit) return hit
    if (now() >= deadline) return null
    await sleep(RESOLVE_POLL_MS)
  }
}

const ok = (observed) => ({ status: 'ok', ...(observed === undefined ? {} : { observed }) })
const failed = (reason, observed) => ({
  status: 'failed', reason: String(reason), ...(observed === undefined ? {} : { observed })
})

// Evaluated by reading the page, not with expect(): the launcher is a plain Node process holding a
// Playwright page, not a test runner. The exported spec uses expect() over the same vocabulary — see
// export.js, whose exhaustiveness test pins the two lists together.
async function evaluateAssert(locator, assertion) {
  const kind = String((assertion && assertion.kind) || '')
  try {
    if (kind === 'exists') {
      const count = await locator.count()
      return count > 0 ? ok() : failed('no element matched')
    }
    if (kind === 'notPresent') {
      const count = await locator.count()
      return count === 0 ? ok() : failed(`${count} element(s) still present`)
    }
    if (kind === 'visible') {
      return (await locator.isVisible()) ? ok() : failed('not visible')
    }
    if (kind === 'enabled') {
      return (await locator.isEnabled()) ? ok() : failed('not enabled')
    }
    if (kind === 'containsText') {
      const text = clip(await locator.innerText())
      const fold = (value) => (assertion.ignoreCase ? String(value).toLowerCase() : String(value))
      return fold(text).includes(fold(assertion.value)) ? ok(text) : failed(`text was "${text}"`, text)
    }
    if (kind === 'equalsText') {
      // Whole, after collapsing whitespace — the same reading Playwright's toHaveText does in the export.
      const whole = String(await locator.innerText()).replace(/\s+/g, ' ').trim()
      const text = clip(whole)
      const fold = (value) => (assertion.ignoreCase ? String(value).toLowerCase() : String(value))
      return fold(whole) === fold(String(assertion.value).replace(/\s+/g, ' ').trim()) ? ok(text) : failed(`text was "${text}"`, text)
    }
  } catch (err) {
    return failed(`could not evaluate: ${err && err.message}`)
  }
  return failed(`unknown check "${kind}"`)
}

// Where on the element to click. The panel is docked over the right of the page at a very high z-index,
// so any element wide enough to run underneath it has its centre covered — and Playwright refuses to
// click through an overlay rather than clicking the wrong thing. Aiming in from the left edge lands
// inside the same element without asking the browser to click through anything.
//
// The same rule and the same constant as control-client.js's clickAim. Duplicated rather than shared
// because that one is a closure over its own `page`; both are pinned by tests.
async function clickAim(locator) {
  try {
    const box = await locator.boundingBox()
    if (!box || !box.width || !box.height) return {}
    return { position: { x: Math.min(CLICK_INSET_PX, box.width / 2), y: box.height / 2 } }
  } catch {
    return {}
  }
}

// Decodes and diffs entirely inside the page, via a live <canvas> — the browser's own image decoder
// handles the PNG bytes, so this process never needs one of its own (the same reason `eval` can
// return arbitrary page state without this side parsing anything). Returns a mismatch percentage
// plus a highlight PNG with every changed pixel painted red, everything unchanged dimmed so the
// changes stand out.
//
// Deliberately not text-aware: a checkpoint's reference image is meant for design fidelity —
// spacing, font size, colour, borders — not content, which the agent's own note-review already
// covers by actually looking at both images. A blunt, always-consistent percentage is more useful
// here than a clever one that quietly stops being comparable between runs.
// The diff runs on a blank page of its own, never the app's: a page whose CSP says `img-src 'self'`
// refuses the data: URLs both images arrive as (spec §15's strict-CSP fixture). A page with no context
// (a unit test's fake) evaluates where it is. The app tab is brought back to the front afterwards.
async function diffImages(page, opts) {
  const context = typeof page.context === 'function' ? page.context() : null
  if (!context) return diffInPage(page, opts)
  const scratch = await context.newPage()
  try {
    await scratch.goto('about:blank')
    return await diffInPage(scratch, opts)
  } finally {
    await scratch.close().catch(() => {})
    if (typeof page.bringToFront === 'function') await page.bringToFront().catch(() => {})
  }
}

async function diffInPage(page, { referenceBase64, observedBase64, threshold = IMAGE_DIFF_CHANNEL_THRESHOLD }) {
  return page.evaluate(async ({ a, b, thresh }) => {
    const load = (base64) => new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('reference or observed image failed to decode'))
      img.src = `data:image/png;base64,${base64}`
    })
    const [refImg, obsImg] = await Promise.all([load(a), load(b)])
    // Compared in the observed screenshot's own dimensions, which is what actually rendered. A
    // reference captured at a different DPR or window size than the replay differs by only a few
    // pixels in width/height — composited at native size with no scaling, that handful of pixels
    // shifts every edge in the image onto a different pixel, and the diff reads as "everything
    // changed" (a "doubled" ghosting outline) rather than the real, near-zero difference. Scaling the
    // reference onto the observed canvas — <canvas> drawImage's destination-rect resize, still no
    // image library — fixes that; `scaled` says so, because a scaled comparison is inherently less
    // exact than a pixel-for-pixel one and that is worth knowing when reading the percentage.
    const w = obsImg.width
    const h = obsImg.height
    const scaled = refImg.width !== w || refImg.height !== h
    const pixelsOf = (img) => {
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0, w, h)
      return ctx.getImageData(0, 0, w, h).data
    }
    const ref = pixelsOf(refImg)
    const obs = pixelsOf(obsImg)
    const diffCanvas = document.createElement('canvas')
    diffCanvas.width = w
    diffCanvas.height = h
    const diffCtx = diffCanvas.getContext('2d')
    const out = diffCtx.createImageData(w, h)
    let changed = 0
    for (let i = 0; i < ref.length; i += 4) {
      const dr = ref[i] - obs[i]
      const dg = ref[i + 1] - obs[i + 1]
      const db = ref[i + 2] - obs[i + 2]
      if (Math.sqrt((dr * dr) + (dg * dg) + (db * db)) > thresh) {
        changed += 1
        out.data[i] = 255; out.data[i + 1] = 0; out.data[i + 2] = 0; out.data[i + 3] = 255
      } else {
        out.data[i] = obs[i]; out.data[i + 1] = obs[i + 1]; out.data[i + 2] = obs[i + 2]; out.data[i + 3] = 90
      }
    }
    diffCtx.putImageData(out, 0, 0)
    const total = w * h
    return {
      mismatchPct: total ? Math.round((changed / total) * 10000) / 100 : 0,
      diffPngBase64: diffCanvas.toDataURL('image/png').slice('data:image/png;base64,'.length),
      referenceSize: { width: refImg.width, height: refImg.height },
      observedSize: { width: obsImg.width, height: obsImg.height },
      scaled
    }
  }, { a: referenceBase64, b: observedBase64, thresh: threshold })
}

// Never lets a diff failure (a corrupt reference, an image too large to decode) fail the checkpoint
// it rides along on — same rule as the screenshot capture just above it: this is evidence, not the
// result. `file` is the checkpoint's own screenshot path; the reference and highlight are written as
// siblings of it so all three land together in the run's shot directory.
async function runImageDiff({ page, step, buffer, file, writeFile }) {
  try {
    const diff = await diffImages(page, { referenceBase64: step.referenceImage, observedBase64: buffer.toString('base64') })
    const referenceFile = file.replace(/\.png$/, '-reference.png')
    const diffFile = file.replace(/\.png$/, '-diff.png')
    writeFile(referenceFile, Buffer.from(step.referenceImage, 'base64'))
    writeFile(diffFile, Buffer.from(diff.diffPngBase64, 'base64'))
    return {
      mismatchPct: diff.mismatchPct, reference: referenceFile, diff: diffFile,
      referenceSize: diff.referenceSize, observedSize: diff.observedSize, scaled: diff.scaled
    }
  } catch (err) {
    return { error: String((err && err.message) || err) }
  }
}

async function runCheckpoint({
  page, step, hit, shotPath, writeFile, tracker = createNetworkTracker(), sleep = defaultSleep, now = Date.now
}) {
  const result = {
    status: 'ok',
    ...(step.recorded ? { recorded: step.recorded } : {}),
    ...(step.note ? { note: step.note, review: 'pending' } : {}),
    screenshot: null,
    asserts: []
  }

  // Unresolved is not automatically a failure: "the error message should be gone" is a check whose
  // success is exactly a failure to resolve.
  if (!hit) {
    const evaluated = (step.asserts || []).map((assertion) => ({
      ...assertion,
      status: assertion.kind === 'notPresent' ? 'ok' : 'failed'
    }))
    const anyFailed = evaluated.some((a) => a.status === 'failed')
    // With no checks at all, an unresolved element is a failure — there is nothing to observe and
    // nothing that could have wanted its absence.
    const bare = !(step.asserts || []).length
    return {
      ...result,
      asserts: evaluated,
      status: anyFailed || bare ? 'failed' : 'ok',
      ...(anyFailed || bare ? { reason: 'no selector resolved for this element' } : {})
    }
  }

  if (step.waitFor && step.waitFor.mode === 'networkIdle') {
    const origin = step.waitFor.origin || sessionOrigins.primary()
    const idled = await waitForNetworkIdle({ tracker, origin, timeoutMs: step.waitFor.timeoutMs, sleep, now })
    if (!idled) {
      return {
        ...result, status: 'failed',
        reason: `wait failed: network to ${origin} did not go idle within ${step.waitFor.timeoutMs}ms`
      }
    }
  } else if (step.waitFor) {
    try {
      await hit.locator.waitFor({ state: step.waitFor.state || 'visible', timeout: step.waitFor.timeoutMs })
    } catch (err) {
      return { ...result, status: 'failed', reason: `wait failed: ${err && err.message}` }
    }
  }

  // Read before asserting, so the report can say "was X, now Y" even for a check with no presets.
  try {
    result.observed = { text: clip(await hit.locator.innerText()) }
  } catch {
    // A node with no text (canvas, svg, an icon button) is normal, not an error.
  }

  for (const assertion of step.asserts || []) {
    const outcome = await evaluateAssert(hit.locator, assertion)
    result.asserts.push({ ...assertion, status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) })
    if (outcome.status === 'failed') result.status = 'failed'
  }

  if (step.screenshot && step.screenshot !== 'none') {
    try {
      const buffer = step.screenshot === 'element'
        ? await hit.locator.screenshot({ style: HIDE_SIDEKICK_CSS })
        : await page.screenshot({ fullPage: step.screenshot === 'fullpage', style: HIDE_SIDEKICK_CSS })
      const file = shotPath(step.n)
      writeFile(file, buffer)
      result.screenshot = file
      if (step.referenceImage) {
        result.imageDiff = await runImageDiff({ page, step, buffer, file, writeFile })
      }
    } catch {
      // A screenshot is evidence, not the result. Losing it must not fail a check that passed.
    }
  } else if (step.referenceImage) {
    // Nothing was captured to compare against — say so rather than silently skipping the diff.
    result.imageDiff = { error: 'no screenshot was captured to compare against — set Screenshot to something other than none' }
  }

  return result
}

// ---- Plan 10: captures and rule checkpoints ----------------------------------------------------

// How long an absence-only branch lets the page settle after its network goes idle (spec §5.4): long
// enough for a render that follows the last response, short enough not to poll for a disappearance.
const ABSENCE_SETTLE_MS = 1000
const DEFAULT_IDLE_WAIT_MS = 10000

const showValue = (value) => {
  const text = value === undefined ? 'missing' : JSON.stringify(value)
  return text.length > 40 ? `${text.slice(0, 39)}…` : text
}

// A variable is read where it was defined (spec §4.3, V16). An API one is the newest matching response
// whose request started at or after the step it follows (`after`); a page one is its element's text.
// Never `failed`: a variable nobody can read fails the checkpoints that use it (V11), not the run.
async function runCapture({ step, hit, recorder, stepStartedAt = {}, timeoutMs = RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now }) {
  const unread = (reason) => ({ status: 'unread', reason })
  const source = step.source || {}
  if (source.kind === 'page') {
    if (!hit) return unread('no selector resolved for this element')
    let text
    try {
      text = String(await hit.locator.innerText()).replace(/\s+/g, ' ').trim()
    } catch (err) {
      return unread(`could not read its text: ${err && err.message}`)
    }
    if (!source.asNumber) return { status: 'ok', value: text }
    const number = parseNumber(text)
    return number === null ? unread(`"${clip(text)}" isn't a number`) : { status: 'ok', value: number }
  }
  if (source.kind !== 'api') return unread(`unknown source "${source.kind}"`)
  if (!recorder) return unread('no response log in this run')
  const sinceTs = stepStartedAt[step.after] !== undefined ? stepStartedAt[step.after] : (stepStartedAt[0] || 0)
  const got = await recorder.latest(source.match, { sinceTs, timeoutMs, sleep, now })
  if (!got.ok) return unread(got.reason)
  const entry = got.entry
  if (source.field === '$status') return { status: 'ok', value: entry.status }
  const label = callMatch.label(source.match)
  if (entry.bodySkipped) return unread(`the ${label} response wasn't kept (${entry.bodySkipped})`)
  if (entry.truncated) return unread(`the ${label} response was too large to read whole`)
  let json
  try {
    json = JSON.parse(entry.body)
  } catch {
    return unread(`the ${label} response isn't JSON`)
  }
  const found = readPath(json, source.field)
  // Missing and null read the same way (ruling 3): `exists` / `is missing` decide on it, an array test
  // treats it as empty, and anything else fails the checkpoint with "is missing".
  if (!found.found || found.value === null) return { status: 'ok', value: undefined, missing: true }
  return { status: 'ok', value: found.value }
}

const subjectText = (subject) => {
  const target = (subject && subject.target) || {}
  const first = (target.candidates || [])[0] || {}
  return clip(target.text || first.name || first.text || first.css || 'element').slice(0, 60)
}

function describeCheck(check) {
  const subject = check.subject || {}
  let spec
  let who
  if (subject.kind === 'element') { spec = assertVocab.KINDS[check.kind]; who = `<${subjectText(subject)}>` }
  else if (subject.kind === 'page') { spec = assertVocab.PAGE_KINDS[check.kind]; who = 'page' }
  else { spec = assertVocab.VALUE_OPS[check.kind]; who = subject.name }
  const label = spec ? spec.label : check.kind
  // PAGE_KINDS labels already name the page ("page contains").
  const head = subject.kind === 'page' ? label : `${who} ${label}`
  if (!spec || !spec.needsValue) return head
  return `${head} ${check.ref ? check.ref : `"${check.value}"`}${check.ignoreCase ? ' (any case)' : ''}`
}

// Every variable a rule checkpoint names, in its condition or any check of either branch.
function namesUsed(step) {
  const names = new Set(conditions.namesIn(step.when))
  for (const check of [...(step.then || []), ...(step.otherwise || [])]) {
    if (check.subject && check.subject.kind === 'var') names.add(check.subject.name)
    if (check.ref) names.add(check.ref)
  }
  return [...names]
}

// The value a check reads from a variable, or why it can't.
function varValue(vars, name, { allowMissing = false } = {}) {
  const v = vars.get(name)
  if (!v) return { failure: `${name} couldn't be read: it was never captured` }
  if (v.status !== 'ok') return { failure: `${name} couldn't be read: ${v.reason}` }
  if (v.missing && !allowMissing) return { failure: `${name} is missing` }
  return { value: v.missing ? undefined : v.value }
}

// Absent means absent from every identifying candidate (ruling 6, and rank.identifying for why not
// the DOM path): resolve()'s exactly-one rule would read an ambiguous selector — two fee rows — as
// "not present".
async function countEverywhere(page, candidates, { within = false } = {}) {
  let total = 0
  for (const candidate of candidates || []) {
    let locator
    try {
      locator = locatorFor(page, candidate, { within })
    } catch {
      continue
    }
    if (!locator) continue
    try {
      total += await locator.count()
    } catch {
      // a malformed candidate counts for nothing, as in resolveOnce
    }
  }
  return total
}

async function evaluateRuleCheck({ page, check, hit, vars }) {
  const subject = check.subject || {}
  const fail = (reason, observed) => ({ status: 'failed', reason, ...(observed === undefined ? {} : { observed }) })
  let right = check.value
  if (check.ref) {
    const r = varValue(vars, check.ref)
    if (r.failure) return fail(r.failure)
    right = r.value
  }
  if (subject.kind === 'element') {
    if (check.kind === 'notPresent') {
      const total = await countEverywhere(page, rank.identifying((subject.target && subject.target.candidates) || []))
      return total === 0 ? { status: 'ok' } : fail(`${total} element(s) still present`)
    }
    if (!hit) return fail('no selector resolved for this element')
    const outcome = await evaluateAssert(hit.locator, { kind: check.kind, value: right == null ? '' : String(right), ignoreCase: check.ignoreCase })
    return outcome.status === 'ok' ? { status: 'ok', ...(outcome.observed !== undefined ? { observed: outcome.observed } : {}) } : fail(outcome.reason, outcome.observed)
  }
  if (subject.kind === 'page') {
    try {
      if (check.kind === 'urlContains') {
        const url = page.url()
        return url.includes(String(right)) ? { status: 'ok', observed: url } : fail(`the URL was ${url}`, url)
      }
      if (check.kind === 'containsText') {
        const text = String(await page.locator('body').innerText())
        const fold = (v) => (check.ignoreCase ? String(v).toLowerCase() : String(v))
        return fold(text).includes(fold(right)) ? { status: 'ok' } : fail(`the page doesn't contain "${clip(right)}"`)
      }
    } catch (err) {
      return fail(`could not read the page: ${err && err.message}`)
    }
    return fail(`unknown page check "${check.kind}"`)
  }
  const allowMissing = check.kind === 'exists' || check.kind === 'isMissing'
  const left = varValue(vars, subject.name, { allowMissing })
  if (left.failure) return fail(left.failure)
  const result = assertVocab.compareValues(check.kind, left.value, right)
  if (result.ok) return { status: 'ok', observed: showValue(left.value) }
  return fail(result.reason || `${subject.name} was ${showValue(left.value)}`, showValue(left.value))
}

// When / then / otherwise (spec §5.4). The condition needs no waiting: its variables were read at their
// capture steps. The wait belongs to the branch the data chose.
async function runRuleCheckpoint({
  page, step, vars = new Map(), shotPath, writeFile, tracker = createNetworkTracker(),
  timeoutMs = RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now
}) {
  const result = {
    status: 'ok',
    branch: null,
    trace: [],
    checks: [],
    ...(step.recorded ? { recorded: step.recorded } : {}),
    screenshot: null
  }
  const failWith = (reason) => ({ ...result, status: 'failed', reason })

  // V11: a variable nobody could read fails every checkpoint naming it, whichever branch would run.
  for (const name of namesUsed(step)) {
    const v = vars.get(name)
    if (!v || v.status !== 'ok') return failWith(varValue(vars, name).failure)
  }

  let branch = 'then'
  if (step.when) {
    const decided = conditions.evaluateWhen(step.when, vars)
    result.trace = decided.trace
    if (decided.failure) return failWith(decided.failure)
    branch = decided.result ? 'then' : 'otherwise'
  }
  const checks = branch === 'then' ? (step.then || []) : (step.otherwise || [])
  // V6: the data took a branch nobody wrote checks for. Never a pass, and nothing for the agent to judge.
  if (branch === 'otherwise' && !checks.length) {
    return { ...result, status: 'na', branch: 'na' }
  }
  result.branch = branch
  if (step.note) {
    result.note = step.note
    result.review = 'pending'
  }

  const elementChecks = checks.filter((c) => c.subject && c.subject.kind === 'element')
  const positive = elementChecks.filter((c) => c.kind !== 'notPresent')
  const absenceOnly = elementChecks.length > 0 && !positive.length
  const waitFor = step.waitFor || null

  if (waitFor && waitFor.mode === 'networkIdle') {
    const origin = waitFor.origin || sessionOrigins.primary()
    if (!await waitForNetworkIdle({ tracker, origin, timeoutMs: waitFor.timeoutMs, sleep, now })) {
      return failWith(`wait failed: network to ${origin} did not go idle within ${waitFor.timeoutMs}ms`)
    }
  }

  // Positive element checks resolve, each waiting up to the run's timeout, as any step's element does.
  const hits = new Map()
  for (const check of positive) {
    let hit = null
    try {
      hit = await resolve({ page, candidates: check.subject.target.candidates, preferred: check.subject.preferred, timeoutMs, sleep, now })
    } catch {
      hit = null
    }
    hits.set(check, hit)
  }
  if (waitFor && waitFor.mode !== 'networkIdle' && positive.length) {
    const hit = hits.get(positive[0])
    if (hit) {
      try {
        await hit.locator.waitFor({ state: waitFor.state || 'visible', timeout: waitFor.timeoutMs })
      } catch (err) {
        return failWith(`wait failed: ${err && err.message}`)
      }
    }
  }
  // Absence is checked once the page has stopped loading, never by polling for 90s for a disappearance.
  if (absenceOnly && !(waitFor && waitFor.mode === 'networkIdle')) {
    const origin = sessionOrigins.primary()
    const idleMs = (waitFor && waitFor.timeoutMs) || DEFAULT_IDLE_WAIT_MS
    if (!await waitForNetworkIdle({ tracker, origin, timeoutMs: idleMs, sleep, now })) {
      return failWith(`wait failed: network to ${origin} did not go idle within ${idleMs}ms`)
    }
    await sleep(ABSENCE_SETTLE_MS)
  }

  const used = {}
  checks.forEach((check, i) => {
    const hit = hits.get(check)
    if (hit) used[`${branch}.${i}`] = hit.candidate
  })
  for (const check of checks) {
    const outcome = await evaluateRuleCheck({ page, check, hit: hits.get(check), vars })
    result.checks.push({ text: describeCheck(check), ...outcome })
    if (outcome.status === 'failed') result.status = 'failed'
  }
  if (Object.keys(used).length) result.usedCandidates = used

  const firstHit = positive.map((c) => hits.get(c)).find(Boolean)
  if (firstHit) {
    try {
      result.observed = { text: clip(await firstHit.locator.innerText()) }
    } catch {
      // a node with no text is normal
    }
  }
  if (step.screenshot && step.screenshot !== 'none' && (step.screenshot !== 'element' || firstHit)) {
    try {
      const buffer = step.screenshot === 'element'
        ? await firstHit.locator.screenshot({ style: HIDE_SIDEKICK_CSS })
        : await page.screenshot({ fullPage: step.screenshot === 'fullpage', style: HIDE_SIDEKICK_CSS })
      const file = shotPath(step.n)
      writeFile(file, buffer)
      result.screenshot = file
      if (step.referenceImage) result.imageDiff = await runImageDiff({ page, step, buffer, file, writeFile })
    } catch {
      // A screenshot is evidence, not the result.
    }
  } else if (step.referenceImage) {
    result.imageDiff = { error: 'no screenshot was captured to compare against — this branch has no element to screenshot, or Screenshot is none' }
  }
  return result
}

// True once `current`'s path+query matches `target`'s — comparing through URL so a bare path
// (`/en/app/cart`) and a full origin-qualified one compare equal.
function sameRoute(current, target) {
  try {
    const a = new URL(String(current), 'http://sidekick.invalid')
    const b = new URL(String(target), 'http://sidekick.invalid')
    return a.pathname === b.pathname && a.search === b.search
  } catch {
    return current === target
  }
}

// Polled rather than navigated to: a 'spa' step is bookkeeping about a client-side route push that
// already happened as a side effect of the click just before it — record.js's own poller is what
// emitted it, not a distinct user action. Waiting for the URL to catch up mirrors what actually
// happened at record time; forcing a page.goto() would not.
async function waitForRoute(page, target, { timeoutMs = RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now } = {}) {
  const deadline = now() + timeoutMs
  for (;;) {
    if (sameRoute(page.url(), target)) return true
    if (now() >= deadline) return false
    await sleep(RESOLVE_POLL_MS)
  }
}

// Origin-scoped network-idle tracking for a checkpoint whose async work has nothing to do with any
// element ever changing visibility — a cart total recalculating in place is the case that motivated
// this. Installed once per run, not per-checkpoint: the triggering request is a side effect of the
// step *before* the checkpoint, so a tracker that only starts listening once the checkpoint step
// itself begins is already too late to see it. And a plain page.waitForLoadState('networkidle') is
// the wrong tool regardless of timing — it watches every origin the page talks to, which is exactly
// what forced 'domcontentloaded' over 'load' at navigation time above: third-party ad/analytics
// traffic on a dev network can stall it indefinitely. Bucketing by request origin means a checkpoint
// only ever waits on the one origin it named.
// `types` lets act.js also watch script loads (route chunks); replay keeps fetch/xhr only.
function createNetworkTracker({ types = NETWORK_RESOURCE_TYPES } = {}) {
  const byOrigin = new Map()
  const bucket = (origin) => {
    let b = byOrigin.get(origin)
    if (!b) {
      b = { pending: 0, lastActivityAt: 0, open: new Set(), lastUrl: '' }
      byOrigin.set(origin, b)
    }
    return b
  }
  const originOf = (url) => {
    try {
      return new URL(url).origin
    } catch {
      return null
    }
  }
  const touch = (request, delta) => {
    try {
      if (!types.includes(request.resourceType())) return
      const origin = originOf(request.url())
      if (!origin) return
      const b = bucket(origin)
      b.pending = Math.max(0, b.pending + delta)
      b.lastActivityAt = Date.now()
      // Which requests, not just how many: "still running" is only actionable with a URL attached.
      if (delta > 0) b.open.add(request)
      else b.open.delete(request)
      b.lastUrl = request.url()
    } catch {
      // A request object can throw on resourceType()/url() mid-navigation. Bookkeeping must never
      // take the run down with it — worst case is one missed tick, not a crashed replay.
    }
  }
  return {
    attach(page) {
      if (typeof page.on !== 'function') return // a fake page in a test that never touches this
      page.on('request', (request) => touch(request, 1))
      page.on('requestfinished', (request) => touch(request, -1))
      page.on('requestfailed', (request) => touch(request, -1))
    },
    // No bucket for `origin` means nothing to that origin has been observed at all for the whole run
    // — idle by definition, not a special case that needs its own branch.
    isIdle(origin, quietMs, now) {
      const b = byOrigin.get(origin)
      if (!b) return true
      return b.pending === 0 && (now - b.lastActivityAt) >= quietMs
    },
    // For the reason a wait failed: what is open on `origin` right now, and the last URL it touched.
    describe(origin) {
      const b = byOrigin.get(origin)
      if (!b) return { open: [], lastUrl: '' }
      const open = []
      for (const request of b.open) {
        try {
          open.push(`${typeof request.method === 'function' ? request.method() : 'GET'} ${request.url()}`)
        } catch {
          // a request torn down mid-navigation has nothing left to name
        }
      }
      return { open, lastUrl: b.lastUrl }
    }
  }
}

async function waitForNetworkIdle({
  tracker, origin, timeoutMs, quietMs = NETWORK_IDLE_QUIET_MS, sleep = defaultSleep, now = Date.now
}) {
  const deadline = now() + timeoutMs
  for (;;) {
    if (tracker.isIdle(origin, quietMs, now())) return true
    if (now() >= deadline) return false
    await sleep(RESOLVE_POLL_MS)
  }
}

// `onAct()` is called immediately before the Playwright call that acts (Plan 13: the step's actedAt), and
// never for a step that is refused or has nothing to act on.
async function runAction({ page, step, hit, timeoutMs = RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now, onAct = () => {} }) {
  if (step.verb === 'navigate') {
    const url = String(step.url || '')
    // A recorded SPA route is a path; a full URL has to be on a session origin (exact, not a prefix).
    const target = sessionOrigins.toSessionUrl(url)
    if (!target) {
      return { status: 'failed', reason: `refused: only ${sessionOrigins.describeOrigins()} may be navigated to` }
    }
    if (step.cause === 'load' && step.late) {
      // The recorder re-attached after this load (D4). The click before it usually caused it: wait for
      // that, and navigate only when the page is somewhere else — after an off-origin hop, say.
      if (await waitForRoute(page, target, { timeoutMs: Math.min(timeoutMs, RESUMED_LOAD_GRACE_MS), sleep, now })) return { status: 'ok' }
      onAct()
      await page.goto(target, { waitUntil: 'domcontentloaded' })
      return { status: 'ok' }
    }
    if (step.cause === 'load') {
      // 'domcontentloaded' rather than 'load': many apps' pages carry third-party iframes (ad/analytics
      // pixels) whose own loads can hang or stall on a dev network, and 'load' waits on every one of
      // them — a stalled tracker turns into a flat 30s goto timeout that has nothing to do with the
      // app. Hydration and data fetches are covered by the per-step resolve timeout below,
      // not by the navigation's wait strategy.
      onAct()
      await page.goto(target, { waitUntil: 'domcontentloaded' })
      return { status: 'ok' }
    }
    // 'spa' — what record.js emits by default. A hard reload here discards whatever in-memory state
    // (cart contents, an unsaved field) the original client-side transition itself never touched.
    const arrived = await waitForRoute(page, target, { timeoutMs, sleep, now })
    if (!arrived) return { status: 'failed', reason: `never reached ${target} (client-side route did not follow)` }
    return { status: 'ok' }
  }
  if (!hit) return { status: 'failed', reason: 'no selector resolved for this element' }
  const timeout = ACTION_TIMEOUT_MS
  if (step.verb === 'click') {
    const aim = await clickAim(hit.locator)
    onAct()
    await hit.locator.click({ timeout, ...aim })
    return { status: 'ok' }
  }
  if (step.verb === 'fill') {
    onAct()
    await hit.locator.fill(String(step.value == null ? '' : step.value), { timeout })
    return { status: 'ok' }
  }
  if (step.verb === 'select') {
    onAct()
    await hit.locator.selectOption(String(step.value == null ? '' : step.value), { timeout })
    return { status: 'ok' }
  }
  if (step.verb === 'check') {
    onAct()
    await (step.checked ? hit.locator.check({ timeout }) : hit.locator.uncheck({ timeout }))
    return { status: 'ok' }
  }
  if (step.verb === 'press') {
    onAct()
    await hit.locator.press(String(step.key || ''), { timeout })
    return { status: 'ok' }
  }
  return { status: 'failed', reason: `unknown verb "${step.verb}"` }
}

async function runStep({
  page, step, shotPath, writeFile, timeoutMs = RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now,
  tracker, vars = new Map(), stepStartedAt = {}, recorder = null
}) {
  const startedAt = Date.now()
  // Plan 13 (HAR spec §5.2): epoch ms on the run's clock, the recorder's, so calls line up with steps.
  const stepStart = stepStartedAt[step.n] !== undefined ? stepStartedAt[step.n] : now()
  let actedAt
  const isCapture = step.verb === 'capture'
  const isRule = step.verb === 'checkpoint' && step.rule === true
  // Plan 18: an item-targeted step finds its row and then its control (item-exec.js), and a value from an
  // input or a variable is worked out before anything is resolved, so a missing one fails first.
  const isItem = Boolean(step.item) && ['click', 'fill', 'select'].includes(step.verb)
  let acting = step
  let valueFailure = null
  if (step.valueFrom && ['fill', 'select'].includes(step.verb)) {
    const r = require('./item-exec').resolveMatch(step.valueFrom, vars)
    if (r.failure) valueFailure = r.failure
    else acting = { ...step, value: String(r.value) }
  }
  // A rule checkpoint resolves its own subjects; an API capture has none.
  const needsElement = step.verb !== 'navigate' && !isRule && !isItem && !valueFailure && !(isCapture && (step.source || {}).kind !== 'page')
  let hit = null
  if (needsElement) {
    try {
      hit = await resolve({ page, candidates: step.candidates, preferred: step.preferred, timeoutMs, sleep, now })
    } catch {
      // A synchronous throw while building a locator (a malformed candidate) is one failed resolution,
      // not a crashed run — behaviourally identical to resolving to nothing.
      hit = null
    }
  }

  let outcome
  if (isCapture) {
    outcome = await runCapture({ step, hit, recorder, stepStartedAt, timeoutMs, sleep, now })
  } else if (isRule && step.forEach) {
    // Required here, not at the top: list-exec.js requires this module, and a top-level require on both
    // sides would hand list-exec an empty exports object.
    outcome = await require('./list-exec').runListCheckpoint({ page, step, vars, shotPath, writeFile, tracker, timeoutMs, sleep, now })
  } else if (isRule) {
    outcome = await runRuleCheckpoint({ page, step, vars, shotPath, writeFile, tracker, timeoutMs, sleep, now })
  } else if (step.verb === 'checkpoint') {
    outcome = await runCheckpoint({ page, step, hit, shotPath, writeFile, tracker, sleep, now })
  } else if (valueFailure) {
    outcome = { status: 'failed', reason: valueFailure }
  } else if (isItem) {
    // Required here for the same reason as list-exec: item-exec.js requires this module.
    outcome = await require('./item-exec').runItemStep({ page, step: acting, vars, tracker, timeoutMs, sleep, now, onAct: () => { actedAt = now() } })
  } else {
    try {
      outcome = await runAction({ page, step: acting, hit, timeoutMs, sleep, now, onAct: () => { actedAt = now() } })
    } catch (err) {
      // Playwright's own message is the most useful thing available — "element intercepts pointer
      // events" names a real cause that no wording of ours would improve on.
      outcome = { status: 'failed', reason: String(err && err.message) }
    }
  }

  // A check (or a capture) "acts" when its outcome is known.
  const acts = step.verb === 'checkpoint' || isCapture
  if (acts) actedAt = now()
  return {
    ...outcome,
    ms: Date.now() - startedAt,
    startedAt: stepStart,
    ...(actedAt !== undefined ? { actedAt } : {}),
    endedAt: now(),
    ...(hit ? { usedCandidate: hit.candidate, fragile: rank.isFragile(hit.candidate) } : {}),
    ...(step.secret ? { secret: true } : {})
  }
}

// The page's own recorder, read through page.evaluate — which runs in the MAIN world, where runtime.js
// installed it. So a failed run comes with console and network for free: no new page code, no panel
// round trip, and the same tails a picked element would have carried.
async function collectEvidence(page) {
  const evidence = {}
  try {
    evidence.url = page.url()
  } catch {
    // A closed page has no URL. Everything below is best-effort anyway.
  }
  try {
    const snapshot = await page.evaluate(() => window.DEV_CHAT_RUNTIME.snapshot())
    if (snapshot && snapshot.console) evidence.console = snapshot.console
    if (snapshot && snapshot.network) evidence.network = snapshot.network
  } catch {
    // No recorder in this document. The URL alone is still worth having.
  }
  return evidence
}

// How long a step waits for the bridge's answer to its progress post, which carries Stop (Plan 19).
const PROGRESS_WAIT_MS = 750

async function runProgram({
  page, program, shotPath = () => null, writeFile = () => {}, onProgress = () => {},
  isStopped = () => false, now = Date.now, sleep = defaultSleep, maxRunMs = MAX_RUN_MS,
  timeoutMs = RESOLVE_TIMEOUT_MS, pageContextImpl = pageContext, consoleLogOptions = {}
}) {
  const startedAt = now()
  const steps = []
  const all = (program && program.steps) || []
  let outcome = 'passed'
  let abortReason = null
  // Attached once, before the first step, so a networkIdle checkpoint later in the program can see
  // requests that started as a side effect of an earlier step — see createNetworkTracker's comment.
  const tracker = createNetworkTracker()
  tracker.attach(page)
  // Every app response body for the whole run, passing runs included (see run-responses.js). Merged into
  // the evidence on every way out, the early refusals as well.
  // On the run's clock, so a capture's freshness (requestTs vs the step it follows) compares like with like.
  // Plan 13: beside them, `requests` — documents, assets and failed requests, no bodies — for the run's
  // HAR. Not `network`: that name is the page's own tail (collectEvidence), read by --report --network.
  const recorder = runResponses.createResponseRecorder({
    isAppOrigin: (url) => sessionOrigins.isSessionOrigin(url), isAssetOrigin: (url) => sessionOrigins.isAssetOrigin(url), now
  })
  recorder.attach(page)
  // Plan 14 (ruling 8): the run's own console list and a page snapshot at its end, for the run's export.
  // New fields beside the old ones; `console` (the page's 50-entry tail on a failure) is unchanged.
  const consoleRun = createConsoleLog({ now, ...consoleLogOptions })
  consoleRun.attach(page)
  const consoleCollector = consoleRun.collect()
  const withResponses = async (evidence) => {
    const responses = await recorder.drain()
    const dropped = recorder.networkDropped()
    const consoleLog = consoleCollector.stop()
    consoleRun.detach()
    let context = null
    try { context = await pageContextImpl(page) } catch { /* the export says there is none */ }
    return {
      ...evidence, responses, requests: recorder.network(), ...(dropped ? { requestsDropped: dropped } : {}),
      consoleLog, context
    }
  }

  const skipRest = (from) => {
    for (const step of all.slice(from)) {
      steps.push({ n: step.n, verb: step.verb, label: step.label || '', status: 'skipped' })
    }
  }

  // Plan 10: the variables captured so far, and when each step started — a capture's `after: 0` is the
  // run's start, before the start page's goto, so the start page's own calls count.
  // Plan 18: the run's inputs are variables that exist before step 1 (I16).
  const vars = new Map(Object.entries((program && program.inputs) || {}).map(([name, value]) => [name, { status: 'ok', value }]))
  const stepStartedAt = { 0: now() }

  if (program && program.startUrl) {
    const target = String(program.startUrl)
    const startStarted = stepStartedAt[0]
    let startActed
    if (!sessionOrigins.isSessionOrigin(target)) {
      return {
        outcome: 'failed',
        steps: [{
          n: 0, verb: 'navigate', label: target, status: 'failed',
          reason: `refused: only ${sessionOrigins.describeOrigins()} may be navigated to`,
          startedAt: startStarted, endedAt: now()
        }],
        evidence: await withResponses(await collectEvidence(page))
      }
    }
    try {
      // 'domcontentloaded', not 'load': many apps' pages carry third-party ad/analytics iframes whose
      // loads can stall on a dev network, and 'load' waits on every one of them — one stalled tracker
      // turns the very first step of a run into a flat 30s goto timeout unrelated to the app itself.
      // Hydration and data fetches are what actually race this step, and those are
      // covered by RESOLVE_TIMEOUT_MS's per-step polling wait, not by the navigation's wait strategy.
      startActed = now()
      await page.goto(target, { waitUntil: 'domcontentloaded' })
    } catch (err) {
      return {
        outcome: 'failed',
        steps: [{
          n: 0, verb: 'navigate', label: target, status: 'failed', reason: String(err && err.message),
          startedAt: startStarted, actedAt: startActed, endedAt: now()
        }],
        evidence: await withResponses(await collectEvidence(page))
      }
    }
  }

  for (let i = 0; i < all.length; i += 1) {
    const step = all[i]
    if (now() - startedAt > maxRunMs) {
      abortReason = `run exceeded its ${Math.round(maxRunMs / 1000)}s cap`
      skipRest(i)
      break
    }
    // Plan 19 (final review I1): the answer to this step's progress post is where Stop arrives, so it is
    // waited for — briefly, a slow bridge never holds the run up — and read before the step runs. Checked
    // only after the post, the step after a Stop (a "Pay now") would still have run.
    const told = onProgress({ n: step.n, total: all.length })
    if (told && typeof told.then === 'function') {
      let timer
      await Promise.race([Promise.resolve(told).catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, PROGRESS_WAIT_MS) })])
      clearTimeout(timer)
    }
    if (isStopped()) {
      abortReason = 'stopped by the user'
      skipRest(i)
      break
    }
    stepStartedAt[step.n] = now()
    const result = await runStep({ page, step, shotPath, writeFile, timeoutMs, sleep, now, tracker, vars, stepStartedAt, recorder })
    steps.push({ n: step.n, verb: step.verb, label: step.label || '', ...result })
    if (step.verb === 'capture') {
      vars.set(step.name, result.status === 'ok'
        ? { status: 'ok', value: result.value, ...(result.missing ? { missing: true } : {}) }
        : { status: 'unread', reason: result.reason })
    }

    if (result.status !== 'failed') continue
    outcome = 'failed'
    // An action failure is always fatal: every later step depends on it having happened. A checkpoint
    // only fails the run, and stops it only when it said it should.
    const fatal = step.verb !== 'checkpoint' || step.severity !== 'warning'
    if (fatal) {
      skipRest(i + 1)
      break
    }
  }

  let finalOutcome = abortReason ? 'aborted' : outcome
  // Ruling 5: a run that checked nothing — every checkpoint not applicable — is not a pass.
  const checkpoints = steps.filter((s) => s.verb === 'checkpoint')
  if (finalOutcome === 'passed' && checkpoints.length && checkpoints.every((s) => s.status === 'na')) finalOutcome = 'inconclusive'
  return {
    outcome: finalOutcome,
    steps,
    ...(abortReason ? { abortReason } : {}),
    // Console and the page's own network tail only when it failed, as before; response bodies always,
    // because a passing run with a wrong number on screen is as worth reading back as a failed one.
    evidence: await withResponses(finalOutcome === 'passed' || finalOutcome === 'inconclusive' ? {} : await collectEvidence(page))
  }
}

module.exports = {
  locatorFor, resolve, resolveOnce, evaluateAssert, clickAim, runAction, runStep, runProgram, collectEvidence,
  runCapture, runRuleCheckpoint, describeCheck, countEverywhere, ABSENCE_SETTLE_MS, DEFAULT_IDLE_WAIT_MS, showValue,
  sameRoute, waitForRoute, diffImages, runImageDiff, createNetworkTracker, waitForNetworkIdle,
  ACTION_TIMEOUT_MS, RESOLVE_TIMEOUT_MS, RESOLVE_POLL_MS, RESUMED_LOAD_GRACE_MS, MAX_RUN_MS, CLICK_INSET_PX,
  IMAGE_DIFF_CHANNEL_THRESHOLD, NETWORK_IDLE_QUIET_MS, NETWORK_RESOURCE_TYPES
}
