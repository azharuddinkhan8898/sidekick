// plugins/sidekick/extension/list-detect.test.js
// The list detector (Plan 11) needs a real DOM — layout for visibility, querySelectorAll for what a
// selector matches — so it runs in headless Chromium, loaded the way the extension loads it: selectors.js
// first, then list-detect.js, as plain scripts.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { chromium } = require('../cli/launch/playwright').getChromium()

const BOARDS_HTML = `<main><section data-testid="boards">
  <div class="card sc-a1b2 kLmNoP" data-testid="board-card"><h3>Weekly shop</h3><span class="badge">Pinned</span><b>$12</b></div>
  <div class="card sc-a1b2 xYzAbC" data-testid="board-card"><h3>Bread</h3><b>$4</b></div>
  <div class="card sc-a1b2 xYzAbC" data-testid="board-card"><h3>Pens &amp; Paper</h3><b>$6</b></div>
  <div class="card sc-a1b2 xYzAbC" data-testid="board-card" style="display:none"><h3>Hidden</h3></div>
</section></main>`

const NO_TESTID_HTML = `<main><section id="boards"><h2>Boards</h2>
  <div class="card sc-a1b2 kLmNoP"><h3>Weekly shop</h3><span class="badge" id="x">Pinned</span></div>
  <div class="card sc-a1b2 xYzAbC"><h3>Bread</h3></div>
</section></main>`

const TABS_HTML = `<main><div id="tabs">
  <section class="tab"><div class="card"><span class="badge">Pinned</span></div><div class="card"><span>Bread</span></div><div class="card"><span>Plus</span></div></section>
  <section class="tab"><div class="card"><span>A</span></div><div class="card"><span>B</span></div></section>
</div></main>`

describe('list-detect', () => {
  let browser
  let page
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })

  async function load(html) {
    if (page) await page.close()
    page = await browser.newPage()
    await page.setContent(`<!doctype html><html><body>${html}</body></html>`)
    for (const file of ['selectors.js', 'list-detect.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    }
  }

  test('clicking a badge finds the cards: narrowest level, visible items only', async () => {
    await load(BOARDS_HTML)
    const r = await page.evaluate(() => {
      const found = window.DEV_CHAT_LIST.detect(document.querySelector('.badge'), document)
      const level = found.levels[0]
      return { index: found.index, levels: found.levels.length, items: level.items.length, count: level.count, tag: level.tag, candidates: level.candidates,
        sameAsCards: level.items.every((el) => el.matches('[data-testid="board-card"]')) }
    })
    assert.equal(r.index, 0)
    assert.equal(r.items, 3)
    assert.equal(r.count, 3)
    assert.equal(r.tag, 'div')
    assert.equal(r.sameAsCards, true)
    assert.deepEqual(r.candidates[0], { kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' })
    assert.ok(r.candidates.some((c) => c.kind === 'path' && c.css.endsWith(' > div')))
  })

  test('the css candidate keeps shared classes and drops generated ones', async () => {
    await load(NO_TESTID_HTML)
    const r = await page.evaluate(() => window.DEV_CHAT_LIST.detect(document.querySelector('.badge'), document).levels[0])
    assert.equal(r.count, 2)
    assert.deepEqual(r.candidates, [{ kind: 'css', css: '#boards > div.card' }, { kind: 'path', css: '#boards > div' }])
  })

  test('every candidate matches every card', async () => {
    await load(BOARDS_HTML)
    const ok = await page.evaluate(() => {
      const level = window.DEV_CHAT_LIST.detect(document.querySelector('.badge'), document).levels[0]
      return level.candidates.every((c) => {
        const matched = [...document.querySelectorAll(c.css)]
        return level.items.every((el) => matched.includes(el))
      })
    })
    assert.equal(ok, true)
  })

  test('Wider moves up to the next repeated level', async () => {
    await load(TABS_HTML)
    const r = await page.evaluate(() => window.DEV_CHAT_LIST.detect(document.querySelector('.badge'), document).levels.map((l) => [l.count, l.items[0].tagName]))
    assert.deepEqual(r, [[3, 'DIV'], [2, 'SECTION']])
  })

  test('a lone element has no level', async () => {
    await load('<main><p id="only">hello</p></main>')
    const r = await page.evaluate(() => window.DEV_CHAT_LIST.detect(document.getElementById('only'), document).levels)
    assert.deepEqual(r, [])
  })

  test('candidatesWithin builds card-relative selectors and no id', async () => {
    await load(NO_TESTID_HTML)
    const r = await page.evaluate(() => {
      const card = document.querySelector('.card')
      return {
        candidates: window.DEV_CHAT_LIST.candidatesWithin(document.querySelector('.badge'), card),
        scoped: card.querySelectorAll(':scope > span').length
      }
    })
    assert.ok(r.candidates.some((c) => c.kind === 'text' && c.text === 'Pinned'), JSON.stringify(r.candidates))
    assert.ok(r.candidates.some((c) => c.kind === 'path' && c.css === ':scope > span' && c.unique === true), JSON.stringify(r.candidates))
    assert.ok(!r.candidates.some((c) => c.kind === 'id'))
    assert.equal(r.scoped, 1)
  })

  test('candidatesWithin keeps a testid, counted inside the card', async () => {
    await load('<main><div class="card"><span data-testid="badge">Pinned</span></div><div class="card"><span data-testid="badge">Pinned</span></div></main>')
    const r = await page.evaluate(() => window.DEV_CHAT_LIST.candidatesWithin(document.querySelector('[data-testid="badge"]'), document.querySelector('.card')))
    assert.deepEqual(r[0], { kind: 'testid', css: '[data-testid="badge"]', unique: true })
  })

  // A board card: the UI kit gives every Button aria-label="ui-button", so the accessible name repeats
  // three times in one card and replay rejected it as ambiguous.
  test('candidatesWithin counts role and text inside the card, and adds the visible text an aria-label hides', async () => {
    const card = (id) => `<div class="card" id="${id}"><button aria-label="ui-button">Edit Todo</button>` +
      `<button aria-label="ui-button">Delete Now</button><button aria-label="ui-button">Learn More</button></div>`
    await load(`<main>${card('TASK-1')}${card('TASK-2')}</main>`)
    const r = await page.evaluate(() => {
      const c = document.getElementById('TASK-1')
      return window.DEV_CHAT_LIST.candidatesWithin(c.querySelectorAll('button')[1], c)
    })
    const s = JSON.stringify(r)
    assert.ok(r.some((c) => c.kind === 'role' && c.name === 'ui-button' && c.unique === false), s)
    assert.ok(r.some((c) => c.kind === 'text' && c.text === 'ui-button' && c.unique === false), s)
    assert.ok(r.some((c) => c.kind === 'text' && c.text === 'Delete Now' && c.unique === true), s)
    assert.ok(r.some((c) => c.kind === 'path' && c.unique === true), s)
  })

  test('pairAttrs keeps the card\'s id and data-*, never data-dc-* or a child\'s (Plan 12, Review Focus 4)', async () => {
    await load('<main><div id="TASK-1" data-testid="todo-card-TASK-1" data-dc-ref="e3" class="c"><button data-board="TASK-1">x</button></div></main>')
    const r = await page.evaluate(() => window.DEV_CHAT_LIST.pairAttrs(document.getElementById('TASK-1')))
    assert.deepEqual(r, { id: 'TASK-1', 'data-testid': 'todo-card-TASK-1' })
    const raw = { id: 'TASK-1', 'data-testid': 'todo-card-TASK-1', 'data-dc-ref': 'e3', class: 'c' }
    assert.deepEqual(require('../bridge/pairing').cleanCardAttrs([raw])[0], r, 'the panel and the bridge keep the same attributes')
    await load(`<main><div ${Array.from({ length: 20 }, (_, i) => `data-a${i}="v"`).join(' ')} data-long="${'x'.repeat(300)}"></div></main>`)
    const many = await page.evaluate(() => window.DEV_CHAT_LIST.pairAttrs(document.querySelector('div')))
    assert.equal(Object.keys(many).length, 12)
  })

  // A board page: every card has its own test id (`todo-card-TASK-<id>`), and the grid sits next to the
  // tab bar in a wrapper that shares a class with it.
  const TODO_CARD = (id, ribbon = '') => `<div id="TASK-${id}" data-testid="todo-card-TASK-${id}" class="relative rounded">` +
    `<div class="hd">${ribbon}<b>$12</b></div><div class="bd">5 items</div></div>`
  const TODO_PAGE_HTML = `<main><div class="px-4 wrap"><div data-testid="todo-filter-tabs">All Work Home</div></div>` +
    `<div class="px-4 wrap"><div data-testid="board-list-section" id="grid">` +
    TODO_CARD(1, '<span class="ribbon">Pinned todo</span>') + TODO_CARD(2) + TODO_CARD(3) + `</div></div></main>`

  test('cards with their own test ids are one list, with a test-id prefix candidate first (board page)', async () => {
    await load(TODO_PAGE_HTML)
    const r = await page.evaluate(() => {
      const found = window.DEV_CHAT_LIST.detect(document.querySelector('.ribbon'), document)
      const level = found.levels[found.index]
      return { count: level.count, ids: level.items.map((el) => el.id), candidates: level.candidates }
    })
    assert.equal(r.count, 3)
    assert.deepEqual(r.ids, ['TASK-1', 'TASK-2', 'TASK-3'])
    assert.deepEqual(r.candidates[0], { kind: 'testid', css: '[data-testid="board-list-section"] > [data-testid^="todo-card-TASK-"]' })
  })

  test('different test ids are alike only when the elements share a class', async () => {
    await load('<main><div data-testid="a-1" class="card x"></div><div data-testid="a-2" class="card y"></div><div data-testid="b" class="z"></div></main>')
    const r = await page.evaluate(() => {
      const [a, b, c] = document.querySelectorAll('main > div')
      return [window.DEV_CHAT_LIST.alike(a, b), window.DEV_CHAT_LIST.alike(a, c)]
    })
    assert.deepEqual(r, [true, false])
  })

  test('clicking the grid looks inwards: its repeated children are the default level, Wider goes out', async () => {
    await load(TODO_PAGE_HTML)
    const r = await page.evaluate(() => {
      const found = window.DEV_CHAT_LIST.detect(document.getElementById('grid'), document)
      return { counts: found.levels.map((l) => l.count), index: found.index, ids: found.levels[found.index].items.map((el) => el.id) }
    })
    assert.deepEqual(r.ids, ['TASK-1', 'TASK-2', 'TASK-3'])
    assert.ok(r.index < r.counts.length - 1, `Wider is available: ${JSON.stringify(r)}`)
    assert.equal(r.counts[r.index + 1], 2, 'Wider is the tab bar + grid wrappers')
  })

  test('clicking a card keeps the card level even when the card has repeated parts inside', async () => {
    const card = (n) => `<div class="card"><div class="row">${n} a</div><div class="row">${n} b</div></div>`
    await load(`<main><section id="list">${card(1)}${card(2)}${card(3)}</section></main>`)
    const r = await page.evaluate(() => {
      const found = window.DEV_CHAT_LIST.detect(document.querySelector('.card'), document)
      return { count: found.levels[found.index].count, narrower: found.index > 0 ? found.levels[found.index - 1].count : null }
    })
    assert.equal(r.count, 3, 'the cards, not the rows inside the clicked card')
    assert.equal(r.narrower, 2, 'Narrower looks inwards at the rows')
  })

  test('utility classes inside a card don\'t win the default: a test-id level first, else the most items (real app, 65 of 72)', async () => {
    // Tailwind cards: the card's header and body share `flex`, so they look like a list of 2.
    const card = (id, ribbon = '') => `<div id="TASK-${id}" data-testid="todo-card-TASK-${id}" class="relative rounded">` +
      `<div class="flex p-6">${ribbon}<div class="flex col"><span class="h2">$</span><span class="h2">45</span></div></div>` +
      `<div class="flex py-4"><ul><li>Work</li><li>5 items</li><li>Call</li></ul></div></div>`
    await load(`<main><div class="px-4"><div data-testid="todo-filter-tabs">All</div></div><div class="px-4"><div data-testid="board-list-section">` +
      card(1, '<span class="ribbon">Pinned todo</span>') + card(2) + card(3) + '</div></div></main>')
    const r = await page.evaluate(() => {
      const L = window.DEV_CHAT_LIST
      return ['.ribbon', '.h2', 'li', '.py-4', '#TASK-1'].map((sel) => {
        const found = L.detect(document.querySelector(sel), document)
        return [sel, found.levels[found.index].count]
      })
    })
    assert.deepEqual(r, [['.ribbon', 3], ['.h2', 3], ['li', 3], ['.py-4', 3], ['#TASK-1', 3]])
  })

  test('with no test ids anywhere, the default is the level with the most items', async () => {
    const card = (n) => `<div class="card"><div class="row">${n} a</div><div class="row">${n} b</div></div>`
    await load(`<main><section id="list">${card(1)}${card(2)}${card(3)}${card(4)}</section></main>`)
    const r = await page.evaluate(() => {
      const found = window.DEV_CHAT_LIST.detect(document.querySelector('.row'), document)
      return { counts: found.levels.map((l) => l.count), chosen: found.levels[found.index].count }
    })
    assert.deepEqual(r, { counts: [2, 4], chosen: 4 })
  })

  // Plan 18 ruling 6: what the recorder keeps of the list an action happened in.
  test('rowHint: the clicked card\'s level, its row index, each row\'s lines and attrs, and the control within it', async () => {
    await load(TODO_PAGE_HTML.replace(/<b>\$12<\/b>/g, '<b>$12</b><button class="go">Delete Now</button>'))
    const hint = await page.evaluate(() => window.DEV_CHAT_LIST.rowHint(document.querySelectorAll('.go')[1], document))
    const level = hint.levels[hint.level]
    assert.equal(level.count, 3)
    assert.equal(level.index, 1)
    assert.deepEqual(level.rows.map((r) => r.attrs.id), ['TASK-1', 'TASK-2', 'TASK-3'])
    assert.ok(level.rows[1].lines.includes('5 items'), JSON.stringify(level.rows[1].lines))
    assert.ok(level.control.candidates.some((c) => c.kind === 'role' && c.name === 'Delete Now'), JSON.stringify(level.control))
    assert.ok(level.candidates.length > 0)
    assert.ok(hint.levels.length <= 3)
  })

  // Todo filter tabs: the clicked button is the row, so its own text names only that row and a control
  // built from it can never be found in another.
  test('rowHint: a clicked row is its own control, and text only that row has is not unique', async () => {
    await load('<main><div class="tabs"><button class="t"><span>All</span></button><button class="t"><span>Active</span></button>' +
      '<button class="t"><span>Done</span></button></div></main>')
    const level = await page.evaluate(() => {
      const hint = window.DEV_CHAT_LIST.rowHint(document.querySelectorAll('button.t')[1], document)
      return hint.levels[hint.level]
    })
    const s = JSON.stringify(level.control)
    assert.equal(level.count, 3)
    assert.deepEqual(level.control.candidates[0], { kind: 'css', css: ':scope', unique: true }, s)
    assert.ok(level.control.candidates.some((c) => c.kind === 'text' && c.text === 'Active' && c.unique === false), s)
  })

  test('rowHint: a control shared by every row stays unique', async () => {
    await load(TODO_PAGE_HTML.replace(/<b>\$12<\/b>/g, '<b>$12</b><button class="go">Delete Now</button>'))
    const control = await page.evaluate(() => {
      const hint = window.DEV_CHAT_LIST.rowHint(document.querySelectorAll('.go')[1], document)
      return hint.levels[hint.level].control.candidates
    })
    assert.ok(control.some((c) => c.kind === 'text' && c.text === 'Delete Now' && c.unique === true), JSON.stringify(control))
    assert.ok(!control.some((c) => c.css === ':scope'), 'not the row itself')
  })

  // A todo app: the Active tab renders a section per group (Groceries, Travel), each its own
  // data-testid="todos-list", while Done renders one. A path to "the 2nd section" found nothing on
  // Done; the shared test id names every section's rows.
  const SECTIONS_HTML = (sections) => '<main>' + sections.map((names) => `<div class="sec"><h2>Group</h2><div data-testid="todos-list">` +
    names.map((n) => `<div class="pt-8"><h3>${n}</h3><button data-testid="plus-button">plus</button></div>`).join('') + '</div></div>').join('') + '</main>'

  test('rowHint: a row list whose container test id repeats spans every section, for item steps only', async () => {
    await load(SECTIONS_HTML([['Get milk', 'Get bread', 'Get eggs'], ['Book flights', 'trip packing 3 bags']]))
    const r = await page.evaluate(() => {
      const plus = document.querySelectorAll('[data-testid="plus-button"]')[3]
      const hint = window.DEV_CHAT_LIST.rowHint(plus, document)
      const found = window.DEV_CHAT_LIST.detect(plus, document)
      return { level: hint.levels[hint.level], detected: found.levels[found.index].candidates }
    })
    assert.deepEqual(r.level.candidates[0], { kind: 'testid', css: '[data-testid="todos-list"] > div', spans: 2 }, JSON.stringify(r.level.candidates))
    assert.equal(r.level.count, 5)
    assert.equal(r.level.index, 3)
    assert.deepEqual(r.level.rows.map((row) => row.lines[0]), ['get milk', 'get bread', 'get eggs', 'book flights', 'trip packing 3 bags'])
    assert.ok(r.level.control.candidates.some((c) => c.css === '[data-testid="plus-button"]' && c.unique === true), JSON.stringify(r.level.control))
    assert.ok(!r.detected.some((c) => c.css === '[data-testid="todos-list"] > div'), 'For each lists keep their one section')
  })

  test('rowHint: one section keeps its own list', async () => {
    await load(SECTIONS_HTML([['Water plants', 'Feed the cat']]))
    const level = await page.evaluate(() => {
      const hint = window.DEV_CHAT_LIST.rowHint(document.querySelectorAll('[data-testid="plus-button"]')[1], document)
      return hint.levels[hint.level]
    })
    assert.equal(level.count, 2)
    assert.ok(!level.candidates.some((c) => c.spans), JSON.stringify(level.candidates))
  })

  test('rowHint: 200 rows at most; an element outside any list has none', async () => {
    await load(`<main><ul>${Array.from({ length: 250 }, (_, i) => `<li><span>Todo ${i}</span><button>plus</button></li>`).join('')}</ul><button id="lone">x</button></main>`)
    const r = await page.evaluate(() => {
      const hint = window.DEV_CHAT_LIST.rowHint(document.querySelectorAll('li button')[3], document)
      const level = hint.levels[hint.level]
      return { rows: level.rows.length, count: level.count, index: level.index, lone: window.DEV_CHAT_LIST.rowHint(document.getElementById('lone'), document) }
    })
    assert.equal(r.rows, 200)
    assert.equal(r.count, 250)
    assert.equal(r.index, 3)
    assert.equal(r.lone, null)
  })

  test('rowHint lines are rowLinesOf(innerText): the recorder and the matcher read rows alike (drift guard)', async () => {
    const { rowLinesOf } = require('../bridge/row-match')
    await load(`<main>
      <div class="row"><h3>Get\u00a0milk</h3><b>$10.00</b><button>+</button></div>
      <div class="row"><h3>Pack   for trip</h3><p></p><p>  </p><b>$15</b><button>+</button></div>
      <div class="row">${Array.from({ length: 15 }, (_, i) => `<p>Line ${i} ${'x'.repeat(90)}</p>`).join('')}<button>+</button></div>
    </main>`)
    const r = await page.evaluate(() => {
      const hint = window.DEV_CHAT_LIST.rowHint(document.querySelector('.row button'), document)
      const rows = hint.levels[hint.level].rows
      return { lines: rows.map((row) => row.lines), clipped: rows.map((row) => Boolean(row.clipped)), texts: Array.from(document.querySelectorAll('.row')).map((el) => el.innerText) }
    })
    const { rowsClipped } = require('../bridge/row-match')
    assert.deepEqual(r.lines, r.texts.map(rowLinesOf))
    assert.deepEqual(r.clipped, r.texts.map(rowsClipped))
    assert.deepEqual(r.clipped, [false, false, true])
    assert.equal(r.lines[2].length, 12)
    assert.deepEqual(r.lines[0], ['get milk', '$10.00+'], 'NBSP is a space; inline elements share a line')
  })

  // A todo list's All / Active / Done tabs share a dozen Tailwind classes, so a class selector naming
  // them all can run past 300 characters; the bridge
  // caps a list selector at 300 and dropped the whole level, and the form only offered two wide boxes.
  test('Tailwind tabs: the class candidate uses the fewest shared classes, and the level survives the bridge', async () => {
    const UTIL = 'tab-button hover:border-b-4 hover:border-amber-100 pb-2 focus-visible:border-amber-100 ' +
      'focus-visible:rounded focus-visible:border-2 focus-visible:outline-none flex px-8 items-center z-10'
    const tab = (name, active) => `<button type="button" class="${active ? UTIL.replace('pb-2', 'pb-2 border-b-4 border-amber-100') : UTIL}">` +
      `<img alt="image" src=""><span class="ml-5 text-stone-100">${name}</span></button>`
    await load('<div><div><div><div class="mx-4 mb-10"><div class="todo-navigation-bar">' +
      '<div class="bg-slate-100 py-2" data-testid="tabs-default"><div class="flex relative" data-testid="tabs-default">' +
      `<span class="tab-underline"></span>${tab('All', true)}${tab('Active')}${tab('Done')}</div></div></div></div>` +
      '<div class="mx-4 mb-10"><p>Terms and conditions</p></div></div></div></div>')
    const hint = await page.evaluate(() => {
      const data = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Active')
      return window.DEV_CHAT_LIST.rowHint(data, document)
    })
    const buttons = hint.levels[hint.level]
    assert.equal(buttons.count, 3)
    assert.equal(buttons.tag, 'button')
    assert.equal(buttons.index, 1)
    assert.deepEqual(buttons.rows.map((r) => r.lines), [['all'], ['active'], ['done']])
    const css = buttons.candidates.find((c) => c.kind === 'css')
    assert.ok(css && css.css.endsWith(' > button.tab-button'), css && css.css)
    const kept = require('../bridge/rules').normaliseListHint(hint)
    assert.equal(kept.levels[kept.level].count, 3, 'the bridge keeps the tab level')
  })

  test('looksGenerated', async () => {
    await load('<p></p>')
    const r = await page.evaluate(() => ['sc-a1b2', 'css-1x2y', 'TodoCard__Wrapper-sc-1x2y3z', 'kLmNoP', 'card', 'board-card', 'rounded-lg', 'p-4', 'Card']
      .map((c) => window.DEV_CHAT_LIST.looksGenerated(c)))
    assert.deepEqual(r, [true, true, true, true, false, false, false, false, false])
  })
})
