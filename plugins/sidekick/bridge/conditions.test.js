// plugins/sidekick/bridge/conditions.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const conditions = require('./conditions')

const ok = (value, extra = {}) => ({ status: 'ok', value, ...extra })
const OVERDUE_RULE = { mode: 'any', entries: [
  { group: { mode: 'all', label: 'shared, not archived', entries: [
    { var: 'flag', op: 'isTrue' },
    { var: 'reminders', quantifier: 'any', where: [{ field: 'isShared', op: 'isTrue' }, { field: 'isArchived', op: 'isFalse' }] }] } },
  { group: { mode: 'all', label: 'locked with a shared list', entries: [
    { var: 'flag', op: 'isTrue' }, { var: 'state', op: 'equals', value: 'LOCKED' },
    { var: 'reminders', quantifier: 'any', where: [{ field: 'isShared', op: 'isTrue' }] }] } }] }

test('a real overdue-badge rule, both ways', () => {
  const vars = (reminders, state = 'ACTIVE') => new Map([['flag', ok(true)], ['state', ok(state)], ['reminders', ok(reminders)]])
  assert.equal(conditions.evaluateWhen(OVERDUE_RULE, vars([{ isShared: true, isArchived: true }, { isShared: true, isArchived: false }])).result, true)
  assert.equal(conditions.evaluateWhen(OVERDUE_RULE, vars([{ isShared: true, isArchived: true }])).result, false)
  assert.equal(conditions.evaluateWhen(OVERDUE_RULE, vars([{ isShared: true, isArchived: true }], 'LOCKED')).result, true)
})

test('OVERDUE_RULE normalises to itself', () => {
  const r = conditions.normaliseWhen(OVERDUE_RULE, { known: new Set(['flag', 'state', 'reminders']) })
  assert.equal(r.ok, true)
  assert.deepEqual(r.when, OVERDUE_RULE)
})

test('empty arrays: any false, every false, none true; missing reads as empty (ruling 3)', () => {
  const w = (q) => ({ mode: 'all', entries: [{ var: 'a', quantifier: q, where: [{ field: 'x', op: 'isTrue' }] }] })
  for (const [q, want] of [['any', false], ['every', false], ['none', true]]) {
    assert.equal(conditions.evaluateWhen(w(q), new Map([['a', ok([])]])).result, want, q)
    const missing = conditions.evaluateWhen(w(q), new Map([['a', ok(undefined, { missing: true })]]))
    assert.equal(missing.result, want); assert.match(missing.trace.join('\n'), /missing, treated as empty/)
    assert.equal(missing.failure, undefined)
  }
})

test('an unread variable is a failure, not false (V11)', () => {
  const r = conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'isTrue' }] },
    new Map([['a', { status: 'unread', reason: 'no GET /api/x response within 90s' }]]))
  assert.equal(r.result, false); assert.match(r.failure, /a couldn't be read: no GET \/api\/x response/)
})

test('an unread variable fails the condition even when another entry would decide it', () => {
  const r = conditions.evaluateWhen({ mode: 'any', entries: [{ var: 'b', op: 'isTrue' }, { var: 'a', op: 'isTrue' }] },
    new Map([['a', { status: 'unread', reason: 'gone' }], ['b', ok(true)]]))
  assert.equal(r.result, false); assert.match(r.failure, /a couldn't be read/)
})

test('an unread right-hand variable is a failure too', () => {
  const r = conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'equals', ref: 'b' }] },
    new Map([['a', ok(1)], ['b', { status: 'unread', reason: 'element gone' }]]))
  assert.match(r.failure, /b couldn't be read: element gone/)
  const both = conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'equals', ref: 'b' }] },
    new Map([['a', ok('34,00 €')], ['b', ok(34)]]))
  assert.equal(both.result, true)
})

test('a missing scalar fails except for exists / isMissing', () => {
  const m = new Map([['a', ok(undefined, { missing: true })]])
  assert.match(conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'equals', value: '1' }] }, m).failure, /a is missing/)
  assert.equal(conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'isMissing' }] }, m).result, true)
  assert.equal(conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'exists' }] }, m).result, false)
  assert.equal(conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'exists' }] }, m).failure, undefined)
})

test('a comparison that cannot be made (not a number) is a failure', () => {
  const r = conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', op: 'greaterThan', value: '4' }] }, new Map([['a', ok('N/A')]]))
  assert.match(r.failure, /not a number/)
})

test('a non-array under an array test fails with a reason', () => {
  const r = conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', quantifier: 'any', where: [{ field: 'x', op: 'isTrue' }] }] },
    new Map([['a', ok(5)]]))
  assert.equal(r.result, false); assert.match(r.failure, /a is not an array/)
})

test('a field missing on an item makes that item not match, without failing', () => {
  const w = { mode: 'all', entries: [{ var: 'a', quantifier: 'any', where: [{ field: 'deep.x', op: 'isTrue' }] }] }
  assert.equal(conditions.evaluateWhen(w, new Map([['a', ok([{}, { deep: { x: true } }])]])).result, true)
  const r = conditions.evaluateWhen(w, new Map([['a', ok([{}, { deep: {} }])]]))
  assert.equal(r.result, false); assert.equal(r.failure, undefined)
})

test('the trace names the item that decided it', () => {
  const w = (q) => ({ mode: 'all', entries: [{ var: 'a', quantifier: q, where: [{ field: 'x', op: 'isTrue' }] }] })
  const items = ok([{ x: false }, { x: true }])
  assert.match(conditions.evaluateWhen(w('any'), new Map([['a', items]])).trace.join('\n'), /item 1 matches/)
  assert.match(conditions.evaluateWhen(w('every'), new Map([['a', items]])).trace.join('\n'), /item 0 doesn't/)
  assert.match(conditions.evaluateWhen(w('none'), new Map([['a', items]])).trace.join('\n'), /item 1 matches/)
  assert.match(conditions.evaluateWhen(w('any'), new Map([['a', items]])).trace.join('\n'), /2 items/)
})

test('the trace shows each test with the value it read', () => {
  const r = conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'isArchived', op: 'isFalse' }] }, new Map([['isArchived', ok(true)]]))
  assert.match(r.trace.join('\n'), /isArchived is false — isArchived = true ✗/)
})

test('normaliseWhen refuses what the spec forbids', () => {
  const known = new Set(['a', 'b'])
  const bad = [
    [{ mode: 'all', entries: [{ group: { mode: 'all', entries: [{ group: { mode: 'all', entries: [] } }] } }] }, /one level/],
    [{ mode: 'all', entries: [{ var: 'zz', op: 'isTrue' }] }, /zz is not a variable captured before this check/],
    [{ mode: 'all', entries: [{ var: 'a', op: 'equals' }] }, /needs a value/],
    [{ mode: 'all', entries: [{ var: 'a', op: 'equals', ref: 'zz' }] }, /zz is not a variable/],
    [{ mode: 'all', entries: Array.from({ length: 9 }, () => ({ var: 'a', op: 'isTrue' })) }, /at most 8/],
    [{ mode: 'all', entries: [{ group: { mode: 'all', entries: Array.from({ length: 7 }, () => ({ var: 'a', op: 'isTrue' })) } }, { var: 'a', op: 'isTrue' }] }, /at most 8/],
    [{ mode: 'all', entries: [{ var: 'a', quantifier: 'any', where: Array.from({ length: 5 }, () => ({ field: 'x', op: 'isTrue' })) }] }, /at most 4/],
    [{ mode: 'all', entries: [{ var: 'a', quantifier: 'any', where: [{ field: '__proto__', op: 'isTrue' }] }] }, /field/],
    [{ mode: 'all', entries: [{ var: 'a', quantifier: 'any', where: [] }] }, /field test/],
    [{ mode: 'all', entries: [{ var: 'a', quantifier: 'some', where: [{ field: 'x', op: 'isTrue' }] }] }, /any item, every item or no item/],
    [{ mode: 'all', entries: [{ var: 'a', op: 'looksNice' }] }, /unknown comparison/],
    [{ mode: 'most', entries: [{ var: 'a', op: 'isTrue' }] }, /all of.*any of/],
    [{ mode: 'all', entries: [{ group: { mode: 'all', entries: [] } }] }, /empty group/]
  ]
  for (const [when, reason] of bad) assert.match(conditions.normaliseWhen(when, { known }).reason, reason)
  assert.deepEqual(conditions.normaliseWhen({ mode: 'all', entries: [] }, { known }), { ok: true, when: null })
  assert.deepEqual(conditions.normaliseWhen(undefined, { known }), { ok: true, when: null })
})

test('normaliseWhen drops a value an op does not take, and keeps a ref', () => {
  const r = conditions.normaliseWhen({ mode: 'all', entries: [{ var: 'a', op: 'isTrue', value: 'x' }, { var: 'a', op: 'equals', ref: 'b', value: 'ignored' }] },
    { known: new Set(['a', 'b']) })
  assert.deepEqual(r.when.entries, [{ var: 'a', op: 'isTrue' }, { var: 'a', op: 'equals', ref: 'b' }])
})

test('namesIn lists every variable a condition reads', () => {
  assert.deepEqual(conditions.namesIn(OVERDUE_RULE).sort(), ['flag', 'reminders', 'state'])
  assert.deepEqual(conditions.namesIn({ mode: 'all', entries: [{ var: 'a', quantifier: 'any', where: [{ field: 'x', op: 'equals', ref: 'b' }] }] }).sort(), ['a', 'b'])
  assert.deepEqual(conditions.namesIn(null), [])
})

test('describeEntry reads as English', () => {
  assert.equal(conditions.describeEntry(OVERDUE_RULE.entries[0].group.entries[1]),
    'reminders: any item where isShared is true and isArchived is false')
  assert.equal(conditions.describeEntry({ var: 'state', op: 'equals', value: 'LOCKED' }), 'state equals "LOCKED"')
  assert.equal(conditions.describeEntry({ var: 'a', op: 'equals', ref: 'b' }), 'a equals b')
  assert.match(conditions.describeEntry(OVERDUE_RULE.entries[1]), /^all of \(locked with a shared list\)/)
})

test('an unread variable fails the condition even where no item reads it (V11)', () => {
  const w = { mode: 'all', entries: [{ var: 'a', quantifier: 'none', where: [{ field: 'x', op: 'equals', ref: 'b' }] }] }
  const r = conditions.evaluateWhen(w, new Map([['a', ok([])], ['b', { status: 'unread', reason: 'gone' }]]))
  assert.equal(r.result, false); assert.match(r.failure, /b couldn't be read: gone/)
})

// ---- Plan 11: item fields in a "for each" check ----------------------------------------------------

const when1 = (entries) => ({ mode: 'all', entries })

test('item fields are read from the item; a missing one makes its test false, not a failure (ruling 3, Review Focus 2)', () => {
  const w = when1([{ var: 'item.starred', op: 'isTrue' }])
  assert.equal(conditions.evaluateWhen(w, new Map(), { item: { starred: true } }).result, true)
  const missing = conditions.evaluateWhen(w, new Map(), { item: { name: 'Bread' } })
  assert.equal(missing.result, false)
  assert.equal(missing.failure, undefined)
  assert.match(missing.trace.join('\n'), /item\.starred missing/)
  assert.equal(conditions.evaluateWhen(when1([{ var: 'item.starred', op: 'isMissing' }]), new Map(), { item: {} }).result, true)
  assert.equal(conditions.evaluateWhen(when1([{ var: 'item.starred', op: 'exists' }]), new Map(), { item: {} }).result, false)
  assert.equal(conditions.evaluateWhen(when1([{ var: 'item.x', op: 'equals', value: 'null' }]), new Map(), { item: { x: null } }).result, true)
  assert.equal(conditions.evaluateWhen(when1([{ var: 'item.x', op: 'notEquals', value: 'a' }]), new Map(), { item: {} }).result, false,
    'missing is false for every op but exists / isMissing, as an array test\'s field test')
})

test('an item field on the right compares against the item', () => {
  const vars = new Map([['budget', ok(30)]])
  const w = when1([{ var: 'budget', op: 'greaterThan', ref: 'item.price' }])
  assert.equal(conditions.evaluateWhen(w, vars, { item: { price: 25 } }).result, true)
  const missing = conditions.evaluateWhen(w, vars, { item: {} })
  assert.equal(missing.result, false)
  assert.equal(missing.failure, undefined)
})

test('item fields inside a group and as a field test\'s ref', () => {
  const vars = new Map([['reminders', ok([{ code: 'A' }, { code: 'B' }])]])
  const w = { mode: 'any', entries: [
    { group: { mode: 'all', entries: [{ var: 'item.starred', op: 'isTrue' }] } },
    { var: 'reminders', quantifier: 'any', where: [{ field: 'code', op: 'equals', ref: 'item.reminder' }] }] }
  assert.equal(conditions.evaluateWhen(w, vars, { item: { reminder: 'B' } }).result, true)
  assert.equal(conditions.evaluateWhen(w, vars, { item: { reminder: 'C' } }).result, false)
})

test('a recording variable still fails the checkpoint when unread, inside a for-each too (V11)', () => {
  const w = when1([{ var: 'item.starred', op: 'isTrue' }, { var: 'flag', op: 'isTrue' }])
  const r = conditions.evaluateWhen(w, new Map([['flag', { status: 'unread', reason: 'no response' }]]), { item: { starred: true } })
  assert.match(r.failure, /flag couldn't be read/)
})

test('normaliseWhen: item fields only in a for-each, never as an array test', () => {
  const known = new Set(['boards'])
  assert.match(conditions.normaliseWhen(when1([{ var: 'item.starred', op: 'isTrue' }]), { known }).reason, /only for a "for each"/)
  assert.match(conditions.normaliseWhen(when1([{ var: 'boards', op: 'equals', ref: 'item.name' }]), { known }).reason, /only for a "for each"/)
  assert.equal(conditions.normaliseWhen(when1([{ var: 'item.starred', op: 'isTrue' }]), { known, allowItem: true }).ok, true)
  assert.equal(conditions.normaliseWhen(when1([{ var: 'boards', op: 'contains', ref: 'item.name' }]), { known, allowItem: true }).ok, true)
  assert.match(conditions.normaliseWhen(when1([{ var: 'item.tags', quantifier: 'any', where: [{ field: 'x', op: 'isTrue' }] }]), { known, allowItem: true }).reason, /can't be over an item field/)
  for (const bad of ['item.__proto__', 'item.', 'item.a..b', 'item']) {
    assert.equal(conditions.normaliseWhen(when1([{ var: bad, op: 'isTrue' }]), { known, allowItem: true }).ok, false, bad)
  }
})

test('isItemName and itemField', () => {
  assert.equal(conditions.isItemName('item.price.amount'), true)
  assert.equal(conditions.isItemName('items'), false)
  assert.equal(conditions.isItemName('item'), false)
  assert.equal(conditions.itemField('item.price.amount'), 'price.amount')
})

test('firstWhere: the first item passing every field test (Plan 18)', () => {
  const items = [{ e: false }, { e: true, id: 'b' }, { e: true }]
  const starred = [{ field: 'e', op: 'isTrue' }]
  assert.deepEqual(conditions.firstWhere(items, starred, new Map()), { index: 1 })
  assert.deepEqual(conditions.firstWhere(items, [], new Map()), { index: 0 })
  assert.deepEqual(conditions.firstWhere([], [], new Map()), { index: null })
  assert.deepEqual(conditions.firstWhere([{ e: false }, {}], starred, new Map()), { index: null })
  const viaRef = conditions.firstWhere([{ id: 'a' }, { id: 'b' }], [{ field: 'id', op: 'equals', ref: 'want' }], new Map([['want', ok('b')]]))
  assert.deepEqual(viaRef, { index: 1 })
  const missing = conditions.firstWhere(items, [{ field: 'id', op: 'equals', ref: 'nope' }], new Map())
  assert.equal(missing.index, null)
  assert.match(missing.failure, /nope/)
})

test('itemMatches: one item against field tests', () => {
  assert.deepEqual(conditions.itemMatches({ a: 1 }, [{ field: 'a', op: 'equals', value: '1' }], new Map()), { ok: true })
  assert.deepEqual(conditions.itemMatches({}, [{ field: 'a', op: 'exists' }], new Map()), { ok: false })
  assert.match(conditions.itemMatches({ a: 1 }, [{ field: 'a', op: 'equals', ref: 'x' }], new Map()).failure, /x/)
})

test('normaliseWhere: the same limits as an array test', () => {
  const known = new Set(['want'])
  const t = { field: 'e', op: 'isTrue' }
  assert.deepEqual(conditions.normaliseWhere([t], { known }), { ok: true, where: [{ field: 'e', op: 'isTrue' }] })
  assert.deepEqual(conditions.normaliseWhere([], { known }), { ok: true, where: [] })
  assert.match(conditions.normaliseWhere([t, t, t, t, t], { known }).reason, /at most 4/)
  assert.match(conditions.normaliseWhere([{ field: 'id', op: 'equals', ref: 'other' }], { known }).reason, /other/)
  assert.equal(conditions.normaliseWhere([{ field: 'id', op: 'equals', ref: 'want' }], { known }).ok, true)
  assert.match(conditions.normaliseWhere([{ field: 'a..b', op: 'isTrue' }], { known }).reason, /isn't a field path/)
  assert.match(conditions.normaliseWhere([{ field: 'a', op: 'bogus' }], { known }).reason, /unknown comparison/)
  assert.equal(conditions.normaliseWhere([t], { known, subject: 'boards' }).ok, true)
  assert.match(conditions.normaliseWhere([{ field: 'a', op: 'bogus' }], { known, subject: 'boards' }).reason, /^boards\.a: /)
  assert.equal(conditions.normaliseWhere('nope', { known }).ok, false)
})
