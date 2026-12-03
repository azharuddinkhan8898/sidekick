// plugins/sidekick/bridge/refs.test.js
// Ref resolution against a fake page. The rule under test is replay's: exactly one match or nothing —
// a ref must never land on the first of several look-alikes.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRefTable, resolveRef, REF_RE } = require('./refs')

// counts: selector key → how many nodes match. Keys: css string, `role:<role>:<name>`, `text:<text>`.
function fakePage(counts = {}) {
  const stamped = []
  const tried = []
  const loc = (key) => ({
    count: async () => {
      tried.push(key)
      return counts[key] || 0
    },
    evaluate: async (fn, arg) => stamped.push([key, arg])
  })
  return {
    stamped,
    tried,
    locator: (css) => loc(css),
    getByRole: (role, { name }) => loc(`role:${role}:${name}`),
    getByText: (text) => loc(`text:${text}`),
    evaluate: async () => undefined
  }
}

test('REF_RE accepts e<digits> and nothing else', () => {
  assert.ok(REF_RE.test('e12'))
  for (const not of ['e', '12', 'e1a', 'E1', ' e1']) assert.ok(!REF_RE.test(not), not)
})

test('a stamped node that still exists resolves by ref', async () => {
  const page = fakePage({ '[data-dc-ref="e3"]': 1 })
  const hit = await resolveRef(page, createRefTable(), 'e3')
  assert.equal(hit.ok, true)
  assert.equal(hit.resolvedBy, 'ref')
})

test('a re-rendered node is re-found through its best unique candidate and re-stamped', async () => {
  const table = createRefTable()
  table.remember([{ ref: 'e3', candidates: [{ kind: 'role', role: 'button', name: 'Pay now' }, { kind: 'testid', css: '[data-testid="pay"]' }] }])
  const page = fakePage({ '[data-testid="pay"]': 1, 'role:button:Pay now': 1 })
  const hit = await resolveRef(page, table, 'e3')
  assert.equal(hit.resolvedBy, 'fallback')
  assert.equal(page.tried.indexOf('[data-testid="pay"]') < page.tried.indexOf('role:button:Pay now') ||
    !page.tried.includes('role:button:Pay now'), true, 'testid outranks role, whatever order they were stored in')
  assert.deepEqual(page.stamped.at(-1), ['[data-testid="pay"]', 'e3'])
})

test('a fallback that matches several nodes is stale, never first-of-many', async () => {
  const table = createRefTable()
  table.remember([{ ref: 'e3', candidates: [{ kind: 'text', text: 'Select' }] }])
  const hit = await resolveRef(fakePage({ 'text:Select': 6 }), table, 'e3')
  assert.equal(hit.ok, false)
  assert.equal(hit.reason, 'stale ref e3 — run snapshot again')
})

test('an unknown ref is stale', async () => {
  const hit = await resolveRef(fakePage(), createRefTable(), 'e41')
  assert.equal(hit.ok, false)
  assert.match(hit.reason, /stale ref e41/)
})

test('clear forgets every ref', () => {
  const table = createRefTable()
  table.remember([{ ref: 'e1', candidates: [] }, { ref: 'e2' }])
  assert.equal(table.size(), 2)
  table.clear()
  assert.equal(table.size(), 0)
  assert.deepEqual(table.candidates('e1'), [])
})

// Final review, Important 3: Playwright's getByRole name match is a case-insensitive substring by
// default, so "Pay" would fall back onto "Pay $34 now". A fallback must match the whole name.
test('a role fallback matches the whole name, never a substring', async () => {
  const table = createRefTable()
  table.remember([{ ref: 'e3', candidates: [{ kind: 'role', role: 'button', name: 'Pay' }] }])
  const seen = []
  const page = fakePage({ 'role:button:Pay': 1 })
  const getByRole = page.getByRole
  page.getByRole = (role, opts) => { seen.push(opts); return getByRole(role, opts) }
  await resolveRef(page, table, 'e3')
  assert.deepEqual(seen[0], { name: 'Pay', exact: true })
})

// Final review, Important 2: an SPA changes route client-side, so the full-load reset rarely runs.
// A ref's fallback must not land on a same-named element of a different route.
test('a fallback is refused on a different route than the one the ref was taken on', async () => {
  const table = createRefTable()
  table.remember([{ ref: 'e2', candidates: [{ kind: 'text', text: 'Continue' }] }], { path: 'http://local.todoapp.test:3000/a' })
  const page = fakePage({ 'text:Continue': 1 })
  page.url = () => 'http://local.todoapp.test:3000/b'
  const moved = await resolveRef(page, table, 'e2')
  assert.equal(moved.ok, false)
  assert.match(moved.reason, /stale ref e2/)
  page.url = () => 'http://local.todoapp.test:3000/a?x=1'
  assert.equal((await resolveRef(page, table, 'e2')).resolvedBy, 'fallback', 'same route, different query: still allowed')
})

// Spec §7.1: the refs fallback is keyed on origin + path. Two session origins (an extra SSO origin) can
// share a path, and a ref from one must not fall back onto a same-named button of the other.
test('the same path on another origin is another route', async () => {
  const { routeOf } = require('./refs')
  assert.equal(routeOf('http://a.test/x?q=1'), 'http://a.test/x')
  const table = createRefTable()
  table.remember([{ ref: 'e4', candidates: [{ kind: 'text', text: 'Continue' }] }], { path: routeOf('http://a.test/x') })
  const page = fakePage({ 'text:Continue': 1 })
  page.url = () => 'http://b.test/x'
  assert.equal((await resolveRef(page, table, 'e4')).ok, false)
})
