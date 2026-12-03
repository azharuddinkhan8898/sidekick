'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { collect } = require('./react-router')
const { fixtures, fromShape } = require('../fixtures')

const byMajor = (m) => fixtures('react-router').filter((f) => f.version.startsWith(`${m}.`))

test('fixtures exist for React Router 5 and 6', () => {
  assert.ok(byMajor(5).length && byMajor(6).length, 'run node verify/capture-probe-fixtures.js')
})

test("v5: the nearest <Route>'s match, before the router's root match", () => {
  for (const f of byMajor(5)) {
    const got = collect({ contextValues: [{ other: 1 }, fromShape(f.values.route), fromShape(f.values.router)] })
    assert.deepEqual(got, {
      version: 5,
      location: { pathname: '/boards/42', search: '', hash: '' },
      route: { path: '/boards/:id', url: '/boards/42', params: { id: '42' }, isExact: true }
    }, f.version)
  }
})

test("v6: the nearest route's pattern, url and params, and the location", () => {
  for (const f of byMajor(6)) {
    const got = collect({ contextValues: [fromShape(f.values.route), fromShape(f.values.location), fromShape(f.values.navigation)] })
    assert.deepEqual(got, {
      version: 6,
      location: { pathname: '/boards/42', search: '', hash: '' },
      route: { path: '/boards/:id', url: '/boards/42', params: { id: '42' } }
    }, f.version)
  }
})

test('nested v6 routes join into one pattern', () => {
  const route = { outlet: null, matches: [{ route: { path: '/boards' }, pathname: '/boards', params: {} }, { route: { path: ':id' }, pathname: '/boards/42', params: { id: '42' } }] }
  assert.deepEqual(collect({ contextValues: [route] }).route, { path: '/boards/:id', url: '/boards/42', params: { id: '42' } })
})

test('no router: nothing comes back; a throwing value costs nothing', () => {
  const hostile = Object.defineProperty({}, 'history', { get () { throw new Error('no') } })
  assert.equal(collect({ contextValues: [hostile, { location: 'x' }] }), undefined)
  assert.equal(collect({}), undefined)
})
