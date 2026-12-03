// plugins/sidekick/bridge/rules.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const rules = require('./rules')

const api = (name, extra = {}) => ({
  name,
  source: { kind: 'api', match: { method: 'GET', path: '/api/stats', operation: null, params: [] }, field: 'data.isArchived' },
  requestTs: 1500, sample: false, ...extra
})
const steps = [{ n: 1, verb: 'click', t: 1000 }, { n: 2, verb: 'click', t: 2000 }]
const el = (css) => ({ kind: 'element', target: { candidates: [{ kind: 'testid', css }] } })

describe('normaliseCapture', () => {
  test('after is the last step that started before the request (ruling 4)', () => {
    assert.equal(rules.normaliseCapture(api('isArchived'), { steps }).step.after, 1)
    assert.equal(rules.normaliseCapture(api('a', { requestTs: 500 }), { steps }).step.after, 0)
    assert.equal(rules.normaliseCapture(api('a', { requestTs: 2000 }), { steps }).step.after, 2)
  })

  test('an API capture keeps its match and field, and refuses a bad field or a missing request time', () => {
    const { step } = rules.normaliseCapture(api('isArchived', {
      source: { kind: 'api', match: { method: 'post', path: '/graphql', operation: 'ListDetails',
        params: [{ name: 'variables.listId', value: 'L1', on: true }, { name: 'variables.lang', value: 'en' }] }, field: 'data.x[0].y' }
    }), { steps })
    assert.deepEqual(step.source, { kind: 'api', match: { method: 'POST', path: '/graphql', operation: 'ListDetails',
      params: [{ name: 'variables.listId', value: 'L1', on: true }, { name: 'variables.lang', value: 'en', on: false }] }, field: 'data.x[0].y' })
    assert.equal(step.verb, 'capture')
    assert.equal(rules.normaliseCapture(api('s', { source: { ...api('x').source, field: '$status' } }), { steps }).step.source.field, '$status')
    assert.match(rules.normaliseCapture(api('s', { source: { ...api('x').source, field: 'a..b' } }), { steps }).reason, /field/)
    assert.match(rules.normaliseCapture(api('s', { source: { ...api('x').source, match: { method: 'GET', path: 'api/x' } } }), { steps }).reason, /path/)
    assert.match(rules.normaliseCapture(api('s', { requestTs: undefined }), { steps }).reason, /when its request started/)
  })

  test('a page capture keeps its target and asNumber, and needs an element', () => {
    const { step } = rules.normaliseCapture({ name: 'boardPrice', source: { kind: 'page', target: { tag: 'span', text: '$34', candidates: [{ kind: 'testid', css: '[data-testid="p"]' }] }, asNumber: true }, sample: 34 }, { steps })
    assert.equal(step.source.kind, 'page')
    assert.equal(step.source.asNumber, true)
    assert.equal(step.source.target.candidates[0].css, '[data-testid="p"]')
    assert.equal(step.after, undefined)
    assert.equal(step.sample, 34)
    assert.match(rules.normaliseCapture({ name: 'p', source: { kind: 'page', target: { candidates: [] } } }, { steps }).reason, /element/)
    assert.match(rules.normaliseCapture({ name: 'p', source: { kind: 'cookie' } }, { steps }).reason, /page or an API/)
  })

  test('names: identifier, not reserved, not a spec identifier, unique, at most 20', () => {
    for (const bad of ['default', 'class', 'page', 'responses', 'item', 'skPath', 'collectResponses', '1abc', 'a-b', 'x'.repeat(41), '',
      'skHas', 'skRequire', 'skAnythingNew', 'String', 'URL', 'JSON', 'Number']) {
      assert.equal(rules.normaliseCapture(api(bad), { steps }).ok, false, bad)
    }
    assert.equal(rules.normaliseCapture(api('x'.repeat(40)), { steps }).ok, true)
    const taken = [...steps, { n: 3, verb: 'capture', name: 'isArchived' }]
    assert.match(rules.normaliseCapture(api('isArchived'), { steps: taken }).reason, /already/)
    const twenty = Array.from({ length: 20 }, (_, i) => ({ n: i + 1, verb: 'capture', name: `v${i}`, t: 1 }))
    assert.match(rules.normaliseCapture(api('one'), { steps: twenty }).reason, /at most 20/)
  })

  test('sample is redacted and clipped; an array keeps its shape and item fields (ruling 12)', () => {
    assert.notEqual(rules.normaliseCapture(api('email', { source: { ...api('x').source, field: 'data.email' }, sample: 'jane@example.com' }), { steps }).step.sample, 'jane@example.com')
    // Longer than a short code: kept as a shape, never the text (spec §4.2, final review).
    assert.equal(rules.normaliseCapture(api('board', { sample: 'x'.repeat(60) }), { steps }).step.sample, '<str:60>')
    const page = (sample) => ({ name: 'holder', source: { kind: 'page', target: { candidates: [{ kind: 'id', css: '#h' }] } }, sample })
    assert.equal(rules.normaliseCapture(page('jane@example.com 555-555-1234'), { steps }).step.sample, '<str:29>')
    assert.equal(rules.normaliseCapture(api('state', { sample: 'LOCKED' }), { steps }).step.sample, 'LOCKED')
    assert.equal(rules.normaliseCapture(page('$34.00'), { steps }).step.sample, '$34.00')
    const arr = rules.normaliseCapture(api('reminders', { sample: [{ isShared: true, isArchived: false, nested: {} }] }), { steps }).step
    assert.deepEqual(arr.itemFields, ['isShared', 'isArchived'])
    assert.deepEqual(arr.sample, { '<arr:1>': { isShared: true, isArchived: false, nested: {} } })
    assert.equal(rules.normaliseCapture(api('n', { sample: undefined }), { steps }).step.sample, undefined)
  })
})

describe('normaliseRuleCheckpoint', () => {
  test('a rule checkpoint may only use variables captured before it (ruling 9)', () => {
    const s = [...steps, { n: 3, verb: 'capture', name: 'a', source: {} }]
    const body = { label: 'x', when: { mode: 'all', entries: [{ var: 'a', op: 'isTrue' }] },
      then: [{ subject: { kind: 'page' }, kind: 'containsText', value: 'Overdue' }] }
    assert.equal(rules.normaliseRuleCheckpoint(body, { steps: s, n: 4 }).ok, true)
    assert.match(rules.normaliseRuleCheckpoint(body, { steps: s, n: 2 }).reason, /a is not a variable captured before this check/)
  })

  test('a rule checkpoint refuses nothing-to-check and over-limit branches', () => {
    assert.match(rules.normaliseRuleCheckpoint({ label: 'x', then: [] }, { steps, n: 3 }).reason, /nothing to check/)
    const seven = Array.from({ length: 7 }, () => ({ subject: { kind: 'page' }, kind: 'containsText', value: 'a' }))
    assert.match(rules.normaliseRuleCheckpoint({ label: 'x', then: seven }, { steps, n: 3 }).reason, /at most 6/)
    const s = [...steps, { n: 3, verb: 'capture', name: 'a', source: {} }]
    assert.match(rules.normaliseRuleCheckpoint({ label: 'x', when: { mode: 'all', entries: [{ var: 'a', op: 'isTrue' }] },
      then: [{ subject: { kind: 'page' }, kind: 'containsText', value: 'a' }], otherwise: seven }, { steps: s, n: 4 }).reason, /at most 6/)
  })

  test('check kinds follow the subject', () => {
    const s = [...steps, { n: 3, verb: 'capture', name: 'a', source: {} }, { n: 4, verb: 'capture', name: 'b', source: {} }]
    const one = (check) => rules.normaliseRuleCheckpoint({ label: 'x', then: [check] }, { steps: s, n: 5 })
    assert.equal(one({ subject: el('#fee'), kind: 'isTrue' }).ok, false)
    assert.equal(one({ subject: { kind: 'var', name: 'a' }, kind: 'visible' }).ok, false)
    assert.equal(one({ subject: { kind: 'page' }, kind: 'urlContains', value: '/boards' }).ok, true)
    assert.equal(one({ subject: { kind: 'page' }, kind: 'visible' }).ok, false)
    assert.deepEqual(one({ subject: { kind: 'var', name: 'a' }, kind: 'equals', ref: 'b' }).step.then,
      [{ subject: { kind: 'var', name: 'a' }, kind: 'equals', ref: 'b' }])
    assert.match(one({ subject: { kind: 'var', name: 'zz' }, kind: 'isTrue' }).reason, /zz is not a variable/)
    assert.match(one({ subject: el('#fee'), kind: 'containsText', ref: 'zz' }).reason, /zz is not a variable/)
    assert.deepEqual(one({ subject: el('#fee'), kind: 'containsText', ref: 'a' }).step.then[0],
      { subject: el('#fee'), kind: 'containsText', ref: 'a' })
    assert.deepEqual(one({ subject: el('#fee'), kind: 'equalsText', value: '$5', ignoreCase: true }).step.then[0],
      { subject: el('#fee'), kind: 'equalsText', value: '$5', ignoreCase: true })
    assert.deepEqual(one({ subject: el('#fee'), kind: 'visible', value: 'dropped' }).step.then[0], { subject: el('#fee'), kind: 'visible' })
    assert.match(one({ subject: { kind: 'element', target: { candidates: [] } }, kind: 'visible' }).reason, /element/)
    assert.match(one({ subject: el('#fee'), kind: 'containsText' }).reason, /needs a value/)
    // a note-only checkpoint is still a checkpoint: the agent judges it
    assert.equal(rules.normaliseRuleCheckpoint({ label: 'x', then: [], note: 'look' }, { steps, n: 3 }).ok, true)
  })

  test('otherwise is kept only with a condition, and an empty one is dropped', () => {
    const s = [...steps, { n: 3, verb: 'capture', name: 'a', source: {} }]
    const check = { subject: { kind: 'page' }, kind: 'containsText', value: 'a' }
    const noWhen = rules.normaliseRuleCheckpoint({ label: 'x', then: [check], otherwise: [check] }, { steps: s, n: 4 }).step
    assert.equal(noWhen.otherwise, undefined)
    assert.equal(noWhen.when, undefined)
    const empty = rules.normaliseRuleCheckpoint({ label: 'x', when: { mode: 'all', entries: [{ var: 'a', op: 'isTrue' }] }, then: [check], otherwise: [] }, { steps: s, n: 4 }).step
    assert.equal(empty.otherwise, undefined)
  })

  test('the shared fields are normalised as a legacy checkpoint\'s are', () => {
    const { step } = rules.normaliseRuleCheckpoint({
      label: '  Overdue badge  ', note: 'n', screenshot: 'bogus', severity: 'warning',
      waitFor: { mode: 'element', timeoutMs: 999999 }, then: [{ subject: { kind: 'page' }, kind: 'containsText', value: 'a' }]
    }, { steps, n: 3 })
    assert.equal(step.verb, 'checkpoint')
    assert.equal(step.label, 'Overdue badge')
    assert.equal(step.screenshot, 'element')
    assert.equal(step.severity, 'warning')
    assert.deepEqual(step.waitFor, { mode: 'element', state: 'visible', timeoutMs: 60000 })
    assert.equal(rules.isRuleCheckpoint(step), true)
    assert.equal(rules.isRuleCheckpoint({ verb: 'checkpoint', asserts: [] }), false)
  })
})

describe('scope and users', () => {
  const s = [
    { n: 1, verb: 'capture', name: 'a' }, { n: 2, verb: 'click' }, { n: 3, verb: 'capture', name: 'b' },
    { n: 4, verb: 'checkpoint', when: { mode: 'all', entries: [{ var: 'a', op: 'isTrue' }] }, then: [{ subject: { kind: 'var', name: 'b' }, kind: 'equals', ref: 'a' }] },
    { n: 5, verb: 'checkpoint', then: [{ subject: { kind: 'page' }, kind: 'containsText', ref: 'b' }] },
    { n: 6, verb: 'checkpoint', target: {}, asserts: [] }
  ]
  test('variablesBefore lists captures with a smaller n', () => {
    assert.deepEqual([...rules.variablesBefore(s, 3).keys()], ['a'])
    assert.deepEqual([...rules.variablesBefore(s, 4).keys()], ['a', 'b'])
  })
  test('usersOf names every checkpoint that reads a variable', () => {
    assert.deepEqual(rules.usersOf(s, 'a'), [4])
    assert.deepEqual(rules.usersOf(s, 'b'), [4, 5])
    assert.deepEqual(rules.usersOf(s, 'zz'), [])
  })
})

// ---- Plan 11: "for each" list checks ---------------------------------------------------------------

describe('for-each checks', () => {
  const plansCapture = { n: 2, verb: 'capture', name: 'boards', source: { kind: 'api' }, itemFields: ['name', 'price', 'starred'] }
  const fsteps = [{ n: 1, verb: 'click' }, plansCapture]
  const LIST = { candidates: [{ kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' }, { kind: 'path', css: 'main > div > div' }], count: 6, tag: 'div' }
  const badge = { kind: 'element', target: { candidates: [{ kind: 'text', text: 'Starred' }, { kind: 'path', css: ':scope > span' }] } }
  const body = (extra = {}) => ({
    label: 'starred boards', forEach: { list: LIST, array: 'boards', pairBy: { field: 'name' } },
    when: { mode: 'all', entries: [{ var: 'item.starred', op: 'isTrue' }] },
    then: [{ subject: badge, kind: 'visible' }, { subject: { kind: 'card' }, kind: 'containsText', ref: 'item.price' }],
    otherwise: [{ subject: badge, kind: 'notPresent' }],
    ...extra
  })

  test('a for-each check is accepted and stored whole (ruling 1)', () => {
    const r = rules.normaliseRuleCheckpoint(body(), { steps: fsteps, n: 3 })
    assert.equal(r.ok, true, r.reason)
    assert.deepEqual(r.step.forEach, { list: LIST, array: 'boards', pairBy: { field: 'name' } })
    assert.equal(r.step.then[1].ref, 'item.price')
    assert.deepEqual(r.step.then[1].subject, { kind: 'card' })
    assert.deepEqual(Object.keys(r.step).indexOf('forEach') < Object.keys(r.step).indexOf('then'), true)
  })

  test('the array must be an array capture before the checkpoint', () => {
    assert.match(rules.normaliseRuleCheckpoint(body(), { steps: fsteps, n: 2 }).reason, /boards is not a variable captured before this check/)
    const scalar = [{ n: 1, verb: 'capture', name: 'boards', source: { kind: 'api' }, sample: 'x' }]
    assert.match(rules.normaliseRuleCheckpoint(body(), { steps: scalar, n: 2 }).reason, /boards isn't a list/)
    const shaped = [{ n: 1, verb: 'capture', name: 'boards', source: { kind: 'api' }, sample: { '<arr:3>': { name: '<str:5>' } } }]
    assert.equal(rules.normaliseRuleCheckpoint(body({ when: undefined, otherwise: undefined, then: [] }), { steps: shaped, n: 2 }).ok, true)
  })

  test('subjects follow ruling 4', () => {
    const page = body({ then: [{ subject: { kind: 'page' }, kind: 'containsText', value: 'x' }] })
    assert.match(rules.normaliseRuleCheckpoint(page, { steps: fsteps, n: 3 }).reason, /page check.*for each/)
    const card = body({ then: [{ subject: { kind: 'card' }, kind: 'visible' }] })
    assert.match(rules.normaliseRuleCheckpoint(card, { steps: fsteps, n: 3 }).reason, /a card check can't be "visible"/)
    const noForEach = { label: 'x', then: [{ subject: { kind: 'var', name: 'item.price' }, kind: 'exists' }] }
    assert.match(rules.normaliseRuleCheckpoint(noForEach, { steps: fsteps, n: 3 }).reason, /only for a "for each"/)
    const cardOutside = { label: 'x', then: [{ subject: { kind: 'card' }, kind: 'containsText', value: 'a' }] }
    assert.equal(rules.normaliseRuleCheckpoint(cardOutside, { steps: fsteps, n: 3 }).ok, false)
    const itemVar = body({ then: [{ subject: { kind: 'var', name: 'item.price' }, kind: 'greaterThan', value: '10' }] })
    assert.equal(rules.normaliseRuleCheckpoint(itemVar, { steps: fsteps, n: 3 }).ok, true)
  })

  test('a for-each with no checks is allowed: the pairing is the check (ruling 5)', () => {
    assert.equal(rules.normaliseRuleCheckpoint(body({ when: undefined, then: [], otherwise: undefined }), { steps: fsteps, n: 3 }).ok, true)
  })

  test('list targets and pairBy are whitelisted', () => {
    for (const bad of [{ candidates: [] }, { candidates: [{ kind: 'role', css: 'x' }] }, { candidates: [{ kind: 'css', css: 'a\u0000' }] },
      { candidates: Array.from({ length: 5 }, () => ({ kind: 'css', css: 'a' })) }, { candidates: [{ kind: 'css', css: 'a'.repeat(301) }] },
      { candidates: [{ kind: 'css' }] }, null]) {
      assert.equal(rules.normaliseListTarget(bad).ok, false, JSON.stringify(bad))
    }
    const good = rules.normaliseListTarget({ candidates: [{ kind: 'css', css: 'main > div.card', extra: 1 }], count: '3', tag: 'DIV', junk: true })
    assert.deepEqual(good, { ok: true, list: { candidates: [{ kind: 'css', css: 'main > div.card' }], count: 3, tag: 'div' } })
    assert.match(rules.normaliseRuleCheckpoint(body({ forEach: { list: LIST, array: 'boards', pairBy: { field: 'a..b' } } }), { steps: fsteps, n: 3 }).reason, /field/)
    assert.match(rules.normaliseRuleCheckpoint(body({ forEach: { list: LIST, array: 'boards' } }), { steps: fsteps, n: 3 }).reason, /choose how the cards pair/)
    assert.deepEqual(rules.normaliseRuleCheckpoint(body({ forEach: { list: LIST, array: 'boards', pairBy: { position: true } } }), { steps: fsteps, n: 3 }).step.forEach.pairBy, { position: true })
  })

  test('pairBy by a card attribute: id and data-* only, never data-dc-* (Plan 12 ruling 2, Review Focus 4)', () => {
    const fe = (pairBy) => rules.normaliseRuleCheckpoint(body({ forEach: { list: LIST, array: 'boards', pairBy } }), { steps: fsteps, n: 3 })
    assert.deepEqual(fe({ field: 'id', attr: 'id' }).step.forEach.pairBy, { field: 'id', attr: 'id' })
    assert.deepEqual(fe({ field: 'id', attr: 'data-testid' }).step.forEach.pairBy, { field: 'id', attr: 'data-testid' })
    for (const bad of ['class', 'href', 'data-dc-ref', 'data-a:b', '', `data-${'a'.repeat(70)}`]) {
      assert.match(fe({ field: 'id', attr: bad }).reason, /isn't an attribute cards can pair on — use id or a data-\* attribute/, bad)
    }
    assert.match(fe({ field: 'a..b', attr: 'id' }).reason, /field/)
    assert.deepEqual(fe({ field: 'name' }).step.forEach.pairBy, { field: 'name' }, 'no attr is unchanged')
  })

  test('usersOf counts a list check that pairs with the array', () => {
    const r = rules.normaliseRuleCheckpoint(body(), { steps: fsteps, n: 3 }).step
    assert.deepEqual(rules.usersOf([...fsteps, { n: 3, ...r }], 'boards'), [3])
    assert.deepEqual(rules.usersOf([...fsteps, { n: 3, ...r }], 'item.price'), [])
  })

  test('isArrayCapture', () => {
    assert.equal(rules.isArrayCapture({ itemFields: [] }), true)
    assert.equal(rules.isArrayCapture({ sample: '<arr:0>' }), true)
    assert.equal(rules.isArrayCapture({ sample: { '<arr:2>': { a: 1 } } }), true)
    assert.equal(rules.isArrayCapture({ sample: { a: 1 } }), false)
    assert.equal(rules.isArrayCapture({ sample: 5 }), false)
  })
})

test('an imported sample keeps its shape tokens rather than being shaped again', () => {
  const shaped = { '<arr:2>': { name: '<str:5>', price: 15, nested: { deep: 'raw text here' } } }
  const r = rules.normaliseCapture({ ...api('boards'), sample: shaped, after: 1 }, { steps, fromFile: true })
  assert.deepEqual(r.step.sample, { '<arr:2>': { name: '<str:5>', price: 15, nested: { deep: '<str:13>' } } })
})

test('a pairing field or item name with a line separator is refused (final review)', () => {
  const boards = { n: 1, verb: 'capture', name: 'boards', source: { kind: 'api' }, itemFields: ['name'] }
  const list = { candidates: [{ kind: 'css', css: 'main > div' }], count: 2 }
  const body = (pairBy, extra = {}) => ({ label: 'x', forEach: { list, array: 'boards', pairBy }, then: [], ...extra })
  assert.equal(rules.normaliseRuleCheckpoint(body({ field: 'name\u2028globalThis.PWNED=1\u2028//' }), { steps: [boards], n: 2 }).ok, false)
  assert.equal(rules.normaliseRuleCheckpoint(body({ field: 'name' }, {
    then: [{ subject: { kind: 'var', name: 'item.a\nb' }, kind: 'exists' }]
  }), { steps: [boards], n: 2 }).ok, false)
})

// ---- Plan 18: item-targeted steps, values from inputs, list hints ---------------------------------

describe('item targets (Plan 18)', () => {
  const plansCapture = { n: 1, verb: 'capture', name: 'boards', source: { kind: 'api' }, itemFields: ['id', 'starred'] }
  const boardId = { n: 2, verb: 'capture', name: 'boardId', source: { kind: 'api' }, sample: 'TASK-1' }
  const later = { n: 5, verb: 'capture', name: 'later', source: { kind: 'api' }, sample: 'x' }
  const isteps = [plansCapture, boardId, { n: 3, verb: 'click' }, { n: 4, verb: 'click' }, later]
  const ctx = { steps: isteps, n: 4, inputNames: new Set(['todo']) }
  const LIST = { candidates: [{ kind: 'css', css: 'main > div.row' }], count: 9, tag: 'div' }
  const control = { candidates: [{ kind: 'role', role: 'button', name: 'plus' }, { kind: 'path', css: ':scope > button:nth-of-type(2)' }] }
  const item = (extra = {}) => ({ list: LIST, key: { by: 'text' }, match: { input: 'todo' }, control, ...extra })

  test('both keys and all three match shapes are accepted, in ruling 1\'s key order', () => {
    const text = rules.normaliseItemTarget(item(), ctx)
    assert.equal(text.reason, undefined)
    assert.deepEqual(text.out, { list: LIST, key: { by: 'text' }, match: { input: 'todo' }, control })
    assert.deepEqual(Object.keys(text.out), ['list', 'key', 'match', 'control'])
    const attr = rules.normaliseItemTarget(item({ key: { by: 'attr', attr: 'id', junk: 1 }, match: { var: 'boardId' } }), ctx)
    assert.deepEqual(attr.out.key, { by: 'attr', attr: 'id' })
    assert.deepEqual(attr.out.match, { var: 'boardId' })
    const pick = rules.normaliseItemTarget(item({ match: { var: 'boards', field: 'id', where: [{ field: 'starred', op: 'isTrue' }] } }), ctx)
    assert.deepEqual(pick.out.match, { var: 'boards', field: 'id', where: [{ field: 'starred', op: 'isTrue' }] })
    const first = rules.normaliseItemTarget(item({ match: { var: 'boards', field: 'id' } }), ctx)
    assert.deepEqual(first.out.match, { var: 'boards', field: 'id' })
    assert.equal(rules.normaliseItemTarget(item({ unverified: true }), ctx).out.unverified, true)
    assert.equal(rules.normaliseItemTarget(item({ unverified: 'yes' }), ctx).out.unverified, undefined)
  })

  test('what is refused', () => {
    assert.match(rules.normaliseItemTarget(item({ key: { by: 'attr', attr: 'data-dc-ref' } }), ctx).reason, /isn't an attribute/)
    assert.match(rules.normaliseItemTarget(item({ key: { by: 'attr', attr: 'class' } }), ctx).reason, /isn't an attribute/)
    assert.match(rules.normaliseItemTarget(item({ key: { by: 'shape' } }), ctx).reason, /text or an attribute/)
    assert.match(rules.normaliseItemTarget(item({ match: { var: 'later' } }), ctx).reason, /later is not a variable captured before/)
    assert.match(rules.normaliseItemTarget(item({ match: { var: 'boardId', field: 'id' } }), ctx).reason, /boardId isn't a list/)
    assert.match(rules.normaliseItemTarget(item({ match: { var: 'boards' } }), ctx).reason, /boards is a list — pick a field/)
    const five = Array.from({ length: 5 }, () => ({ field: 'starred', op: 'isTrue' }))
    assert.match(rules.normaliseItemTarget(item({ match: { var: 'boards', field: 'id', where: five } }), ctx).reason, /at most 4/)
    assert.match(rules.normaliseItemTarget(item({ match: { input: 'nope' } }), ctx).reason, /no input called "nope"/)
    assert.match(rules.normaliseItemTarget(item({ match: {} }), ctx).reason, /an input or a variable/)
    assert.match(rules.normaliseItemTarget(item({ list: { candidates: [] } }), ctx).reason, /pick the list/)
    assert.match(rules.normaliseItemTarget(item({ control: { candidates: [] } }), ctx).reason, /the control inside the row/)
    // A where test can compare against an input (I16).
    const viaInput = rules.normaliseItemTarget(item({ match: { var: 'boards', field: 'id', where: [{ field: 'id', op: 'equals', ref: 'todo' }] } }), ctx)
    assert.equal(viaInput.reason, undefined)
  })

  test('normaliseValueMatch: a fill\'s value from an input or a variable', () => {
    assert.deepEqual(rules.normaliseValueMatch({ input: 'todo' }, ctx), { out: { input: 'todo' } })
    assert.deepEqual(rules.normaliseValueMatch({ var: 'boardId', junk: 1 }, ctx), { out: { var: 'boardId' } })
    assert.match(rules.normaliseValueMatch({ input: 'todo', var: 'boardId' }, ctx).reason, /an input or a variable, not both/)
  })

  test('usersOf counts item and valueFrom steps', () => {
    const using = [...isteps.slice(0, 3),
      { n: 4, verb: 'click', item: item({ match: { var: 'boards', field: 'id', where: [{ field: 'id', op: 'equals', ref: 'boardId' }] } }) },
      { n: 6, verb: 'fill', valueFrom: { var: 'boardId' } }]
    assert.deepEqual(rules.usersOf(using, 'boards'), [4])
    assert.deepEqual(rules.usersOf(using, 'boardId'), [4, 6])
  })

  test('a checkpoint can name an input (I16)', () => {
    const check = { label: 'cart', then: [{ subject: { kind: 'var', name: 'todo' }, kind: 'equals', value: 'x' }] }
    assert.equal(rules.normaliseRuleCheckpoint(check, { steps: isteps, n: 6, inputs: [{ name: 'todo' }] }).ok, true)
    assert.match(rules.normaliseRuleCheckpoint(check, { steps: isteps, n: 6 }).reason, /todo is not a variable/)
    const when = { label: 'w', when: { mode: 'all', entries: [{ var: 'todo', op: 'equals', value: 'a' }] }, then: [{ subject: { kind: 'page' }, kind: 'containsText', ref: 'todo' }] }
    assert.equal(rules.normaliseRuleCheckpoint(when, { steps: isteps, n: 6, inputs: [{ name: 'todo' }] }).ok, true)
  })

  test('a secret input is only a fill\'s value: never a row key, a where ref or a check (final review I4b)', () => {
    const secret = { ...ctx, inputNames: new Set(['todo', 'pin']), secretNames: new Set(['pin']) }
    assert.match(rules.normaliseItemTarget(item({ match: { input: 'pin' } }), secret).reason, /pin is a secret input/)
    assert.match(rules.normaliseItemTarget(item({ match: { var: 'boards', field: 'id', where: [{ field: 'id', op: 'equals', ref: 'pin' }] } }), secret).reason, /pin/)
    assert.match(rules.normaliseValueMatch({ input: 'pin' }, secret).reason, /pin is a secret input/)
    assert.deepEqual(rules.normaliseValueMatch({ input: 'pin' }, { ...secret, allowSecret: true }), { out: { input: 'pin' } })
    const check = { label: 'x', then: [{ subject: { kind: 'var', name: 'pin' }, kind: 'equals', value: '1' }] }
    assert.equal(rules.normaliseRuleCheckpoint(check, { steps: isteps, n: 6, inputs: [{ name: 'pin', secret: true }] }).ok, false)
  })

  test('normaliseCapture: a name an input already has is taken', () => {
    const r = rules.normaliseCapture(api('todo'), { steps, inputs: [{ name: 'todo' }] })
    assert.match(r.reason, /there is already something called "todo"/)
  })
})

describe('list hints (Plan 18 ruling 6)', () => {
  const row = (i, extra = {}) => ({ lines: [`Todo ${i}`, '$10.00'], attrs: { id: `a${i}` }, ...extra })
  const level = (rows, extra = {}) => ({
    candidates: [{ kind: 'css', css: 'main > div.row' }], count: rows.length, tag: 'div', index: 0, rows,
    control: { candidates: [{ kind: 'role', role: 'button', name: 'plus' }] }, ...extra
  })

  test('a hint is whitelisted and bounded', () => {
    const hint = rules.normaliseListHint({ levels: [level([row(1), row(2)], { junk: true })], level: 0, extra: 1 })
    assert.deepEqual(hint, { levels: [level([row(1), row(2)])], level: 0 })
    assert.equal(rules.normaliseListHint(null), null)
    assert.equal(rules.normaliseListHint({ levels: [] }), null)
    assert.equal(rules.normaliseListHint({ levels: [{ candidates: [] }] }), null, 'a level with no list selector is dropped')
  })

  test('an over-long selector is dropped, not the level that has a usable one (long CSS-in-JS classes)', () => {
    const long = { kind: 'css', css: `main > button${'.css-utility-class'.repeat(20)}` }
    const path = { kind: 'path', css: 'main > button' }
    const hint = rules.normaliseListHint({ levels: [level([row(1), row(2), row(3)], { candidates: [long, path], tag: 'button' }), level([row(1), row(2)])], level: 0 })
    assert.equal(hint.levels.length, 2)
    assert.deepEqual(hint.levels[0].candidates, [path])
    assert.equal(hint.levels[0].count, 3)
    assert.equal(rules.normaliseListHint({ levels: [level([row(1)], { candidates: [long] })] }), null, 'nothing usable: the level goes')
  })

  test('clips to 3 levels, 200 rows and 12 lines of 200, marking a row it cut (final review I2)', () => {
    const many = Array.from({ length: 250 }, (_, i) => row(i))
    const long = { lines: Array.from({ length: 15 }, () => 'x'.repeat(250)), attrs: { id: 'z', class: 'no', 'data-dc-ref': 'no' } }
    const hint = rules.normaliseListHint({ levels: [level([long, ...many]), level([row(1)]), level([row(2)]), level([row(3)])], level: 1 })
    assert.equal(hint.levels.length, 3)
    assert.equal(hint.levels[0].rows.length, 200)
    assert.equal(hint.levels[0].rows[0].lines.length, 12)
    assert.equal(hint.levels[0].rows[0].lines[0].length, 200)
    assert.equal(hint.levels[0].rows[0].clipped, true)
    assert.equal('clipped' in hint.levels[0].rows[1], false)
    assert.deepEqual(hint.levels[0].rows[0].attrs, { id: 'z' })
    const marked = rules.normaliseListHint({ levels: [level([{ lines: ['a'], attrs: {}, clipped: true }])], level: 0 })
    assert.equal(marked.levels[0].rows[0].clipped, true, 'the recorder\'s own mark is kept')
    assert.equal(hint.level, 1)
  })

  test('the default level is kept when it is past the narrowest three', () => {
    const hint = rules.normaliseListHint({ levels: [level([row(0)]), level([row(1)]), level([row(2)]), level([row(3)], { tag: 'li' })], level: 3 })
    assert.equal(hint.levels.length, 3)
    assert.equal(hint.levels[hint.level].tag, 'li')
  })

  test('outer levels are dropped until it fits 64 KB, and a hint that never fits is dropped', () => {
    const fat = (n) => Array.from({ length: 200 }, (_, i) => ({ lines: Array.from({ length: 6 }, (_, j) => `${n}-${i}-${j}-`.padEnd(80, 'x')), attrs: {} }))
    const hint = rules.normaliseListHint({ levels: [level([row(1)]), level(fat(1)), level(fat(2))], level: 0 })
    assert.ok(JSON.stringify(hint).length <= 64 * 1024)
    assert.equal(hint.levels.length, 1)
    assert.equal(rules.normaliseListHint({ levels: [level(fat(1))], level: 0 }), null)
  })

  test('an index or a level out of range is clamped', () => {
    const hint = rules.normaliseListHint({ levels: [level([row(1), row(2)], { index: 7 })], level: 4 })
    assert.equal(hint.level, 0)
    assert.equal(hint.levels[0].index, null)
  })
})
