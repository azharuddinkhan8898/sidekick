// plugins/sidekick/bridge/act.js
// The launcher acting on the page for the agent — fast, and saying why when it cannot.
//
// Two budgets, deliberately different. Finding an element waits up to 5s, because right after a
// navigation a typical app is still hydrating and fetching its data. Acting on an element that
// IS there gets 1.5s, because the only thing Playwright is waiting on at that point is actionability —
// and an overlay that covers a button at 0.1s still covers it at 5s. The old single 5s timeout made
// every blocked click cost five seconds and then return Playwright's raw log.
//
// Deliberately separate from replay-exec.js: replay runs unattended against cold page loads, and its
// 10s/20s timeouts are right for that. Changing them here would make replays flaky.
'use strict'
const snapshot = require('./snapshot')
const { createRefTable, resolveRef, routeOf, REF_RE } = require('./refs')
const { clickAim, createNetworkTracker, waitForNetworkIdle } = require('./replay-exec')
const sessionOrigins = require('./session-origins')
const { ACTING_VERBS } = require('./constants')

const RESOLVE_BUDGET_MS = 5000
const REF_BUDGET_MS = 1000 // a stale ref rarely recovers by waiting; give a re-render a moment, no more
const ACT_BUDGET_MS = 1500
const RESOLVE_POLL_MS = 100
const ERRORS_KEPT = 50
const ERROR_TEXT_MAX = 200
const REASON_MAX = 300
const PANEL_HINT = 'the chat panel covers it — open a control session (sidekick control --why "…") so the panel collapses'

// After an action: wait for the app's own requests to go quiet, then look. 300ms of silence matches
// replay's networkIdle; the 3s cap means a page that polls forever costs 3s and says so, not a hang.
const SETTLE_QUIET_MS = 300
const SETTLE_CAP_MS = 3000
// A click's request starts a tick after the click resolves. Checking "idle" at once would see the
// silence before it.
const SETTLE_LEAD_MS = 50
const STATE_ERRORS_MAX = 5
const SETTLE_RESOURCE_TYPES = ['fetch', 'xhr', 'script']
const SETTLE_POLL_MS = 100
// React's development build reports prop-type and attribute warnings through console.error, prefixed
// "Warning:". On a large app every route change can log several, so as "errors" they bury the real ones
// and cost ~400 tokens per action. They are counted instead.
const REACT_WARNING_RE = /^Warning: /
const BATCH_MAX_MS = 60000

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clip = (s, n) => {
  const t = String(s == null ? '' : s)
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function pushError(ctx, text) {
  ctx.errorSeq += 1
  ctx.errors.push({ seq: ctx.errorSeq, text: clip(text, ERROR_TEXT_MAX) })
  if (ctx.errors.length > ERRORS_KEPT) ctx.errors.shift()
}

// One per page, for the page's life. Everything an action needs to report what it did — which requests
// it set off, which errors it caused, what the page looked like before — has to be listening before the
// action starts, so it lives here rather than being set up per call.
function createActContext(page, {
  now = Date.now, sleep = defaultSleep, resolveBudgetMs = RESOLVE_BUDGET_MS, refBudgetMs = REF_BUDGET_MS
} = {}) {
  const ctx = {
    page, now, sleep, resolveBudgetMs, refBudgetMs,
    refs: createRefTable(),
    tracker: createNetworkTracker({ types: SETTLE_RESOURCE_TYPES }),
    last: null, // the last whole-page snapshot, which the next action's diff is taken against
    refSeq: 0, // the highest ref number ever handed out on this page — survives document loads on purpose
    loads: 0,
    errors: [],
    errorSeq: 0,
    warningCount: 0
  }
  if (page && typeof page.on === 'function') {
    ctx.tracker.attach(page)
    page.on('console', (msg) => {
      try {
        if (msg.type() !== 'error') return
        const text = msg.text()
        if (REACT_WARNING_RE.test(text)) ctx.warningCount += 1
        else pushError(ctx, text)
      } catch {
        // a console message can throw mid-navigation; one lost line is not worth a crashed launcher
      }
    })
    page.on('pageerror', (err) => pushError(ctx, (err && err.message) || String(err)))
    // A new document has none of the old refs. Keeping them would let a fallback candidate land on a
    // same-named element of a different page — confidently the wrong thing.
    page.on('domcontentloaded', () => {
      ctx.loads += 1
      ctx.refs.clear()
      ctx.last = null
    })
  }
  return ctx
}

async function takeSnapshot(ctx, { within = null } = {}) {
  const raw = await ctx.page.evaluate(snapshot.walk, {
    within, max: snapshot.MAX_ENTRIES, nameMax: snapshot.NAME_MAX, valueMax: snapshot.VALUE_MAX, seqFloor: ctx.refSeq
  })
  if (raw && Number(raw.seq) > ctx.refSeq) ctx.refSeq = Number(raw.seq)
  const clean = snapshot.sanitize(raw)
  ctx.refs.remember(clean.entries, { path: routeOf(clean.url) })
  const out = snapshot.strip(clean)
  if (!within) ctx.last = out // a partial walk is not a picture of the page to diff against
  return out
}

function parseTarget(target) {
  const t = String(target == null ? '' : target).trim()
  if (!t) return null
  if (REF_RE.test(t)) return { kind: 'ref', ref: t, label: t }
  if (t.startsWith('text=')) return { kind: 'text', text: t.slice(5), label: t }
  return { kind: 'css', css: t.startsWith('css=') ? t.slice(4) : t, label: t }
}

// Stamps refs on the first few matches of an ambiguous selector, so the agent can pick one by ref
// instead of writing a more specific selector.
async function stampFirst(ctx, locator, n) {
  try {
    const refs = await locator.evaluateAll((els, { limit, floor }) => {
      window.__dcRefSeq = Math.max(window.__dcRefSeq || 0, floor)
      return els.slice(0, limit).map((el) => {
        let ref = el.getAttribute('data-dc-ref')
        if (!ref) {
          window.__dcRefSeq += 1
          ref = `e${window.__dcRefSeq}`
          el.setAttribute('data-dc-ref', ref)
        }
        return ref
      })
    }, { limit: n, floor: ctx.refSeq })
    for (const ref of refs) ctx.refSeq = Math.max(ctx.refSeq, Number(String(ref).slice(1)) || 0)
    return refs
  } catch {
    return []
  }
}

// One attempt. `final` means waiting cannot help: the selector is malformed, or already ambiguous.
// `any`: a waitFor only needs the thing to exist, so several matches is a success there. Acting on one
// still needs exactly one — that is the click that would otherwise land on the wrong element.
async function resolveAttempt(ctx, parsed, { any = false } = {}) {
  if (parsed.kind === 'ref') return resolveRef(ctx.page, ctx.refs, parsed.ref)
  let locator
  let count
  try {
    locator = parsed.kind === 'text' ? ctx.page.getByText(parsed.text, { exact: true }) : ctx.page.locator(parsed.css)
    count = await locator.count()
  } catch (err) {
    return { ok: false, final: true, reason: `bad selector: ${clip(err && err.message, 160)}` }
  }
  if (count === 1) return { ok: true, locator, resolvedBy: parsed.kind }
  if (count > 1 && any) return { ok: true, locator: locator.first(), resolvedBy: parsed.kind, matches: count }
  if (count > 1) return { ok: false, final: true, reason: `ambiguous: ${count} matches`, refs: await stampFirst(ctx, locator, 3) }
  return { ok: false, reason: `not found: ${parsed.label}` }
}

async function resolveTarget(ctx, target, { any = false } = {}) {
  const parsed = parseTarget(target)
  if (!parsed) return { ok: false, reason: 'no target given' }
  const budget = parsed.kind === 'ref' ? ctx.refBudgetMs : ctx.resolveBudgetMs
  const deadline = ctx.now() + budget
  let attempt
  for (;;) {
    attempt = await resolveAttempt(ctx, parsed, { any })
    if (attempt.ok || attempt.final) break
    if (ctx.now() >= deadline) {
      if (parsed.kind !== 'ref') attempt = { ok: false, reason: `not found within ${budget / 1000}s: ${parsed.label}` }
      break
    }
    await ctx.sleep(RESOLVE_POLL_MS)
  }
  const { final, ...rest } = attempt
  return rest
}

// Playwright's messages are a full retry log. The agent needs one line: what is wrong, and what is in
// the way. The intercepting element's opening tag is exactly the right amount of "what is in the way".
// Before 1.4x the retry log was a `=== logs ===` block; since then it is `Call log:` with `- ` line prefixes.
const INTERCEPT_RE = /^\s*(?:-\s*)?(<[^>\n]+>)[^\n]*intercepts pointer events/m

const RETRY_NOISE_RE = /^(retrying [\w ]+ action(, attempt #\d+)?|waiting \d+ms)$/

function classifyError(err) {
  const message = String((err && err.message) || err || '')
  const intercept = message.match(INTERCEPT_RE)
  if (intercept) {
    const blockedBy = intercept[1]
    return {
      reason: `blocked: ${blockedBy} is covering it`,
      blockedBy,
      ...(/id="dev-chat-host"/.test(blockedBy) ? { hint: PANEL_HINT } : {})
    }
  }
  const strict = message.match(/strict mode violation[^\n]*resolved to (\d+) elements/)
  if (strict) return { reason: `ambiguous: ${strict[1]} matches` }
  if (/element is not visible/.test(message)) return { reason: 'hidden (display, visibility or zero size)' }
  if (/element is not enabled|element is disabled/.test(message)) return { reason: 'disabled' }
  if (/not attached to the DOM|element was detached/i.test(message)) {
    return { reason: 're-rendered during the action — snapshot again' }
  }
  // Retry noise (`retrying click action`, `waiting 500ms`, `2 × ` groups) ends a 1.4x+ log; the cause is above it.
  const lines = message.split('\n').map((l) => l.trim().replace(/^-\s+/, '').replace(/^\d+ × /, ''))
    .filter((l) => l && !/^=+/.test(l) && l !== 'Call log:' && !RETRY_NOISE_RE.test(l))
  const summary = lines.length > 1 ? `${lines[0]} — ${lines[lines.length - 1]}` : (lines[0] || 'unknown failure')
  return { reason: clip(summary, REASON_MAX) }
}

// Exact origin, not a prefix — see session-origins.js. A path joins the page the agent is on.
function toAppUrl(url, currentUrl) {
  return sessionOrigins.toSessionUrl(url, { currentUrl })
}

// Spec §7.1: on a page outside the session origins — a deployed env's login page, mid manual login —
// eval could read a password as it is typed. Snapshot hides password values and a screenshot shows
// dots, so eval is the one read refused there. Adding the login origin to extraOrigins lifts it.
function evalRefusal(page) {
  const url = safeUrl(page)
  if (sessionOrigins.isSessionOrigin(url)) return null
  const { offOrigin } = sessionOrigins.where(url)
  return `refused: eval is off on ${offOrigin || 'this page'} — it is outside the session origins ` +
    `(${sessionOrigins.describeOrigins()}). Add it to extraOrigins in .sidekick/config.js to allow it.`
}

// What eval actually runs. `$ref('e88')` is the element a snapshot ref names, so a read can start from
// what the snapshot showed — otherwise an agent guesses e.g. `[aria-label^="Add todo"]` for a ref whose
// name came from its text, gets nothing, and falls back to a screenshot. The newline lets an
// expression end in a // comment without commenting out the wrapper's close.
function evalSource(expression) {
  return `(() => { const $ref = (r) => document.querySelector('[data-dc-ref="' + String(r) + '"]'); return (${expression}\n) })()`
}

async function perform(ctx, step) {
  const { page } = ctx
  if (step.verb === 'navigate') {
    const target = toAppUrl(step.url, page.url())
    if (!target) return { ok: false, reason: `refused: only ${sessionOrigins.describeOrigins()} may be navigated to` }
    try {
      // 'domcontentloaded', not 'load': third-party pixels on a dev network can stall 'load' for 30s.
      await page.goto(target, { waitUntil: 'domcontentloaded' })
    } catch (err) {
      return { ok: false, ...classifyError(err) }
    }
    // The domcontentloaded listener does this too; doing it here as well means it cannot depend on
    // which of the two Playwright resolves first.
    ctx.loads += 1
    ctx.refs.clear()
    ctx.last = null
    // The final origin, not the requested one (spec §7.1): an SSO redirect is not a plain success.
    const landed = safeUrl(page)
    if (landed && !sessionOrigins.isSessionOrigin(landed)) {
      return {
        ok: false,
        reason: `left session origins: ${sessionOrigins.where(landed).offOrigin} — the page redirected off the app ` +
          '(a login page?). Snapshot and screenshots still work there; eval is refused. Add the origin to extraOrigins to work on it.'
      }
    }
    return { ok: true }
  }
  if (step.verb === 'press' && !step.target) {
    try {
      await page.keyboard.press(String(step.key))
      return { ok: true }
    } catch (err) {
      return { ok: false, ...classifyError(err) }
    }
  }

  const hit = await resolveTarget(ctx, step.target)
  if (!hit.ok) return hit
  const timeout = ACT_BUDGET_MS
  try {
    if (step.verb === 'click') await hit.locator.click({ timeout, ...(await clickAim(hit.locator)) })
    else if (step.verb === 'type') await hit.locator.fill(String(step.text == null ? '' : step.text), { timeout })
    else if (step.verb === 'select') await hit.locator.selectOption(String(step.value == null ? '' : step.value), { timeout })
    else if (step.verb === 'check') await (step.checked === false ? hit.locator.uncheck({ timeout }) : hit.locator.check({ timeout }))
    else if (step.verb === 'press') await hit.locator.press(String(step.key), { timeout })
    else return { ok: false, reason: `unknown verb "${step.verb}"` }
    return { ok: true, resolvedBy: hit.resolvedBy }
  } catch (err) {
    return { ok: false, resolvedBy: hit.resolvedBy, ...classifyError(err) }
  }
}

const safeUrl = (page) => {
  try {
    return page.url()
  } catch {
    return ''
  }
}

// Runs in the page. Installs one MutationObserver per document and answers "how long since the page
// last changed". The panel's own updates and our ref stamps are not the page changing.
function domQuietProbe() {
  if (!window.__dcMutationWatch) {
    window.__dcMutationWatch = true
    window.__dcLastMutation = performance.now()
    new MutationObserver((records) => {
      const host = document.getElementById('dev-chat-host')
      for (const r of records) {
        if (host && (r.target === host || host.contains(r.target))) continue
        if (r.type === 'attributes' && r.attributeName === 'data-dc-ref') continue
        window.__dcLastMutation = performance.now()
        return
      }
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
  }
  return performance.now() - window.__dcLastMutation
}

// Unknown is quiet: a fake page, or a context torn down mid-navigation, must not hold settle to its cap —
// the network half still has to agree, and a snapshot that then fails says so on its own.
async function domQuietFor(ctx) {
  try {
    const ms = await ctx.page.evaluate(domQuietProbe)
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : Infinity
  } catch {
    return Infinity
  }
}

// Installed before the action, so changes the action itself causes count as "the page changing".
async function watchDom(ctx) {
  await domQuietFor(ctx)
}

// A request as the agent would name it: the path on the app's own origins, the origin too elsewhere.
function shortUrl(url) {
  try {
    const u = new URL(url)
    return clip(sessionOrigins.isSessionOrigin(u.href) ? `${u.pathname}${u.search}` : `${u.origin}${u.pathname}`, 80)
  } catch {
    return clip(url, 80)
  }
}

// Why a settle gave up, in the terms the agent can act on. The two halves fail for different reasons and
// need different next moves: an open request is named so it can be looked up; a page that keeps changing
// with nothing open is usually a render loop, which the network log will never show. Both used to read
// "app requests still running", which sent the agent looking at the network for an infinite setState.
function unsettledReason(ctx, busy) {
  const cap = `${SETTLE_CAP_MS / 1000}s`
  if (!busy.length) {
    return `the page kept changing for ${cap} with no app request open — often a render loop; check the console`
  }
  if (typeof ctx.tracker.describe !== 'function') return `app requests still running after ${cap}`
  const open = []
  let lastUrl = ''
  for (const origin of busy) {
    const d = ctx.tracker.describe(origin)
    for (const r of d.open) {
      const [method, ...rest] = r.split(' ')
      open.push(`${method} ${shortUrl(rest.join(' '))}`)
    }
    if (d.lastUrl) lastUrl = d.lastUrl
  }
  if (open.length) {
    const more = open.length > 3 ? ` (+${open.length - 3} more)` : ''
    return `app requests still open after ${cap}: ${open.slice(0, 3).join(', ')}${more}`
  }
  return `app requests kept starting for ${cap}${lastUrl ? ` (last: ${shortUrl(lastUrl)})` : ''}`
}

// Settled = no app or asset-server request in flight for 300ms AND no DOM change for 300ms, capped at
// 3s. Either half alone is wrong on a real app: the network can be quiet while a chunk executes and
// renders, and the DOM can be quiet while the next chunk downloads.
async function settleReport(ctx) {
  await ctx.sleep(SETTLE_LEAD_MS)
  const deadline = ctx.now() + SETTLE_CAP_MS
  for (;;) {
    const busy = sessionOrigins.settleOrigins().filter((origin) => !ctx.tracker.isIdle(origin, SETTLE_QUIET_MS, ctx.now()))
    if (!busy.length && (await domQuietFor(ctx)) >= SETTLE_QUIET_MS) return { ok: true }
    if (ctx.now() >= deadline) return { ok: false, reason: unsettledReason(ctx, busy) }
    await ctx.sleep(SETTLE_POLL_MS)
  }
}

async function settle(ctx) {
  return (await settleReport(ctx)).ok
}

function beginState(ctx) {
  return { url: safeUrl(ctx.page), loads: ctx.loads, errorSeq: ctx.errorSeq, warningCount: ctx.warningCount, last: ctx.last }
}

// What the agent would otherwise spend its next turn asking: where am I, did it break, what changed.
async function captureState(ctx, before) {
  const report = await settleReport(ctx)
  const settled = report.ok
  const url = safeUrl(ctx.page)
  let title = ''
  try {
    title = await ctx.page.title()
  } catch {
    title = ''
  }
  const navigated = url !== before.url || ctx.loads !== before.loads
  const errors = ctx.errors.filter((e) => e.seq > before.errorSeq).slice(0, STATE_ERRORS_MAX).map((e) => e.text)
  const reactWarnings = ctx.warningCount - (before.warningCount || 0)
  const state = {
    url, ...sessionOrigins.where(url), title, navigated, settled, ...(settled ? {} : { unsettled: report.reason }),
    errors, ...(reactWarnings > 0 ? { reactWarnings } : {})
  }
  let snap
  try {
    snap = await takeSnapshot(ctx)
  } catch (err) {
    return { ...state, snapshotError: clip(err && err.message, 200) }
  }
  state.snapshot = navigated || !before.last
    ? { kind: 'full', snap }
    : { kind: 'diff', changes: snapshot.diff(before.last, snap), total: snap.total }
  return state
}

async function actWithState(ctx, step, { state = true } = {}) {
  if (state) await watchDom(ctx)
  const before = beginState(ctx)
  const result = await perform(ctx, step)
  if (!result.ok || !state) return result
  return { ...result, state: await captureState(ctx, before) }
}

async function runBatchStep(ctx, step) {
  if (ACTING_VERBS.includes(step.verb)) return perform(ctx, step)
  if (step.verb === 'waitFor') {
    if (step.idle) {
      const report = await settleReport(ctx)
      return report.ok ? { ok: true } : { ok: false, reason: report.reason }
    }
    const hit = await resolveTarget(ctx, step.target, { any: true })
    return hit.ok ? { ok: true } : hit
  }
  if (step.verb === 'eval') {
    const refused = evalRefusal(ctx.page)
    if (refused) return { ok: false, reason: refused }
    try {
      return { ok: true, value: await ctx.page.evaluate(evalSource(step.expression)) }
    } catch (err) {
      return { ok: false, reason: clip(err && err.message, REASON_MAX) }
    }
  }
  // The snapshot itself, rendered (and fenced) by drive-client — never pre-rendered text, which would
  // make it indistinguishable from an eval that returned a page string.
  if (step.verb === 'snapshot') return { ok: true, snapshot: await takeSnapshot(ctx) }
  return { ok: false, reason: `unknown verb "${step.verb}"` }
}

// Steps arrive already validated by batch.js (the bridge refuses anything else). Sequential and
// stop-at-first-failure: step 3 of "open, fill, pay" makes no sense once step 2 has failed. The state
// comes back even after a failure, because "where did it stop" is the first thing the agent needs.
async function runBatch(ctx, steps, { state = true } = {}) {
  await watchDom(ctx)
  const before = beginState(ctx)
  const started = ctx.now()
  const results = []
  let ok = true
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    const base = { n: i + 1, verb: step.verb, ...(step.target ? { target: step.target } : {}) }
    if (ctx.now() - started > BATCH_MAX_MS) {
      results.push({ ...base, status: 'failed', reason: `batch exceeded ${BATCH_MAX_MS / 1000}s` })
      ok = false
      break
    }
    const r = await runBatchStep(ctx, step)
    const extra = {}
    for (const key of ['reason', 'blockedBy', 'hint', 'refs', 'value', 'snapshot']) if (r[key] !== undefined) extra[key] = r[key]
    results.push({ ...base, status: r.ok ? 'ok' : 'failed', ...extra })
    if (!r.ok) {
      ok = false
      break
    }
  }
  for (let i = results.length; i < steps.length; i += 1) results.push({ n: i + 1, verb: steps[i].verb, status: 'skipped' })
  return { ok, steps: results, ...(state ? { state: await captureState(ctx, before) } : {}) }
}

module.exports = {
  createActContext, takeSnapshot, parseTarget, resolveTarget, classifyError, toAppUrl, perform, evalRefusal, evalSource,
  settle, settleReport, beginState, captureState, actWithState, runBatch, BATCH_MAX_MS,
  RESOLVE_BUDGET_MS, REF_BUDGET_MS, ACT_BUDGET_MS, RESOLVE_POLL_MS, PANEL_HINT,
  SETTLE_QUIET_MS, SETTLE_CAP_MS, SETTLE_LEAD_MS, STATE_ERRORS_MAX
}
