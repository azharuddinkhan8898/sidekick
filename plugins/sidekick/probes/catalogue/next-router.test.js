'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { collect, NAMES } = require('./next-router')
const { fixtures } = require('../fixtures')

// Provider fibers as React renders them: React 19 uses the context itself as the provider type; 16–18 use
// { $$typeof: provider, _context }. Chained leaf → root.
const ctx19 = (displayName) => ({ $$typeof: Symbol.for('react.context'), displayName })
const ctx18 = (displayName) => ({ $$typeof: Symbol.for('react.provider'), _context: { $$typeof: Symbol.for('react.context'), displayName } })
function chain (...fibers) {
  for (let i = 0; i < fibers.length - 1; i += 1) fibers[i].return = fibers[i + 1]
  return fibers[0]
}

test('the context names the probe reads exist in every captured Next version', () => {
  const nexts = fixtures('next')
  assert.ok(nexts.length >= 2, 'run node verify/capture-probe-fixtures.js')
  for (const f of nexts) for (const name of Object.keys(NAMES)) assert.ok(f.contexts.includes(name), `${name} in Next ${f.version}`)
})

test('App Router: the nearest pathname, params and search params up the fiber chain, in either React', () => {
  for (const ctx of [ctx19, ctx18]) {
    const fiber = chain(
      { type: 'div', memoizedProps: { children: null } },
      { type: ctx('PathParamsContext'), memoizedProps: { value: { id: '42' }, children: null } },
      { type: ctx('PathnameContext'), memoizedProps: { value: '/boards/42', children: null } },
      { type: ctx('PathParamsContext'), memoizedProps: { value: {}, children: null } },
      { type: ctx('SearchParamsContext'), memoizedProps: { value: new URLSearchParams('tab=stats'), children: null } }
    )
    assert.deepEqual(collect({ fiber }, { next: { appDir: true } }), { router: 'app', pathname: '/boards/42', params: { id: '42' }, searchParams: { tab: 'stats' } })
  }
})

test('a consumer (no value prop) is not a provider', () => {
  const fiber = chain({ type: ctx19('PathnameContext'), memoizedProps: { children: () => null } })
  assert.equal(collect({ fiber }, {}), undefined)
})

test('App Router with no context names (a production build) falls back to location, and says so', () => {
  const got = collect({ fiber: { type: 'div', memoizedProps: {}, return: null } }, { next: { appDir: true }, location: { pathname: '/boards/42' } })
  assert.equal(got.router, 'app')
  assert.equal(got.pathname, '/boards/42')
  assert.match(got.note, /no PathnameContext above the pick/)
})

test('Pages Router: window.next.router', () => {
  const win = { next: { router: { pathname: '/boards/[id]', asPath: '/boards/42?tab=stats', query: { id: '42', tab: 'stats' }, locale: 'en' } } }
  assert.deepEqual(collect({ fiber: null }, win), { router: 'pages', pathname: '/boards/[id]', asPath: '/boards/42?tab=stats', query: { id: '42', tab: 'stats' }, locale: 'en' })
})

// Next 13+ mounts PathnameContext and its siblings in the Pages Router too (so next/navigation's hooks work
// there); found by live-check-next on Next 14.2.35. window.next decides the router, not the contexts.
test('Pages Router with the navigation contexts above the pick is still the Pages Router', () => {
  const fiber = chain(
    { type: 'div', memoizedProps: { children: null } },
    { type: ctx18('PathParamsContext'), memoizedProps: { value: null, children: null } },
    { type: ctx18('PathnameContext'), memoizedProps: { value: '/en', children: null } }
  )
  const win = { next: { version: '14.2.35', router: { pathname: '/[locale]', asPath: '/en', query: { locale: 'en' }, locale: undefined }, emitter: {} } }
  assert.deepEqual(collect({ fiber }, win), { router: 'pages', pathname: '/[locale]', asPath: '/en', query: { locale: 'en' }, locale: undefined })
})

test('not Next: nothing comes back', () => {
  assert.equal(collect({ fiber: null }, {}), undefined)
  assert.equal(collect({}, undefined), undefined)
})
