// plugins/sidekick/bridge/inputs.js
// A recording's named inputs (run-inputs spec §5.4, Plan 18 rulings 1, 2 and 10): `todo`, `board`, `qty`,
// each with the default the user recorded. An input is a variable that exists before step 1, so it shares
// the variables' namespace (rules.validName): a target or a check can name either.
'use strict'
const { validName } = require('./rules')
const { looksSecret } = require('./redact')
const { MAX_VALUE } = require('./asserts')

const MAX_INPUTS = 10
// Plan 19: a batch is at most this many runs, the same as runs.js keeps, so a batch is never pruned by
// its own rows (spec §5.4, §7.3).
const MAX_ROWS = 20

// `taken` holds every name already in use (captures and inputs); `inputs` the recording's inputs so far.
// A secret default is typed exactly as recorded, so it isn't clipped (§5.3).
function normaliseInput(raw, { taken = new Set(), inputs = [] } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  if (inputs.length >= MAX_INPUTS) return { ok: false, reason: `at most ${MAX_INPUTS} inputs in a recording` }
  const name = String(source.name == null ? '' : source.name).trim()
  const problem = validName(name, taken)
  if (problem) return { ok: false, reason: problem }
  const text = String(source.default == null ? '' : source.default)
  const secret = source.secret === true || looksSecret(name, text)
  const input = { name, default: secret ? text : text.slice(0, MAX_VALUE) }
  if (secret) input.secret = true
  return { ok: true, input }
}

// The names a step numbered `n` can use: the captures before it, and every input.
function knownNames(recording, n) {
  const known = new Set()
  for (const step of (recording && recording.steps) || []) {
    if (step && step.verb === 'capture' && step.n < n && step.name) known.add(step.name)
  }
  for (const input of (recording && recording.inputs) || []) if (input && input.name) known.add(input.name)
  return known
}

const SECRET_SHOWN = '····'

// A name the recording doesn't have, listed with the ones it does; or a secret input, whose value is
// always the one recorded (§5.3).
function namesProblem(list, given) {
  for (const name of Object.keys(given)) {
    const input = list.find((i) => i.name === name)
    if (!input) {
      const names = list.map((i) => i.name)
      const has = names.length ? `has: ${names.join(', ')}` : 'has no inputs'
      return `no input called "${name}" — this recording ${has}`
    }
    if (input.secret) return `${name} is a secret input; its value comes from the recording`
  }
  return null
}

// A run's values (ruling 10): each input's default, unless the run gave a non-empty value for it. A name
// the recording doesn't have is refused with the names it does have; so is a secret input, whose value
// is always the one recorded (§5.3).
function resolveRunInputs(declared = [], vars = {}) {
  const list = Array.isArray(declared) ? declared : []
  const given = vars && typeof vars === 'object' ? vars : {}
  const problem = namesProblem(list, given)
  if (problem) return { ok: false, reason: problem }
  const values = {}
  for (const input of list) {
    const value = given[input.name]
    values[input.name] = value === undefined || value === null || value === '' ? input.default : String(value)
  }
  return { ok: true, values }
}

// What a run artifact keeps of its inputs: the values, a secret one as ····. Readers redact the rest.
function shownInputs(declared = [], values = {}) {
  const out = {}
  for (const input of declared || []) out[input.name] = input.secret ? SECRET_SHOWN : values[input.name]
  return out
}

// Plan 19 ruling 3: rows as a run or the recording takes them — each a set of input values, every key an
// input the recording declares and none of them secret. A blank cell means that input's default.
const plainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
function normaliseRows(declared = [], raw) {
  const list = Array.isArray(declared) ? declared : []
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_ROWS || !raw.every(plainObject)) {
    return { ok: false, reason: `rows must be a list of 1 to ${MAX_ROWS} rows` }
  }
  const rows = []
  for (let i = 0; i < raw.length; i += 1) {
    const problem = namesProblem(list, raw[i])
    if (problem) return { ok: false, reason: `row ${i + 1}: ${problem}` }
    const row = {}
    for (const [name, value] of Object.entries(raw[i])) {
      let text
      if (typeof value === 'string') text = value
      else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') text = String(value)
      else if (value === null || value === undefined) text = ''
      else return { ok: false, reason: `row ${i + 1}: ${name} must be text` }
      if (text.length > MAX_VALUE) return { ok: false, reason: `row ${i + 1}: ${name} is longer than ${MAX_VALUE} characters` }
      row[name] = text
    }
    rows.push(row)
  }
  return { ok: true, rows }
}

// What the recording keeps (I11): nothing when the rows are one row that only says "the defaults".
function storableRows(declared = [], rows) {
  if (!Array.isArray(rows) || !rows.length) return null
  if (rows.length > 1) return rows
  const [row] = rows
  const byName = new Map((declared || []).map((input) => [input.name, input]))
  const onlyDefaults = Object.entries(row).every(([name, value]) => value === '' || (byName.has(name) && value === byName.get(name).default))
  return onlyDefaults ? null : rows
}

// The non-secret inputs a run's item and valueFrom steps use, once each in step order, with this run's
// values — what the run confirmation checks besides the step text (Plan 18 ruling 12).
function usedInputValues(recording, values = {}) {
  const used = []
  const declared = (recording && recording.inputs) || []
  for (const step of (recording && recording.steps) || []) {
    const match = step.item ? step.item.match : step.valueFrom
    if (match && match.input && values[match.input] !== undefined && !declared.find((i) => i.name === match.input && i.secret)) {
      if (!used.some((v) => v.name === match.input)) used.push({ name: match.input, value: values[match.input] })
    }
  }
  return used
}

module.exports = {
  normaliseInput, knownNames, resolveRunInputs, shownInputs, normaliseRows, storableRows, usedInputValues,
  MAX_INPUTS, MAX_ROWS, SECRET_SHOWN
}
