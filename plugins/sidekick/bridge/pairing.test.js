// plugins/sidekick/bridge/pairing.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const pairing = require('./pairing')

const SHOP_ITEMS = [
  { name: 'Bread', price: 4, starred: false },
  { name: 'Bread rolls', price: 6 },
  { name: 'Weekly shop', price: 12, starred: true },
  { name: 'Pens & Paper', price: 134 }
]
const shape = (r) => r.cards.map((c) => [c.status, c.item])

test('pairs by field, whatever order the cards are in; unpaired items are ignored (V8)', () => {
  const cards = ['Weekly shop  $12 Pinned', 'Bread rolls $6', 'BREAD $4']
  const r = pairing.pair(cards, SHOP_ITEMS, { field: 'name' })
  assert.deepEqual(shape(r), [['paired', 2], ['paired', 1], ['paired', 0]]) // Review Focus 1
  assert.deepEqual(r.ignored, [3])
  assert.equal(r.capped, 0)
})

test('word boundaries, case and spacing', () => {
  assert.equal(pairing.textHas('Pens  &  PAPER  $134', 'pens & paper'), true)
  assert.equal(pairing.textHas('$134', 34), false)
  assert.equal(pairing.textHas('$34.00', 34), true)
  assert.equal(pairing.textHas('40x faster', '40'), false)
  assert.equal(pairing.textHas('List 34,00 €', 34), true)
  assert.equal(pairing.textHas('List Bread', 'list bread'), true)
})

test('a card with no item, an ambiguous card and two cards on one item all fail (V9, §7.2)', () => {
  const items = [{ name: 'Apple' }, { name: 'Pear' }]
  const r = pairing.pair(['Apple or Pear', 'Plum'], items, { field: 'name' })
  assert.deepEqual(r.cards[0], { index: 0, status: 'ambiguous', candidates: [0, 1] })
  assert.deepEqual(r.cards[1], { index: 1, status: 'unmatched' })
  const d = pairing.pair(['Apple pie', 'Apple juice'], items, { field: 'name' })
  assert.deepEqual(d.cards.map((c) => [c.status, c.other]), [['duplicate', 1], ['duplicate', 0]])
  assert.deepEqual(d.cards.map((c) => c.item), [0, 0])
  assert.deepEqual(d.ignored, [1])
})

test('booleans, null, objects and empty strings never pair', () => {
  for (const v of [true, false, null, undefined, '', '  ', { a: 1 }, [1], NaN, Infinity]) {
    assert.equal(pairing.pairValue(v), null, String(v))
  }
  assert.equal(pairing.pairValue(34), '34')
  assert.equal(pairing.pairValue('  Bread  rolls '), 'bread rolls')
  assert.equal(pairing.pair(['true'], [{ name: true }], { field: 'name' }).cards[0].status, 'unmatched')
})

test('a nested field path is read from each item', () => {
  const r = pairing.pair(['Bread $4'], [{ board: { title: 'Bread' } }], { field: 'board.title' })
  assert.deepEqual(shape(r), [['paired', 0]])
})

test('by position: card i is item i; extra items are ignored, extra cards unmatched', () => {
  const r = pairing.pair(['a', 'b', 'c'], [{}, {}], { position: true })
  assert.deepEqual(shape(r), [['paired', 0], ['paired', 1], ['unmatched', undefined]])
  assert.deepEqual(pairing.pair(['a'], [{}, {}], { position: true }).ignored, [1])
})

test('only the first MAX_CARDS cards are paired; the rest are counted in capped', () => {
  const cards = Array.from({ length: pairing.MAX_CARDS + 3 }, (_, i) => `card ${i}`)
  const r = pairing.pair(cards, [], { position: true })
  assert.equal(r.cards.length, pairing.MAX_CARDS)
  assert.equal(r.capped, 3)
})

test('a card text is clipped to MAX_CARD_TEXT before matching', () => {
  const long = `${'x '.repeat(pairing.MAX_CARD_TEXT)} Bread`
  assert.equal(pairing.pair([long], [{ name: 'Bread' }], { field: 'name' }).cards[0].status, 'unmatched')
})

test('suggest picks the field that pairs most cards, and position when none pairs', () => {
  const cards = ['Bread $4', 'Bread rolls $6']
  const s = pairing.suggest(cards, SHOP_ITEMS, pairing.fieldsOf(SHOP_ITEMS))
  assert.deepEqual(s.best, { by: 'field', field: 'name', paired: 2, total: 2 })
  // name and price tie on paired and ambiguous: the earlier field wins (ruling 7)
  assert.deepEqual(s.fields.find((f) => f.field === 'price'), { field: 'price', paired: 2, ambiguous: 0 })
  assert.deepEqual(pairing.suggest(['zzz'], SHOP_ITEMS, ['name']).best, { by: 'position', paired: 1, total: 1 })
  assert.deepEqual(pairing.fieldsOf(SHOP_ITEMS), ['name', 'price']) // starred is boolean
  assert.deepEqual(pairing.fieldsOf([]), [])
  assert.deepEqual(pairing.fieldsOf([1, 2]), [])
})

test('suggest prefers fewer ambiguous cards on a tie in paired cards', () => {
  const items = [{ a: 'x', b: 'p' }, { a: 'y', b: 'q' }]
  const s = pairing.suggest(['x y', 'x p'], items, ['a', 'b'])
  // a: card 0 ambiguous (x and y), card 1 paired → 1 paired, 1 ambiguous; b: card 1 paired, none ambiguous
  assert.deepEqual(s.fields, [{ field: 'a', paired: 1, ambiguous: 1 }, { field: 'b', paired: 1, ambiguous: 0 }])
  assert.deepEqual(s.best, { by: 'field', field: 'b', paired: 1, total: 2 })
})

test('describePairBy', () => {
  assert.equal(pairing.describePairBy({ field: 'name' }), 'by name')
  assert.equal(pairing.describePairBy({ position: true }), 'by position')
})

// Plan 12: pairing by a field ↔ a card attribute.
const BOARDS = [{ id: 'TODO-1001', starred: true }, { id: 'TODO-1002', starred: true }, { id: 'TODO-1003' }]

test('by attribute: the item value is a whole token of the card attribute (Review Focus 1, 2)', () => {
  const attrs = [{ 'data-testid': 'todo-card-TODO-1003' }, { 'data-testid': 'test-TODO-1001' }, { 'data-testid': 'test-TODO-10010' }]
  const r = pairing.pair(pairing.attrValues(attrs, 'data-testid'), BOARDS, { field: 'id', attr: 'data-testid' })
  assert.deepEqual(shape(r), [['paired', 2], ['paired', 0], ['unmatched', undefined]])
  assert.deepEqual(r.ignored, [1])
  const n = pairing.pair(pairing.attrValues([{ id: 'board-42' }, { id: 'board-420' }], 'id'), [{ id: 42 }], { field: 'id', attr: 'id' })
  assert.deepEqual(shape(n), [['paired', 0], ['unmatched', undefined]])
})

test('a card without the attribute is unmatched (Review Focus 3)', () => {
  const r = pairing.pair(pairing.attrValues([{ id: 'TODO-1001' }, {}], 'id'), BOARDS, { field: 'id', attr: 'id' })
  assert.deepEqual(shape(r), [['paired', 0], ['unmatched', undefined]])
})

test('isPairAttr and cleanCardAttrs keep id and data-*, never data-dc-* (Review Focus 4)', () => {
  for (const ok of ['id', 'data-testid', 'data-board_id', 'data-x.y']) assert.equal(pairing.isPairAttr(ok), true, ok)
  for (const no of ['class', 'href', 'aria-label', 'data-dc-ref', 'data-', 'data-a:b', 'DATA-X', `data-${'a'.repeat(64)}`]) assert.equal(pairing.isPairAttr(no), false, no)
  const raw = [{ id: 'TASK-1', class: 'card', 'data-dc-ref': 'e12', 'data-testid': 'x'.repeat(300), 'data-empty': '' }, 'nope']
  const clean = pairing.cleanCardAttrs(raw)
  assert.deepEqual(Object.keys(clean[0]), ['id', 'data-testid'])
  assert.equal(clean[0]['data-testid'].length, pairing.MAX_ATTR_VALUE)
  assert.deepEqual(clean[1], {})
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`data-a${i}`, 'v']))
  assert.equal(Object.keys(pairing.cleanCardAttrs([many])[0]).length, pairing.MAX_CARD_ATTRS)
  assert.deepEqual(pairing.cleanCardAttrs('nope'), [])
})

test('attrCandidates: on at least half the cards, id first, then alphabetical, at most 6', () => {
  const cards = [{ id: 'a', 'data-z': '1', 'data-b': '1', 'data-only': '1' }, { id: 'b', 'data-z': '2', 'data-b': '2' }, { 'data-z': '3' }]
  assert.deepEqual(pairing.attrCandidates(cards), ['id', 'data-b', 'data-z'])
  const wide = [Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`data-k${i}`, 'v']))]
  assert.equal(pairing.attrCandidates(wide).length, pairing.MAX_PAIR_ATTRS)
  assert.deepEqual(pairing.attrCandidates([]), [])
})

test('suggest prefers an attribute on a tie, id over data-*, and returns no values', () => {
  const items = [{ id: 'TASK-1', name: 'Bread' }, { id: 'TASK-2', name: 'Plus' }]
  const texts = ['Bread $4', 'Plus $6']
  const attrs = [{ id: 'TASK-1', 'data-testid': 'todo-card-TASK-1' }, { id: 'TASK-2', 'data-testid': 'todo-card-TASK-2' }]
  const s = pairing.suggest(texts, items, ['id', 'name'], attrs)
  assert.deepEqual(s.best, { by: 'attr', field: 'id', attr: 'id', paired: 2, total: 2 })
  assert.deepEqual(s.fields.slice(0, 2).map((f) => [f.field, f.attr]), [['id', 'id'], ['name', 'id']])
  assert.ok(s.fields.some((f) => f.field === 'name' && f.attr === undefined && f.paired === 2))
  assert.doesNotMatch(JSON.stringify(s), /TASK-1|Bread|test-/)
  assert.deepEqual(pairing.suggest(texts, items, ['id', 'name']), pairing.suggest(texts, items, ['id', 'name'], []), 'no cardAttrs is Plan 11')
})

test('describePairBy names the attribute', () => {
  assert.equal(pairing.describePairBy({ field: 'id', attr: 'id' }), 'by id ↔ card id')
  assert.equal(pairing.describePairBy({ field: 'id', attr: 'data-testid' }), 'by id ↔ card data-testid')
})

test('pair builds each item value\'s pattern once, not once per card (final review, Important 2)', () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ id: `TASK-${i}` }))
  const values = items.map((item) => `test-${item.id}`).reverse()
  const Real = RegExp
  let built = 0
  globalThis.RegExp = new Proxy(Real, { construct(target, args) { built += 1; return new target(...args) } })
  let r
  try {
    r = pairing.pair(values, items, { field: 'id', attr: 'id' })
  } finally {
    globalThis.RegExp = Real
  }
  assert.equal(r.cards.filter((c) => c.status === 'paired').length, 200)
  assert.ok(built <= items.length * 2, `built ${built} patterns for ${items.length} items`)
})
