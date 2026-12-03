'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadAuthAdapter, runAuth, formatHeaders } = require('./auth')

test('an adapter is a function, exported directly or as default', () => {
  const fn = async () => ({})
  assert.equal(loadAuthAdapter('/a.js', { requireImpl: () => fn }), fn)
  assert.equal(loadAuthAdapter('/a.js', { requireImpl: () => ({ default: fn }) }), fn)
  assert.throws(() => loadAuthAdapter('/a.js', { requireImpl: () => ({}) }), /\/a\.js must export a function/)
})

test('the result is normalised: ISO or ms expiry, account, printOnFailure only when explicitly true', async () => {
  const r = await runAuth(async (args) => {
    assert.deepEqual(Object.keys(args).sort(), ['env', 'log', 'password', 'url', 'user'])
    return { headers: { authorization: 'Bearer A', 'x-id-token': 'I' }, account: 'a@b.com', subject: 's1', expiresAt: '2026-10-11T10:00:00.000Z' }
  }, { env: 'local', url: 'http://a.test', user: 'a@b.com', password: 'pw', log: () => {} })
  assert.deepEqual(r, {
    headers: { authorization: 'Bearer A', 'x-id-token': 'I' }, account: 'a@b.com', subject: 's1',
    expiresAt: Date.parse('2026-10-11T10:00:00.000Z'), printOnFailure: false
  })
  assert.equal((await runAuth(async () => ({ headers: {}, expiresAt: 5, printOnFailure: true }), {})).expiresAt, 5)
  assert.equal((await runAuth(async () => ({ printOnFailure: 'yes' }), {})).printOnFailure, false)
})

test('a broken result is refused with a reason', async () => {
  await assert.rejects(runAuth(async () => null, {}), /returned nothing/)
  await assert.rejects(runAuth(async () => ({ headers: { a: 1 } }), {}), /header "a" must be a string/)
  await assert.rejects(runAuth(async () => ({ expiresAt: 'soon' }), {}), /expiresAt/)
})

test('formatHeaders prints one header per line, for the printOnFailure path', () => {
  assert.equal(formatHeaders({ authorization: 'Bearer A', 'x-id-token': 'I' }), 'authorization: Bearer A\nx-id-token: I')
})
