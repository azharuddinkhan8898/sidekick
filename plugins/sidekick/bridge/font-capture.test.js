// plugins/sidekick/bridge/font-capture.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createFontCapture, isFontUrl } = require('./font-capture')

// Just enough of Playwright's Page: events, evaluate, and the context's request.
function fakePage({ entries = [], fetched = {} } = {}) {
  const handlers = {}
  const gets = []
  const page = {
    entries,
    on: (event, fn) => { (handlers[event] = handlers[event] || []).push(fn) },
    emit: (event, arg) => { for (const fn of handlers[event] || []) fn(arg) },
    evaluate: async () => page.entries.slice(),
    context: () => ({
      request: {
        get: async (url, options) => {
          gets.push([url, options])
          const got = fetched[url]
          if (!got) throw new Error('net::ERR_FAILED')
          return { status: () => got.status, headers: () => ({ 'content-type': got.type || '' }), body: async () => Buffer.from(got.body || '') }
        }
      }
    })
  }
  page.gets = gets
  return page
}

function response(url, { type = 'font', status = 200, contentType = 'font/woff2', body = 'font bytes' } = {}) {
  return {
    url: () => url,
    status: () => status,
    headers: () => ({ 'content-type': contentType }),
    body: async () => (body instanceof Error ? Promise.reject(body) : Buffer.from(body)),
    request: () => ({ resourceType: () => type, url: () => url })
  }
}

function capture(over = {}) {
  const posted = []
  const c = createFontCapture({ post: async (font) => { posted.push(font) }, ...over })
  return { c, posted }
}

test('isFontUrl: woff2, woff, ttf, otf and eot by the pathname, never the query', () => {
  for (const url of ['https://a.test/x.woff2', 'https://a.test/x.WOFF', 'http://a.test/x.ttf?v=1', 'https://a.test/x.otf#f', 'https://a.test/x.eot?#iefix']) assert.ok(isFontUrl(url), url)
  for (const url of ['https://a.test/x.css', 'https://a.test/x?f=a.woff2', 'data:font/woff2;base64,AA', 'nope']) assert.ok(!isFontUrl(url), url)
})

test('a font response is posted once with its URL (no fragment), content type and base64 body; a second response for the same URL is not', async () => {
  const { c, posted } = capture()
  const page = fakePage()
  c.attach(page)
  page.emit('response', response('https://a.test/static/a.woff2#x'))
  page.emit('response', response('https://a.test/static/a.woff2'))
  await c.settle()
  assert.deepEqual(posted, [{ url: 'https://a.test/static/a.woff2', contentType: 'font/woff2', base64: Buffer.from('font bytes').toString('base64') }])
  assert.deepEqual(c.urls(), ['https://a.test/static/a.woff2'])
})

test('a non-font response, a 404 font, a data: font and a font over maxFontBytes are not posted', async () => {
  const { c, posted } = capture({ maxFontBytes: 4 })
  const page = fakePage()
  c.attach(page)
  page.emit('response', response('https://a.test/a.css', { type: 'stylesheet', contentType: 'text/css', body: 'x' }))
  page.emit('response', response('https://a.test/missing.woff2', { status: 404, body: 'x' }))
  page.emit('response', response('data:font/woff2;base64,AAAA', { body: 'x' }))
  page.emit('response', response('https://a.test/big.woff2', { body: 'too big' }))
  await c.settle()
  assert.deepEqual(posted, [])
})

test('fonts already loaded at attach (performance entries) are fetched through the context\'s request and posted; a later load event posts only the new ones; a 302 from the request is skipped', async () => {
  const fetched = {
    'https://a.test/early.woff': { status: 200, type: 'font/woff', body: 'early' },
    'https://a.test/gated.otf': { status: 302, body: '' },
    'https://a.test/later.ttf': { status: 200, type: '', body: 'later' }
  }
  const page = fakePage({ entries: ['https://a.test/app.css', 'https://a.test/early.woff', 'https://a.test/gated.otf'], fetched })
  const { c, posted } = capture()
  c.attach(page)
  await c.settle()
  assert.deepEqual(posted.map((f) => [f.url, f.contentType, Buffer.from(f.base64, 'base64').toString()]), [['https://a.test/early.woff', 'font/woff', 'early']])
  assert.deepEqual(page.gets[0], ['https://a.test/early.woff', { failOnStatusCode: false, maxRedirects: 0 }])
  page.entries.push('https://a.test/later.ttf')
  page.emit('load')
  await c.settle()
  assert.deepEqual(posted.map((f) => f.url), ['https://a.test/early.woff', 'https://a.test/later.ttf'])
  assert.equal(posted[1].contentType, 'font/ttf')
  assert.equal(page.gets.filter(([u]) => u === 'https://a.test/early.woff').length, 1, 'never fetched twice')
})

test('a throwing body(), evaluate, request.get or post never escapes the listener, and settle() still resolves', async () => {
  const page = fakePage({ entries: ['https://a.test/x.woff2'] })
  page.evaluate = async () => { throw new Error('page closed') }
  const { c } = capture({ post: async () => { throw new Error('bridge down') } })
  c.attach(page)
  page.emit('response', response('https://a.test/a.woff2', { body: new Error('body gone') }))
  page.emit('response', response('https://a.test/b.woff2'))
  const throwing = { request: () => { throw new Error('mid-navigation') } }
  page.emit('response', throwing)
  page.evaluate = async () => ['https://a.test/x.woff2']
  page.emit('load')
  await c.settle()
  assert.ok(c.urls().includes('https://a.test/b.woff2'))
})
