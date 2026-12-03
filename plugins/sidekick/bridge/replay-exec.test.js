// plugins/sidekick/bridge/replay-exec.test.js
// A fake Playwright page, for the same reason control-client.test.js uses one: the branches worth
// testing are about what the executor does with what the page says, and a real browser would make most
// of them untestable (an ambiguous selector, a 10s resolution timeout, a run that exceeds its cap).
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const exec = require('./replay-exec')
// These tests predate session origins; they describe the app session they were written against.
require('./session-origins').configure({ origins: ['http://local.todoapp.test:3000'], assetOrigins: ['http://localhost:3001'] })

const APP = 'http://local.todoapp.test:3000'

// `nodes` is keyed by the locator string the executor will build, so a test declares what the page
// contains in the same vocabulary the executor uses to ask.
function fakePage({
  nodes = {}, url = `${APP}/en/app/todos`,
  // Overridable because diffImages() calls page.evaluate(fn, args) — a different shape than
  // collectEvidence's zero-arg call — and a fake page cannot run the real in-page canvas code, so
  // image-diff tests supply their own stand-in rather than teaching this one to guess by arity.
  evaluateImpl = async () => ({ console: [{ level: 'error', text: 'boom' }], network: [] })
} = {}) {
  const calls = []
  let current = url
  const locatorFor = (key) => {
    const node = nodes[key] || { count: 0 }
    return {
      key,
      count: async () => (node.count === undefined ? 1 : node.count),
      click: async (opts) => {
        calls.push({ op: 'click', key, opts })
        if (node.throws) throw new Error(node.throws)
      },
      fill: async (value) => { calls.push({ op: 'fill', key, value }) },
      selectOption: async (value) => { calls.push({ op: 'selectOption', key, value }) },
      check: async () => { calls.push({ op: 'check', key }) },
      uncheck: async () => { calls.push({ op: 'uncheck', key }) },
      press: async (key_) => { calls.push({ op: 'press', key, value: key_ }) },
      innerText: async () => (node.text === undefined ? '' : node.text),
      isVisible: async () => node.visible !== false,
      isEnabled: async () => node.enabled !== false,
      boundingBox: async () => (node.box === undefined ? { x: 0, y: 0, width: 200, height: 40 } : node.box),
      screenshot: async (opts) => { calls.push({ op: 'screenshot', key, opts }); return Buffer.from('png') },
      waitFor: async () => { if (node.waitThrows) throw new Error(node.waitThrows) },
      // Scoped text lookups (`page.locator('body').getByText(…)`) key as `body >> text:…`.
      getByText: (text) => locatorFor(`${key} >> text:${text}`)
    }
  }
  // Minimal page.on/emit — enough for createNetworkTracker's request/requestfinished/requestfailed
  // listeners, and for tests to drive them without a real Playwright page.
  const listeners = {}
  const on = (event, handler) => {
    (listeners[event] = listeners[event] || []).push(handler)
  }
  const emit = (event, payload) => {
    for (const handler of listeners[event] || []) handler(payload)
  }
  return {
    calls,
    url: () => current,
    locator: (css) => locatorFor(css),
    getByRole: (role, opts) => locatorFor(`role:${role}:${(opts || {}).name}`),
    getByText: (text) => locatorFor(`text:${text}`),
    goto: async (next) => { calls.push({ op: 'goto', value: next }); current = next },
    screenshot: async (opts) => { calls.push({ op: 'page-screenshot', opts }); return Buffer.from('png') },
    evaluate: evaluateImpl,
    on,
    emit
  }
}

// A fake Playwright Request — just enough of the shape createNetworkTracker reads.
const fakeRequest = (url, resourceType = 'fetch') => ({ url: () => url, resourceType: () => resourceType })

const noSleep = async () => {}
const shots = () => {
  const written = []
  return {
    written,
    shotPath: (n) => `/runs/run_1/${String(n).padStart(2, '0')}.png`,
    writeFile: (file, buffer) => written.push({ file, bytes: buffer.length })
  }
}

const testid = { kind: 'testid', css: '[data-testid="a"]', unique: true }
const dompath = { kind: 'path', css: 'div > button', unique: true }

describe('locatorFor', () => {
  test('each candidate kind maps to the right Playwright call', () => {
    const page = fakePage()
    assert.equal(exec.locatorFor(page, testid).key, '[data-testid="a"]')
    assert.equal(exec.locatorFor(page, { kind: 'id', css: '#x' }).key, '#x')
    assert.equal(exec.locatorFor(page, dompath).key, 'div > button')
    assert.equal(exec.locatorFor(page, { kind: 'role', role: 'button', name: 'Add' }).key, 'role:button:Add')
    assert.equal(exec.locatorFor(page, { kind: 'text', text: 'Add' }).key, 'body >> text:Add')
  })

  test('within a card (Plan 11), text is looked up in the card itself, not in a <body> under it', () => {
    const calls = []
    const card = {
      getByText: (text, opts) => { calls.push(['getByText', text instanceof RegExp ? String(text) : text, opts]); return { key: 'card-text' } },
      getByRole: (role, opts) => { calls.push(['getByRole', role, opts]); return { key: 'card-role' } },
      locator: (css) => { calls.push(['locator', css]); return { key: `card ${css}` } }
    }
    assert.equal(exec.locatorFor(card, { kind: 'text', text: 'Starred' }, { within: true }).key, 'card-text')
    assert.deepEqual(calls[0], ['getByText', 'Starred', { exact: true }])
    exec.locatorFor(card, { kind: 'text', text: 'Weekly shop', prefix: true }, { within: true })
    assert.deepEqual(calls[1], ['getByText', '/^Weekly\\s*shop/', undefined])
    assert.equal(exec.locatorFor(card, { kind: 'path', css: ':scope > span' }, { within: true }).key, 'card :scope > span')
    assert.equal(exec.locatorFor(card, { kind: 'role', role: 'img', name: 'badge' }, { within: true }).key, 'card-role')
    assert.ok(!calls.some((c) => c[0] === 'locator' && c[1] === 'body'))
  })

  test('countEverywhere and resolve pass within through to the card', async () => {
    const card = {
      getByText: () => ({ count: async () => 2 }),
      locator: () => ({ count: async () => 1 })
    }
    assert.equal(await exec.countEverywhere(card, [{ kind: 'text', text: 'Starred' }], { within: true }), 2)
    const hit = await exec.resolve({ page: card, within: true, candidates: [{ kind: 'path', css: ':scope > b' }], timeoutMs: 0, sleep: async () => {} })
    assert.equal(hit.candidate.css, ':scope > b')
  })

  test('text is looked up inside <body>, which is where the Dev Chat panel is not', () => {
    // The panel's host hangs off <html>, beside <body>, in an open shadow root that page-wide getByText
    // pierces. Its transcript quotes page text back — "**Manage Boards**" in a reply made the
    // live run's text candidate match the panel and then, once the app rendered, three nodes.
    const key = exec.locatorFor(fakePage(), { kind: 'text', text: 'Manage Boards' }).key
    assert.ok(key.startsWith('body >> '), key)
  })

  test('a clipped (prefix) text candidate matches as an anchored, whitespace-tolerant prefix', () => {
    const key = exec.locatorFor(fakePage(), { kind: 'text', text: 'BEFORE YOU DELETE If', prefix: true }).key
    assert.equal(key, 'body >> text:/^BEFORE\\s*YOU\\s*DELETE\\s*If/')
  })

  test('a candidate with nothing to build from yields null rather than a broken locator', () => {
    assert.equal(exec.locatorFor(fakePage(), { kind: 'testid' }), null)
    assert.equal(exec.locatorFor(fakePage(), null), null)
  })
})

describe('resolve', () => {
  test('takes the first candidate that matches exactly one node', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const hit = await exec.resolve({ page, candidates: [testid, dompath], sleep: noSleep })
    assert.deepEqual(hit.candidate, testid)
  })

  test('skips an ambiguous candidate rather than taking the first match', async () => {
    // The failure this exists to prevent: six identical board tiles, and a confident click on the wrong
    // one. Playwright's own strict mode would throw here; skipping and trying the next is better.
    const page = fakePage({
      nodes: { '[data-testid="a"]': { count: 6 }, 'div > button': { count: 1 } }
    })
    const hit = await exec.resolve({ page, candidates: [testid, dompath], sleep: noSleep })
    assert.deepEqual(hit.candidate, dompath)
  })

  test('honours a preferred candidate ahead of precedence', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 }, 'div > button': { count: 1 } } })
    const hit = await exec.resolve({ page, candidates: [testid, dompath], preferred: dompath, sleep: noSleep })
    assert.deepEqual(hit.candidate, dompath)
  })

  test('retries while the page is still rendering, then succeeds', async () => {
    // React fetches after mount constantly; a single count() the instant the previous step finished is
    // the difference between this being usable and being flaky.
    let ticks = 0
    const page = fakePage()
    page.locator = (css) => ({
      key: css,
      count: async () => { ticks += 1; return ticks < 3 ? 0 : 1 }
    })
    let slept = 0
    const hit = await exec.resolve({
      page, candidates: [testid], sleep: async () => { slept += 1 }, now: () => 0
    })
    assert.deepEqual(hit.candidate, testid)
    assert.ok(slept >= 1, 'it must wait between attempts rather than spinning')
  })

  test('gives up at the timeout and returns null', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 0 } } })
    let clock = 0
    const hit = await exec.resolve({
      page, candidates: [testid], timeoutMs: 500, sleep: async () => { clock += 250 }, now: () => clock
    })
    assert.equal(hit, null)
  })

  test('a locator that throws is skipped, not fatal', async () => {
    const page = fakePage()
    page.locator = (css) => ({
      key: css,
      count: async () => { if (css === '[data-testid="a"]') throw new Error('bad selector'); return 1 }
    })
    const hit = await exec.resolve({ page, candidates: [testid, dompath], sleep: noSleep, now: () => 0 })
    assert.deepEqual(hit.candidate, dompath)
  })

  test('no candidates at all resolves to null immediately', async () => {
    assert.equal(await exec.resolve({ page: fakePage(), candidates: [], sleep: noSleep, now: () => 0 }), null)
  })
})

describe('evaluateAssert', () => {
  const locatorWith = (node) => fakePage({ nodes: { k: node } }).locator('k')

  test('containsText passes on a substring and reports what it read', async () => {
    const result = await exec.evaluateAssert(locatorWith({ text: '$16.30 Total' }), {
      kind: 'containsText', value: '$16.30'
    })
    assert.equal(result.status, 'ok')
    assert.equal(result.observed, '$16.30 Total')
  })

  test('containsText is case-sensitive by default', async () => {
    const locator = fakePage({ nodes: { x: { text: 'BEFORE YOU DELETE' } } }).locator('x')
    const result = await exec.evaluateAssert(locator, { kind: 'containsText', value: 'before you' })
    assert.equal(result.status, 'failed')
  })

  test('containsText with ignoreCase passes whatever the case on either side', async () => {
    const locator = fakePage({ nodes: { x: { text: 'BEFORE YOU DELETE' } } }).locator('x')
    const result = await exec.evaluateAssert(locator, { kind: 'containsText', value: 'before you', ignoreCase: true })
    assert.equal(result.status, 'ok')
    assert.equal(result.observed, 'BEFORE YOU DELETE', 'observed text is reported as the page has it')
  })

  test('containsText fails with the text it actually found', async () => {
    const result = await exec.evaluateAssert(locatorWith({ text: '$11.30 Total' }), {
      kind: 'containsText', value: '$16.30'
    })
    assert.equal(result.status, 'failed')
    assert.match(result.reason, /\$11\.30/)
    assert.equal(result.observed, '$11.30 Total')
  })

  test('visible, enabled and exists read the page', async () => {
    assert.equal((await exec.evaluateAssert(locatorWith({ visible: false }), { kind: 'visible' })).status, 'failed')
    assert.equal((await exec.evaluateAssert(locatorWith({ enabled: false }), { kind: 'enabled' })).status, 'failed')
    assert.equal((await exec.evaluateAssert(locatorWith({ count: 1 }), { kind: 'exists' })).status, 'ok')
    assert.equal((await exec.evaluateAssert(locatorWith({ count: 0 }), { kind: 'exists' })).status, 'failed')
  })

  test('notPresent passes only when nothing matches', async () => {
    assert.equal((await exec.evaluateAssert(locatorWith({ count: 0 }), { kind: 'notPresent' })).status, 'ok')
    assert.equal((await exec.evaluateAssert(locatorWith({ count: 2 }), { kind: 'notPresent' })).status, 'failed')
  })

  test('equalsText compares the whole collapsed text', async () => {
    const pass = await exec.evaluateAssert(locatorWith({ text: '  $34 \n' }), { kind: 'equalsText', value: '$34' })
    assert.equal(pass.status, 'ok')
    const fail = await exec.evaluateAssert(locatorWith({ text: '  $34 \n' }), { kind: 'equalsText', value: '$3' })
    assert.equal(fail.status, 'failed')
    assert.match(fail.reason, /\$34/)
    const folded = await exec.evaluateAssert(locatorWith({ text: 'Shopping  List' }), { kind: 'equalsText', value: 'shopping list', ignoreCase: true })
    assert.equal(folded.status, 'ok')
  })

  test('an unknown kind fails loudly rather than passing by default', async () => {
    const result = await exec.evaluateAssert(locatorWith({}), { kind: 'looksNice' })
    assert.equal(result.status, 'failed')
    assert.match(result.reason, /looksNice/)
  })

  test('a throwing page fails the check with the reason attached', async () => {
    const locator = { innerText: async () => { throw new Error('detached') } }
    const result = await exec.evaluateAssert(locator, { kind: 'containsText', value: 'x' })
    assert.equal(result.status, 'failed')
    assert.match(result.reason, /detached/)
  })
})

describe('diffImages', () => {
  // Spec §15: on a page whose CSP says img-src 'self', the two data: images never load. The diff runs on
  // a blank page of its own, then closes it.
  test('runs on a scratch page when the page has a context, and closes it', async () => {
    const seen = []
    const scratch = {
      goto: async (u) => seen.push(['goto', u]),
      evaluate: async (fn, args) => { seen.push(['evaluate', args.a]); return { mismatchPct: 0, diffPngBase64: '' } },
      close: async () => seen.push(['close'])
    }
    const page = { ...fakePage(), context: () => ({ newPage: async () => scratch }), bringToFront: async () => seen.push(['front']) }
    page.evaluate = async () => { throw new Error('the app page must not run the diff') }
    await exec.diffImages(page, { referenceBase64: 'AAA', observedBase64: 'BBB' })
    assert.deepEqual(seen, [['goto', 'about:blank'], ['evaluate', 'AAA'], ['close'], ['front']])
  })

  test('passes both images and the default threshold to page.evaluate', async () => {
    let seenArgs = null
    const page = fakePage({
      evaluateImpl: async (fn, args) => { seenArgs = args; return { mismatchPct: 0, diffPngBase64: '' } }
    })
    await exec.diffImages(page, { referenceBase64: 'AAA', observedBase64: 'BBB' })
    assert.deepEqual(seenArgs, { a: 'AAA', b: 'BBB', thresh: exec.IMAGE_DIFF_CHANNEL_THRESHOLD })
  })

  test('a custom threshold overrides the default', async () => {
    let seenArgs = null
    const page = fakePage({ evaluateImpl: async (fn, args) => { seenArgs = args; return {} } })
    await exec.diffImages(page, { referenceBase64: 'AAA', observedBase64: 'BBB', threshold: 10 })
    assert.equal(seenArgs.thresh, 10)
  })
})

describe('runImageDiff', () => {
  test('writes the reference and diff images as siblings of the checkpoint screenshot', async () => {
    const page = fakePage({
      evaluateImpl: async () => ({
        mismatchPct: 12.34, diffPngBase64: Buffer.from('diff').toString('base64'),
        referenceSize: { width: 751, height: 220 }, observedSize: { width: 751, height: 220 }, scaled: false
      })
    })
    const written = []
    const writeFile = (file, buffer) => written.push({ file, bytes: buffer })
    const result = await exec.runImageDiff({
      page,
      step: { referenceImage: Buffer.from('ref').toString('base64') },
      buffer: Buffer.from('observed'),
      file: '/runs/run_1/04.png',
      writeFile
    })
    assert.deepEqual(result, {
      mismatchPct: 12.34, reference: '/runs/run_1/04-reference.png', diff: '/runs/run_1/04-diff.png',
      referenceSize: { width: 751, height: 220 }, observedSize: { width: 751, height: 220 }, scaled: false
    })
    assert.deepEqual(written.map((w) => w.file), ['/runs/run_1/04-reference.png', '/runs/run_1/04-diff.png'])
    assert.deepEqual(written[0].bytes, Buffer.from('ref'))
    assert.deepEqual(written[1].bytes, Buffer.from('diff'))
  })

  test('a size mismatch between reference and observed is surfaced as scaled: true', async () => {
    const page = fakePage({
      evaluateImpl: async () => ({
        mismatchPct: 2.1, diffPngBase64: Buffer.from('diff').toString('base64'),
        referenceSize: { width: 752, height: 223 }, observedSize: { width: 751, height: 220 }, scaled: true
      })
    })
    const result = await exec.runImageDiff({
      page, step: { referenceImage: Buffer.from('ref').toString('base64') },
      buffer: Buffer.from('observed'), file: '/runs/run_1/04.png', writeFile: () => {}
    })
    assert.equal(result.scaled, true)
    assert.deepEqual(result.referenceSize, { width: 752, height: 223 })
    assert.deepEqual(result.observedSize, { width: 751, height: 220 })
  })

  test('an evaluate throw comes back as a reported error, not a rejection', async () => {
    const page = fakePage({ evaluateImpl: async () => { throw new Error('boom') } })
    const result = await exec.runImageDiff({
      page, step: { referenceImage: 'AAA' }, buffer: Buffer.from('x'), file: '/runs/run_1/04.png', writeFile: () => {}
    })
    assert.deepEqual(result, { error: 'boom' })
  })
})

describe('createNetworkTracker', () => {
  test('an origin nothing has ever talked to is idle', () => {
    const tracker = exec.createNetworkTracker()
    assert.equal(tracker.isIdle('http://local.todoapp.test:3000', 300, Date.now()), true)
  })

  test('a page with no .on() is left untouched rather than throwing', () => {
    const tracker = exec.createNetworkTracker()
    assert.doesNotThrow(() => tracker.attach({}))
  })

  test('busy while a request to that origin is in flight, idle again once it finishes', () => {
    const page = fakePage()
    const tracker = exec.createNetworkTracker()
    tracker.attach(page)
    const origin = 'http://local.todoapp.test:3000'
    const req = fakeRequest(`${origin}/api/cart`)
    page.emit('request', req)
    assert.equal(tracker.isIdle(origin, 0, Date.now()), false)
    page.emit('requestfinished', req)
    assert.equal(tracker.isIdle(origin, 0, Date.now()), true)
  })

  test('describe names what is open on an origin, and forgets a request once it finishes', () => {
    const page = fakePage()
    const tracker = exec.createNetworkTracker()
    tracker.attach(page)
    const origin = 'http://local.todoapp.test:3000'
    const tax = fakeRequest(`${origin}/tax`)
    const proxy = { ...fakeRequest(`${origin}/proxy`, 'xhr'), method: () => 'POST' }
    page.emit('request', tax)
    page.emit('request', proxy)
    assert.deepEqual(tracker.describe(origin).open, [`GET ${origin}/tax`, `POST ${origin}/proxy`])
    page.emit('requestfinished', tax)
    assert.deepEqual(tracker.describe(origin), { open: [`POST ${origin}/proxy`], lastUrl: `${origin}/tax` })
    assert.deepEqual(tracker.describe('http://elsewhere.test'), { open: [], lastUrl: '' })
  })

  test('a failed request also clears pending, the same as a finished one', () => {
    const page = fakePage()
    const tracker = exec.createNetworkTracker()
    tracker.attach(page)
    const origin = 'http://local.todoapp.test:3000'
    const req = fakeRequest(`${origin}/api/cart`)
    page.emit('request', req)
    page.emit('requestfailed', req)
    assert.equal(tracker.isIdle(origin, 0, Date.now()), true)
  })

  test('only watches fetch/xhr — a document or image request never counts as activity', () => {
    const page = fakePage()
    const tracker = exec.createNetworkTracker()
    tracker.attach(page)
    const origin = 'http://local.todoapp.test:3000'
    page.emit('request', fakeRequest(`${origin}/hero.png`, 'image'))
    assert.equal(tracker.isIdle(origin, 0, Date.now()), true)
  })

  test('an unrelated origin never counts against the one being watched', () => {
    const page = fakePage()
    const tracker = exec.createNetworkTracker()
    tracker.attach(page)
    const watched = 'http://local.todoapp.test:3000'
    page.emit('request', fakeRequest('https://analytics.example.com/beacon'))
    assert.equal(tracker.isIdle(watched, 0, Date.now()), true)
  })

  test('quietMs is honoured even once pending is back to zero', () => {
    const page = fakePage()
    const tracker = exec.createNetworkTracker()
    tracker.attach(page)
    const origin = 'http://local.todoapp.test:3000'
    const req = fakeRequest(`${origin}/api/cart`)
    let now = 1000
    const originalNow = Date.now
    Date.now = () => now
    try {
      page.emit('request', req)
      page.emit('requestfinished', req)
      assert.equal(tracker.isIdle(origin, 300, now), false, 'not quiet yet')
      now += 300
      assert.equal(tracker.isIdle(origin, 300, now), true, 'quiet window elapsed')
    } finally {
      Date.now = originalNow
    }
  })
})

describe('waitForNetworkIdle', () => {
  test('resolves as soon as the tracker reports idle, without waiting out the timeout', async () => {
    const tracker = { isIdle: () => true }
    let slept = 0
    const result = await exec.waitForNetworkIdle({
      tracker, origin: 'http://local.todoapp.test:3000', timeoutMs: 10000,
      sleep: async () => { slept += 1 }, now: () => 0
    })
    assert.equal(result, true)
    assert.equal(slept, 0)
  })

  test('fails once the deadline passes without ever going idle', async () => {
    const tracker = { isIdle: () => false }
    let now = 0
    const result = await exec.waitForNetworkIdle({
      tracker, origin: 'http://local.todoapp.test:3000', timeoutMs: 1000,
      sleep: async () => { now += exec.RESOLVE_POLL_MS }, now: () => now
    })
    assert.equal(result, false)
  })
})

describe('runProgram', () => {
  const program = (steps, over = {}) => ({
    startUrl: `${APP}/en/app/todos`, lang: 'en', viewport: null, steps, ...over
  })
  const run = (page, prog, opts = {}) => exec.runProgram({
    page, program: prog, sleep: noSleep, now: () => 0, ...shots(), ...opts
  })

  test('navigates to the start URL before step one', async () => {
    const page = fakePage()
    await run(page, program([]))
    assert.deepEqual(page.calls[0], { op: 'goto', value: `${APP}/en/app/todos` })
  })

  test('refuses a start URL outside the app origin', async () => {
    // The browser is signed in as a real account. A recording that somehow named another origin must
    // not walk that session off-site.
    const page = fakePage()
    const result = await run(page, program([], { startUrl: 'https://example.com/' }))
    assert.equal(result.outcome, 'failed')
    assert.match(result.steps[0].reason, /only local\.todoapp\.test/)
    assert.equal(page.calls.length, 0)
  })

  test('runs the six verbs against the resolved locator', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const result = await run(page, program([
      { n: 1, verb: 'click', candidates: [testid], label: 'Add' },
      { n: 2, verb: 'fill', candidates: [testid], value: 'SAVE10', field: 'reminder' },
      { n: 3, verb: 'select', candidates: [testid], value: 'high' },
      { n: 4, verb: 'check', candidates: [testid], checked: true },
      { n: 5, verb: 'press', candidates: [testid], key: 'Enter' },
      { n: 6, verb: 'navigate', candidates: [], url: '/en/app/cart', cause: 'load' }
    ]))
    assert.equal(result.outcome, 'passed')
    assert.deepEqual(result.steps.map((s) => s.status), new Array(6).fill('ok'))
    const ops = page.calls.map((c) => c.op)
    assert.ok(ops.includes('click') && ops.includes('fill') && ops.includes('selectOption'))
    assert.ok(ops.includes('check') && ops.includes('press'))
  })

  test('a spa-cause navigate waits for the route rather than reloading the page', async () => {
    // record.js only ever emits cause 'spa' for a navigate step — it is the poller noticing the URL
    // changed after the click just before it, not an action of its own. The fake starts already on
    // the target, simulating that the click's own client-side route push already landed. startUrl is
    // blanked so the only goto that could appear is the one this test is checking for.
    const page = fakePage({ url: `${APP}/en/app/cart` })
    const result = await run(page, program([
      { n: 1, verb: 'navigate', candidates: [], url: '/en/app/cart' }
    ], { startUrl: '' }))
    assert.equal(result.outcome, 'passed')
    assert.equal(result.steps[0].status, 'ok')
    assert.ok(!page.calls.some((c) => c.op === 'goto'), 'must not hard-navigate for a spa-cause step')
  })

  test('a spa-cause navigate fails without reloading if the route never follows', async () => {
    const page = fakePage({ url: `${APP}/en/app/overview` })
    const result = await run(page, program([
      { n: 1, verb: 'navigate', candidates: [], url: '/en/app/cart' }
    ], { startUrl: '' }), { timeoutMs: 0 })
    assert.equal(result.steps[0].status, 'failed')
    assert.match(result.steps[0].reason, /never reached/)
    assert.ok(!page.calls.some((c) => c.op === 'goto'))
  })

  test('a load-cause navigate still hard-navigates', async () => {
    const page = fakePage({ url: `${APP}/en/app/overview` })
    const result = await run(page, program([
      { n: 1, verb: 'navigate', candidates: [], url: '/en/app/cart', cause: 'load' }
    ], { startUrl: '' }))
    assert.equal(result.steps[0].status, 'ok')
    assert.deepEqual(page.calls[0], { op: 'goto', value: `${APP}/en/app/cart` })
  })

  // Plan 4 ruling 9: the click before a resumed load usually caused it. Reloading would lose a POST's
  // result page, so the step waits for the route first and navigates only when the page is elsewhere.
  test('a resumed load the page already reached is not reloaded', async () => {
    const page = fakePage({ url: `${APP}/en/app/cart` })
    const result = await run(page, program([
      { n: 1, verb: 'navigate', candidates: [], url: '/en/app/cart', cause: 'load', late: true }
    ], { startUrl: '' }))
    assert.equal(result.steps[0].status, 'ok')
    assert.ok(!page.calls.some((c) => c.op === 'goto'))
  })

  test('a resumed load the page never reached is navigated to (an off-origin hop came back elsewhere)', async () => {
    const page = fakePage({ url: `${APP}/en/app/overview` })
    const result = await run(page, program([
      { n: 1, verb: 'navigate', candidates: [], url: '/en/app/cart', cause: 'load', late: true }
    ], { startUrl: '' }), { timeoutMs: 0 })
    assert.equal(result.steps[0].status, 'ok')
    assert.deepEqual(page.calls[0], { op: 'goto', value: `${APP}/en/app/cart` })
  })

  test('the grace is short', () => {
    assert.equal(exec.RESUMED_LOAD_GRACE_MS, 3000)
  })

  test('an unchecked checkbox is unchecked rather than checked', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    await run(page, program([{ n: 1, verb: 'check', candidates: [testid], checked: false }]))
    assert.ok(page.calls.some((c) => c.op === 'uncheck'))
  })

  test('a click is aimed 12px in from the left edge, not at the centre', async () => {
    // The panel is docked over the right of the page, so a full-width CTA has its centre covered and
    // Playwright refuses to click through an overlay. Same rule and same constant as control-client.js.
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, box: { x: 0, y: 0, width: 500, height: 44 } } } })
    await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]))
    const click = page.calls.find((c) => c.op === 'click')
    assert.deepEqual(click.opts.position, { x: exec.CLICK_INSET_PX, y: 22 })
  })

  test('a narrow element is aimed at its middle rather than outside itself', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, box: { x: 0, y: 0, width: 16, height: 16 } } } })
    await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]))
    assert.deepEqual(page.calls.find((c) => c.op === 'click').opts.position, { x: 8, y: 8 })
  })

  test('an unmeasurable element falls back to Playwright’s own aim', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, box: null } } })
    await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]))
    assert.equal(page.calls.find((c) => c.op === 'click').opts.position, undefined)
  })

  test('a step records which candidate carried it, and flags a fragile one', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 0 }, 'div > button': { count: 1 } } })
    const result = await run(page, program([{ n: 1, verb: 'click', candidates: [testid, dompath] }]),
      { timeoutMs: 0 })
    assert.deepEqual(result.steps[0].usedCandidate, dompath)
    assert.equal(result.steps[0].fragile, true)
  })

  test('a fill never puts the typed value into the result', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const result = await run(page, program([
      { n: 1, verb: 'fill', candidates: [testid], value: '4111111111111111', field: 'cardNumber', secret: true }
    ]))
    assert.ok(!JSON.stringify(result.steps[0]).includes('4111'), 'the artifact must not carry the value')
    assert.equal(result.steps[0].secret, true)
  })

  test('an unresolvable action fails the run and skips the rest', async () => {
    // Every later step depends on it, so an action failure is always fatal regardless of severity.
    const page = fakePage({ nodes: {} })
    const result = await run(page, program([
      { n: 1, verb: 'click', candidates: [testid], label: 'Add' },
      { n: 2, verb: 'click', candidates: [testid], label: 'Remove' }
    ]), { timeoutMs: 0 })
    assert.equal(result.outcome, 'failed')
    assert.equal(result.steps[0].status, 'failed')
    assert.match(result.steps[0].reason, /no selector resolved/)
    assert.equal(result.steps[1].status, 'skipped')
  })

  test('a click that throws reports Playwright’s own reason', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, throws: 'intercepts pointer events' } } })
    const result = await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]))
    assert.equal(result.steps[0].status, 'failed')
    assert.match(result.steps[0].reason, /intercepts pointer events/)
  })

  test('a blocking checkpoint failure stops the run', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: '$11.30' } } })
    const result = await run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], severity: 'blocking', screenshot: 'none',
        asserts: [{ kind: 'containsText', value: '$16.30' }], recorded: { text: '$16.30' }
      },
      { n: 2, verb: 'click', candidates: [testid] }
    ]))
    assert.equal(result.steps[0].status, 'failed')
    assert.equal(result.steps[1].status, 'skipped')
  })

  test('a warning checkpoint failure lets the run continue but still fails it overall', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: '$11.30' } } })
    const result = await run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], severity: 'warning', screenshot: 'none',
        asserts: [{ kind: 'containsText', value: '$16.30' }]
      },
      { n: 2, verb: 'click', candidates: [testid] }
    ]))
    assert.equal(result.steps[0].status, 'failed')
    assert.equal(result.steps[1].status, 'ok')
    assert.equal(result.outcome, 'failed')
  })

  test('a checkpoint records the text it observed against what was recorded', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: '$11.30 Total' } } })
    const result = await run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], severity: 'warning', screenshot: 'none',
        asserts: [], note: 'total includes tax', recorded: { text: '$16.30 Total' }
      }
    ]))
    assert.equal(result.steps[0].observed.text, '$11.30 Total')
    assert.equal(result.steps[0].recorded.text, '$16.30 Total')
  })

  test('a networkIdle checkpoint passes once the tracked origin has never been busy', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const result = await run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', asserts: [],
        waitFor: { mode: 'networkIdle', origin: APP, timeoutMs: 5000 }
      }
    ]))
    assert.equal(result.steps[0].status, 'ok')
  })

  test('a networkIdle checkpoint fails if its origin never quiets down', async () => {
    // The tracker is attached synchronously before runProgram's first await (the initial goto), so a
    // request emitted right after calling run() — before awaiting it — is seen by the same tracker the
    // checkpoint step later queries, the same way a real click's follow-on request would be.
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const pending = run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', asserts: [],
        waitFor: { mode: 'networkIdle', origin: APP, timeoutMs: 0 }
      }
    ]))
    page.emit('request', fakeRequest(`${APP}/api/cart`))
    const result = await pending
    assert.equal(result.steps[0].status, 'failed')
    assert.match(result.steps[0].reason, /did not go idle/)
  })

  test('a networkIdle checkpoint only watches the origin it was given, not every origin the page uses', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const pending = run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', asserts: [],
        waitFor: { mode: 'networkIdle', origin: APP, timeoutMs: 5000 }
      }
    ]))
    page.emit('request', fakeRequest('https://analytics.example.com/beacon'))
    const result = await pending
    assert.equal(result.steps[0].status, 'ok')
  })

  test('a checkpoint with an English note comes back pending review, never passed', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: 'x' } } })
    const result = await run(page, program([
      { n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', asserts: [], note: 'looks right' }
    ]))
    assert.equal(result.steps[0].review, 'pending')
  })

  test('notPresent passes when the element cannot be resolved at all', async () => {
    // "the error message should be gone" is a check whose success is precisely a failure to resolve.
    const page = fakePage({ nodes: {} })
    const result = await run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', severity: 'blocking',
        asserts: [{ kind: 'notPresent' }]
      }
    ]), { timeoutMs: 0 })
    assert.equal(result.steps[0].status, 'ok')
  })

  test('any other check fails clearly when the element cannot be resolved', async () => {
    const page = fakePage({ nodes: {} })
    const result = await run(page, program([
      {
        n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', severity: 'warning',
        asserts: [{ kind: 'visible' }]
      }
    ]), { timeoutMs: 0 })
    assert.equal(result.steps[0].status, 'failed')
    assert.match(result.steps[0].reason, /no selector resolved/)
  })

  test('a checkpoint screenshot is written and its path recorded', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: 'x' } } })
    const io = shots()
    const result = await exec.runProgram({
      page,
      program: program([{ n: 4, verb: 'checkpoint', candidates: [testid], screenshot: 'element', asserts: [] }]),
      sleep: noSleep, now: () => 0, ...io
    })
    assert.equal(result.steps[0].screenshot, '/runs/run_1/04.png')
    assert.equal(io.written.length, 1)
  })

  // The panel docks over the page; a capture taken with it expanded showed the panel, not the page under it.
  test('checkpoint screenshots hide the Sidekick host, element and viewport alike', async () => {
    for (const screenshot of ['element', 'viewport', 'fullpage']) {
      const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: 'x' } } })
      await exec.runProgram({
        page,
        program: program([{ n: 1, verb: 'checkpoint', candidates: [testid], screenshot, asserts: [] }]),
        sleep: noSleep, now: () => 0, ...shots()
      })
      const shot = page.calls.find((c) => c.op === 'screenshot' || c.op === 'page-screenshot')
      assert.ok(shot, `${screenshot}: a screenshot was taken`)
      assert.match(shot.opts.style, /#dev-chat-host\s*\{\s*visibility:\s*hidden !important/, screenshot)
      if (screenshot !== 'element') assert.equal(shot.opts.fullPage, screenshot === 'fullpage')
    }
  })

  test('screenshot: none writes nothing', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const io = shots()
    const result = await exec.runProgram({
      page,
      program: program([{ n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', asserts: [] }]),
      sleep: noSleep, now: () => 0, ...io
    })
    assert.equal(result.steps[0].screenshot, null)
    assert.equal(io.written.length, 0)
  })

  test('a checkpoint with a reference image gets a mismatch percentage plus reference/diff files', async () => {
    const page = fakePage({
      nodes: { '[data-testid="a"]': { count: 1, text: 'x' } },
      evaluateImpl: async () => ({ mismatchPct: 4.5, diffPngBase64: Buffer.from('diff-bytes').toString('base64') })
    })
    const io = shots()
    const result = await exec.runProgram({
      page,
      program: program([{
        n: 4, verb: 'checkpoint', candidates: [testid], screenshot: 'element', asserts: [],
        referenceImage: Buffer.from('reference-bytes').toString('base64')
      }]),
      sleep: noSleep, now: () => 0, ...io
    })
    const step = result.steps[0]
    assert.equal(step.imageDiff.mismatchPct, 4.5)
    assert.equal(step.imageDiff.reference, '/runs/run_1/04-reference.png')
    assert.equal(step.imageDiff.diff, '/runs/run_1/04-diff.png')
    // screenshot + reference + diff = 3 files, and the check still passes on its own asserts (none).
    assert.equal(io.written.length, 3)
    assert.equal(step.status, 'ok')
  })

  test('a reference image with screenshot: none reports why, rather than silently skipping the diff', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const io = shots()
    const result = await exec.runProgram({
      page,
      program: program([{
        n: 1, verb: 'checkpoint', candidates: [testid], screenshot: 'none', asserts: [],
        referenceImage: Buffer.from('reference-bytes').toString('base64')
      }]),
      sleep: noSleep, now: () => 0, ...io
    })
    assert.match(result.steps[0].imageDiff.error, /no screenshot was captured/)
    assert.equal(io.written.length, 0)
  })

  test('a checkpoint with no reference image never gets an imageDiff field', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const io = shots()
    const result = await exec.runProgram({
      page,
      program: program([{ n: 4, verb: 'checkpoint', candidates: [testid], screenshot: 'element', asserts: [] }]),
      sleep: noSleep, now: () => 0, ...io
    })
    assert.equal('imageDiff' in result.steps[0], false)
  })

  test('a diff that throws (a corrupt reference image) is reported, not left to crash the run', async () => {
    const page = fakePage({
      nodes: { '[data-testid="a"]': { count: 1 } },
      evaluateImpl: async () => { throw new Error('reference or observed image failed to decode') }
    })
    const io = shots()
    const result = await exec.runProgram({
      page,
      program: program([{
        n: 4, verb: 'checkpoint', candidates: [testid], screenshot: 'element', asserts: [],
        referenceImage: Buffer.from('reference-bytes').toString('base64')
      }]),
      sleep: noSleep, now: () => 0, ...io
    })
    assert.match(result.steps[0].imageDiff.error, /failed to decode/)
    // The checkpoint's own screenshot still gets written and the check itself still passes.
    assert.equal(result.steps[0].status, 'ok')
    assert.equal(io.written.length, 1)
  })

  test('Stop aborts the run and says where it stopped', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    let seen = 0
    const result = await run(page, program([
      { n: 1, verb: 'click', candidates: [testid] },
      { n: 2, verb: 'click', candidates: [testid] },
      { n: 3, verb: 'click', candidates: [testid] }
    ]), { isStopped: () => { seen += 1; return seen > 2 } })
    assert.equal(result.outcome, 'aborted')
    assert.match(result.abortReason, /stopped/i)
    assert.equal(result.steps.filter((s) => s.status === 'skipped').length, 1)
  })

  test('Stop heard on a step\'s progress answer keeps that step from running (final review I1)', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    let stopped = false
    const result = await run(page, program([
      { n: 1, verb: 'click', candidates: [testid] },
      { n: 2, verb: 'click', candidates: [testid] },
      { n: 3, verb: 'click', candidates: [testid] }
    ]), {
      // The bridge's answer to step 2's progress post is the first to carry Stop.
      onProgress: ({ n }) => new Promise((resolve) => setTimeout(() => { if (n === 2) stopped = true; resolve() }, 5)),
      isStopped: () => stopped
    })
    assert.equal(result.outcome, 'aborted')
    assert.deepEqual(result.steps.map((s) => [s.n, s.status]), [[1, 'ok'], [2, 'skipped'], [3, 'skipped']])
  })

  test('a run that exceeds its cap aborts rather than holding the grant open', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    let clock = 0
    const result = await exec.runProgram({
      page,
      program: program([
        { n: 1, verb: 'click', candidates: [testid] },
        { n: 2, verb: 'click', candidates: [testid] }
      ]),
      sleep: noSleep,
      now: () => { clock += 200000; return clock },
      maxRunMs: 300000,
      ...shots()
    })
    assert.equal(result.outcome, 'aborted')
    assert.match(result.abortReason, /exceeded/)
  })

  test('progress is reported per step so the banner can count', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const seen = []
    await run(page, program([
      { n: 1, verb: 'click', candidates: [testid] },
      { n: 2, verb: 'click', candidates: [testid] }
    ]), { onProgress: (p) => seen.push(p) })
    assert.deepEqual(seen, [{ n: 1, total: 2 }, { n: 2, total: 2 }])
  })

  test('a failed run collects page evidence — url, console and network', async () => {
    // Free, because replay runs in the same browser with the extension loaded and page.evaluate runs in
    // the MAIN world, where the recorder lives.
    const page = fakePage({ nodes: {} })
    const result = await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]), { timeoutMs: 0 })
    assert.ok(result.evidence.url)
    assert.equal(result.evidence.console[0].text, 'boom')
  })

  // Console and the page's network tail stay failure-only; response bodies are kept for every run.
  test('a passing run collects no console or network tail, only the responses', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    const result = await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]))
    // Plan 14 adds the run's own console list and a page snapshot beside them (ruling 8).
    const { consoleLog, context, ...rest } = result.evidence
    assert.deepEqual(rest, { responses: [], requests: [] })
    assert.deepEqual(consoleLog, { entries: [] })
    assert.equal(context.page.url, 'http://local.todoapp.test:3000/en/app/todos')
  })

  test('runProgram: evidence has requests beside responses, and network is still the page\'s tail', async () => {
    const tail = [{ url: '/api/tail', status: 500 }]
    const page = fakePage({ evaluateImpl: async () => ({ console: [], network: tail }) })
    const asset = {
      url: () => 'http://localhost:3001/static/js/client.js', resourceType: () => 'script', method: () => 'GET',
      timing: () => ({ startTime: 0, requestStart: 1, responseStart: 2, responseEnd: 3 }),
      allHeaders: async () => ({}), sizes: async () => ({ responseBodySize: 9 }),
      response: async () => ({ status: () => 200, statusText: () => 'OK', headers: () => ({ 'content-type': 'text/javascript' }), allHeaders: async () => ({}) })
    }
    const goto = page.goto
    page.goto = async (url) => {
      await goto(url)
      page.emit('request', asset)
      page.emit('requestfinished', asset)
    }
    const result = await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]), { timeoutMs: 0 })
    assert.equal(result.outcome, 'failed')
    assert.deepEqual(result.evidence.network, tail, 'evidence.network is still the page\'s own tail')
    assert.deepEqual(result.evidence.responses, [])
    assert.equal(result.evidence.requests.length, 1)
    assert.equal(result.evidence.requests[0].url, 'http://localhost:3001/static/js/client.js')
    assert.equal(result.evidence.requests[0].resourceType, 'script')
    assert.equal(result.evidence.requestsDropped, undefined, 'only when some were dropped')
  })

  test('responses on a session origin are recorded with their body, on a passing run too', async () => {
    const sessionOrigins = require('./session-origins')
    const before = sessionOrigins.snapshot()
    sessionOrigins.configure({ origins: ['http://app.test'] })
    try {
      const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
      const fakeResponse = (url, body) => ({
        url: () => url, status: () => 200, headers: () => ({ 'content-type': 'application/json' }),
        text: async () => body,
        request: () => ({ resourceType: () => 'fetch', method: () => 'POST', timing: () => ({ responseEnd: 12 }) })
      })
      // The start page's load fires the responses, the way a real page would.
      const goto = page.goto
      page.goto = async (url) => {
        await goto(url)
        page.emit('response', fakeResponse('http://app.test/profile', '{"userId":"123456789"}'))
        page.emit('response', fakeResponse('http://other.test/collect', '{"x":1}'))
      }
      const prog = { ...program([{ n: 1, verb: 'click', candidates: [testid] }]), startUrl: 'http://app.test/en/app/overview' }
      const result = await run(page, prog)
      assert.equal(result.outcome, 'passed')
      assert.equal(result.evidence.responses.length, 1, 'only the session origin is kept')
      assert.equal(result.evidence.responses[0].url, 'http://app.test/profile')
      assert.equal(result.evidence.responses[0].body, '{"userId":"123456789"}', 'stored raw')
    } finally {
      sessionOrigins.configure(before)
    }
  })

  test('a page with no recorder still yields url-only evidence rather than throwing', async () => {
    const page = fakePage({ nodes: {} })
    page.evaluate = async () => { throw new Error('DEV_CHAT_RUNTIME is not defined') }
    const result = await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]), { timeoutMs: 0 })
    assert.ok(result.evidence.url)
    assert.equal(result.evidence.console, undefined)
  })

  test('a locator that throws synchronously fails the step instead of crashing the run', async () => {
    // locatorFor calls page.locator()/getByRole()/getByText() directly, before any await — a malformed
    // candidate can throw synchronously there, which is not the same failure mode as count() rejecting.
    // The run must still come back with a failed step, never a rejected promise.
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
    page.locator = () => { throw new Error('malformed selector') }
    const result = await run(page, program([{ n: 1, verb: 'click', candidates: [testid] }]), { timeoutMs: 0 })
    assert.equal(result.outcome, 'failed')
    assert.equal(result.steps[0].status, 'failed')
    assert.match(result.steps[0].reason, /no selector resolved/)
  })
})

// ---------------------------------------------------------------------------
// Plan 10: captures and rule checkpoints
// ---------------------------------------------------------------------------

describe('captures and rule checkpoints', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  // A clock the run and the response log share; sleep moves it, so every wait ends.
  const clockFor = (start = 0) => {
    const c = { t: start }
    c.now = () => c.t
    c.sleep = async (ms) => { c.sleeps.push(ms); c.t += ms; await tick() }
    c.sleeps = []
    return c
  }
  // A response as Playwright emits it. No `request` event: a request the network tracker sees and
  // never sees finish would keep the origin busy for the whole test.
  const respond = (page, url, body, { status = 200 } = {}) => {
    const request = { resourceType: () => 'fetch', method: () => 'GET', url: () => url, postData: () => null }
    page.emit('response', {
      url: () => url, status: () => status, headers: () => ({ 'content-type': 'application/json' }),
      text: async () => body, request: () => request
    })
  }
  const STATS = { method: 'GET', path: '/api/stats', operation: null, params: [] }
  const apiCapture = (n, name, field, after = 0) => ({ n, verb: 'capture', label: name, name, source: { kind: 'api', match: STATS, field }, after, candidates: [] })
  const fee = { kind: 'testid', css: '#fee', unique: true }
  const feeSubject = { kind: 'element', target: { candidates: [fee] } }
  const rule = (n, extra = {}) => ({
    n, verb: 'checkpoint', rule: true, label: 'Overdue badge', note: '', severity: 'blocking', screenshot: 'none',
    when: { mode: 'all', entries: [{ var: 'isArchived', op: 'isFalse' }] },
    then: [{ subject: feeSubject, kind: 'visible' }],
    otherwise: [{ subject: feeSubject, kind: 'notPresent' }],
    ...extra
  })
  const program = (steps) => ({ startUrl: `${APP}/en/app/overview`, steps })
  const run = (page, prog, clock, opts = {}) => exec.runProgram({
    page, program: prog, now: clock.now, sleep: clock.sleep, timeoutMs: 1000, ...shots(), ...opts
  })
  // The page loads its data on the start goto.
  const loading = (page, body, clock) => {
    page.goto = async (next) => { page.calls.push({ op: 'goto', value: next }); clock.t += 5; respond(page, `${APP}/api/stats`, body); clock.t += 5 }
    return page
  }

  test('a capture reads the fresh response, not the one from before its after step (Review Focus 4)', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: { [testid.css]: { count: 1 } } }), '{"data":{"isArchived":true}}', clock)
    const locator = page.locator
    page.locator = (css) => {
      const l = locator(css)
      const click = l.click
      l.click = async (o) => { await click(o); clock.t += 5; respond(page, `${APP}/api/stats`, '{"data":{"isArchived":false}}') }
      return l
    }
    const result = await run(page, program([
      { n: 1, verb: 'click', candidates: [testid] },
      apiCapture(2, 'isArchived', 'data.isArchived', 1)
    ]), clock)
    assert.equal(result.steps[1].status, 'ok')
    assert.equal(result.steps[1].value, false)
  })

  test('a capture after 0 reads the start page\'s own response', async () => {
    const clock = clockFor()
    const page = loading(fakePage(), '{"data":{"isArchived":true}}', clock)
    const result = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived', 0)]), clock)
    assert.equal(result.steps[0].value, true)
    assert.equal(result.outcome, 'passed', 'a capture with no checkpoint is a plain pass')
  })

  test('an unread capture fails the checkpoint that uses it, not the run by itself', async () => {
    const clock = clockFor()
    const page = fakePage({ nodes: { '#fee': { count: 1 } } })
    const unused = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived')]), clock)
    assert.equal(unused.steps[0].status, 'unread')
    assert.match(unused.steps[0].reason, /no GET \/api\/stats response within 1s/)
    assert.equal(unused.outcome, 'passed')

    const used = await run(fakePage({ nodes: { '#fee': { count: 1 } } }), program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2)]), clockFor())
    assert.equal(used.steps[1].status, 'failed')
    assert.match(used.steps[1].reason, /isArchived couldn't be read/)
    assert.equal(used.steps[1].branch, null)
    assert.equal(used.outcome, 'failed')
  })

  test('overdue badge both ways: then branch on one account, otherwise on another', async () => {
    const a = clockFor()
    const accountA = await run(loading(fakePage({ nodes: { '#fee': { count: 1 } } }), '{"data":{"isArchived":false}}', a),
      program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2)]), a)
    assert.equal(accountA.steps[1].status, 'ok')
    assert.equal(accountA.steps[1].branch, 'then')
    assert.match(accountA.steps[1].trace.join('\n'), /isArchived = false ✓/)
    assert.deepEqual(accountA.steps[1].checks.map((c) => c.status), ['ok'])

    const b = clockFor()
    const accountB = await run(loading(fakePage({ nodes: {} }), '{"data":{"isArchived":true}}', b),
      program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2)]), b)
    assert.equal(accountB.steps[1].status, 'ok')
    assert.equal(accountB.steps[1].branch, 'otherwise')

    const c = clockFor()
    const wrong = await run(loading(fakePage({ nodes: { '#fee': { count: 1 } } }), '{"data":{"isArchived":true}}', c),
      program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2)]), c)
    assert.equal(wrong.steps[1].status, 'failed')
    assert.equal(wrong.steps[1].branch, 'otherwise')
    assert.match(wrong.steps[1].checks[0].reason, /1 element\(s\) still present/)
  })

  test('no otherwise checks and a false condition is na, never ok; all-na run is inconclusive', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: {} }), '{"data":{"isArchived":true}}', clock)
    const result = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2, { otherwise: undefined, note: 'looks right' })]), clock)
    assert.equal(result.steps[1].status, 'na')
    assert.equal(result.steps[1].branch, 'na')
    assert.equal(result.steps[1].review, undefined, 'a note on a not-applicable checkpoint is not for review')
    assert.equal(result.outcome, 'inconclusive')
    assert.deepEqual(result.evidence.console, undefined, 'inconclusive is not a failure: no failure evidence')
  })

  test('a run with one ok and one na checkpoint is passed', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: {} }), '{"data":{"isArchived":true}}', clock)
    const result = await run(page, program([
      apiCapture(1, 'isArchived', 'data.isArchived'),
      rule(2, { otherwise: undefined }),
      rule(3, { when: undefined, then: [{ subject: { kind: 'var', name: 'isArchived' }, kind: 'isTrue' }], otherwise: undefined })
    ]), clock)
    assert.deepEqual(result.steps.map((s) => s.status), ['ok', 'na', 'ok'])
    assert.equal(result.outcome, 'passed')
  })

  test('notPresent with a selector matching two nodes fails (ruling 6, Review Focus 2)', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: { '#fee': { count: 2 } } }), '{"data":{"isArchived":true}}', clock)
    const result = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2)]), clock)
    assert.equal(result.steps[1].status, 'failed')
    assert.match(result.steps[1].checks[0].reason, /2 element\(s\) still present/)
  })

  test('notPresent counts every identifying candidate, not just the first', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: { '#fee': { count: 0 }, '#fee-row': { count: 1 } } }), '{"data":{"isArchived":true}}', clock)
    const two = { kind: 'element', target: { candidates: [fee, { kind: 'id', css: '#fee-row' }] } }
    const result = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived'),
      rule(2, { otherwise: [{ subject: two, kind: 'notPresent' }] })]), clock)
    assert.equal(result.steps[1].status, 'failed')
  })

  test('absence ignores the positional path candidate, which matches whatever sibling now sits there', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: { 'body >> text:overdue badge$5.00': { count: 0 }, 'main > div:nth-of-type(2)': { count: 1 } } }), '{"data":{"isArchived":true}}', clock)
    const recorded = { kind: 'element', target: { candidates: [{ kind: 'text', text: 'overdue badge$5.00' }, { kind: 'path', css: 'main > div:nth-of-type(2)', unique: true }] } }
    const result = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived'),
      rule(2, { otherwise: [{ subject: recorded, kind: 'notPresent' }] })]), clock)
    assert.equal(result.steps[1].status, 'ok', JSON.stringify(result.steps[1].checks))
  })

  test('absence falls back to the path when nothing else identifies the element', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: { 'main > div:nth-of-type(2)': { count: 1 } } }), '{"data":{"isArchived":true}}', clock)
    const onlyPath = { kind: 'element', target: { candidates: [{ kind: 'path', css: 'main > div:nth-of-type(2)', unique: true }] } }
    const result = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived'),
      rule(2, { otherwise: [{ subject: onlyPath, kind: 'notPresent' }] })]), clock)
    assert.equal(result.steps[1].status, 'failed')
  })

  test('an absence-only branch waits for network idle, then settles 1s before checking', async () => {
    let offset = 0
    const log = []
    const clock = { now: () => Date.now() + offset, sleep: async (ms) => { log.push(`sleep:${ms}`); offset += ms; if (log.length === 1) page.emit('requestfinished', busy); await tick() } }
    const page = loading(fakePage({ nodes: {} }), '{"data":{"isArchived":true}}', { t: 0 })
    const locator = page.locator
    page.locator = (css) => {
      const l = locator(css)
      const count = l.count
      l.count = async () => { log.push(`count:${css}`); return count() }
      return l
    }
    const busy = fakeRequest(`${APP}/api/cart`)
    const pending = exec.runProgram({ page, program: program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2)]), now: clock.now, sleep: clock.sleep, timeoutMs: 1000, ...shots() })
    page.emit('request', busy)
    const result = await pending
    assert.equal(result.steps[1].status, 'ok', JSON.stringify(result.steps[1]))
    const settle = log.indexOf('sleep:1000')
    assert.ok(settle > 0, `no 1s settle in ${log}`)
    assert.ok(log.indexOf('count:#fee') > settle, `checked before settling: ${log}`)
  })

  test('an absence-only branch whose origin never idles fails with a wait reason', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: {} }), '{"data":{"isArchived":true}}', clock)
    const pending = run(page, program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2)]), clock)
    page.emit('request', fakeRequest(`${APP}/api/cart`))
    const result = await pending
    assert.equal(result.steps[1].status, 'failed')
    assert.match(result.steps[1].reason, /wait failed: network to .* did not go idle/)
  })

  test('a page capture with asNumber reads "34,00 €" as 34, and "N/A" as unread', async () => {
    const price = { kind: 'testid', css: '#price', unique: true }
    const cap = (n) => ({ n, verb: 'capture', label: 'price', name: 'price', source: { kind: 'page', target: { candidates: [price] }, asNumber: true }, candidates: [price] })
    const ok = await run(fakePage({ nodes: { '#price': { count: 1, text: ' 34,00 € ' } } }), program([cap(1)]), clockFor())
    assert.equal(ok.steps[0].value, 34)
    assert.deepEqual(ok.steps[0].usedCandidate, price)
    const na = await run(fakePage({ nodes: { '#price': { count: 1, text: 'N/A' } } }), program([cap(1)]), clockFor())
    assert.equal(na.steps[0].status, 'unread')
    assert.match(na.steps[0].reason, /"N\/A" isn't a number/)
    const gone = await run(fakePage({ nodes: {} }), program([cap(1)]), clockFor())
    assert.equal(gone.steps[0].status, 'unread')
  })

  test('a missing field is read with missing: true; isMissing passes, equals fails with "is missing"', async () => {
    const clock = clockFor()
    const page = loading(fakePage(), '{"data":{"other":1,"x":null}}', clock)
    const varCheck = (kind, extra = {}) => ({ subject: { kind: 'var', name: 'isArchived' }, kind, ...extra })
    const result = await run(page, program([
      apiCapture(1, 'isArchived', 'data.isArchived'),
      apiCapture(2, 'x', 'data.x'),
      rule(3, { when: undefined, otherwise: undefined, then: [varCheck('isMissing'), { subject: { kind: 'var', name: 'x' }, kind: 'isMissing' }] }),
      rule(4, { when: undefined, otherwise: undefined, severity: 'warning', then: [varCheck('equals', { value: 'true' })] })
    ]), clock)
    assert.deepEqual([result.steps[0].status, result.steps[0].missing], ['ok', true])
    assert.equal(result.steps[1].missing, true, 'a null is missing too')
    assert.equal(result.steps[2].status, 'ok')
    assert.equal(result.steps[3].status, 'failed')
    assert.match(result.steps[3].checks[0].reason, /isArchived is missing/)
  })

  test('a skipped, truncated or non-JSON body is unread, with why', async () => {
    for (const [body, why] of [['not json', /isn't JSON/]]) {
      const clock = clockFor()
      const result = await run(loading(fakePage(), body, clock), program([apiCapture(1, 'a', 'x')]), clock)
      assert.equal(result.steps[0].status, 'unread')
      assert.match(result.steps[0].reason, why)
    }
    const clock = clockFor()
    const status = await run(loading(fakePage(), 'not json', clock), program([apiCapture(1, 's', '$status')]), clock)
    assert.deepEqual([status.steps[0].status, status.steps[0].value], ['ok', 200])
  })

  test('page and variable checks, and a ref on the right', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: { 'body': { count: 1, text: 'Your overdue badge is $5.00' }, '#fee': { count: 1, text: '$5.00' } } }), '{"data":{"fee":5}}', clock)
    const result = await run(page, program([
      apiCapture(1, 'apiFee', 'data.fee'),
      rule(2, { when: undefined, otherwise: undefined, then: [
        { subject: { kind: 'page' }, kind: 'containsText', value: 'overdue BADGE', ignoreCase: true },
        { subject: { kind: 'page' }, kind: 'urlContains', value: '/todos' },
        { subject: feeSubject, kind: 'containsText', ref: 'apiFee' },
        { subject: { kind: 'var', name: 'apiFee' }, kind: 'equals', value: '$5.00' }
      ] })
    ]), clock)
    assert.equal(result.steps[1].status, 'ok', JSON.stringify(result.steps[1].checks))
    assert.equal(result.steps[1].checks.length, 4)
  })

  test('a rule checkpoint screenshots the first element it resolved, and keeps a note pending', async () => {
    const clock = clockFor()
    const page = loading(fakePage({ nodes: { '#fee': { count: 1, text: '$5' } } }), '{"data":{"isArchived":false}}', clock)
    const result = await run(page, program([apiCapture(1, 'isArchived', 'data.isArchived'), rule(2, { screenshot: 'element', note: 'fee looks right' })]), clock)
    assert.equal(result.steps[1].screenshot, '/runs/run_1/02.png')
    assert.ok(page.calls.some((c) => c.op === 'screenshot' && c.key === '#fee'))
    assert.equal(result.steps[1].review, 'pending')
    assert.deepEqual(result.steps[1].usedCandidates, { 'then.0': fee })
  })

  test('legacy checkpoints produce exactly the artifact they did before', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: '$16.30 Total' } } })
    const result = await exec.runProgram({
      page, program: program([{ n: 1, verb: 'checkpoint', label: 'total', candidates: [testid], severity: 'blocking', screenshot: 'none',
        asserts: [{ kind: 'containsText', value: '$16.30' }], recorded: { text: '$16.30' } }]),
      sleep: noSleep, now: () => 0, ...shots()
    })
    // Plan 13 adds when it started, acted and ended (epoch ms, the run's clock) beside `ms`.
    const { ms, startedAt, actedAt, endedAt, ...step } = result.steps[0]
    assert.equal(typeof ms, 'number')
    assert.deepEqual([startedAt, actedAt, endedAt], [0, 0, 0])
    assert.deepEqual(step, {
      n: 1, verb: 'checkpoint', label: 'total', status: 'ok', recorded: { text: '$16.30' }, screenshot: null,
      asserts: [{ kind: 'containsText', value: '$16.30', status: 'ok' }], observed: { text: '$16.30 Total' },
      usedCandidate: testid, fragile: false
    })
    assert.equal(result.outcome, 'passed')
  })
})

describe('runStep with a for-each (Plan 11)', () => {
  test('dispatches to the list executor and never resolves the step\'s own candidates', async () => {
    const page = fakePage()
    const step = {
      n: 4, verb: 'checkpoint', rule: true, label: 'boards', candidates: [testid], screenshot: 'none', severity: 'blocking',
      forEach: { list: { candidates: [{ kind: 'css', css: 'main > div.card' }], count: 3 }, array: 'boards', pairBy: { field: 'name' } },
      then: []
    }
    const vars = new Map([['boards', { status: 'ok', value: [] }]])
    const result = await exec.runStep({ page, step, vars, timeoutMs: 0, sleep: noSleep, tracker: { isIdle: () => true, describe: () => ({ open: [] }) } })
    assert.equal(result.status, 'failed')
    assert.match(result.reason, /no cards found/)
    assert.ok(Array.isArray(result.cards))
    assert.equal(result.usedCandidate, undefined)
  })
})

// Plan 13 Task 6 (HAR spec §5.2): every step that ran says when it started, when it acted and when it
// ended, on the recorder's clock, so the run's HAR can put each call under the step that caused it.
describe('run step times (Plan 13 Task 6)', () => {
  const program = (steps, over = {}) => ({ startUrl: `${APP}/en/app/todos`, lang: 'en', viewport: null, steps, ...over })
  const ticking = () => { let t = 1000; return () => (t += 10) }

  test('runProgram: each step has startedAt ≤ actedAt ≤ endedAt', async () => {
    const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1, text: 'Total' } } })
    const result = await exec.runProgram({
      page, sleep: noSleep, now: ticking(), ...shots(),
      program: program([
        { n: 1, verb: 'click', candidates: [testid], label: 'Add' },
        { n: 2, verb: 'fill', candidates: [testid], value: 'x', field: 'reminder' },
        { n: 3, verb: 'navigate', candidates: [], url: '/en/app/cart', cause: 'load' },
        { n: 4, verb: 'checkpoint', label: 'total', candidates: [testid], severity: 'blocking', screenshot: 'none', asserts: [{ kind: 'containsText', value: 'Total' }] }
      ])
    })
    assert.equal(result.outcome, 'passed')
    for (const step of result.steps) {
      for (const key of ['startedAt', 'actedAt', 'endedAt']) assert.equal(typeof step[key], 'number', `step ${step.n} ${key}`)
      assert.ok(step.startedAt <= step.actedAt && step.actedAt <= step.endedAt, `step ${step.n}: ${step.startedAt} ${step.actedAt} ${step.endedAt}`)
    }
    assert.ok(result.steps[0].startedAt < result.steps[0].actedAt, 'a click acts after finding its element')
    assert.ok(result.steps[0].endedAt <= result.steps[1].startedAt)
  })

  test('runProgram: no actedAt when the element never resolved', async () => {
    const page = fakePage({ nodes: {} })
    const result = await exec.runProgram({
      page, sleep: noSleep, now: ticking(), timeoutMs: 0, ...shots(),
      program: program([{ n: 1, verb: 'click', candidates: [testid] }])
    })
    const [step] = result.steps
    assert.equal(step.status, 'failed')
    assert.equal(typeof step.startedAt, 'number')
    assert.equal(typeof step.endedAt, 'number')
    assert.equal('actedAt' in step, false)
  })

  test('runProgram: skipped steps carry no times', async () => {
    const page = fakePage({ nodes: {} })
    const result = await exec.runProgram({
      page, sleep: noSleep, now: ticking(), timeoutMs: 0, ...shots(),
      program: program([{ n: 1, verb: 'click', candidates: [testid] }, { n: 2, verb: 'click', candidates: [testid] }])
    })
    const skipped = result.steps[1]
    assert.equal(skipped.status, 'skipped')
    for (const key of ['startedAt', 'actedAt', 'endedAt']) assert.equal(key in skipped, false, key)
  })

  test('runProgram: a refused navigate has no actedAt', async () => {
    const page = fakePage({ nodes: {} })
    const result = await exec.runProgram({
      page, sleep: noSleep, now: ticking(), ...shots(),
      program: program([{ n: 1, verb: 'navigate', candidates: [], url: 'https://evil.test/x', cause: 'load' }])
    })
    const [step] = result.steps
    assert.match(step.reason, /^refused/)
    assert.equal('actedAt' in step, false)
    assert.ok(step.startedAt <= step.endedAt)
  })

  test('runProgram: a start URL that is refused, or whose goto threw, is step 0 with times', async () => {
    const refused = await exec.runProgram({ page: fakePage(), sleep: noSleep, now: ticking(), ...shots(), program: program([], { startUrl: 'https://example.com/' }) })
    assert.equal(typeof refused.steps[0].startedAt, 'number')
    assert.equal(typeof refused.steps[0].endedAt, 'number')
    assert.equal('actedAt' in refused.steps[0], false)
    const page = fakePage()
    page.goto = async () => { throw new Error('net::ERR_CONNECTION_REFUSED') }
    const threw = await exec.runProgram({ page, sleep: noSleep, now: ticking(), ...shots(), program: program([]) })
    const [step] = threw.steps
    assert.ok(step.startedAt <= step.actedAt && step.actedAt <= step.endedAt)
  })
})

test('runProgram: evidence has consoleLog and context; responses, requests, console and network unchanged (Plan 14)', async () => {
  const page = fakePage({ nodes: { '[data-testid="a"]': { count: 1 } } })
  const context = { takenAt: 9, page: { url: APP, title: 'T', viewport: null } }
  const seenPages = []
  const program = { startUrl: '', steps: [{ n: 1, verb: 'click', label: 'Go', candidates: [testid] }] }
  const consoleNow = []
  const passed = await exec.runProgram({
    page, program, sleep: noSleep,
    pageContextImpl: async (p) => { seenPages.push(p); return context },
    consoleLogOptions: { now: () => 7 }
  })
  assert.equal(passed.outcome, 'passed', JSON.stringify(passed.steps))
  assert.deepEqual(Object.keys(passed.evidence).sort(), ['consoleLog', 'context', 'requests', 'responses'])
  assert.deepEqual(passed.evidence.consoleLog, { entries: [] })
  assert.deepEqual(passed.evidence.context, context)
  assert.deepEqual(seenPages, [page])

  // A console line during the run lands in its own list; a failed run keeps its console/network tail too.
  const failing = fakePage({ nodes: {} })
  const run = exec.runProgram({
    page: failing, program, sleep: noSleep, timeoutMs: 1,
    pageContextImpl: async () => context, consoleLogOptions: { now: () => 7 }
  })
  failing.emit('console', { type: () => 'error', text: () => 'kaboom', location: () => ({}), args: () => [] })
  const failed = await run
  assert.equal(failed.outcome, 'failed')
  assert.deepEqual(failed.evidence.consoleLog.entries.map((e) => [e.level, e.text]), [['error', 'kaboom']])
  assert.deepEqual(failed.evidence.console, [{ level: 'error', text: 'boom' }], 'the page tail is as before')
  assert.ok(Array.isArray(failed.evidence.network))
  assert.ok(Array.isArray(failed.evidence.responses) && Array.isArray(failed.evidence.requests))
  void consoleNow
})

describe('inputs in checkpoints (Plan 18, I16)', () => {
  const clockFor = (start = 0) => {
    const clock = { t: start, now: () => clock.t, sleep: async (ms) => { clock.t += ms } }
    return clock
  }
  const check = { n: 1, verb: 'checkpoint', rule: true, label: 'todo', note: '', severity: 'blocking', screenshot: 'none',
    then: [{ subject: { kind: 'var', name: 'todo' }, kind: 'equals', value: 'Get milk' }] }
  const run = (inputs) => {
    const clock = clockFor()
    return exec.runProgram({
      page: fakePage(), program: { startUrl: `${APP}/en`, steps: [check], ...(inputs ? { inputs } : {}) }, now: clock.now, sleep: clock.sleep, timeoutMs: 100, ...shots()
    })
  }

  test('a check on an input passes with the run\'s value and fails without one', async () => {
    assert.equal((await run({ todo: 'Get milk' })).steps[0].status, 'ok')
    assert.equal((await run({ todo: 'Other' })).steps[0].status, 'failed')
    const none = await run()
    assert.equal(none.steps[0].status, 'failed')
    assert.match(none.steps[0].reason, /todo couldn't be read/)
  })
})
