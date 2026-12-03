#!/usr/bin/env node
// plugins/sidekick/verify/har-download-size.js
// Probe for HAR spec §5.3 (Plan 13 Task 2): how big a `data:` URL download the extension's worker can save.
// The panel's Download HAR goes the way a run zip does: the worker fetches { filename, base64 } from the
// bridge and hands chrome.downloads a data: URL (extension/sw.js saveDownload; an MV3 worker has no
// URL.createObjectURL). A session HAR can be ~40 MB of base64.
//
// Headed, because it loads an MV3 extension. It writes a throwaway extension whose worker holds saveDownload
// copied verbatim from extension/sw.js, serves N MB of base64 (N = 8, 16, 24, 32, 40) from its own
// 127.0.0.1 server, and asks the worker to fetch and save each one. Run once: `node verify/har-download-size.js`.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const CALLER_RUNTIME = require('./caller-runtime').callerRuntimeDir()

const SIZES_MB = [8, 16, 24, 32, 40]
const WAIT_MS = 90000

function saveDownloadSource() {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'extension', 'sw.js'), 'utf8')
  const match = /async function saveDownload\([\s\S]*?\n}\n/.exec(sw)
  if (!match) throw new Error('saveDownload not found in extension/sw.js')
  return match[0]
}

function writeExtension(dir, port) {
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'har-download-size probe',
    version: '0.0.1',
    permissions: ['downloads'],
    host_permissions: [`http://127.0.0.1:${port}/*`],
    background: { service_worker: 'sw.js' }
  }, null, 2))
  fs.writeFileSync(path.join(dir, 'sw.js'), `${saveDownloadSource()}
self.probeSave = async (mb) => {
  const res = await fetch('http://127.0.0.1:${port}/payload?mb=' + mb)
  const { filename, base64 } = JSON.parse(await res.text())
  try {
    await saveDownload(filename, base64, 'application/json')
    return { ok: true, base64Length: base64.length }
  } catch (err) {
    return { ok: false, reason: String(err && err.message) }
  }
}
`)
}

// N MB of base64, i.e. a file of 3/4 of that.
function startServer() {
  const server = http.createServer((req, res) => {
    const mb = Number(new URL(req.url, 'http://x').searchParams.get('mb'))
    const fileBytes = Math.floor((mb * 1024 * 1024) / 4) * 3
    const base64 = Buffer.alloc(fileBytes, 'a').toString('base64')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ filename: `probe-${mb}mb.har`, base64 }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

// Under CDP's `allow` the suggested filename is not kept (the file lands as download.json), so a save is
// matched by its size in an emptied folder. `sidekick launch` uses `default`, which keeps the name.
async function waitForFile(dir, bytes) {
  const deadline = Date.now() + WAIT_MS
  while (Date.now() < deadline) {
    if (fs.readdirSync(dir).some((name) => fs.statSync(path.join(dir, name)).size === bytes)) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

async function main() {
  const { chromium } = require('../cli/launch/playwright').getChromium({ runtimeDir: CALLER_RUNTIME })
  const server = await startServer()
  const port = server.address().port
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-har-dl-'))
  const extDir = path.join(tmp, 'ext')
  const downloads = path.join(tmp, 'downloads')
  fs.mkdirSync(extDir)
  fs.mkdirSync(downloads)
  writeExtension(extDir, port)
  const context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    headless: false,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`]
  })
  const results = []
  try {
    const page = context.pages()[0] || (await context.newPage())
    const cdp = await context.newCDPSession(page)
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads })
    const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'))
    for (const mb of SIZES_MB) {
      for (const name of fs.readdirSync(downloads)) fs.unlinkSync(path.join(downloads, name))
      const started = Date.now()
      const asked = await worker.evaluate((n) => self.probeSave(n), mb)
      const fileBytes = Math.floor((mb * 1024 * 1024) / 4) * 3
      const saved = asked.ok ? await waitForFile(downloads, fileBytes) : false
      results.push({ base64MB: mb, fileBytes, asked, saved, ms: Date.now() - started })
      console.error(`[probe] ${mb} MB of base64: ${saved ? 'saved' : 'NOT saved'} (${Date.now() - started} ms)`)
    }
  } finally {
    await context.close()
    server.close()
  }
  const largest = results.filter((r) => r.saved).map((r) => r.base64MB).pop() || 0
  console.log(JSON.stringify({ results, largestSavedBase64MB: largest }, null, 2))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
