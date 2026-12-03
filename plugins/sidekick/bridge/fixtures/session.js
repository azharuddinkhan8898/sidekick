// plugins/sidekick/bridge/fixtures/session.js
// A session export built from fixed inputs, for the bridge's and the player's tests: a page load, a click
// whose call answers 500, a console error, a full reload (a second document), and a gap of missed batches.
// Built on demand, never committed: sessionZip() is what bridge/bundle.js makes of these inputs today.
'use strict'
const zlib = require('zlib')
const har = require('../har')
const { hashOfSheet } = require('../replay-store')
const { buildBundle } = require('../bundle')

const T = Date.UTC(2026, 9, 20, 10, 0, 0)
const CSS = `${'.p-1{padding:0.25rem}\n'.repeat(400)}.board-card{border:1px solid #ccc}`
const SHEET = hashOfSheet(CSS)

// rrweb's serialised document: Document → DocumentType + <html> → <head><style/></head><body>…</body>.
function snapshot(ts, idBase, heading) {
  return {
    type: 2, timestamp: ts,
    data: {
      node: {
        type: 0, id: idBase, childNodes: [
          { type: 1, name: 'html', publicId: '', systemId: '', id: idBase + 1 },
          { type: 2, tagName: 'html', attributes: { lang: 'en' }, id: idBase + 2, childNodes: [
            { type: 2, tagName: 'head', attributes: {}, id: idBase + 3, childNodes: [
              { type: 2, tagName: 'style', attributes: { _cssText: `@sheet:${SHEET}` }, id: idBase + 4, childNodes: [] }
            ] },
            { type: 2, tagName: 'body', attributes: {}, id: idBase + 5, childNodes: [
              { type: 2, tagName: 'h1', attributes: { class: 'board-card' }, id: idBase + 6, childNodes: [{ type: 3, textContent: heading, id: idBase + 7 }] },
              { type: 2, tagName: 'div', attributes: { id: 'dev-chat-host', rr_width: '360px', rr_height: '600px' }, id: idBase + 8, childNodes: [] }
            ] }
          ] }
        ]
      },
      initialOffset: { left: 0, top: 0 }
    }
  }
}

// A fixture session: a page load, a click whose call answers 500, a console error, a full reload (a second
// document), and a stretch of missed batches between them.
function fixtureInputs() {
  const meta = (ts) => ({ type: 4, timestamp: ts, data: { href: 'http://local.test:3000/en/app/overview', width: 1280, height: 720 } })
  const events = [
    meta(T), snapshot(T + 1, 1, 'Overview'),
    { type: 3, timestamp: T + 1500, data: { source: 1, positions: [{ x: 100, y: 80, id: 7, timeOffset: 0 }] } },
    { type: 3, timestamp: T + 2000, data: { source: 2, type: 2, id: 7, x: 100, y: 80 } },
    meta(T + 9000), snapshot(T + 9001, 100, 'Edit Todo'),
    { type: 3, timestamp: T + 9500, data: { source: 3, id: 100, x: 0, y: 120 } }
  ]
  const replay = {
    events,
    sheets: new Map([[SHEET, zlib.gzipSync(CSS)]]),
    gaps: [{ from: T + 4000, to: T + 6000, reason: 'missed batches', doc: 'd1' }],
    startedAt: T
  }
  const session = [
    { verb: 'navigate', cause: 'load', url: 'http://local.test:3000/en/app/overview', at: T },
    { verb: 'click', label: 'Add todo', target: { text: 'Add todo' }, at: T + 2000 },
    { verb: 'navigate', cause: 'load', url: 'http://local.test:3000/en/app/todos/1/edit', at: T + 9000 }
  ]
  const actions = har.actionsFromSession(session)
  const entries = [
    { id: 'c1', requestTs: T + 100, method: 'GET', url: 'http://local.test:3000/api/stats', status: 200, body: '{"used":1}', responseHeaders: { 'content-type': 'application/json' }, timing: { startTime: T + 100, requestStart: 1, responseStart: 30, responseEnd: 35 } },
    { id: 'c2', requestTs: T + 2050, method: 'POST', url: 'http://local.test:3000/api/todos/create', status: 500, requestHeaders: { 'content-type': 'application/json' }, postData: '{"boardId":"TODO-1001"}', body: '{"error":"todo service unavailable"}', responseHeaders: { 'content-type': 'application/json' }, timing: { startTime: T + 2050, requestStart: 2, responseStart: 210, responseEnd: 212 } }
  ]
  const built = har.toHar(entries, { version: '0.34.0', title: 'Sidekick session', actions })
  return {
    kind: 'session', title: 'Sidekick session', env: 'local', origin: 'http://local.test:3000', user: 'test.user@example.com',
    startedAt: T, endedAt: T + 10000, version: '0.34.0', app: { branch: 'feature/x', commit: 'abc1234', dirty: false },
    har: built, console: { entries: [
      { id: 'k1', at: T + 2300, level: 'error', text: 'Add todo failed: 500', location: { url: 'http://localhost:3001/static/js/bundle.js', line: 10, column: 4 } },
      { id: 'k2', at: T + 2400, level: 'warning', text: 'retrying' }
    ] },
    context: { takenAt: T + 10000, page: { url: 'http://local.test:3000/en/app/todos/1/edit', title: 'Edit Todo', viewport: { width: 1280, height: 720 } }, analytics: { appDataLayer: [{ event: 'pageView', email: 'test.user@example.com' }] } },
    replay
  }
}

const sessionZip = () => buildBundle(fixtureInputs()).buffer

module.exports = { T, CSS, SHEET, snapshot, fixtureInputs, sessionZip }
