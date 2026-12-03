// plugins/sidekick/extension/checkpoint-ui.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const asserts = require('../bridge/asserts')

function loadUI() {
  const src = fs.readFileSync(path.join(__dirname, 'checkpoint-ui.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_CHECKPOINT_UI, 'checkpoint-ui.js did not set DEV_CHAT_CHECKPOINT_UI')
  return sandbox.DEV_CHAT_CHECKPOINT_UI
}

const XSS = '<img src=x onerror="alert(1)">'
const feeTarget = { tag: 'div', text: 'overdue badge', candidates: [{ kind: 'testid', css: '[data-testid="fee"]' }] }
const VARS = [
  { name: 'featureFlagOverdueBadge', n: 1, isArray: false, itemFields: [] },
  { name: 'accountState', n: 2, isArray: false, itemFields: [] },
  { name: 'sharedLists', n: 3, isArray: true, itemFields: ['isShared', 'isArchived'] }
]

describe('the duplicated vocabularies match the bridge', () => {
  test('VALUE_OPS, PAGE_KINDS and the element kinds', () => {
    const ui = loadUI()
    assert.deepEqual(Object.keys(ui.VALUE_OPS), Object.keys(asserts.VALUE_OPS))
    for (const [op, spec] of Object.entries(asserts.VALUE_OPS)) {
      assert.equal(ui.VALUE_OPS[op].needsValue, spec.needsValue, op)
      assert.equal(ui.VALUE_OPS[op].label, spec.label, op)
    }
    assert.deepEqual(Object.keys(ui.PAGE_KINDS), Object.keys(asserts.PAGE_KINDS))
    assert.deepEqual(Object.keys(ui.ELEMENT_KINDS), Object.keys(asserts.KINDS))
    for (const [kind, spec] of Object.entries(asserts.KINDS)) assert.equal(ui.ELEMENT_KINDS[kind].needsValue, spec.needsValue, kind)
  })
})

describe('drafts', () => {
  test("the overdue draft built only through the draft operations produces exactly spec §5.3's when", () => {
    const ui = loadUI()
    let d = ui.emptyDraft({ kind: 'element', target: feeTarget })
    d = ui.setAt(d, 'label', 'Overdue badge shown only on unarchived shared lists')
    d = ui.setAt(d, 'when.mode', 'any')
    d = ui.addGroup(d)
    d = ui.setAt(d, 'when.entries.0.group.label', 'shared, not archived')
    d = ui.setAt(d, 'when.entries.0.group.entries.0.var', 'featureFlagOverdueBadge')
    d = ui.setAt(d, 'when.entries.0.group.entries.0.op', 'isTrue')
    d = ui.addArrayTest(d, 0)
    d = ui.setAt(d, 'when.entries.0.group.entries.1.var', 'sharedLists')
    d = ui.setAt(d, 'when.entries.0.group.entries.1.where.0.field', 'isShared')
    d = ui.addWhere(d, 'when.entries.0.group.entries.1')
    d = ui.setAt(d, 'when.entries.0.group.entries.1.where.1.field', 'isArchived')
    d = ui.setAt(d, 'when.entries.0.group.entries.1.where.1.op', 'isFalse')
    d = ui.addGroup(d)
    d = ui.setAt(d, 'when.entries.1.group.label', 'locked with a shared list')
    d = ui.setAt(d, 'when.entries.1.group.entries.0.var', 'featureFlagOverdueBadge')
    d = ui.setAt(d, 'when.entries.1.group.entries.0.op', 'isTrue')
    d = ui.addCondition(d, 1)
    d = ui.setAt(d, 'when.entries.1.group.entries.1.var', 'accountState')
    d = ui.setAt(d, 'when.entries.1.group.entries.1.value', 'LOCKED')
    d = ui.addArrayTest(d, 1)
    d = ui.setAt(d, 'when.entries.1.group.entries.2.var', 'sharedLists')
    d = ui.setAt(d, 'when.entries.1.group.entries.2.where.0.field', 'isShared')
    d = ui.addCheck(d, 'otherwise')
    d = ui.setAt(d, 'otherwise.0.subject', { kind: 'element', target: feeTarget })
    d = ui.setAt(d, 'otherwise.0.kind', 'notPresent')
    const body = ui.toBody(d)
    assert.deepEqual(body.when, { mode: 'any', entries: [
      { group: { mode: 'all', label: 'shared, not archived', entries: [
        { var: 'featureFlagOverdueBadge', op: 'isTrue' },
        { var: 'sharedLists', quantifier: 'any', where: [
          { field: 'isShared', op: 'isTrue' },
          { field: 'isArchived', op: 'isFalse' }] }] } },
      { group: { mode: 'all', label: 'locked with a shared list', entries: [
        { var: 'featureFlagOverdueBadge', op: 'isTrue' },
        { var: 'accountState', op: 'equals', value: 'LOCKED' },
        { var: 'sharedLists', quantifier: 'any', where: [
          { field: 'isShared', op: 'isTrue' }] }] } }
    ] })
    assert.deepEqual(body.then, [{ subject: { kind: 'element', target: feeTarget }, kind: 'visible' }])
    assert.deepEqual(body.otherwise, [{ subject: { kind: 'element', target: feeTarget }, kind: 'notPresent' }])
    assert.equal(body.label, 'Overdue badge shown only on unarchived shared lists')
  })

  test('addGroup inside a group is impossible: the operation ignores a group index', () => {
    const ui = loadUI()
    const d = ui.addGroup(ui.addGroup(ui.emptyDraft(), 0), 0)
    assert.equal(d.when.entries.length, 2)
    assert.ok(d.when.entries.every((e) => e.group && e.group.entries.every((inner) => !inner.group)))
  })

  test('toBody drops when without entries, and otherwise without a condition', () => {
    const ui = loadUI()
    let d = ui.addCheck(ui.emptyDraft(), 'then')
    d = ui.setAt(d, 'then.0.value', 'Overdue')
    d = ui.addCheck(d, 'otherwise')
    const body = ui.toBody(d)
    assert.equal(body.when, undefined)
    assert.equal(body.otherwise, undefined)
    assert.deepEqual(body.then, [{ subject: { kind: 'page' }, kind: 'containsText', value: 'Overdue' }])
  })

  test('a right-hand variable is sent as ref; a value an op does not take is dropped', () => {
    const ui = loadUI()
    let d = ui.addCondition(ui.emptyDraft())
    d = ui.setAt(d, 'when.entries.0.var', 'accountState')
    d = ui.setAt(d, 'when.entries.0.ref', 'featureFlagOverdueBadge')
    d = ui.addCondition(d)
    d = ui.setAt(d, 'when.entries.1.var', 'accountState')
    d = ui.setAt(d, 'when.entries.1.op', 'exists')
    d = ui.setAt(d, 'when.entries.1.value', 'stale')
    d = ui.addCheck(d, 'then')
    d = ui.setAt(d, 'then.0.subject', { kind: 'var', name: 'accountState' })
    d = ui.setAt(d, 'then.0.kind', 'equals')
    d = ui.setAt(d, 'then.0.ref', 'featureFlagOverdueBadge')
    const body = ui.toBody(d)
    assert.deepEqual(body.when.entries, [{ var: 'accountState', op: 'equals', ref: 'featureFlagOverdueBadge' }, { var: 'accountState', op: 'exists' }])
    assert.deepEqual(body.then, [{ subject: { kind: 'var', name: 'accountState' }, kind: 'equals', ref: 'featureFlagOverdueBadge' }])
  })

  test('removeAt drops one entry by path, and the draft operations never mutate', () => {
    const ui = loadUI()
    const a = ui.addCondition(ui.addCondition(ui.emptyDraft()))
    const b = ui.removeAt(a, 'when.entries.0')
    assert.equal(a.when.entries.length, 2)
    assert.equal(b.when.entries.length, 1)
  })

  test('applyInput turns the modal\'s raw inputs into the draft (subject choice, ref, a checkbox)', () => {
    const ui = loadUI()
    let d = ui.emptyDraft({ kind: 'element', target: feeTarget })
    d = ui.addCheck(d, 'then')
    d = ui.applyInput(d, { path: 'then.1.subject', value: 'var:accountState' })
    assert.deepEqual(d.then[1].subject, { kind: 'var', name: 'accountState' })
    assert.equal(d.then[1].kind, 'equals', 'a kind the new subject cannot take is reset to its first')
    d = ui.applyInput(d, { path: 'then.1.subject', value: 'page' })
    assert.deepEqual(d.then[1].subject, { kind: 'page' })
    d = ui.applyInput(d, { path: 'then.0.subject', value: 'element' })
    assert.deepEqual(d.then[0].subject, { kind: 'element', target: feeTarget }, 'choosing element keeps the picked target')
    d = ui.applyInput(d, { path: 'then.1.ref', value: '' })
    assert.equal(d.then[1].ref, '')
    d = ui.applyInput(d, { path: 'then.0.ignoreCase', type: 'checkbox', checked: true })
    assert.equal(d.then[0].ignoreCase, true)
  })
})

describe('the rule modal', () => {
  test('an array variable offers any / every / no item and its itemFields as the field options', () => {
    const ui = loadUI()
    let d = ui.addArrayTest(ui.emptyDraft())
    d = ui.setAt(d, 'when.entries.0.var', 'sharedLists')
    const html = ui.renderRuleModal(d, { variables: VARS })
    assert.match(html, /<option value="any"[^>]*>any item<\/option>/)
    assert.match(html, /<option value="every"[^>]*>every item<\/option>/)
    assert.match(html, /<option value="none"[^>]*>no item<\/option>/)
    assert.match(html, /data-draft="when\.entries\.0\.where\.0\.field"[\s\S]*?<option value="isShared"[\s\S]*?<option value="isArchived"/)
    // the array test's variable dropdown offers only array variables
    const varSelect = /data-draft="when\.entries\.0\.var"[^>]*>([\s\S]*?)<\/select>/.exec(html)[1]
    assert.match(varSelect, /sharedLists/)
    assert.doesNotMatch(varSelect, /accountState/)
  })

  test('inputs carry their draft paths; adds, removes, picks and save are wired by data attributes', () => {
    const ui = loadUI()
    let d = ui.addCondition(ui.emptyDraft({ kind: 'element', target: feeTarget }))
    d = ui.addCheck(d, 'otherwise')
    const html = ui.renderRuleModal(d, { variables: VARS })
    for (const attr of ['data-draft="label"', 'data-draft="note"', 'data-draft="when.mode"', 'data-draft="when.entries.0.var"',
      'data-draft="when.entries.0.op"', 'data-draft="then.0.kind"', 'data-add="condition"', 'data-add="group"', 'data-add="array"',
      'data-add="check-then"', 'data-add="check-otherwise"', 'data-pick="then.0"', 'data-pick="otherwise.0"', 'data-remove="when.entries.0"',
      'data-rule-save', 'data-rule-cancel']) {
      assert.ok(html.includes(attr), attr)
    }
    assert.match(html, /overdue badge/)
    assert.match(html, /record the branch where it shows/i)
  })

  test('with no condition there is no Otherwise section', () => {
    const ui = loadUI()
    const html = ui.renderRuleModal(ui.emptyDraft(), { variables: VARS })
    assert.doesNotMatch(html, /data-add="check-otherwise"/)
  })

  test('the modal escapes labels, values and element text', () => {
    const ui = loadUI()
    let d = ui.emptyDraft({ kind: 'element', target: { ...feeTarget, text: XSS } })
    d = ui.setAt(d, 'label', XSS)
    d = ui.addCondition(d)
    d = ui.setAt(d, 'when.entries.0.value', XSS)
    const html = ui.renderRuleModal(d, { variables: [{ name: 'a', n: 1, isArray: false, itemFields: [] }] })
    assert.doesNotMatch(html, /<img src=x/)
  })

  test('editing says which check it edits', () => {
    const ui = loadUI()
    assert.match(ui.renderRuleModal(ui.emptyDraft(), { variables: [], editingN: 7 }), /data-rule-n="7"/)
  })
})

describe('variablesOf', () => {
  test('lists captures before beforeN, with array-ness and item fields', () => {
    const ui = loadUI()
    const steps = [
      { n: 1, verb: 'capture', name: 'flag', sample: true },
      { n: 2, verb: 'click' },
      { n: 3, verb: 'capture', name: 'reminders', sample: { '<arr:2>': { a: true } }, itemFields: ['a'] },
      { n: 4, verb: 'capture', name: 'empty', sample: '<arr:0>' },
      { n: 5, verb: 'capture', name: 'later', sample: 1 }
    ]
    assert.deepEqual(ui.variablesOf(steps, 5), [
      { name: 'flag', n: 1, isArray: false, itemFields: [] },
      { name: 'reminders', n: 3, isArray: true, itemFields: ['a'] },
      { name: 'empty', n: 4, isArray: true, itemFields: [] }
    ])
    assert.deepEqual(ui.variablesOf(steps, 3).map((v) => v.name), ['flag'])
  })
})

describe('inputs in the checkpoint modal (Plan 18, I16)', () => {
  test('variablesOf lists the recording\'s inputs first, marked as inputs', () => {
    const ui = loadUI()
    const vars = ui.variablesOf([{ n: 1, verb: 'capture', name: 'boards', itemFields: ['id'] }], 5, [{ name: 'todo', default: 'x' }])
    assert.deepEqual(vars.map((v) => [v.name, Boolean(v.input)]), [['todo', true], ['boards', false]])
    assert.deepEqual(ui.variablesOf([], 5), [])
    assert.deepEqual(ui.variablesOf([], 5, [{ name: 'pin', secret: true }]), [], 'a secret input is never offered to a check (final review I4b)')
  })

  test('the dropdowns show "todo (input)" before the variables', () => {
    const ui = loadUI()
    const variables = ui.variablesOf([{ n: 1, verb: 'capture', name: 'boards', sample: 1 }], 5, [{ name: 'todo', default: 'x' }])
    const draft = ui.emptyDraft({ kind: 'page' })
    const html = ui.renderRuleModal(ui.addCondition(draft), { variables })
    assert.match(html, /<option value="todo">todo \(input\)<\/option>/)
    assert.ok(html.indexOf('todo (input)') < html.indexOf('>boards<'))
  })
})

describe('draftFromStep', () => {
  test('a saved rule checkpoint comes back as a draft that saves to the same body', () => {
    const ui = loadUI()
    const step = {
      n: 4, verb: 'checkpoint', label: 'fee', note: 'n', screenshot: 'none', severity: 'warning', waitFor: { mode: 'networkIdle', state: 'visible', timeoutMs: 6000 },
      when: { mode: 'any', entries: [{ var: 'a', op: 'isTrue' }, { group: { mode: 'all', entries: [{ var: 'b', quantifier: 'every', where: [{ field: 'x', op: 'equals', ref: 'a' }] }] } }] },
      then: [{ subject: { kind: 'element', target: feeTarget }, kind: 'containsText', value: '$5', ignoreCase: true }],
      otherwise: [{ subject: { kind: 'page' }, kind: 'urlContains', value: '/x' }]
    }
    const body = ui.toBody(ui.draftFromStep(step))
    assert.deepEqual(body, {
      label: 'fee', note: 'n', screenshot: 'none', severity: 'warning', waitFor: { mode: 'networkIdle', timeoutMs: 6000 },
      when: step.when, then: step.then, otherwise: step.otherwise
    })
  })
})


describe('chips', () => {
  test('the modal shows the chips it is given (other checks on the same element)', () => {
    const ui = loadUI()
    const html = ui.renderRuleModal(ui.emptyDraft(), { variables: [], chips: '<div class="cpmodal-existing">x</div>' })
    assert.match(html, /cpmodal-existing/)
  })
})

describe('reference image', () => {
  test('the rule modal offers a reference image upload, and a remove box when the check has one', () => {
    const ui = loadUI()
    const fresh = ui.renderRuleModal(ui.emptyDraft(), { variables: [] })
    assert.match(fresh, /<input type="file"[^>]*data-rule-image/)
    assert.doesNotMatch(fresh, /data-rule-image-remove/)
    const editing = ui.renderRuleModal(ui.draftFromStep({ n: 2, verb: 'checkpoint', label: 'x', then: [], referenceImage: true }), { variables: [], editingN: 2 })
    assert.match(editing, /data-rule-image-remove/)
  })
})

// ---- Plan 11: the For each section ----------------------------------------------------------------

describe('for-each drafts', () => {
  const LIST = { candidates: [{ kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' }, { kind: 'path', css: 'main > div > div' }], count: 6, tag: 'div' }
  const badge = { kind: 'element', target: { candidates: [{ kind: 'text', text: 'Starred' }, { kind: 'path', css: ':scope > span' }] } }
  const PLAN_VARS = [{ name: 'boards', n: 2, isArray: true, itemFields: ['name', 'price', 'starred'] }, { name: 'budget', n: 1, isArray: false, itemFields: [] }]
  const PAIRING = { itemCount: 9, best: { by: 'field', field: 'name', paired: 6, total: 6 }, fields: [{ field: 'name', paired: 6, ambiguous: 0 }, { field: 'price', paired: 2, ambiguous: 1 }] }

  function starredDraft(ui) {
    let d = ui.emptyDraft()
    d = ui.applyInput(d, { path: 'label', value: 'starred boards' })
    d = ui.setForEach(d, { list: LIST })
    d = ui.applyInput(d, { path: 'forEach.array', value: 'boards' })
    d = ui.applyInput(d, { path: 'forEach.pairBy', value: 'field:name' })
    d = ui.addCondition(d)
    d = ui.applyInput(d, { path: 'when.entries.0.var', value: 'item.starred' })
    d = ui.applyInput(d, { path: 'when.entries.0.op', value: 'isTrue' })
    d = ui.addCheck(d, 'then')
    d = ui.setAt(d, 'then.0.subject', badge)
    d = ui.applyInput(d, { path: 'then.0.kind', value: 'visible' })
    d = ui.addCheck(d, 'then')
    d = ui.applyInput(d, { path: 'then.1.ref', value: 'item.price' })
    d = ui.addCheck(d, 'otherwise')
    d = ui.setAt(d, 'otherwise.0.subject', badge)
    d = ui.applyInput(d, { path: 'otherwise.0.kind', value: 'notPresent' })
    return d
  }

  test('the starred-boards draft built through the operations gives the bridge\'s body', () => {
    const ui = loadUI()
    assert.deepEqual(ui.toBody(starredDraft(ui)), {
      label: 'starred boards', note: '', screenshot: 'element', severity: 'blocking',
      forEach: { list: LIST, array: 'boards', pairBy: { field: 'name' } },
      when: { mode: 'all', entries: [{ var: 'item.starred', op: 'isTrue' }] },
      then: [{ subject: badge, kind: 'visible' }, { subject: { kind: 'card' }, kind: 'containsText', ref: 'item.price' }],
      otherwise: [{ subject: badge, kind: 'notPresent' }]
    })
  })

  test('setForEach replaces the plain checks; clearForEach gives an empty plain draft', () => {
    const ui = loadUI()
    let d = ui.emptyDraft({ kind: 'element', target: feeTarget })
    d = ui.addCondition(d)
    d = ui.setForEach(d, { list: LIST })
    assert.deepEqual([d.then, d.otherwise, d.when.entries, d.hasCondition], [[], [], [], false])
    assert.deepEqual(d.forEach, { list: LIST, array: '', pairBy: null })
    d = ui.addCheck(d, 'then')
    assert.deepEqual(d.then[0].subject, { kind: 'card' }, 'a new check in a for-each is about the card')
    const plain = ui.clearForEach(d)
    assert.deepEqual([plain.forEach, plain.then, plain.otherwise, plain.when.entries], [null, [], [], []])
    const wider = ui.setForEachList(starredDraft(ui), { candidates: [{ kind: 'path', css: 'main > section' }], count: 2, tag: 'section' })
    assert.equal(wider.forEach.list.count, 2)
    assert.equal(wider.then.length, 2, 'Wider keeps the rule')
  })

  test('pairBy reads field:<f>, position, or nothing; no pairBy leaves it out of the body', () => {
    const ui = loadUI()
    let d = ui.setForEach(ui.emptyDraft(), { list: LIST })
    assert.deepEqual(ui.applyInput(d, { path: 'forEach.pairBy', value: 'position' }).forEach.pairBy, { position: true })
    assert.equal(ui.applyInput(d, { path: 'forEach.pairBy', value: '' }).forEach.pairBy, null)
    d = ui.applyInput(d, { path: 'forEach.array', value: 'boards' })
    assert.deepEqual(ui.toBody(d).forEach, { list: LIST, array: 'boards' })
  })

  test('pairBy reads attr:<attr>:<field>, splitting on the first two colons (Plan 12 ruling 8)', () => {
    const ui = loadUI()
    let d = ui.setForEach(ui.emptyDraft(), { list: LIST })
    d = ui.applyInput(d, { path: 'forEach.array', value: 'boards' })
    d = ui.applyInput(d, { path: 'forEach.pairBy', value: 'attr:data-testid:price:amount' })
    assert.deepEqual(d.forEach.pairBy, { field: 'price:amount', attr: 'data-testid' })
    assert.deepEqual(ui.toBody(d).forEach.pairBy, { field: 'price:amount', attr: 'data-testid' })
  })

  test('attribute options come first, with counts; a saved one shows without an answer (Review Focus 5)', () => {
    const ui = loadUI()
    let d = starredDraft(ui)
    d = ui.applyInput(d, { path: 'forEach.pairBy', value: 'attr:id:id' })
    const pairing = { itemCount: 15, best: { by: 'attr', field: 'id', attr: 'id', paired: 14, total: 14 }, fields: [{ field: 'id', attr: 'id', paired: 14, ambiguous: 0 }, { field: 'name', paired: 0, ambiguous: 0 }] }
    const html = ui.renderRuleModal(d, { variables: PLAN_VARS, list: { count: 14 }, pairing })
    assert.match(html, /<option value="attr:id:id" selected>id ↔ card id — 14 of 14 cards<\/option>/)
    assert.ok(html.indexOf('value="attr:id:id"') < html.indexOf('value="field:name"'), 'attribute options first')
    assert.match(html, /Matched by id ↔ card id: 14 of 14 cards/)
    const bare = ui.renderRuleModal(d, { variables: PLAN_VARS, list: { count: 14 }, pairing: null })
    assert.match(bare, /<option value="attr:id:id" selected>id ↔ card id<\/option>/)
  })

  test('an attribute pairing that pairs no card is not offered (final review, Important 1)', () => {
    const ui = loadUI()
    const d = starredDraft(ui)
    const pairing = { itemCount: 15, best: { by: 'attr', field: 'id', attr: 'id', paired: 14, total: 14 }, fields: [
      { field: 'id', attr: 'id', paired: 14, ambiguous: 0 }, { field: 'price', attr: 'id', paired: 0, ambiguous: 0 },
      { field: 'id', attr: 'data-testid', paired: 0, ambiguous: 0 }, { field: 'name', paired: 0, ambiguous: 0 }] }
    const html = ui.renderRuleModal(d, { variables: PLAN_VARS, list: { count: 14 }, pairing })
    assert.match(html, /value="attr:id:id"/)
    assert.doesNotMatch(html, /value="attr:id:price"/)
    assert.doesNotMatch(html, /value="attr:data-testid:id"/)
  })

  test('itemVariables lists the array\'s item fields', () => {
    const ui = loadUI()
    assert.deepEqual(ui.itemVariables(PLAN_VARS, 'boards').map((v) => v.name), ['item.name', 'item.price', 'item.starred'])
    assert.deepEqual(ui.itemVariables(PLAN_VARS, ''), [])
  })

  test('the modal offers For each on a plain draft, and the section once it is set', () => {
    const ui = loadUI()
    const plain = ui.renderRuleModal(ui.emptyDraft(), { variables: PLAN_VARS })
    assert.match(plain, /data-add="foreach"/)
    const html = ui.renderRuleModal(starredDraft(ui), {
      variables: PLAN_VARS, list: { count: 6, canWider: true, canNarrower: false }, pairing: PAIRING, allowNewArray: true
    })
    assert.doesNotMatch(html, /data-add="foreach"/)
    assert.match(html, /6 cards/)
    assert.match(html, /data-list="wider"(?![^>]*disabled)/)
    assert.match(html, /data-list="narrower"[^>]*disabled/)
    assert.match(html, /data-draft="forEach\.array"/)
    assert.match(html, /<option value="field:name" selected>name — 6 of 6 cards<\/option>/)
    assert.match(html, /<option value="field:price">price — 2 of 6 cards<\/option>/)
    assert.match(html, /<option value="position">by position<\/option>/)
    assert.match(html, /Matched by name: 6 of 6 cards/)
    assert.match(html, /data-add="foreach-array-new"/)
    assert.match(html, /data-remove-foreach/)
    assert.match(html, /<option value="card"[^>]*>the card<\/option>/)
    assert.doesNotMatch(html, /<option value="page"/)
    assert.match(html, /<option value="var:item\.price"/)
    assert.match(html, /<option value="item\.starred" selected>item\.starred<\/option>/)
    assert.match(html, /Pick elements inside a card/)
  })

  test('allowNewArray: false hides New from API; a pairing error and an empty rule say so; labels are escaped', () => {
    const ui = loadUI()
    const d = ui.setForEach(ui.emptyDraft(), { list: LIST })
    const html = ui.renderRuleModal(d, {
      variables: PLAN_VARS, list: { count: 6, canWider: false, canNarrower: false }, allowNewArray: false,
      pairing: { itemCount: 1, best: { by: 'position', paired: 1, total: 6 }, fields: [{ field: XSS, paired: 0, ambiguous: 0 }] },
      pairingError: `${XSS} busy`
    })
    assert.doesNotMatch(html, /data-add="foreach-array-new"/)
    assert.doesNotMatch(html, /<img src=x/)
    assert.match(html, /&lt;img src=x/)
    assert.match(html, /each card is still checked to pair with exactly one item/)
  })

  // `boards: any item where starred is true` as the when of a For each over
  // boards is true for every card (one board is starred), so all 14 cards took then and 13 failed.
  function wholeListDraft(ui, { inGroup = false, array = 'boards', field = 'starred' } = {}) {
    let d = ui.setForEach(ui.emptyDraft(), { list: LIST })
    d = ui.applyInput(d, { path: 'forEach.array', value: 'boards' })
    let at = 'when.entries.0'
    if (inGroup) {
      d = ui.addGroup(d)
      d = ui.addArrayTest(d, 0)
      at = 'when.entries.0.group.entries.1'
    } else {
      d = ui.addArrayTest(d)
    }
    d = ui.applyInput(d, { path: `${at}.var`, value: array })
    d = ui.applyInput(d, { path: `${at}.quantifier`, value: 'any' })
    d = ui.addWhere(d, at)
    d = ui.applyInput(d, { path: `${at}.where.0.field`, value: field })
    return ui.applyInput(d, { path: `${at}.where.0.op`, value: 'isTrue' })
  }
  const OTHER_VARS = [...PLAN_VARS, { name: 'todos', n: 3, isArray: true, itemFields: ['code'] }]

  test('an array test over the For each\'s own array warns and names the item field, top level and in a group', () => {
    const ui = loadUI()
    for (const inGroup of [false, true]) {
      const html = ui.renderRuleModal(wholeListDraft(ui, { inGroup }), { variables: PLAN_VARS })
      assert.match(html, /<div class="rm-warn">/, `inGroup: ${inGroup}`)
      assert.match(html, /tests the whole boards list, not this card's item/)
      assert.match(html, /Did you mean item\.starred\?/)
    }
  })

  test('no warning for another array in a For each, or for the same array without a For each', () => {
    const ui = loadUI()
    const other = ui.renderRuleModal(wholeListDraft(ui, { array: 'todos', field: 'code' }), { variables: OTHER_VARS })
    assert.doesNotMatch(other, /rm-warn/)
    const plain = ui.clearForEach(wholeListDraft(ui))
    let d = ui.addArrayTest(plain)
    d = ui.applyInput(d, { path: 'when.entries.0.var', value: 'boards' })
    assert.doesNotMatch(ui.renderRuleModal(d, { variables: PLAN_VARS }), /rm-warn/)
  })

  test('the warning names a field once chosen, else item.<field>, and escapes it', () => {
    const ui = loadUI()
    const noField = ui.renderRuleModal(wholeListDraft(ui, { field: '' }), { variables: PLAN_VARS })
    assert.match(noField, /Did you mean item\.&lt;field&gt;\?/)
    const xss = ui.renderRuleModal(wholeListDraft(ui, { field: XSS }), { variables: [{ name: 'boards', n: 2, isArray: true, itemFields: [] }] })
    assert.doesNotMatch(xss, /<img src=x/)
  })

  test('draftFromStep round-trips a saved for-each', () => {
    const ui = loadUI()
    const body = ui.toBody(starredDraft(ui))
    assert.deepEqual(ui.toBody(ui.draftFromStep({ n: 3, verb: 'checkpoint', ...body })), body)
  })

  test('the card kinds match the bridge\'s', () => {
    const ui = loadUI()
    assert.deepEqual(Object.keys(ui.CARD_KINDS), require('../bridge/rules').CARD_KINDS)
  })
})
