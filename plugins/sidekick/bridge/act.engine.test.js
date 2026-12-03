// plugins/sidekick/bridge/act.engine.test.js
// The parts of fast control only a real engine can settle: what checkVisibility says, whether a stamped
// attribute survives, what Playwright actually reports when something covers a button.
// Needs Sidekick's Playwright (`sidekick setup-browser`, or SIDEKICK_PLAYWRIGHT) — no server, no auth, no extension.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const { chromium } = require('../cli/launch/playwright').getChromium()
const snapshot = require('./snapshot')
const { createRefTable, resolveRef } = require('./refs')
const act = require('./act')
// These tests predate session origins; they describe the app session they were written against.
require('./session-origins').configure({ origins: ['http://local.todoapp.test:3000'], assetOrigins: ['http://localhost:3001'] })

let browser
let page
before(async () => {
  browser = await chromium.launch({ headless: true })
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
})
after(async () => {
  await browser.close()
})

const walk = (args = {}) => page.evaluate(snapshot.walk, {
  max: snapshot.MAX_ENTRIES, nameMax: snapshot.NAME_MAX, valueMax: snapshot.VALUE_MAX, ...args
})

const WALK_FIXTURE = `<!doctype html><html><body>
  <h1>Overview</h1>
  <a href="/board" aria-current="page">Board</a>
  <button data-testid="pay">Pay now</button>
  <label for="pc">Due date</label><input id="pc" value="2026">
  <input type="password" aria-label="Password" value="hunter2">
  <button style="display:none">Hidden one</button>
  <div style="visibility:hidden"><button>Invisible one</button></div>
  <div id="dev-chat-host"><button>Panel button</button></div>
  <section id="box"><button>Inside box</button></section>
  <div style="height:3000px"></div>
  <button id="far">Far away</button>
</body></html>`

describe('snapshot walk in a real engine', () => {
  before(async () => {
    await page.setContent(WALK_FIXTURE)
  })

  test('lists what can be acted on, and nothing hidden or belonging to the panel', async () => {
    const snap = await walk()
    assert.deepEqual(snap.entries.map((entry) => entry.name),
      ['Overview', 'Board', 'Pay now', 'Due date', 'Password', 'Inside box', 'Far away'])
    assert.equal(snap.total, 7)
  })

  test('roles, levels, values and flags come from the DOM', async () => {
    const byName = Object.fromEntries((await walk()).entries.map((entry) => [entry.name, entry]))
    assert.equal(byName.Overview.role, 'heading')
    assert.equal(byName.Overview.level, 1)
    assert.deepEqual(byName.Board.flags, ['current'])
    assert.equal(byName['Due date'].role, 'textbox')
    assert.equal(byName['Due date'].value, '2026')
    assert.equal(byName.Password.valueHidden, true)
    assert.equal(byName.Password.value, undefined, 'a password value never leaves the page')
    assert.ok(byName['Far away'].flags.includes('offscreen'))
  })

  test('refs are stable across walks, and a new node gets a new number', async () => {
    const first = await walk()
    const second = await walk()
    assert.deepEqual(second.entries.map((entry) => entry.ref), first.entries.map((entry) => entry.ref))
    await page.evaluate(() => {
      const b = document.createElement('button')
      b.textContent = 'Brand new'
      document.querySelector('#box').appendChild(b)
    })
    const third = await walk()
    const fresh = third.entries.find((entry) => entry.name === 'Brand new')
    const highest = Math.max(...first.entries.map((entry) => Number(entry.ref.slice(1))))
    assert.equal(fresh.ref, `e${highest + 1}`)
  })

  test('the testid candidate comes first and is known to be unique', async () => {
    const pay = (await walk()).entries.find((entry) => entry.name === 'Pay now')
    assert.deepEqual(pay.candidates[0], { kind: 'testid', css: '[data-testid="pay"]', unique: true })
    assert.ok(pay.candidates.some((c) => c.kind === 'role' && c.role === 'button' && c.name === 'Pay now'))
  })

  test('within narrows to a subtree; a within that matches nothing says so', async () => {
    const inside = await walk({ within: '#box' })
    assert.ok(inside.entries.every((entry) => ['Inside box', 'Brand new'].includes(entry.name)))
    const missing = await walk({ within: 'e999' })
    assert.equal(missing.withinMissing, true)
  })
})

// A todos page, reduced: each card's +/- and quantity field have
// the same name as every other card's.
const CARDS_FIXTURE = `<!doctype html><html><body>
  <h1>All todos</h1>
  <div class="card"><p>Pack for the beach</p><p>$4.00</p>
    <div><button aria-label="minus">-</button><input aria-label="input" value="0"><button aria-label="plus">+</button></div></div>
  <div class="card"><p>Trip packing list (2 bags)</p><p>$20.00</p>
    <div><button aria-label="minus">-</button><input aria-label="input" value="0"><button aria-label="plus">+</button></div></div>
  <button>Pay now</button>
</body></html>`

describe('snapshot names the card a repeated control sits in', () => {
  before(async () => {
    await page.setContent(CARDS_FIXTURE)
  })

  test('repeated names get the card they belong to; a unique name gets nothing', async () => {
    const snap = await walk()
    const plus = snap.entries.filter((entry) => entry.name === 'plus')
    assert.deepEqual(plus.map((entry) => entry.near), ['Pack for the beach', 'Trip packing list (2 bags)'])
    const inputs = snap.entries.filter((entry) => entry.name === 'input')
    assert.deepEqual(inputs.map((entry) => entry.near), ['Pack for the beach', 'Trip packing list (2 bags)'])
    assert.equal(snap.entries.find((entry) => entry.name === 'Pay now').near, undefined)
    assert.equal(snap.entries.find((entry) => entry.name === 'All todos').near, undefined)
    assert.match(snapshot.formatEntry(plus[1]), /button "plus" in "Trip packing list \(2 bags\)"$/)
  })
})

describe('eval in a real engine', () => {
  test('$ref reads the element a snapshot ref names, and a trailing // comment is harmless', async () => {
    await page.setContent(CARDS_FIXTURE)
    const snap = await walk()
    const pay = snap.entries.find((entry) => entry.name === 'Pay now')
    assert.equal(await page.evaluate(act.evalSource(`$ref('${pay.ref}').innerText // read the button`)), 'Pay now')
    assert.equal(await page.evaluate(act.evalSource("$ref('e99999')")), null)
  })
})

describe('refs in a real engine', () => {
  test('a ref survives React-style node replacement through its fallback, and is re-stamped', async () => {
    await page.setContent(WALK_FIXTURE)
    const table = createRefTable()
    const snap = await walk()
    table.remember(snap.entries)
    const pay = snap.entries.find((entry) => entry.name === 'Pay now')

    await page.evaluate(() => {
      const old = document.querySelector('[data-testid="pay"]')
      const fresh = old.cloneNode(true)
      fresh.removeAttribute('data-dc-ref')
      old.replaceWith(fresh)
    })

    const hit = await resolveRef(page, table, pay.ref)
    assert.equal(hit.ok, true)
    assert.equal(hit.resolvedBy, 'fallback')
    assert.equal(await page.getAttribute('[data-testid="pay"]', 'data-dc-ref'), pay.ref)
    const again = await resolveRef(page, table, pay.ref)
    assert.equal(again.resolvedBy, 'ref', 'the next lookup takes the fast path')
  })
})

const BLOCK_FIXTURE = `<!doctype html><html><body>
  <div style="position:relative"><button id="cov">Covered</button><div class="veil" style="position:absolute;inset:0"></div></div>
  <div style="position:relative"><button id="cov2">Under panel</button><div id="dev-chat-host" style="position:absolute;inset:0"></div></div>
  <button class="dup">One</button><button class="dup">Two</button><button class="dup">Three</button><button class="dup">Four</button>
  <input id="pc" aria-label="Postal code">
</body></html>`

describe('fail fast in a real engine', () => {
  before(async () => {
    await page.setContent(BLOCK_FIXTURE)
  })

  test('a covered button fails in under 2s and names what covers it', async () => {
    const ctx = act.createActContext(page)
    const started = Date.now()
    const out = await act.perform(ctx, { verb: 'click', target: '#cov' })
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`)
    assert.equal(out.ok, false)
    // Playwright's element preview drops style attributes — captured 2026-10-08
    assert.equal(out.blockedBy, '<div class="veil">')
  })

  test('the panel in the way is named, with the way out', async () => {
    const out = await act.perform(act.createActContext(page), { verb: 'click', target: '#cov2' })
    assert.equal(out.hint, act.PANEL_HINT)
  })

  test('an ambiguous selector offers refs that then work', async () => {
    const ctx = act.createActContext(page)
    const out = await act.perform(ctx, { verb: 'click', target: '.dup' })
    assert.equal(out.reason, 'ambiguous: 4 matches')
    assert.equal(out.refs.length, 3)
    const pick = await act.perform(ctx, { verb: 'click', target: out.refs[1] })
    assert.equal(pick.ok, true)
  })

  test('type fills the field', async () => {
    const out = await act.perform(act.createActContext(page), { verb: 'type', target: '#pc', text: '2026-12-01' })
    assert.equal(out.ok, true)
    assert.equal(await page.inputValue('#pc'), '2026-12-01')
  })

  test('a target that never appears fails at the resolve budget', async () => {
    const ctx = act.createActContext(page, { resolveBudgetMs: 400 })
    const started = Date.now()
    const out = await act.perform(ctx, { verb: 'click', target: 'text=Not on this page' })
    assert.match(out.reason, /^not found within 0\.4s/)
    assert.ok(Date.now() - started < 1500)
  })
})

const APP = 'http://local.todoapp.test:3000'
const STATE_FIXTURE = `<!doctype html><html><head><title>Start</title></head><body>
  <button id="add" onclick="const b=document.createElement('button');b.textContent='Confirm payment';document.body.appendChild(b)">Add</button>
  <button id="go" onclick="history.pushState({}, '', '/next');document.title='Next'">Go</button>
  <button id="slow" onclick="fetch('/api/slow').then(()=>{const b=document.createElement('button');b.textContent='Loaded';document.body.appendChild(b)})">Slow</button>
  <button id="oops" onclick="setTimeout(()=>{throw new Error('kaboom')})">Oops</button>
</body></html>`

describe('post-action state in a real engine', () => {
  before(async () => {
    await page.route(`${APP}/**`, async (route) => {
      if (route.request().url().endsWith('/api/slow')) {
        await new Promise((r) => setTimeout(r, 400))
        return route.fulfill({ status: 200, body: '{}', contentType: 'application/json' })
      }
      return route.fulfill({ status: 200, body: STATE_FIXTURE, contentType: 'text/html' })
    })
  })
  after(async () => {
    await page.unroute(`${APP}/**`)
  })

  test('a click that adds a button reports it as a + line', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    await act.takeSnapshot(ctx)
    const out = await act.actWithState(ctx, { verb: 'click', target: '#add' })
    assert.equal(out.state.snapshot.kind, 'diff')
    assert.ok(out.state.snapshot.changes.some((c) => c.op === '+' && c.entry.name === 'Confirm payment'))
  })

  test('a client-side route change is a navigation with a full snapshot', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    await act.takeSnapshot(ctx)
    const out = await act.actWithState(ctx, { verb: 'click', target: '#go' })
    assert.equal(out.state.navigated, true)
    assert.equal(out.state.url, `${APP}/next`)
    assert.equal(out.state.title, 'Next')
    assert.equal(out.state.snapshot.kind, 'full')
  })

  test('the state waits for the request a click set off', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    await act.takeSnapshot(ctx)
    const out = await act.actWithState(ctx, { verb: 'click', target: '#slow' })
    assert.equal(out.state.settled, true)
    assert.ok(out.state.snapshot.changes.some((c) => c.entry.name === 'Loaded'), 'the button the response added is in the diff')
  })

  test('an error the click caused is in the state', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    const out = await act.actWithState(ctx, { verb: 'click', target: '#oops' })
    assert.ok(out.state.errors.some((e) => /kaboom/.test(e)))
  })

  test('navigate through the pin lands and returns a full snapshot', async () => {
    const ctx = act.createActContext(page)
    const out = await act.actWithState(ctx, { verb: 'navigate', url: '/start' })
    assert.equal(out.ok, true)
    assert.equal(out.state.snapshot.kind, 'full')
    assert.ok(out.state.snapshot.snap.entries.some((e) => e.name === 'Add'))
  })

  test('a batch runs end to end and returns one state', async () => {
    const ctx = act.createActContext(page)
    const out = await act.runBatch(ctx, [
      { verb: 'navigate', url: '/start' },
      { verb: 'click', target: '#add' },
      { verb: 'waitFor', target: 'text=Confirm payment' },
      { verb: 'click', target: 'text=Confirm payment' }
    ])
    assert.equal(out.ok, true, JSON.stringify(out.steps))
    assert.equal(out.state.snapshot.kind, 'full', 'the batch navigated, so the end state is whole')
  })

  // Review Focus 2: a ref from the old document must not land on a look-alike in the new one.
  test('a ref from before a full page load is stale afterwards', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    const snap = await act.takeSnapshot(ctx)
    const add = snap.entries.find((e) => e.name === 'Add')
    await page.goto(`${APP}/start`) // same page, new document: same names, no stamps, no refs
    const out = await act.perform(ctx, { verb: 'click', target: add.ref })
    assert.equal(out.ok, false)
    assert.match(out.reason, /stale ref/)
  })
  // Final review, Important 1: a new document restarts window.__dcRefSeq, so without a launcher-side
  // floor the first snapshot of the new page re-issues e1, e2, … and an old ref resolves by stamp onto
  // whatever got its number.
  test('refs are never reused after a full load, even once the new page is snapshotted', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    const before = await act.takeSnapshot(ctx)
    const add = before.entries.find((e) => e.name === 'Add')
    await page.goto(`${APP}/start`)
    const after = await act.takeSnapshot(ctx)
    const oldMax = Math.max(...before.entries.map((e) => Number(e.ref.slice(1))))
    assert.ok(after.entries.every((e) => Number(e.ref.slice(1)) > oldMax), JSON.stringify(after.entries.map((e) => e.ref)))
    const out = await act.perform(ctx, { verb: 'click', target: add.ref })
    assert.equal(out.ok, false)
    assert.match(out.reason, /stale ref/)
  })

  // Final review, Important 2: client-side route change, same-named button on the new route.
  test('a ref from the previous route does not fall back onto a look-alike on the new one', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    await page.evaluate(() => {
      const b = document.createElement('button')
      b.textContent = 'Continue'
      b.onclick = () => {
        history.pushState({}, '', '/step-two')
        b.remove()
        const next = document.createElement('button')
        next.textContent = 'Continue'
        document.body.appendChild(next)
      }
      document.body.appendChild(b)
    })
    const snap = await act.takeSnapshot(ctx)
    const cont = snap.entries.find((e) => e.name === 'Continue')
    assert.equal((await act.perform(ctx, { verb: 'click', target: cont.ref })).ok, true)
    const again = await act.perform(ctx, { verb: 'click', target: cont.ref })
    assert.equal(again.ok, false)
    assert.match(again.reason, /stale ref/)
  })

  // Final review, Important 3: a vanished "Pay" must not become "Pay $34 now".
  test('a role fallback does not match a longer name that contains it', async () => {
    const ctx = act.createActContext(page)
    await page.goto(`${APP}/start`)
    await page.evaluate(() => {
      for (const label of ['Pay', 'Pay $34 now']) {
        const b = document.createElement('button')
        b.textContent = label
        document.body.appendChild(b)
      }
    })
    const snap = await act.takeSnapshot(ctx)
    const pay = snap.entries.find((e) => e.name === 'Pay')
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Pay').remove())
    const out = await act.perform(ctx, { verb: 'click', target: pay.ref })
    assert.equal(out.ok, false)
    assert.match(out.reason, /stale ref/)
  })
  // With a separate dev asset server (:3001 here), a route change first downloads its code chunk from it, and only then renders and fetches. Settle watched :3000 alone, so the state
  // came back with the header and nav but none of the new page's content.
  test('the state waits for a route chunk from the asset server and the render after it', async () => {
    await page.route('http://localhost:3001/**', async (route) => {
      await new Promise((r) => setTimeout(r, 700))
      return route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: "setTimeout(() => { const h = document.createElement('h2'); h.textContent = 'Loaded route'; document.body.appendChild(h) }, 50)"
      })
    })
    try {
      const ctx = act.createActContext(page)
      await page.goto(`${APP}/start`)
      await page.evaluate(() => {
        const b = document.createElement('button')
        b.textContent = 'Lazy route'
        b.onclick = () => {
          history.pushState({}, '', '/lazy')
          const s = document.createElement('script')
          s.src = 'http://localhost:3001/static/js/lazy.chunk.js'
          document.head.appendChild(s)
        }
        document.body.appendChild(b)
      })
      const snap = await act.takeSnapshot(ctx)
      const lazy = snap.entries.find((e) => e.name === 'Lazy route')
      const out = await act.actWithState(ctx, { verb: 'click', target: lazy.ref })
      assert.equal(out.state.navigated, true)
      assert.ok(out.state.snapshot.snap.entries.some((e) => e.name === 'Loaded route'),
        JSON.stringify(out.state.snapshot.snap.entries.map((e) => e.name)))
    } finally {
      await page.unroute('http://localhost:3001/**')
    }
  })
})
