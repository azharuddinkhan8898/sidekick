// plugins/sidekick/extension/panel-exports.test.js
// Plan 16a Task 7: attaching a Sidekick export in the composer, run for real like panel-rules.test.js —
// the isolated-world content scripts in a headless page, with a fake port answered from a table.
'use strict'
const { test, before, after, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { chromium } = require('../cli/launch/playwright').getChromium()
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))
const ISOLATED = MANIFEST.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js

// The fake extension: answers bridgeCall from window.__reply[type], records everything in window.__sent.
// The runtime handshake is never answered, so send() waits out RUNTIME_TIMEOUT_MS twice before posting.
const FAKE_CHROME = () => {
  window.__sent = []
  window.__reply = {}
  const listeners = []
  window.__portEmit = (msg) => listeners.forEach((fn) => fn(msg))
  const port = {
    onMessage: { addListener: (fn) => listeners.push(fn), removeListener: (fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      window.__sent.push(JSON.parse(JSON.stringify(msg)))
      // What sw.js does when the bridge can't be reached: a bridge-down, never a `-result`.
      if (window.__down) { setTimeout(() => window.__portEmit({ type: 'bridge-down', error: 'fetch failed' }), 0); return }
      const answer = window.__reply[msg.type]
      if (!answer) return
      const res = typeof answer === 'function' ? answer(msg.body) : answer
      setTimeout(() => window.__portEmit({ type: `${msg.type}-result`, reqId: msg.reqId, ok: res.ok !== false, status: res.status || 200, body: res.body || {} }), 0)
    }
  }
  window.chrome = {
    runtime: { connect: () => port, onMessage: { addListener: () => {} }, sendMessage: () => {} },
    storage: { local: { get: (keys, cb) => cb({}), set: () => {} }, session: { get: (keys, cb) => cb && cb({}), set: () => {} } },
    downloads: { download: () => {} }
  }
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a1c40000000049454e44ae426082', 'hex')

describe('attaching an export in the composer (Plan 16a)', () => {
  let browser
  let page
  const shadow = (sel) => `#dev-chat-host >> ${sel}`

  before(async () => { browser = await chromium.launch({ headless: true }) })
  after(async () => { if (browser) await browser.close() })

  async function boot() {
    if (page) await page.close()
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main>app</main>')
    await page.evaluate(FAKE_CHROME)
    for (const file of ISOLATED) await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, file), 'utf8') })
    await page.evaluate(() => window.__portEmit({ type: 'snapshot', status: 'idle', messages: [] }))
    // The panel starts as the collapsed rail; a click on it opens it.
    await page.click(shadow('.wrap.collapsed'))
    await page.waitForSelector(shadow('[data-el="input"]'))
  }
  const sent = (type) => page.evaluate((t) => window.__sent.filter((m) => m.type === t), type)
  const reply = (type, value) => page.evaluate(([t, v]) => { window.__reply[t] = v }, [type, value])
  // A drop on the composer, the way a file dragged from Finder arrives.
  const drop = (name, type, bytes) => page.evaluate(([n, t, b]) => {
    const host = document.getElementById('dev-chat-host')
    const composer = host.shadowRoot.querySelector('.composer')
    const dt = new DataTransfer()
    dt.items.add(new File([new Uint8Array(b)], n, { type: t }))
    composer.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  }, [name, type, [...bytes]])
  const sendText = async (text) => {
    await page.fill(shadow('[data-el="input"]'), text)
    await page.click(shadow('[data-el="send"]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'send'), null, { timeout: 10000 })
    return (await sent('send'))[0]
  }

  test('dropping a .zip uploads it and shows a chip; sending carries its id', async () => {
    await boot()
    await reply('chat-export', { body: { ok: true, id: '0123456789abcdef', filename: 'run_x.zip', kind: 'run', title: 'Add todo', bytes: 3 * 1024 * 1024 } })
    await drop('run_x.zip', 'application/zip', Buffer.from('PK\x03\x04 a zip'))
    await page.waitForFunction(() => /run ·/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    const chip = await page.textContent(shadow('[data-el="exportChips"]'))
    assert.match(chip, /📦 run_x\.zip · run · 3\.0 MB/)
    const upload = (await sent('chat-export'))[0]
    assert.equal(upload.body.filename, 'run_x.zip')
    assert.equal(Buffer.from(upload.body.base64, 'base64').toString(), 'PK\x03\x04 a zip')
    const message = await sendText('what broke?')
    assert.deepEqual(message.exports, ['0123456789abcdef'])
    assert.equal(message.text, 'what broke?')
    assert.equal((await page.textContent(shadow('[data-el="exportChips"]'))).trim(), '', 'the chip leaves with the message')
    assert.match(await page.textContent(shadow('.msg.user')), /📦 run_x\.zip/)
    assert.equal(await page.locator(shadow('.msg.user [data-remove-export]')).count(), 0, 'no ✕ in a sent bubble')
  })

  test('a folder-run zip\'s chip reads "folder run" (Plan 21)', async () => {
    await boot()
    await reply('chat-export', { body: { ok: true, id: '0123456789abcdef', filename: 'f.zip', kind: 'folder-run', title: 'Add todo regression', bytes: 2 * 1024 * 1024 } })
    await drop('f.zip', 'application/zip', Buffer.from('PK\x03\x04 a zip'))
    await page.waitForFunction(() => /folder run ·/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    assert.match(await page.textContent(shadow('[data-el="exportChips"]')), /📦 f\.zip · folder run · 2\.0 MB/)
  })

  test('a zip and no text sends "Investigate this export."', async () => {
    await boot()
    await reply('chat-export', { body: { ok: true, id: 'fedcba9876543210', filename: 's.zip', kind: 'session', title: 'Sidekick session', bytes: 1024 } })
    await drop('s.zip', 'application/zip', Buffer.from('PK\x03\x04'))
    await page.waitForFunction(() => /session ·/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    await page.click(shadow('[data-el="send"]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'send'), null, { timeout: 10000 })
    const message = (await sent('send'))[0]
    assert.equal(message.text, 'Investigate this export.')
    assert.deepEqual(message.exports, ['fedcba9876543210'])
  })

  test('Review Focus 5: a refused upload shows the reason and leaves no chip', async () => {
    await boot()
    await reply('chat-export', { ok: false, status: 400, body: { ok: false, reason: 'old.zip is larger than 32 MB — give Claude its path in the terminal instead' } })
    await drop('old.zip', 'application/zip', Buffer.from('PK\x03\x04'))
    await page.waitForSelector(shadow('.cpmodal'), { timeout: 5000 })
    assert.match(await page.textContent(shadow('.cpmodal')), /old\.zip wasn't attached: old\.zip is larger than 32 MB/)
    assert.equal((await page.textContent(shadow('[data-el="exportChips"]'))).trim(), '')
    await page.click(shadow('[data-notice-ok]'))
    const message = await sendText('hello')
    assert.equal(message.exports, undefined)
  })

  test('Review Focus 5: the bridge down leaves no chip and says so', async () => {
    await boot()
    await page.evaluate(() => { window.__down = true })
    await drop('run_x.zip', 'application/zip', Buffer.from('PK\x03\x04'))
    await page.waitForSelector(shadow('.cpmodal'), { timeout: 5000 })
    assert.match(await page.textContent(shadow('.cpmodal')), /run_x\.zip wasn't attached: the bridge is not running/)
    assert.equal((await page.textContent(shadow('[data-el="exportChips"]'))).trim(), '')
  })

  test('a zip over 32 MB is refused in the panel, with the terminal as the way', async () => {
    await boot()
    await page.evaluate(() => {
      const host = document.getElementById('dev-chat-host')
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array(32 * 1024 * 1024 + 1)], 'huge.zip', { type: 'application/zip' }))
      host.shadowRoot.querySelector('.composer').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })
    await page.waitForSelector(shadow('.cpmodal'), { timeout: 5000 })
    assert.match(await page.textContent(shadow('.cpmodal')), /huge\.zip is larger than 32 MB — give Claude its path in the terminal instead/)
    assert.equal((await sent('chat-export')).length, 0)
  })

  test('final M2: an export the bridge dropped (the chat was cleared) is said, not lost silently', async () => {
    await boot()
    await page.evaluate(() => window.__portEmit({ type: 'sent', ok: true, id: '1-ab', seq: 1, droppedImages: 0, droppedExports: 1 }))
    await page.waitForSelector(shadow('.cpmodal'), { timeout: 5000 })
    assert.match(await page.textContent(shadow('.cpmodal')), /1 attached export wasn't sent — it was cleared with the chat\. Attach it again\./)
  })

  test('an image drop still attaches an image', async () => {
    await boot()
    await drop('shot.png', 'image/png', PNG)
    await page.waitForSelector(shadow('[data-el="imgChips"] img'))
    assert.equal((await sent('chat-export')).length, 0)
    const message = await sendText('see')
    assert.equal(message.images.length, 1)
    assert.equal(message.exports, undefined)
  })

  // ---- Plan 17 Task 2: 📎 at the bottom of the composer, any file ----

  // Answers chat-export by the uploaded name: a .zip named run* is an export, anything else a file.
  const replyByName = () => page.evaluate(() => {
    let n = 0
    window.__reply['chat-export'] = (body) => {
      n += 1
      const id = String(n).padStart(16, 'a')
      const isRun = /^run/.test(body.filename)
      return { body: { ok: true, id, filename: body.filename, kind: isRun ? 'run' : 'file', title: isRun ? 'A run' : '', bytes: 1258291, ext: isRun ? '.zip' : '.' + body.filename.split('.').pop() } }
    }
  })
  const chipsText = () => page.textContent(shadow('[data-el="exportChips"]'))
  const pickWith = async (files) => {
    const chooser = page.waitForEvent('filechooser')
    await page.click(shadow('.composer .row [data-el="attach"]'))
    const fc = await chooser
    const accept = await fc.element().getAttribute('accept')
    await fc.setFiles(files)
    return { accept }
  }

  test('📎 sits in the composer\'s bottom row, not the header', async () => {
    await boot()
    assert.equal(await page.locator(shadow('.composer .row [data-el="attach"]')).count(), 1)
    assert.equal(await page.locator(shadow('header [data-el="attach"]')).count(), 0)
    const order = await page.evaluate(() => [...document.getElementById('dev-chat-host').shadowRoot.querySelector('.composer .row').children].map((el) => el.dataset.el || el.className))
    assert.deepEqual(order.slice(0, 2), ['attach', 'hint'])
    assert.equal(order[order.length - 1], 'send')
  })

  test('📎 picks any file: a PDF becomes a 📄 chip with its name and extension', async () => {
    await boot()
    await reply('chat-export', { body: { ok: true, id: 'aaaaaaaaaaaaaaaa', filename: 'Report.pdf', kind: 'file', title: '', bytes: 1258291, ext: '.pdf' } })
    const { accept } = await pickWith({ name: 'Report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') })
    assert.equal(accept, null, 'no accept attribute')
    await page.waitForFunction(() => /MB/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    assert.match(await chipsText(), /📄 Report\.pdf · 1\.2 MB/)
    assert.equal(await page.locator(shadow('[data-el="exportChips"] .file-chip')).count(), 1)
    assert.equal(await page.locator(shadow('[data-el="exportChips"] .export-chip')).count(), 0)
    assert.equal((await sent('chat-export'))[0].body.filename, 'Report.pdf')
  })

  test('an image picked with 📎 is uploaded and shown by name, not as a thumbnail', async () => {
    await boot()
    await reply('chat-export', { body: { ok: true, id: 'bbbbbbbbbbbbbbbb', filename: 'shot.png', kind: 'file', title: '', bytes: PNG.length, ext: '.png' } })
    await pickWith({ name: 'shot.png', mimeType: 'image/png', buffer: PNG })
    await page.waitForFunction(() => /MB/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    assert.match(await chipsText(), /📄 shot\.png · 0\.0 MB/)
    assert.equal(await page.locator(shadow('.img-chip')).count(), 0)
    assert.equal(await page.locator(shadow('[data-el="imgChips"] img')).count(), 0)
  })

  // Ruling 1 keeps 16a's caps: 4 images and, separately, 4 uploads (exports and files together).
  test('Review Focus 2: a mixed drop', async () => {
    await boot()
    await replyByName()
    await page.evaluate((png) => {
      const host = document.getElementById('dev-chat-host')
      const dt = new DataTransfer()
      const bytes = new Uint8Array(png)
      dt.items.add(new File([bytes], 'one.png', { type: 'image/png' }))
      dt.items.add(new File([bytes], 'two.png', { type: 'image/png' }))
      dt.items.add(new File(['%PDF'], 'a.pdf', { type: 'application/pdf' }))
      dt.items.add(new File(['PK'], 'run.zip', { type: 'application/zip' }))
      dt.items.add(new File(['b'], 'b.txt', { type: 'text/plain' }))
      dt.items.add(new File(['c'], 'c.csv', { type: 'text/csv' }))
      dt.items.add(new File(['e'], 'e.txt', { type: 'text/plain' }))
      host.shadowRoot.querySelector('.composer').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    }, [...PNG])
    await page.waitForSelector(shadow('.cpmodal'), { timeout: 10000 })
    assert.match(await page.textContent(shadow('.cpmodal')), /Up to 4 files per message — e\.txt skipped\./)
    await page.click(shadow('[data-notice-ok]'))
    await page.waitForFunction(() => !/uploading/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    assert.equal(await page.locator(shadow('.img-chip')).count(), 2)
    assert.equal(await page.locator(shadow('[data-el="exportChips"] .file-chip')).count(), 3)
    assert.equal(await page.locator(shadow('[data-el="exportChips"] .export-chip')).count(), 1)
    assert.match(await chipsText(), /📦 run\.zip · run · 1\.2 MB/)
    assert.match(await chipsText(), /📄 a\.pdf · 1\.2 MB/)
    assert.doesNotMatch(await chipsText(), /e\.txt/)
    assert.deepEqual((await sent('chat-export')).map((m) => m.body.filename), ['a.pdf', 'run.zip', 'b.txt', 'c.csv'])
    const message = await sendText('look')
    assert.equal(message.exports.length, 4)
    assert.equal(message.images.length, 2)
    assert.match(await page.textContent(shadow('.msg.user')), /📄 a\.pdf/)
  })

  test('a file-only message sends "Look at the attached file(s)."', async () => {
    await boot()
    await reply('chat-export', { body: { ok: true, id: 'cccccccccccccccc', filename: 'notes.txt', kind: 'file', title: '', bytes: 10, ext: '.txt' } })
    await drop('notes.txt', 'text/plain', Buffer.from('hello'))
    await page.waitForFunction(() => /MB/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    await page.click(shadow('[data-el="send"]'))
    await page.waitForFunction(() => window.__sent.some((m) => m.type === 'send'), null, { timeout: 10000 })
    const message = (await sent('send'))[0]
    assert.equal(message.text, 'Look at the attached file(s).')
    assert.deepEqual(message.exports, ['cccccccccccccccc'])
  })

  test('Review Focus 1: a file name is escaped in its chip', async () => {
    await boot()
    const name = '<img src=x onerror=window.__x=1>.pdf'
    await reply('chat-export', { body: { ok: true, id: 'dddddddddddddddd', filename: name, kind: 'file', title: '', bytes: 10, ext: '.pdf' } })
    await drop(name, 'application/pdf', Buffer.from('%PDF'))
    await page.waitForFunction(() => /MB/.test(document.getElementById('dev-chat-host').shadowRoot.querySelector('[data-el="exportChips"]').textContent))
    assert.equal(await page.evaluate(() => window.__x), undefined)
    assert.ok((await chipsText()).includes(`📄 ${name} · 0.0 MB`))
    assert.equal(await page.locator(shadow('[data-el="exportChips"] img')).count(), 0)
  })

  test('the hint and placeholder name any file', async () => {
    await boot()
    assert.equal((await page.textContent(shadow('.composer .row .hint'))).trim(), '⏎ send · ⇧⏎ newline')
    assert.match(await page.getAttribute(shadow('[data-el="input"]'), 'placeholder'), /paste or drop an image or any file/)
  })
})
