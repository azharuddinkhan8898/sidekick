// plugins/sidekick/bridge/credentials.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { dropCredentials, scrubStrings } = require('./credentials')

// A JWT-shaped value (not a real token).
const JWT = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIiLCJleHAiOjF9.c2lnbmF0dXJlLXBhcnQtb25l'
const enc = encodeURIComponent

test('dropCredentials: a JWT goes wherever it is: plain text, a URL fragment, a percent-encoded URL inside another', () => {
  assert.equal(dropCredentials(`token was ${JWT}.`), 'token was [dropped].')
  assert.equal(
    dropCredentials(`https://app.test/en/app/overview?acr_values=loa2pm#id_token=${JWT}`),
    'https://app.test/en/app/overview?acr_values=loa2pm#id_token=[dropped]'
  )
  const pixel = `https://pixel.example.com/action/0?ti=1&p=${enc(`https://app.test/x#id_token=${JWT}`)}&r=`
  const out = dropCredentials(pixel)
  assert.ok(!out.includes(JWT.slice(0, 20)), out)
  assert.ok(out.startsWith('https://pixel.example.com/action/0?ti=1&p='))
})

test('dropCredentials: a drop-listed parameter\'s value goes in a query or a fragment, plain or percent-encoded; others stay', () => {
  assert.equal(dropCredentials('https://a.test/cb#access_token=opaque123&state=xyz'), 'https://a.test/cb#access_token=[dropped]&state=xyz')
  assert.equal(dropCredentials('https://a.test/cb?refresh_token=r1&page=2'), 'https://a.test/cb?refresh_token=[dropped]&page=2')
  const nested = `https://t.test/b?u=${enc('https://a.test/cb#state=s&access_token=opaque123')}`
  const out = dropCredentials(nested)
  assert.ok(!out.includes('opaque123'), out)
  assert.ok(out.includes(enc('https://a.test/cb#state=s&')), out)
})

test('dropCredentials: text with no credential comes back byte for byte', () => {
  for (const text of [
    'https://app.test/en/app/overview?acr_values=loa2pm#section-2',
    '$a=1%7C1%7C_load_%7C_load_%7C-%7C1792513694695%7C0%7Cdn',
    'plain words, a=b&c=d, and eyJ but no token',
    ''
  ]) assert.equal(dropCredentials(text), text)
})

test('scrubStrings: every string in a value, keys and nesting kept; non-strings untouched', () => {
  const value = { a: `x#id_token=${JWT}`, list: [1, true, null, { b: JWT }], n: 3 }
  assert.deepEqual(scrubStrings(value), { a: 'x#id_token=[dropped]', list: [1, true, null, { b: '[dropped]' }], n: 3 })
})

test('scrubStrings: a { name, value } pair (a HAR query parameter, header or cookie) whose name is drop-listed loses its value', () => {
  assert.deepEqual(scrubStrings([{ name: 'access_token', value: 'opaque123' }, { name: 'lang', value: 'en' }, { name: 'x-csrf-token', value: 'abc' }]),
    [{ name: 'access_token', value: '[dropped]' }, { name: 'lang', value: 'en' }, { name: 'x-csrf-token', value: '[dropped]' }])
})
