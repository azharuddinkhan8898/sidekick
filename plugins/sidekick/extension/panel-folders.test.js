// plugins/sidekick/extension/panel-folders.test.js
// Plan 20's panel flows, run for real like panel-rows.test.js: the content scripts in manifest order in a
// headless page, a fake `chrome.runtime` answering bridgeCall from a table. Folders in the recordings list
// (spec §5.2): make, rename, delete, open and close, Move to…, ↑ ↓.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { chromium } = require('../cli/launch/playwright').getChromium()
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))
const ISOLATED = MANIFEST.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js

const FAKE_CHROME = (stored) => {
  window.__sent = []
  window.__reply = {}
  window.__stored = stored || {}
  window.__storageSets = []
  const listeners = []
  window.__portEmit = (msg) => listeners.forEach((fn) => fn(msg))
  const port = {
    onMessage: { addListener: (fn) => listeners.push(fn), removeListener: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      window.__sent.push(JSON.parse(JSON.stringify(msg)))
      const answer = window.__reply[msg.type]
      if (!answer) return
      const res = typeof answer === 'function' ? answer(msg.body) : answer
      setTimeout(() => window.__portEmit({ type: `${msg.type}-result`, reqId: msg.reqId, ok: res.ok !== false, status: res.status || 200, body: res.body || {} }), 0)
    }
  }
  const pick = (keys) => {
    const names = keys == null ? Object.keys(window.__stored) : [].concat(typeof keys === 'object' && !Array.isArray(keys) ? Object.keys(keys) : keys)
    return Object.fromEntries(names.filter((k) => k in window.__stored).map((k) => [k, window.__stored[k]]))
  }
  window.chrome = {
    runtime: { connect: () => port, onMessage: { addListener: () => {} }, sendMessage: () => {} },
    storage: {
      local: {
        get: (keys, cb) => { const got = pick(keys); if (cb) cb(got); return Promise.resolve(got) },
        set: (items, cb) => { window.__storageSets.push(JSON.parse(JSON.stringify(items))); Object.assign(window.__stored, items); if (cb) cb(); return Promise.resolve() }
      },
      session: { get: (keys, cb) => cb && cb({}), set: () => {} }
    },
    downloads: { download: () => {} }
  }
}

// F holds [b, a]; X is at the top level.
const LIST = {
  body: {
    recordings: [
      { id: 'r_x', name: 'X', steps: 1, checks: 0, lastRun: null, folderId: null },
      { id: 'r_a', name: 'A', steps: 2, checks: 0, lastRun: null, folderId: 'f_1' },
      { id: 'r_b', name: 'B', steps: 3, checks: 0, lastRun: null, folderId: 'f_1' }
    ],
    folders: [{ id: 'f_1', name: 'F', recordingIds: ['r_b', 'r_a'], lastRun: null }],
    launcher: true,
    inFlight: []
  }
}

describe('folders in the panel\'s list (Plan 20)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })

  async function boot({ stored } = {}) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME, stored || {})
    await page.evaluate((list) => {
      window.__reply['recordings-list'] = list
      for (const type of ['folder-create', 'folder-rename', 'folder-delete', 'recording-move', 'folder-order']) window.__reply[type] = { body: { ok: true } }
    }, LIST)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate(() => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [], recording: { active: false } }))
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForSelector(shadow('[data-folder-id="f_1"]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t).map((m) => m.body), type)
  const lists = () => page.evaluate(() => window.__sent.filter((m) => m.type === 'recordings-list').length)
  const until = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 3000 })

  test('＋ Folder asks for a name, makes the folder, and lists again', async () => {
    await boot()
    const before = await lists()
    await page.click(shadow('[data-new-folder]'))
    await page.fill(shadow('[data-el="prompt-value"]'), 'Payments')
    await page.click(shadow('[data-prompt-ok]'))
    await until(() => window.__sent.some((m) => m.type === 'folder-create'))
    assert.deepEqual(await sent('folder-create'), [{ name: 'Payments' }])
    await until((n) => window.__sent.filter((m) => m.type === 'recordings-list').length > n, before)
  })

  test('✎ renames a folder', async () => {
    await boot()
    await page.click(shadow('[data-folder-rename="f_1"]'))
    assert.equal(await page.inputValue(shadow('[data-el="prompt-value"]')), 'F')
    await page.fill(shadow('[data-el="prompt-value"]'), 'G')
    await page.click(shadow('[data-prompt-ok]'))
    await until(() => window.__sent.some((m) => m.type === 'folder-rename'))
    assert.deepEqual(await sent('folder-rename'), [{ id: 'f_1', name: 'G' }])
  })

  test('✕ on a folder of 2 asks; Delete folder only keeps its recordings, the red button takes them', async () => {
    await boot()
    await page.click(shadow('[data-folder-delete="f_1"]'))
    assert.match(await page.textContent(shadow('.cpmodal')), /It holds 2 recordings\./)
    await page.click(shadow('[data-folder-delete-only]'))
    await until(() => window.__sent.some((m) => m.type === 'folder-delete'))
    await page.click(shadow('[data-folder-delete="f_1"]'))
    await page.click(shadow('[data-folder-delete-all]'))
    await until(() => window.__sent.filter((m) => m.type === 'folder-delete').length === 2)
    assert.deepEqual(await sent('folder-delete'), [{ id: 'f_1', withRecordings: false }, { id: 'f_1', withRecordings: true, recordingIds: ['r_b', 'r_a'] }])
  })

  test('Move to… puts a top-level recording in a folder, and one in a folder back at the top level', async () => {
    await boot()
    await page.click(shadow('[data-move-menu="r_x"]'))
    await page.click(shadow('[data-move-to="f_1"]'))
    await until(() => window.__sent.some((m) => m.type === 'recording-move'))
    await page.click(shadow('[data-move-menu="r_a"]'))
    await page.click(shadow('[data-move-to=""]'))
    await until(() => window.__sent.filter((m) => m.type === 'recording-move').length === 2)
    assert.deepEqual(await sent('recording-move'), [{ id: 'r_x', folderId: 'f_1' }, { id: 'r_a', folderId: null }])
  })

  test('↓ on the folder\'s first recording swaps it with the next', async () => {
    await boot()
    await page.click(shadow('[data-move-down="r_b"]'))
    await until(() => window.__sent.some((m) => m.type === 'folder-order'))
    assert.deepEqual(await sent('folder-order'), [{ id: 'f_1', recordingIds: ['r_a', 'r_b'] }])
    await page.click(shadow('[data-move-up="r_a"]'))
    await until(() => window.__sent.filter((m) => m.type === 'folder-order').length === 2)
    assert.deepEqual((await sent('folder-order'))[1], { id: 'f_1', recordingIds: ['r_a', 'r_b'] })
  })

  test('a click on a folder\'s head closes it and remembers that; a new panel opens it closed', async () => {
    await boot()
    assert.ok(await page.$(shadow('[data-run="r_a"]')))
    await page.click(shadow('[data-folder-toggle="f_1"]'))
    await until(() => !document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-run="r_a"]'))
    assert.deepEqual(await page.evaluate(() => window.__storageSets), [{ closedFolders: ['f_1'] }])
    await boot({ stored: { closedFolders: ['f_1'] } })
    assert.equal(await page.$(shadow('[data-run="r_a"]')), null)
    assert.match(await page.textContent(shadow('[data-folder-toggle="f_1"]')), /▸/)
  })
})

// Plan 20 (rulings 13, 14): drag and drop in the list, and the save card's folder.
describe('dragging recordings, and saving into a folder (Plan 20)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })
  // F holds a, b, c; G is empty; x is at the top level.
  const DND_LIST = {
    body: {
      recordings: ['x', 'a', 'b', 'c'].map((id) => ({ id: `r_${id}`, name: id.toUpperCase(), steps: 1, checks: 0, lastRun: null, folderId: id === 'x' ? null : 'F' })),
      folders: [{ id: 'F', name: 'F', recordingIds: ['r_a', 'r_b', 'r_c'], lastRun: null }, { id: 'G', name: 'G', recordingIds: [], lastRun: null }],
      launcher: true,
      inFlight: [{ n: 1, verb: 'click', target: { text: 'Go', candidates: [] } }],
      inFlightInputs: []
    }
  }

  async function boot({ recording = false } = {}) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME, {})
    await page.evaluate((list) => {
      window.__reply['recordings-list'] = list
      window.__reply['recording-move'] = { body: { ok: true } }
    }, DND_LIST)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate((on) => window.__portEmit({
      type: 'snapshot', status: 'idle', messages: [], recording: on ? { active: true, steps: 1, checks: 0 } : { active: false }, recordingHere: on
    }), recording)
    if (recording) { await page.waitForSelector(shadow('[data-record-stop]')); return }
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForSelector(shadow('[data-folder-id="F"]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t).map((m) => m.body), type)
  const marks = () => page.evaluate(() => [...document.getElementById('dev-chat-host').shadowRoot.querySelectorAll('.drop-into, .drop-before, .drop-after, .drop-top')].map((el) => el.className))
  const row = (id) => shadow(`.reclist-row[data-recording-id="${id}"]`)
  // A real drag with the mouse: down on the source, two moves onto the target (at `fy` of its height),
  // `during` read while held, then up.
  async function drag(source, target, { fy = 0.5, during } = {}) {
    const s = await page.locator(source).boundingBox()
    const t = await page.locator(target).boundingBox()
    await page.mouse.move(s.x + 10, s.y + s.height / 2)
    await page.mouse.down()
    await page.mouse.move(t.x + 20, t.y + t.height * fy, { steps: 4 })
    await page.mouse.move(t.x + 22, t.y + t.height * fy, { steps: 2 })
    const seen = during ? await during() : null
    await page.mouse.up()
    await page.waitForTimeout(50)
    return seen
  }

  test('a top-level row onto a folder head: into it at its end; the head is marked while dragging, nothing after', async () => {
    await boot()
    const during = await drag(row('r_x'), shadow('[data-folder-id="F"] .recfolder-head'), { during: marks })
    assert.ok(during.some((c) => /drop-into/.test(c)), JSON.stringify(during))
    assert.deepEqual(await sent('recording-move'), [{ id: 'r_x', folderId: 'F', index: 3 }])
    assert.deepEqual(await marks(), [])
  })

  test('a row into the lower half of another in its folder; out onto the top level', async () => {
    await boot()
    await drag(row('r_a'), row('r_c'), { fy: 0.8 })
    assert.deepEqual(await sent('recording-move'), [{ id: 'r_a', folderId: 'F', index: 2 }])
    await boot()
    await drag(row('r_a'), row('r_x'))
    assert.deepEqual(await sent('recording-move'), [{ id: 'r_a', folderId: null }])
  })

  test('a row dropped on itself sends nothing; a dragged-in file sends nothing and marks nothing (Review Focus 4)', async () => {
    await boot()
    await drag(row('r_b'), row('r_b'))
    assert.deepEqual(await sent('recording-move'), [])
    await page.evaluate(() => {
      const root = document.getElementById('dev-chat-host').shadowRoot
      const target = root.querySelector('[data-folder-id="F"] .recfolder-head')
      const dt = new DataTransfer()
      dt.items.add(new File(['x'], 'x.json', { type: 'application/json' }))
      for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: true, dataTransfer: dt }))
    })
    assert.deepEqual(await marks(), [])
    assert.deepEqual(await sent('recording-move'), [])
  })

  test('the save card offers the folders, defaults to the last one saved into, and can make a new one', async () => {
    await boot({ recording: true })
    await page.evaluate(() => {
      window.__reply['record-stop'] = (body) => ({ body: { ok: true, saved: true, id: 'r_new', name: body.name, steps: 1 } })
      window.__reply['folder-create'] = (body) => (body.name === 'Taken'
        ? { ok: false, status: 409, body: { ok: false, reason: 'a folder called "Taken" already exists' } }
        : { body: { ok: true, id: 'H', name: body.name } })
    })
    await page.click(shadow('[data-record-stop]'))
    await page.waitForSelector(shadow('[data-el="rec-folder"]'))
    assert.equal(await page.inputValue(shadow('[data-el="rec-folder"]')), '')
    const options = await page.$$eval(shadow('[data-el="rec-folder"] option'), (els) => els.map((o) => [o.value, o.textContent]))
    assert.deepEqual(options, [['', 'Top level'], ['F', '📁 F'], ['G', '📁 G'], ['__new__', '＋ New folder…']])
    await page.selectOption(shadow('[data-el="rec-folder"]'), 'G')
    await page.click(shadow('[data-record-save]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'record-stop'))
    assert.equal((await sent('record-stop'))[0].folderId, 'G')
    // Recording again from the same panel (⏺ Rec): the card opens on G.
    await page.evaluate(() => { window.__reply['record-start'] = { body: { ok: true, recording: { active: true, steps: 0, checks: 0 } } } })
    await page.click(shadow('header [data-el="rec"]'))
    await page.waitForSelector(shadow('[data-record-stop]'), { state: 'visible' })
    await page.click(shadow('[data-record-stop]'))
    await page.waitForSelector(shadow('[data-el="rec-folder"]'))
    assert.equal(await page.inputValue(shadow('[data-el="rec-folder"]')), 'G')
    // ＋ New folder…: a name field; a taken name is refused in the head and nothing is saved.
    assert.equal(await page.$(shadow('[data-el="rec-new-folder"]')), null)
    await page.selectOption(shadow('[data-el="rec-folder"]'), '__new__')
    await page.fill(shadow('[data-el="rec-new-folder"]'), 'Taken')
    await page.click(shadow('[data-record-save]'))
    await page.waitForFunction(() => /already exists/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('.savecard-head').textContent))
    assert.equal((await sent('record-stop')).length, 1)
    await page.fill(shadow('[data-el="rec-new-folder"]'), 'H')
    await page.click(shadow('[data-record-save]'))
    await page.waitForFunction(() => window.__sent.filter((m) => m.type === 'record-stop').length === 2)
    assert.deepEqual((await sent('folder-create')).map((b) => b.name), ['Taken', 'H'])
    const second = (await sent('record-stop'))[1]
    assert.equal(second.save, true)
    assert.equal(second.folderId, 'H')
  })
})

// Plan 20 (§5.5): a folder's ⇩, and an import of something already here.
describe('sharing a folder, importing what exists (Plan 20)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })
  async function boot() {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME, {})
    await page.evaluate((list) => { window.__reply['recordings-list'] = list }, LIST)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate(() => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [], recording: { active: false } }))
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForSelector(shadow('[data-folder-id="f_1"]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t).map((m) => m.body), type)
  const until = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 3000 })
  const FILE = { name: 'f.folder.zip', mimeType: 'application/zip', buffer: Buffer.from('PK-not-really') }
  async function importIt() {
    const chooser = page.waitForEvent('filechooser')
    await page.click(shadow('[data-import]'))
    await (await chooser).setFiles(FILE)
  }
  // The bridge asks once (409 with what exists) and answers a resend with its notice.
  const ASKING = (body) => (body.onConflict
    ? { body: { ok: true, kind: 'folder', folder: 'F', added: 0, replaced: 2, notice: `Imported folder "F": 2 replaced. (${body.onConflict})` } }
    : { ok: false, status: 409, body: { ok: false, reason: 'some of this already exists in this project', conflict: { folder: 'F', recordings: ['A', 'B'] } } })
  const reply = (type, fn) => page.evaluate(([t, src]) => { window.__reply[t] = (0, eval)(`(${src})`) }, [type, fn.toString()])

  for (const [button, onConflict] of [['[data-import-replace]', 'replace'], ['[data-import-keep]', 'keep-both']]) {
    test(`an import of what exists asks; ${onConflict} resends the same file with onConflict, and shows the notice`, async () => {
      await boot()
      await reply('recording-import', ASKING)
      await importIt()
      await page.waitForSelector(shadow('[data-import-replace]'))
      assert.match(await page.textContent(shadow('.cpmodal')), /Recordings \(2\): A · B/)
      await page.click(shadow(button))
      await until(() => window.__sent.filter((m) => m.type === 'recording-import').length === 2)
      const [first, second] = await sent('recording-import')
      assert.equal(first.onConflict, undefined)
      assert.deepEqual(second, { ...first, onConflict })
      await until((c) => new RegExp(`2 replaced\\. \\(${c}\\)`).test(document.getElementById('dev-chat-host').shadowRoot.textContent), onConflict)
    })
  }

  test('Cancel on the popup sends nothing more', async () => {
    await boot()
    await reply('recording-import', ASKING)
    await importIt()
    await page.waitForSelector(shadow('[data-import-replace]'))
    await page.click(shadow('.cpmodal [data-confirm-cancel]'))
    await page.waitForTimeout(100)
    assert.equal((await sent('recording-import')).length, 1)
    assert.equal(await page.$(shadow('.cpmodal')), null)
  })

  test('⇩ on a folder downloads it; a warning shows as a notice; a failure says so', async () => {
    await boot()
    await page.evaluate(() => { window.__reply['download-folder'] = { body: { error: '', warning: 'f.folder.zip is 40.0 MB, over the 32 MB an import takes: someone importing it needs a smaller folder.' } } })
    await page.click(shadow('[data-folder-download="f_1"]'))
    await until(() => /over the 32 MB an import takes/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
    assert.deepEqual(await sent('download-folder'), [{ id: 'f_1' }])
    await page.click(shadow('[data-notice-ok]'))
    await page.evaluate(() => { window.__reply['download-folder'] = { ok: false, body: { error: 'too large for the panel — use sidekick record --download-folder \'F\'' } } })
    await page.click(shadow('[data-folder-download="f_1"]'))
    await until(() => /Could not download this folder/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
    assert.match(await page.textContent(shadow('.cpmodal')), /too large for the panel/)
  })
})

// Plan 20 (rulings 16, 17, 7): ▶ Run folder — the forms up front, one confirmation, the banner, one card.
describe('running a folder from the panel (Plan 20)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })
  const RUN_LIST = (recordingIds) => ({
    body: {
      recordings: recordingIds.map((id) => ({ id, name: id.slice(2), steps: 1, checks: 0, lastRun: null, folderId: 'f_1' })),
      folders: [{ id: 'f_1', name: 'F', recordingIds, lastRun: null }],
      launcher: true,
      inFlight: []
    }
  })
  const form = (id, name, rows) => ({ id, name, steps: 2, inputs: [{ name: 'todo', default: 'Get milk' }], secrets: [], rows })
  const INPUTS = {
    body: {
      ok: true, name: 'F',
      recordings: [
        { id: 'r_overview', name: 'overview', steps: 1, inputs: [], secrets: [], rows: [{}] },
        form('r_todos', 'todos', [{ todo: 'A' }, { todo: 'B' }]),
        form('r_payments', 'payments', [{ todo: 'P' }])
      ]
    }
  }
  async function boot({ recordingIds = ['r_overview', 'r_todos', 'r_payments'], inputs = INPUTS } = {}) {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME, {})
    await page.evaluate(([list, ins]) => {
      window.__reply['recordings-list'] = list
      window.__reply['folder-inputs'] = ins
      window.__reply['recording-run'] = (body) => (body.dryRun
        ? { body: { ok: true, dryRun: true, tests: 1 + Object.values(body.inputs || {}).reduce((n, rows) => n + rows.length, 0), changing: 0, reasons: [] } }
        : { body: { ok: true, runId: 'run_1', total: 3, batch: { id: 'batch_1', of: 4 } } })
    }, [RUN_LIST(recordingIds), inputs])
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate(() => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [], recording: { active: false } }))
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForSelector(shadow('[data-run-folder="f_1"]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t).map((m) => m.body), type)
  const until = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 3000 })
  const head = () => page.textContent(shadow('.runtable .cpmodal-head'))
  const shadowText = () => page.evaluate(() => document.getElementById('dev-chat-host').shadowRoot.textContent)

  test('the forms come up in order, each recording with inputs; Next, Back keep what was typed; the run label counts tests', async () => {
    await boot()
    await page.click(shadow('[data-run-folder="f_1"]'))
    await page.waitForSelector(shadow('.runtable'))
    assert.deepEqual(await sent('folder-inputs'), [{ id: 'f_1' }])
    assert.equal(await head(), 'Inputs · 1 of 2 · todos')
    await until(() => window.__sent.some((m) => m.type === 'recording-run' && m.body.dryRun))
    assert.deepEqual((await sent('recording-run'))[0], { folder: 'f_1', inputs: { r_todos: [{ todo: 'A' }, { todo: 'B' }], r_payments: [{ todo: 'P' }] }, dryRun: true })
    assert.equal(await page.$(shadow('[data-rt-back]')), null)
    await page.fill(shadow('[data-rt-cell="0:todo"]'), 'Typed')
    await page.click(shadow('[data-rt-next]'))
    assert.equal(await head(), 'Inputs · 2 of 2 · payments')
    assert.ok(await page.$(shadow('[data-rt-back]')))
    await until(() => /▶ Run folder · 4 tests/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-rt-run]')?.textContent || ''))
    await page.click(shadow('[data-rt-back]'))
    assert.equal(await head(), 'Inputs · 1 of 2 · todos')
    assert.equal(await page.inputValue(shadow('[data-rt-cell="0:todo"]')), 'Typed')
  })

  test('Run sends every form\'s rows to save; a 409 asks once for the folder; confirming resends', async () => {
    await boot()
    await page.evaluate(() => {
      window.__reply['recording-run'] = (body) => (body.dryRun
        ? { body: { ok: true, dryRun: true, tests: 4, changing: 1, kind: 'change', reasons: ['overview: step 1: Delete Now (project word "delete now")'] } }
        : body.confirmed
          ? { body: { ok: true, runId: 'run_1', total: 3, batch: { id: 'batch_1', of: 4 } } }
          : { ok: false, status: 409, body: { ok: false, needsConfirmation: true, folder: 'F', tests: 4, changing: 1, kind: 'change', reasons: ['overview: step 1: Delete Now (project word "delete now")'] } })
    })
    await page.click(shadow('[data-run-folder="f_1"]'))
    await page.waitForSelector(shadow('[data-rt-next]'))
    await page.click(shadow('[data-rt-next]'))
    await until(() => /▶ Run folder · 4 tests · 1 account change/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-rt-run]')?.textContent || ''))
    await page.click(shadow('[data-rt-run]'))
    await page.waitForSelector(shadow('[data-confirm-ok]'))
    const modal = await page.textContent(shadow('.cpmodal'))
    assert.match(modal, /Run this folder against a live account\?/)
    assert.match(modal, /This folder run includes 1 account change:/)
    const real = (await sent('recording-run')).filter((b) => !b.dryRun)
    assert.deepEqual(real, [{ folder: 'f_1', inputs: { r_todos: [{ todo: 'A' }, { todo: 'B' }], r_payments: [{ todo: 'P' }] }, saveRows: true }])
    await page.click(shadow('[data-confirm-ok]'))
    await until(() => window.__sent.filter((m) => m.type === 'recording-run' && !m.body.dryRun).length === 2)
    assert.equal((await sent('recording-run')).filter((b) => !b.dryRun)[1].confirmed, true)
  })

  test('a dry run\'s 400 shows its problems under the table and disables the button', async () => {
    await boot()
    await page.evaluate(() => {
      window.__reply['recording-run'] = () => ({ ok: false, status: 400, body: { ok: false, reason: '"todos": row 1: no input called "tdo"\n"payments": row 1: x', problems: ['"todos": row 1: no input called "tdo"', '"payments": row 1: x'] } })
    })
    await page.click(shadow('[data-run-folder="f_1"]'))
    await until(() => /no input called "tdo"/.test((document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-rt-error]') || {}).textContent || ''))
    assert.equal(await page.isDisabled(shadow('[data-rt-next]')), true)
  })

  test('a folder with no inputs anywhere runs at once', async () => {
    await boot({ recordingIds: ['r_overview'], inputs: { body: { ok: true, name: 'F', recordings: [INPUTS.body.recordings[0]] } } })
    await page.click(shadow('[data-run-folder="f_1"]'))
    await until(() => window.__sent.some((m) => m.type === 'recording-run'))
    assert.deepEqual(await sent('recording-run'), [{ folder: 'f_1' }])
    assert.equal(await page.$(shadow('.runtable')), null)
  })

  test('Cancel on the second form runs nothing', async () => {
    await boot()
    await page.click(shadow('[data-run-folder="f_1"]'))
    await page.waitForSelector(shadow('[data-rt-next]'))
    await page.click(shadow('[data-rt-next]'))
    await page.click(shadow('[data-rt-cancel]'))
    await page.waitForTimeout(100)
    assert.deepEqual((await sent('recording-run')).filter((b) => !b.dryRun), [])
    assert.equal(await page.$(shadow('.runtable')), null)
  })

  test('the banner names the test, its recording and its row', async () => {
    await boot()
    const emit = (batch) => page.evaluate((b) => window.__portEmit({
      type: 'events', status: 'idle', events: [],
      control: { active: true, why: 'Running folder "F" — 7 tests', id: 'g1' },
      run: { active: true, runId: 'run_3', name: b.recording, n: 4, total: 12, batch: b }
    }), batch)
    await emit({ id: 'batch_1', row: 3, of: 7, folder: 'F', recording: 'todos', recordingRow: 1, recordingRows: 2 })
    await until(() => /3 of 7 · todos · row 1 of 2 · step 4 of 12/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
    await emit({ id: 'batch_1', row: 3, of: 7, folder: 'F', recording: 'todos', recordingRow: 1, recordingRows: 1 })
    await until(() => /3 of 7 · todos · step 4 of 12/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
  })

  test('a folder run\'s notice renders its card, failed when a test failed', async () => {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME, {})
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    const row = (n, recording, outcome) => ({ row: n, recording, recordingRow: 1, recordingRows: 1, runId: `run_${n}`, outcome, inputs: [], summary: { passed: 1, failed: 0, review: 0 }, ms: 1000, failure: null, abortReason: null })
    const message = {
      id: '1-a', seq: 1, role: 'run-notice', text: 'Folder "F" finished: 1 of 2 passed.', ts: '2026-10-25T10:00:00.000Z',
      batch: { batchId: 'batch_1', name: 'F', folder: { id: 'f_1', name: 'F' }, of: 2, ran: 2, passed: 1, failed: 1, ms: 2000, notRun: null, rows: [row(1, 'overview', 'passed'), row(2, 'todos', 'failed')] }
    }
    await page.evaluate((m) => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [m], recording: { active: false } }), message)
    await page.click(shadow('.wrap.collapsed'))
    await page.waitForSelector(shadow('.msg.notice'))
    assert.match(await page.getAttribute(shadow('.msg.notice'), 'class'), /status-failed/)
    assert.match(await shadowText(), /Folder "F" · 2 tests · 1 of 2 passed/)
  })
})

// Plan 21 (rulings 9–11): ⤓ All and Why did these fail? on a folder run's card; a folder's ▸ History.
describe('a folder run as one zip, in the panel (Plan 21)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`
  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })
  const row = (n, outcome) => ({ row: n, recording: 'todos', recordingRow: 1, recordingRows: 1, runId: `run_${n}`, outcome, inputs: [], summary: { passed: 1, failed: 0, review: 0, outcome }, ms: 1000, failure: null, abortReason: null })
  const REPORT = (batchId) => ({ batchId, name: 'F', folder: { id: 'f_1', name: 'F' }, of: 3, ran: 3, passed: 2, failed: 1, ms: 3000, notRun: null, rows: [row(1, 'passed'), row(2, 'failed'), row(3, 'passed')] })
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t).map((m) => m.body), type)
  const until = (fn, arg) => page.waitForFunction(fn, arg, { timeout: 3000 })
  const shadowText = () => page.evaluate(() => document.getElementById('dev-chat-host').shadowRoot.textContent)

  async function bootCard() {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME, {})
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    const message = { id: '1-a', seq: 1, role: 'run-notice', text: 'Folder "F" finished: 2 of 3 passed.', ts: '2026-10-26T10:00:00.000Z', batch: REPORT('batch_1') }
    await page.evaluate((m) => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [m], recording: { active: false } }), message)
    await page.click(shadow('.wrap.collapsed'))
    await page.waitForSelector(shadow('.msg.notice [data-folder-run-download="batch_1"]'))
  }

  test('⤓ All sends download-folder-run; a savedTo answer says where; a failure says so', async () => {
    await bootCard()
    await page.evaluate(() => { window.__reply['download-folder-run'] = { body: { error: '', savedTo: '~/Downloads/f-run-x.zip' } } })
    await page.click(shadow('.msg.notice [data-folder-run-download="batch_1"]'))
    await until(() => /Folder run saved/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
    assert.deepEqual(await sent('download-folder-run'), [{ batchId: 'batch_1' }])
    assert.match(await shadowText(), /Saved to ~\/Downloads\/f-run-x\.zip — too large to download through the panel\./)
    await page.click(shadow('[data-notice-ok]'))
    await page.evaluate(() => { window.__reply['download-folder-run'] = { ok: false, body: { error: 'this folder run is still going — try again when it ends' } } })
    await page.click(shadow('.msg.notice [data-folder-run-download="batch_1"]'))
    await until(() => /Could not download this folder run/.test(document.getElementById('dev-chat-host').shadowRoot.textContent))
    assert.match(await page.textContent(shadow('.cpmodal')), /still going/)
  })

  test('Why did these fail? sends run-request-analysis with the batch id', async () => {
    await bootCard()
    await page.click(shadow('.msg.notice [data-batch-analyze="batch_1"]'))
    await until(() => window.__sent.some((m) => m.type === 'run-request-analysis'))
    assert.deepEqual(await sent('run-request-analysis'), [{ batchId: 'batch_1' }])
  })

  test('▸ History on a folder lists its runs; ▸ on one shows its tests; closing and reopening fetches again', async () => {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME, {})
    await page.evaluate(([list, runs]) => {
      window.__reply['recordings-list'] = list
      window.__reply['folder-runs'] = { body: { ok: true, runs } }
    }, [LIST, [{ batchId: 'batch_2', startedAt: '2026-10-26T10:00:00.000Z', report: REPORT('batch_2') }, { batchId: 'batch_1', startedAt: '2026-10-25T10:00:00.000Z', report: REPORT('batch_1') }]])
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate(() => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [], recording: { active: false } }))
    await page.click(shadow('.wrap.collapsed'))
    await page.click(shadow('header [data-el="reclist"]'))
    await page.waitForSelector(shadow('[data-folder-history="f_1"]'))
    await page.click(shadow('[data-folder-history="f_1"]'))
    await page.waitForSelector(shadow('[data-folder-run-expand="batch_2"]'))
    assert.deepEqual(await sent('folder-runs'), [{ id: 'f_1' }])
    assert.match(await shadowText(), /2 of 3 passed/)
    await page.click(shadow('[data-folder-run-expand="batch_2"]'))
    await page.waitForSelector(shadow('.rechistory .batchreport'))
    assert.match(await shadowText(), /Folder "F" · 3 tests · 2 of 3 passed/)
    await page.click(shadow('[data-folder-history="f_1"]'))
    await page.click(shadow('[data-folder-history="f_1"]'))
    await until(() => window.__sent.filter((m) => m.type === 'folder-runs').length === 2)
  })
})
