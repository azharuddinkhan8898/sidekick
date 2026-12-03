// plugins/sidekick/bridge/inputs.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const inputs = require('./inputs')

test('normaliseInput: a name in the shared namespace, and a default', () => {
  assert.deepEqual(inputs.normaliseInput({ name: 'todo', default: 'Get milk' }, { taken: new Set() }),
    { ok: true, input: { name: 'todo', default: 'Get milk' } })
  assert.deepEqual(inputs.normaliseInput({ name: 'qty', default: 2 }, { taken: new Set() }).input, { name: 'qty', default: '2' })
  assert.match(inputs.normaliseInput({ name: 'boardId', default: 'x' }, { taken: new Set(['boardId']) }).reason, /there is already something called "boardId"/)
  assert.match(inputs.normaliseInput({ name: 'skRows', default: 'x' }, { taken: new Set() }).reason, /already a name in the exported spec/)
  assert.match(inputs.normaliseInput({ name: 'page', default: 'x' }, { taken: new Set() }).reason, /already a name in the exported spec/)
  assert.match(inputs.normaliseInput({ name: '9lives', default: 'x' }, { taken: new Set() }).reason, /isn't a usable name/)
  assert.match(inputs.normaliseInput({ name: '', default: 'x' }, { taken: new Set() }).reason, /needs a name/)
})

test('normaliseInput: at most 10 inputs', () => {
  const ten = Array.from({ length: 10 }, (_, i) => ({ name: `v${i}`, default: '' }))
  assert.equal(inputs.normaliseInput({ name: 'v9b', default: '' }, { taken: new Set(), inputs: ten.slice(0, 9) }).ok, true)
  assert.match(inputs.normaliseInput({ name: 'eleven', default: '' }, { taken: new Set(), inputs: ten }).reason, /at most 10 inputs/)
  assert.equal(inputs.MAX_INPUTS, 10)
})

test('normaliseInput: a secret-looking default, or a secret fill, makes a secret input', () => {
  assert.equal(inputs.normaliseInput({ name: 'password', default: 'hunter2' }, { taken: new Set() }).input.secret, true)
  assert.equal(inputs.normaliseInput({ name: 'pin', default: '1234', secret: true }, { taken: new Set() }).input.secret, true)
  assert.equal(inputs.normaliseInput({ name: 'todo', default: 'Groceries' }, { taken: new Set() }).input.secret, undefined)
  // A long default is clipped like any value; a secret one is typed exactly, so it is not.
  assert.equal(inputs.normaliseInput({ name: 'todo', default: 'Get milk '.repeat(30) }, { taken: new Set() }).input.default.length, 200)
  assert.equal(inputs.normaliseInput({ name: 'pin', default: 'y'.repeat(300), secret: true }, { taken: new Set() }).input.default.length, 300)
})

test('knownNames: captures before n, and every input', () => {
  const recording = {
    inputs: [{ name: 'todo', default: '' }],
    steps: [{ n: 1, verb: 'capture', name: 'boards' }, { n: 2, verb: 'click' }, { n: 3, verb: 'capture', name: 'later' }]
  }
  assert.deepEqual([...inputs.knownNames(recording, 3)].sort(), ['boards', 'todo'])
  assert.deepEqual([...inputs.knownNames({ steps: [] }, 1)], [])
})

test('resolveRunInputs: defaults under the run\'s values (Plan 18 ruling 10, Review Focus 4)', () => {
  const declared = [{ name: 'todo', default: 'A' }, { name: 'pin', secret: true, default: 's' }]
  assert.deepEqual(inputs.resolveRunInputs(declared, {}), { ok: true, values: { todo: 'A', pin: 's' } })
  assert.deepEqual(inputs.resolveRunInputs(declared, { todo: '' }), { ok: true, values: { todo: 'A', pin: 's' } })
  assert.deepEqual(inputs.resolveRunInputs(declared, { todo: 'Get milk' }).values.todo, 'Get milk')
  assert.deepEqual(inputs.resolveRunInputs(declared, { todo: 2 }).values.todo, '2')
  assert.equal(inputs.resolveRunInputs(declared, { tdo: 'x' }).reason, 'no input called "tdo" — this recording has: todo, pin')
  assert.equal(inputs.resolveRunInputs(declared, { pin: 'x' }).reason, 'pin is a secret input; its value comes from the recording')
  assert.equal(inputs.resolveRunInputs([], { todo: 'x' }).reason, 'no input called "todo" — this recording has no inputs')
  assert.deepEqual(inputs.resolveRunInputs(undefined, undefined), { ok: true, values: {} })
})

test('shownInputs: what a run stores and a report shows — secrets masked', () => {
  const declared = [{ name: 'todo', default: 'A' }, { name: 'pin', secret: true, default: 's' }]
  assert.deepEqual(inputs.shownInputs(declared, { todo: 'B', pin: 's' }), { todo: 'B', pin: '····' })
  assert.deepEqual(inputs.shownInputs([], {}), {})
})

// Plan 19: rows — several sets of input values, each one run (spec §7, ruling 3).
const DECLARED = [{ name: 'todo', default: 'Get milk' }, { name: 'qty', default: '1' }, { name: 'pin', secret: true, default: '1234' }]

test('normaliseRows: strings kept, numbers and booleans stringified, null blank', () => {
  assert.deepEqual(inputs.normaliseRows(DECLARED, [{ todo: 'A', qty: 2 }, { qty: null }, { todo: true }]),
    { ok: true, rows: [{ todo: 'A', qty: '2' }, { qty: '' }, { todo: 'true' }] })
})

test('normaliseRows: refusals name the row', () => {
  assert.equal(inputs.normaliseRows(DECLARED, []).reason, 'rows must be a list of 1 to 20 rows')
  assert.equal(inputs.normaliseRows(DECLARED, Array.from({ length: 21 }, () => ({}))).reason, 'rows must be a list of 1 to 20 rows')
  assert.equal(inputs.normaliseRows(DECLARED, [{}, { tdo: 'x' }]).reason, 'row 2: no input called "tdo" — this recording has: todo, qty, pin')
  assert.equal(inputs.normaliseRows(DECLARED, [{ pin: '9' }]).reason, 'row 1: pin is a secret input; its value comes from the recording')
  assert.equal(inputs.normaliseRows(DECLARED, [{}, { todo: { a: 1 } }]).reason, 'row 2: todo must be text')
  assert.equal(inputs.normaliseRows(DECLARED, [{}, { todo: 'x'.repeat(201) }]).reason, 'row 2: todo is longer than 200 characters')
  assert.equal(inputs.normaliseRows(DECLARED, [[]]).ok, false)
  assert.equal(inputs.normaliseRows(DECLARED, 'nope').ok, false)
  assert.equal(inputs.MAX_ROWS, 20)
})

test('storableRows: one row of blanks or defaults stores nothing', () => {
  assert.equal(inputs.storableRows(DECLARED, [{}]), null)
  assert.equal(inputs.storableRows(DECLARED, [{ todo: '', qty: '1' }]), null)
  assert.deepEqual(inputs.storableRows(DECLARED, [{ todo: 'B' }]), [{ todo: 'B' }])
  assert.deepEqual(inputs.storableRows(DECLARED, [{}, {}]), [{}, {}])
})

test('usedInputValues: the non-secret inputs item and valueFrom steps use, once each', () => {
  const recording = { inputs: DECLARED, steps: [
    { n: 1, verb: 'click', item: { match: { input: 'todo' } } },
    { n: 2, verb: 'fill', valueFrom: { input: 'pin' } },
    { n: 3, verb: 'fill', valueFrom: { input: 'todo' } },
    { n: 4, verb: 'click', item: { match: { var: 'boards', field: 'id' } } }] }
  assert.deepEqual(inputs.usedInputValues(recording, { todo: 'A', qty: '1', pin: '1234' }), [{ name: 'todo', value: 'A' }])
})
