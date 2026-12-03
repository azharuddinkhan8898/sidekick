'use strict'
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const so = require('./session-origins')

beforeEach(() => so.configure({ origins: [], assetOrigins: [] }))

test('origins are normalised: default ports dropped, paths and queries ignored, duplicates removed', () => {
  const snap = so.configure({
    origins: ['https://staging.example.com:443/path?x=1', 'https://staging.example.com', 'http://local.test:3000/'],
    assetOrigins: ['http://localhost:3001/static/js/x.js']
  })
  assert.deepEqual(snap, { origins: ['https://staging.example.com', 'http://local.test:3000'], assetOrigins: ['http://localhost:3001'] })
  assert.equal(so.primary(), 'https://staging.example.com')
})

test('non-http(s) origins are refused', () => {
  assert.throws(() => so.configure({ origins: ['file:///etc/passwd'] }), /http\(s\)/)
  assert.throws(() => so.configure({ origins: ['not a url'] }), /http\(s\)/)
})

test('normaliseOrigin validates the same way, without changing any state', () => {
  so.configure({ origins: ['http://kept.test'] })
  assert.equal(so.normaliseOrigin('https://a.test:443/x?y=1'), 'https://a.test')
  assert.throws(() => so.normaliseOrigin('ftp://a.test'), /http\(s\)/)
  assert.equal(so.primary(), 'http://kept.test')
})

test('isSessionOrigin is an exact origin match, never a prefix', () => {
  so.configure({ origins: ['http://local.test:3000'] })
  assert.equal(so.isSessionOrigin('http://local.test:3000/en/app'), true)
  assert.equal(so.isSessionOrigin('http://local.test:3000.evil.com/x'), false)
  assert.equal(so.isSessionOrigin('http://local.test:30000/x'), false)
  assert.equal(so.isSessionOrigin('https://local.test:3000/x'), false)
  assert.equal(so.isSessionOrigin(''), false)
})

test('toSessionUrl: absolute URLs must be on a session origin and come back unchanged', () => {
  so.configure({ origins: ['http://local.test:3000', 'https://sso.test'] })
  assert.equal(so.toSessionUrl('http://local.test:3000/en/a'), 'http://local.test:3000/en/a')
  assert.equal(so.toSessionUrl('https://sso.test/login'), 'https://sso.test/login')
  assert.equal(so.toSessionUrl('https://evil.test/'), null)
})

test('toSessionUrl: a path joins the current page when it is on a session origin, else the primary', () => {
  so.configure({ origins: ['http://local.test:3000', 'https://sso.test'] })
  assert.equal(so.toSessionUrl('/en/a'), 'http://local.test:3000/en/a')
  assert.equal(so.toSessionUrl('en/a'), 'http://local.test:3000/en/a')
  assert.equal(so.toSessionUrl('/x', { currentUrl: 'https://sso.test/login' }), 'https://sso.test/x')
  assert.equal(so.toSessionUrl('/x', { currentUrl: 'https://other.test/' }), 'http://local.test:3000/x')
})

test('unconfigured: nothing is a session origin and paths have nowhere to go', () => {
  assert.equal(so.primary(), '')
  assert.equal(so.toSessionUrl('/en/a'), null)
  assert.match(so.describeOrigins(), /sidekick launch/)
})

test('settle origins are the session origins plus the asset origins', () => {
  so.configure({ origins: ['http://local.test:3000'], assetOrigins: ['http://localhost:3001'] })
  assert.deepEqual(so.settleOrigins(), ['http://local.test:3000', 'http://localhost:3001'])
  assert.equal(so.describeOrigins(), 'local.test:3000')
})

test('where: a path on a session origin, the origin alone off it — never a query', () => {
  const so = require('./session-origins')
  const before = so.snapshot()
  so.configure({ origins: ['http://a.test'] })
  try {
    assert.deepEqual(so.where('http://a.test/en/x?y=1#z'), { path: '/en/x?y=1', offOrigin: '' })
    assert.deepEqual(so.where('https://idp.test/authorize?state=secret'), { path: '', offOrigin: 'https://idp.test' })
    assert.deepEqual(so.where('about:blank'), { path: '', offOrigin: 'about:blank' })
  } finally {
    so.configure(before)
  }
})

test('splitSessionUrl: a path and the origin index, or null off the session origins', () => {
  const so = require('./session-origins')
  const before = so.snapshot()
  so.configure({ origins: ['http://a.test', 'http://sso.test'] })
  try {
    assert.deepEqual(so.splitSessionUrl('http://sso.test/login?next=1#top'), { path: '/login?next=1#top', index: 1 })
    assert.equal(so.splitSessionUrl('https://elsewhere.test/'), null)
  } finally {
    so.configure(before)
  }
})

test('isAssetOrigin: an asset origin that is not also an app origin', () => {
  so.configure({ origins: ['http://local.test:3000'], assetOrigins: ['http://localhost:3001', 'http://local.test:3000'] })
  assert.equal(so.isAssetOrigin('http://localhost:3001/static/js/client.js'), true)
  assert.equal(so.isAssetOrigin('http://local.test:3000/api'), false, 'an app origin is never an asset origin')
  assert.equal(so.isAssetOrigin('http://localhost:30011/x'), false)
  assert.equal(so.isAssetOrigin('not a url'), false)
})
