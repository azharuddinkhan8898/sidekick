// plugins/sidekick/bridge/act.test.js
// act.js against fakes: target parsing, the origin pin, the error classifier over real Playwright messages
// (captured from the pinned version by verify/capture-act-errors.js), and the timeouts each verb is given.
// The real-engine half is act.engine.test.js.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const act = require('./act')
// These tests predate session origins; they describe the app session they were written against.
require('./session-origins').configure({ origins: ['http://local.todoapp.test:3000'], assetOrigins: ['http://localhost:3001'] })

// A pin bump without a fresh capture fails here: run `node verify/capture-act-errors.js`.
const PIN = require('../package.json').sidekick.playwrightCoreVersion
const CAPTURED = require(`./fixtures/act-errors-${PIN}.json`)
const {
  intercept: INTERCEPT, panel: PANEL, hidden: HIDDEN, disabled: DISABLED, strict: STRICT, detached: DETACHED,
  bareTimeout: BARE_TIMEOUT, notEditable: NOT_EDITABLE, unstable: UNSTABLE, missingOption: MISSING_OPTION
} = CAPTURED.messages

// Since 1.4x a retry log ends in "retrying … action" / "waiting 500ms"; the cause is the last line above that noise.
test('an unclassified retry failure keeps its cause, not the retry noise', () => {
  assert.equal(act.classifyError(new Error(NOT_EDITABLE)).reason, 'locator.fill: Timeout 1500ms exceeded. — element is not editable')
  assert.equal(act.classifyError(new Error(UNSTABLE)).reason, 'locator.click: Timeout 1500ms exceeded. — element is not stable')
  assert.equal(act.classifyError(new Error(MISSING_OPTION)).reason, 'locator.selectOption: Timeout 1500ms exceeded. — did not find some options')
})

test('the captured messages are from the pinned Playwright', () => {
  assert.equal(CAPTURED.playwrightCore, PIN)
})

// Both log formats Playwright has used: `=== logs ===` blocks (≤ 1.3x) and `Call log:` with `- ` prefixes.
test('the classifier reads the newer "Call log:" format the same way', () => {
  const out = act.classifyError(new Error('locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator(\'#cov\')\n    - <div class="veil"></div> intercepts pointer events\n'))
  assert.equal(out.blockedBy, '<div class="veil">')
  const bare = act.classifyError(new Error('locator.fill: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator(\'#a\')\n'))
  assert.equal(bare.reason, "locator.fill: Timeout 1500ms exceeded. — waiting for locator('#a')")
})

describe('classifyError', () => {
  test('names the element in the way', () => {
    const out = act.classifyError(new Error(INTERCEPT))
    assert.equal(out.blockedBy, '<div class="veil">')
    assert.match(out.reason, /blocked: <div class="veil"> is covering it/)
    assert.equal(out.hint, undefined)
  })

  test('the panel in the way comes with the way out', () => {
    const out = act.classifyError(new Error(PANEL))
    assert.equal(out.blockedBy, '<div id="dev-chat-host">')
    assert.equal(out.hint, act.PANEL_HINT)
  })

  test('hidden, disabled, ambiguous and detached each get plain words', () => {
    assert.equal(act.classifyError(new Error(HIDDEN)).reason, 'hidden (display, visibility or zero size)')
    assert.equal(act.classifyError(new Error(DISABLED)).reason, 'disabled')
    assert.equal(act.classifyError(new Error(STRICT)).reason, 'ambiguous: 2 matches')
    assert.equal(act.classifyError(new Error(DETACHED)).reason, 're-rendered during the action — snapshot again')
  })

  test('anything else keeps its first and last meaningful line, bounded', () => {
    const out = act.classifyError(new Error(BARE_TIMEOUT))
    assert.equal(out.reason, "locator.fill: Timeout 1500ms exceeded. — waiting for locator('#a')")
    assert.ok(act.classifyError(new Error('x'.repeat(1000))).reason.length <= 301)
  })
})

describe('parseTarget', () => {
  test('ref, text= and CSS', () => {
    assert.deepEqual(act.parseTarget('e12'), { kind: 'ref', ref: 'e12', label: 'e12' })
    assert.deepEqual(act.parseTarget('text=Pay now'), { kind: 'text', text: 'Pay now', label: 'text=Pay now' })
    assert.deepEqual(act.parseTarget('[data-testid="pay"]'), { kind: 'css', css: '[data-testid="pay"]', label: '[data-testid="pay"]' })
    assert.deepEqual(act.parseTarget('css=e12'), { kind: 'css', css: 'e12', label: 'css=e12' })
    assert.equal(act.parseTarget('  '), null)
  })
})

describe('toAppUrl', () => {
  test('a path is joined onto the app origin', () => {
    assert.equal(act.toAppUrl('/en/app'), 'http://local.todoapp.test:3000/en/app')
    assert.equal(act.toAppUrl('en/app'), 'http://local.todoapp.test:3000/en/app')
  })

  // Review Focus 5: the old check was startsWith(APP_ORIGIN), which this passes.
  test('a look-alike host is refused', () => {
    assert.equal(act.toAppUrl('http://local.todoapp.test:3000.evil.com/x'), null)
    assert.equal(act.toAppUrl('https://example.com/'), null)
    assert.equal(act.toAppUrl('http://local.todoapp.test:3000'), 'http://local.todoapp.test:3000')
  })
})

// A fake page whose css locators all match `count` nodes and record their calls.
function fakePage({ count = 1, box = { x: 0, y: 0, width: 200, height: 40 }, fail } = {}) {
  const calls = []
  const locator = (css) => ({
    count: async () => count,
    boundingBox: async () => box,
    evaluateAll: async () => ['e7', 'e8', 'e9'].slice(0, count),
    click: async (opts) => { calls.push(['click', css, opts]); if (fail) throw new Error(fail) },
    fill: async (text, opts) => calls.push(['fill', css, text, opts]),
    selectOption: async (value, opts) => calls.push(['select', css, value, opts]),
    check: async (opts) => calls.push(['check', css, opts]),
    uncheck: async (opts) => calls.push(['uncheck', css, opts]),
    press: async (key, opts) => calls.push(['press', css, key, opts]),
    first: () => locator(css)
  })
  return {
    calls,
    locator,
    getByText: (text) => locator(`text:${text}`),
    keyboard: { press: async (key) => calls.push(['keyboard', key]) },
    goto: async (url, opts) => calls.push(['goto', url, opts]),
    url: () => 'http://local.todoapp.test:3000/x',
    evaluate: async () => undefined
  }
}
const ctxFor = (page, opts = {}) => act.createActContext(page, { resolveBudgetMs: 30, refBudgetMs: 30, ...opts })

describe('perform', () => {
  // Spec §7.1: an SSO redirect is not a plain success. Only the origin is reported — the redirect's
  // query carries state/code values.
  test('a navigate that lands outside the session origins says where, and is not a success', async () => {
    const page = fakePage()
    let at = 'http://local.todoapp.test:3000/x'
    page.url = () => at
    page.goto = async (url) => { page.calls.push(['goto', url]); at = 'https://idp.example/authorize?client_id=app&state=secret' }
    const ctx = ctxFor(page)
    ctx.refs.remember([{ ref: 'e1', candidates: [] }])
    const out = await act.perform(ctx, { verb: 'navigate', url: '/en/app' })
    assert.equal(out.ok, false)
    assert.match(out.reason, /^left session origins: https:\/\/idp\.example — /)
    assert.doesNotMatch(out.reason, /state=secret/)
    assert.equal(ctx.refs.size(), 0, 'the document still changed, so the refs are still gone')
  })

  test('click is given the act budget and the left-edge aim', async () => {
    const page = fakePage({ box: { x: 900, y: 0, width: 500, height: 56 } })
    const out = await act.perform(ctxFor(page), { verb: 'click', target: '#wide' })
    assert.equal(out.ok, true)
    assert.deepEqual(page.calls[0], ['click', '#wide', { timeout: act.ACT_BUDGET_MS, position: { x: 12, y: 28 } }])
    assert.equal(act.ACT_BUDGET_MS, 1500)
  })

  test('type fills, select selects, check and uncheck, press on a target or the focused element', async () => {
    const page = fakePage()
    const ctx = ctxFor(page)
    await act.perform(ctx, { verb: 'type', target: '#pc', text: '2026-12-01' })
    await act.perform(ctx, { verb: 'select', target: '#priority', value: 'high' })
    await act.perform(ctx, { verb: 'check', target: '#tos', checked: true })
    await act.perform(ctx, { verb: 'check', target: '#tos', checked: false })
    await act.perform(ctx, { verb: 'press', target: '#pc', key: 'Enter' })
    await act.perform(ctx, { verb: 'press', key: 'Escape' })
    assert.deepEqual(page.calls.map((c) => c[0]), ['fill', 'select', 'check', 'uncheck', 'press', 'keyboard'])
    assert.equal(page.calls[0][2], '2026-12-01')
    assert.equal(page.calls[0][3].timeout, 1500)
  })

  test('an ambiguous selector fails at once and offers refs for the first three', async () => {
    const out = await act.perform(ctxFor(fakePage({ count: 6 })), { verb: 'click', target: '.board-tile' })
    assert.equal(out.ok, false)
    assert.equal(out.reason, 'ambiguous: 6 matches')
    assert.deepEqual(out.refs, ['e7', 'e8', 'e9'])
  })

  // `waitFor text=All Todos` used to fail "ambiguous: 2 matches" on a page that
  // plainly had it. Waiting needs the thing to exist; only acting needs exactly one.
  test('waitFor succeeds on several matches, where a click on the same target is refused', async () => {
    const page = fakePage({ count: 2 })
    const waited = await act.runBatch(ctxFor(page), [{ verb: 'waitFor', target: 'text=All Todos' }], { state: false })
    assert.equal(waited.steps[0].status, 'ok')
    const clicked = await act.runBatch(ctxFor(page), [{ verb: 'click', target: 'text=All Todos' }], { state: false })
    assert.equal(clicked.steps[0].status, 'failed')
    assert.equal(clicked.steps[0].reason, 'ambiguous: 2 matches')
  })

  test('nothing matching within the budget says so with the target', async () => {
    const out = await act.perform(ctxFor(fakePage({ count: 0 })), { verb: 'click', target: 'text=Pay now' })
    assert.equal(out.ok, false)
    assert.match(out.reason, /^not found within 0\.03s: text=Pay now$/)
  })

  test('a Playwright failure comes back classified', async () => {
    const out = await act.perform(ctxFor(fakePage({ fail: PANEL })), { verb: 'click', target: '#cov2' })
    assert.equal(out.ok, false)
    assert.equal(out.hint, act.PANEL_HINT)
  })

  test('a selector the page cannot parse fails with the reason, not a throw', async () => {
    const page = fakePage()
    page.locator = () => { throw new Error('Unexpected token "]"') }
    const out = await act.perform(ctxFor(page), { verb: 'click', target: 'div]]' })
    assert.equal(out.ok, false)
    assert.match(out.reason, /^bad selector: /)
  })

  test('navigate goes through the pin and waits for domcontentloaded', async () => {
    const page = fakePage()
    const ctx = ctxFor(page)
    assert.equal((await act.perform(ctx, { verb: 'navigate', url: '/en/app' })).ok, true)
    assert.deepEqual(page.calls[0], ['goto', 'http://local.todoapp.test:3000/en/app', { waitUntil: 'domcontentloaded' }])
    const refused = await act.perform(ctx, { verb: 'navigate', url: 'https://example.com' })
    assert.equal(refused.ok, false)
    assert.match(refused.reason, /^refused: only local\.todoapp\.test:3000 may be navigated to/)
  })

  test('navigate forgets every ref, because a new document has none of them', async () => {
    const ctx = ctxFor(fakePage())
    ctx.refs.remember([{ ref: 'e1', candidates: [] }])
    ctx.last = { entries: [] }
    await act.perform(ctx, { verb: 'navigate', url: '/x' })
    assert.equal(ctx.refs.size(), 0)
    assert.equal(ctx.last, null)
  })
})

describe('createActContext', () => {
  test('buffers console errors and page errors, bounded', () => {
    const handlers = {}
    const page = { ...fakePage(), on: (event, fn) => { handlers[event] = fn } }
    const ctx = act.createActContext(page)
    handlers.console({ type: () => 'error', text: () => 'boom' })
    handlers.console({ type: () => 'log', text: () => 'quiet' })
    handlers.pageerror(new Error('TypeError: x is undefined'))
    assert.deepEqual(ctx.errors.map((e) => e.text), ['boom', 'TypeError: x is undefined'])
    for (let i = 0; i < 80; i += 1) handlers.console({ type: () => 'error', text: () => `e${i}` })
    assert.equal(ctx.errors.length, 50)
  })

  test('a fake page with no event API still yields a usable context', () => {
    const ctx = act.createActContext({})
    assert.equal(ctx.refs.size(), 0)
  })
})

describe('post-action state', () => {
  // A page whose walk returns whatever `entries` currently holds.
  function statePage(entries, url = 'http://local.todoapp.test:3000/a') {
    const page = fakePage()
    page.current = { entries, url }
    page.url = () => page.current.url
    page.title = async () => 'Title'
    page.evaluate = async () => ({ url: page.current.url, title: 'Title', entries: page.current.entries, total: page.current.entries.length })
    return page
  }
  const fastCtx = (page) => act.createActContext(page, { resolveBudgetMs: 30, refBudgetMs: 30, sleep: async () => {} })
  const btn = (ref, name) => ({ ref, role: 'button', name, flags: [], candidates: [] })

  test('without a previous snapshot the state carries a full one', async () => {
    const ctx = fastCtx(statePage([btn('e1', 'Pay')]))
    const out = await act.actWithState(ctx, { verb: 'click', target: '#x' })
    assert.equal(out.ok, true)
    assert.equal(out.state.snapshot.kind, 'full')
    assert.equal(out.state.navigated, false)
    assert.equal(out.state.settled, true)
  })

  test('with a previous snapshot on the same page the state carries only the change', async () => {
    const page = statePage([btn('e1', 'Pay')])
    const ctx = fastCtx(page)
    await act.takeSnapshot(ctx)
    page.current.entries = [btn('e1', 'Pay'), btn('e2', 'Confirm payment')]
    const out = await act.actWithState(ctx, { verb: 'click', target: '#x' })
    assert.equal(out.state.snapshot.kind, 'diff')
    assert.deepEqual(out.state.snapshot.changes.map((c) => `${c.op}${c.entry.ref}`), ['+e2'])
  })

  test('a URL change is a navigation and gets a full snapshot', async () => {
    const page = statePage([btn('e1', 'Pay')])
    const ctx = fastCtx(page)
    await act.takeSnapshot(ctx)
    page.locator = () => ({ count: async () => 1, boundingBox: async () => null, click: async () => { page.current.url = 'http://local.todoapp.test:3000/b' } })
    const out = await act.actWithState(ctx, { verb: 'click', target: '#go' })
    assert.equal(out.state.navigated, true)
    assert.equal(out.state.snapshot.kind, 'full')
  })

  test('only errors raised after the action began are reported, at most five', async () => {
    const handlers = {}
    const page = { ...statePage([]), on: (event, fn) => { handlers[event] = fn } }
    const ctx = fastCtx(page)
    handlers.pageerror(new Error('old'))
    page.locator = () => ({
      count: async () => 1,
      boundingBox: async () => null,
      click: async () => { for (let i = 0; i < 7; i += 1) handlers.pageerror(new Error(`new ${i}`)) }
    })
    const out = await act.actWithState(ctx, { verb: 'click', target: '#x' })
    assert.deepEqual(out.state.errors, ['new 0', 'new 1', 'new 2', 'new 3', 'new 4'])
  })

  test('a failed action carries no state, and state:false skips it', async () => {
    const failed = await act.actWithState(fastCtx(fakePage({ count: 0 })), { verb: 'click', target: '#nope' })
    assert.equal(failed.ok, false)
    assert.equal(failed.state, undefined)
    const skipped = await act.actWithState(fastCtx(statePage([])), { verb: 'click', target: '#x' }, { state: false })
    assert.equal(skipped.ok, true)
    assert.equal(skipped.state, undefined)
  })

  test('a snapshot that throws becomes snapshotError, not a failed action', async () => {
    const page = statePage([])
    page.evaluate = async () => { throw new Error('Execution context was destroyed') }
    const out = await act.actWithState(fastCtx(page), { verb: 'click', target: '#x' })
    assert.equal(out.ok, true)
    assert.match(out.state.snapshotError, /Execution context was destroyed/)
  })

  test('settle gives up at the cap and says so', async () => {
    let t = 0
    const ctx = act.createActContext(fakePage(), { now: () => t, sleep: async (ms) => { t += ms } })
    ctx.tracker = { isIdle: () => false }
    assert.equal(await act.settle(ctx), false)
    assert.ok(t >= act.SETTLE_CAP_MS)
  })
})

describe('runBatch', () => {
  const quick = (page) => act.createActContext(page, { resolveBudgetMs: 30, refBudgetMs: 30, sleep: async () => {} })
  const walking = () => {
    const page = fakePage()
    page.title = async () => 'T'
    page.evaluate = async (fn) => (typeof fn === 'function'
      ? { url: page.url(), title: 'T', entries: [], total: 0 }
      : 42)
    return page
  }

  test('eval is refused while the page is outside the session origins, and runs on them', async () => {
    const page = walking()
    const ctx = quick(page)
    const on = await act.runBatch(ctx, [{ verb: 'eval', expression: '6*7' }], { state: false })
    assert.equal(on.steps[0].status, 'ok')
    page.url = () => 'https://idp.example/login'
    const off = await act.runBatch(ctx, [{ verb: 'eval', expression: 'document.querySelector("input[type=password]").value' }], { state: false })
    assert.equal(off.steps[0].status, 'failed')
    assert.match(off.steps[0].reason, /^refused: eval is off on https:\/\/idp\.example — /)
    assert.equal(act.evalRefusal(page), off.steps[0].reason)
  })

  test('a batch stops at a navigate that left the session origins', async () => {
    const page = walking()
    let at = 'http://local.todoapp.test:3000/x'
    page.url = () => at
    page.goto = async () => { at = 'https://idp.example/login' }
    const out = await act.runBatch(quick(page), [{ verb: 'navigate', url: '/sso' }, { verb: 'click', target: '#a' }], { state: false })
    assert.deepEqual(out.steps.map((s) => s.status), ['failed', 'skipped'])
    assert.match(out.steps[0].reason, /^left session origins: https:\/\/idp\.example/)
  })

  test('runs every step in order and reports each', async () => {
    const page = walking()
    const out = await act.runBatch(quick(page), [
      { verb: 'click', target: '#a' }, { verb: 'type', target: '#b', text: 'x' }, { verb: 'eval', expression: '6*7' }
    ])
    assert.equal(out.ok, true)
    assert.deepEqual(out.steps.map((s) => `${s.n}:${s.verb}:${s.status}`), ['1:click:ok', '2:type:ok', '3:eval:ok'])
    assert.equal(out.steps[2].value, 42)
    assert.ok(out.state, 'one state at the end')
  })

  test('stops at the first failure, marks the rest skipped, and still returns state', async () => {
    const page = walking()
    page.locator = (css) => ({ count: async () => (css === '#missing' ? 0 : 1), boundingBox: async () => null, click: async () => {} })
    const out = await act.runBatch(quick(page), [
      { verb: 'click', target: '#a' }, { verb: 'click', target: '#missing' }, { verb: 'click', target: '#c' }
    ])
    assert.equal(out.ok, false)
    assert.deepEqual(out.steps.map((s) => s.status), ['ok', 'failed', 'skipped'])
    assert.match(out.steps[1].reason, /not found within/)
    assert.ok(out.state, 'the agent sees where it stopped')
  })

  test('a batch past its time cap fails the step it reached', async () => {
    let t = 0
    const page = walking()
    page.locator = () => ({ count: async () => 1, boundingBox: async () => null, click: async () => { t += 40000 } })
    const ctx = act.createActContext(page, { now: () => t, sleep: async () => {} })
    const out = await act.runBatch(ctx, [{ verb: 'click', target: '#a' }, { verb: 'click', target: '#a' }, { verb: 'click', target: '#a' }], { state: false })
    assert.deepEqual(out.steps.map((s) => s.status), ['ok', 'ok', 'failed'])
    assert.equal(out.steps[2].reason, 'batch exceeded 60s')
  })

  test('waitFor idle reports a page that never settles', async () => {
    let t = 0
    const ctx = act.createActContext(walking(), { now: () => t, sleep: async (ms) => { t += ms } })
    ctx.tracker = { isIdle: () => false }
    const out = await act.runBatch(ctx, [{ verb: 'waitFor', idle: true }], { state: false })
    assert.equal(out.steps[0].status, 'failed')
    assert.equal(out.steps[0].reason, 'app requests still running after 3s')
  })
})

test('a batch snapshot step carries the snapshot itself, not pre-rendered text', async () => {
  const page = fakePage()
  page.title = async () => 'T'
  page.evaluate = async () => ({ url: 'http://local.todoapp.test:3000/x', title: 'T', total: 1, entries: [{ ref: 'e1', role: 'button', name: 'A', flags: [], candidates: [] }] })
  const ctx = act.createActContext(page, { sleep: async () => {} })
  const out = await act.runBatch(ctx, [{ verb: 'snapshot' }], { state: false })
  assert.equal(out.steps[0].value, undefined)
  assert.equal(out.steps[0].snapshot.entries[0].name, 'A')
  assert.equal(out.steps[0].snapshot.entries[0].candidates, undefined)
})

describe('settle, after the live run', () => {
  const clockCtx = (page, extra = {}) => {
    let t = 0
    const ctx = act.createActContext(page, { now: () => t, sleep: async (ms) => { t += ms }, ...extra })
    return { ctx, elapsed: () => t }
  }

  test('waits for the dev asset server as well as the app', async () => {
    const { ctx, elapsed } = clockCtx(fakePage())
    let assetBusyFor = 4
    ctx.tracker = { isIdle: (origin) => (origin === 'http://localhost:3001' ? assetBusyFor-- <= 0 : true) }
    assert.equal(await act.settle(ctx), true)
    assert.ok(assetBusyFor < 0, 'kept polling until the asset origin went idle')
    assert.ok(elapsed() < act.SETTLE_CAP_MS)
  })

  test('waits until the page has stopped changing', async () => {
    const quietReadings = [0, 40, 120, 250, 320]
    const page = fakePage()
    page.evaluate = async () => quietReadings.shift()
    const { ctx } = clockCtx(page)
    ctx.tracker = { isIdle: () => true }
    assert.equal(await act.settle(ctx), true)
    assert.equal(quietReadings.length, 0, 'polled the DOM until it had been quiet for 300ms')
  })

  // An infinite setState keeps the DOM churning with the network quiet, and the
  // old reason ("app requests still running") sent the agent looking at the network.
  test('a page that keeps changing with nothing open says so, not "requests running"', async () => {
    const page = fakePage()
    page.evaluate = async () => 10
    const { ctx } = clockCtx(page)
    ctx.tracker = { isIdle: () => true, describe: () => ({ open: [], lastUrl: '' }) }
    const report = await act.settleReport(ctx)
    assert.equal(report.ok, false)
    assert.match(report.reason, /^the page kept changing for 3s with no app request open — often a render loop/)
  })

  test('an open request is named, as a path on the app origin', async () => {
    const { ctx } = clockCtx(fakePage())
    ctx.tracker = {
      isIdle: (origin) => origin !== 'http://local.todoapp.test:3000',
      describe: () => ({ open: ['POST http://local.todoapp.test:3000/tax?x=1', 'GET http://local.todoapp.test:3000/proxy'], lastUrl: '' })
    }
    const report = await act.settleReport(ctx)
    assert.equal(report.reason, 'app requests still open after 3s: POST /tax?x=1, GET /proxy')
  })

  test('requests that keep starting, none open at the moment, name the last one', async () => {
    const { ctx } = clockCtx(fakePage())
    ctx.tracker = {
      isIdle: (origin) => origin !== 'http://local.todoapp.test:3000',
      describe: () => ({ open: [], lastUrl: 'http://local.todoapp.test:3000/keepalive' })
    }
    assert.equal((await act.settleReport(ctx)).reason, 'app requests kept starting for 3s (last: /keepalive)')
  })

  test('an action whose page never settles carries the reason in its state', async () => {
    const page = fakePage()
    page.title = async () => 'T'
    page.evaluate = async (fn) => (typeof fn === 'function' && fn.name === 'walk'
      ? { url: page.url(), title: 'T', entries: [], total: 0 }
      : 10)
    const { ctx } = clockCtx(page)
    ctx.tracker = { isIdle: () => true, describe: () => ({ open: [], lastUrl: '' }) }
    const out = await act.actWithState(ctx, { verb: 'click', target: '#a' })
    assert.equal(out.state.settled, false)
    assert.match(out.state.unsettled, /^the page kept changing/)
  })

  test('a page that keeps changing gives up at the cap', async () => {
    const page = fakePage()
    page.evaluate = async () => 10
    const { ctx, elapsed } = clockCtx(page)
    ctx.tracker = { isIdle: () => true }
    assert.equal(await act.settle(ctx), false)
    assert.ok(elapsed() >= act.SETTLE_CAP_MS)
  })
})

describe('react dev warnings', () => {
  test('are counted, not listed among the errors', async () => {
    const handlers = {}
    const page = { ...fakePage(), on: (event, fn) => { handlers[event] = fn } }
    page.title = async () => 'T'
    page.evaluate = async (fn) => (typeof fn === 'function' ? { url: 'http://local.todoapp.test:3000/x', title: 'T', total: 0, entries: [] } : 1000)
    page.locator = () => ({
      count: async () => 1,
      boundingBox: async () => null,
      click: async () => {
        handlers.console({ type: () => 'error', text: () => 'Warning: Failed %s type: %s%s prop Yr' })
        handlers.console({ type: () => 'error', text: () => 'Warning: Received `%s` for a non-boolean attribute `%s`.' })
        handlers.console({ type: () => 'error', text: () => 'TypeError: cannot read properties of undefined' })
      }
    })
    const ctx = act.createActContext(page, { sleep: async () => {} })
    const out = await act.actWithState(ctx, { verb: 'click', target: '#x' })
    assert.deepEqual(out.state.errors, ['TypeError: cannot read properties of undefined'])
    assert.equal(out.state.reactWarnings, 2)
  })
})
