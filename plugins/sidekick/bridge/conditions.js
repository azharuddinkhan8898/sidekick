// plugins/sidekick/bridge/conditions.js
// A rule checkpoint's *when* (spec §5.2, V17, V18): "all of" or "any of" a list whose entries are
// tests on a variable, array tests (any / every / no item where field tests hold), and groups one
// level deep.
//
// Pure, like asserts.js, and for the same reason: three readers. server.js validates with
// normaliseWhen, replay-exec.js decides the branch with evaluateWhen, and export.js emits an `if`
// that mirrors it (skQuantify / skCompare, pinned against this module by export.test.js).
//
// A condition that cannot be decided is not false. A variable that couldn't be read (V11), or a
// missing one used by anything but exists / is missing (Plan 10 ruling 3), sets `failure`, and the
// checkpoint fails with it rather than quietly taking the "otherwise" branch.
'use strict'
const { VALUE_OPS, compareValues, MAX_VALUE } = require('./asserts')
const { parsePath, readPath } = require('./values')

const MAX_ENTRIES = 8 // in all, a group and each entry inside it counting one
const MAX_WHERE = 4
const MAX_LABEL = 80
const MODES = ['all', 'any']
const QUANTIFIERS = { any: 'any item', every: 'every item', none: 'no item' }
const SHOW_MAX = 40

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, String(key))
const show = (value) => {
  const text = value === undefined ? 'missing' : JSON.stringify(value)
  return text.length > SHOW_MAX ? `${text.slice(0, SHOW_MAX - 1)}…` : text
}

const notKnown = (name) => `${name} is not a variable captured before this check`

// Plan 11: inside a "for each" check, `item.<path>` names a field of the API item paired with the card
// being checked. `item` is a reserved variable name (rules.js), so the prefix can't collide with a capture.
const ITEM = 'item.'
const isItemName = (name) => typeof name === 'string' && name.startsWith(ITEM) && Boolean(parsePath(name.slice(ITEM.length)))
const itemField = (name) => String(name).slice(ITEM.length)

// Why a name can't be used here, or null. `known` holds the captures in scope; item names are checked by
// shape, and only where a for-each allows them.
function nameProblem(name, known, allowItem) {
  if (String(name).startsWith(ITEM)) {
    if (!allowItem) return 'item fields are only for a "for each" check'
    if (!isItemName(name)) return `"${String(name).slice(0, 60)}" isn't a field an item can have`
    return null
  }
  return known.has(name) ? null : notKnown(name)
}

// One comparison: { op, value? , ref? } with `subject` saying what it is about (for the reasons).
function normaliseComparison(raw, subject, known, allowItem) {
  const op = String(raw.op || '')
  if (!own(VALUE_OPS, op)) return { reason: `${subject}: unknown comparison "${op}"` }
  const out = { op }
  if (!VALUE_OPS[op].needsValue) return { out }
  if (raw.ref !== undefined && raw.ref !== null && raw.ref !== '') {
    const ref = String(raw.ref)
    const problem = nameProblem(ref, known, allowItem)
    if (problem) return { reason: problem }
    out.ref = ref
    return { out }
  }
  const value = raw.value === undefined || raw.value === null ? '' : String(raw.value).slice(0, MAX_VALUE)
  if (!value) return { reason: `${subject} ${VALUE_OPS[op].label} needs a value` }
  out.value = value
  return { out }
}

// Up to MAX_WHERE field tests on one item: an array test's `where`, and an item-targeted step's
// "first item where …" (Plan 18). No tests is allowed here; an array test asks for one itself.
function normaliseWhere(where, { known = new Set(), allowItem = false, subject = '' } = {}) {
  if (!Array.isArray(where)) return { ok: false, reason: `${subject ? `${subject}: ` : ''}field tests are a list` }
  const at = subject ? `${subject}: ` : ''
  if (where.length > MAX_WHERE) return { ok: false, reason: `${at}at most ${MAX_WHERE} field tests in an array test` }
  const out = []
  for (const test of where) {
    const field = String((test && test.field) || '')
    if (!parsePath(field)) return { ok: false, reason: `${at}"${field}" isn't a field path an item can have` }
    const r = normaliseComparison(test, subject ? `${subject}.${field}` : field, known, allowItem)
    if (r.reason) return { ok: false, reason: r.reason }
    out.push({ field, ...r.out })
  }
  return { ok: true, where: out }
}

function normaliseEntry(raw, known, { inGroup, allowItem }) {
  if (!raw || typeof raw !== 'object') return { reason: 'a condition entry is empty' }
  if (raw.group !== undefined) {
    if (inGroup) return { reason: 'groups go one level deep: a group cannot hold another group' }
    const group = raw.group || {}
    const mode = String(group.mode || 'all')
    if (!MODES.includes(mode)) return { reason: 'a group is "all of" or "any of"' }
    const entries = Array.isArray(group.entries) ? group.entries : []
    if (!entries.length) return { reason: 'an empty group checks nothing — add a test to it or remove it' }
    const out = []
    for (const inner of entries) {
      const r = normaliseEntry(inner, known, { inGroup: true, allowItem })
      if (r.reason) return r
      out.push(r.out)
    }
    const label = String(group.label || '').trim().slice(0, MAX_LABEL)
    return { out: { group: { mode, ...(label ? { label } : {}), entries: out } }, size: 1 + out.length }
  }
  const name = String(raw.var || '')
  if (!name) return { reason: 'a condition needs a variable' }
  const problem = nameProblem(name, known, allowItem)
  if (problem) return { reason: problem }
  if (raw.quantifier !== undefined) {
    if (isItemName(name)) return { reason: `${name}: an array test can't be over an item field` }
    const quantifier = String(raw.quantifier)
    if (!own(QUANTIFIERS, quantifier)) return { reason: `${name}: an array test is any item, every item or no item` }
    const where = Array.isArray(raw.where) ? raw.where : []
    if (!where.length) return { reason: `${name}: an array test needs at least one field test` }
    const r = normaliseWhere(where, { known, allowItem, subject: name })
    if (!r.ok) return { reason: r.reason }
    return { out: { var: name, quantifier, where: r.where }, size: 1 }
  }
  const r = normaliseComparison(raw, name, known, allowItem)
  if (r.reason) return r
  return { out: { var: name, ...r.out }, size: 1 }
}

function normaliseWhen(when, { known = new Set(), allowItem = false } = {}) {
  if (!when) return { ok: true, when: null }
  const entries = Array.isArray(when.entries) ? when.entries : []
  if (!entries.length) return { ok: true, when: null }
  const mode = String(when.mode || 'all')
  if (!MODES.includes(mode)) return { ok: false, reason: 'a condition is "all of" or "any of" its entries' }
  const out = []
  let size = 0
  for (const raw of entries) {
    const r = normaliseEntry(raw, known, { inGroup: false, allowItem })
    if (r.reason) return { ok: false, reason: r.reason }
    size += r.size
    if (size > MAX_ENTRIES) return { ok: false, reason: `at most ${MAX_ENTRIES} condition entries, groups and the tests in them included` }
    out.push(r.out)
  }
  return { ok: true, when: { mode, entries: out } }
}

function namesIn(when) {
  const names = new Set()
  const visit = (entry) => {
    if (!entry) return
    if (entry.group) return (entry.group.entries || []).forEach(visit)
    if (entry.var) names.add(entry.var)
    if (entry.ref) names.add(entry.ref)
    for (const test of entry.where || []) if (test.ref) names.add(test.ref)
  }
  for (const entry of (when && when.entries) || []) visit(entry)
  return [...names]
}

const rightSide = (test) => {
  if (!VALUE_OPS[test.op] || !VALUE_OPS[test.op].needsValue) return ''
  return test.ref ? ` ${test.ref}` : ` "${test.value}"`
}
const describeTest = (subject, test) => `${subject} ${VALUE_OPS[test.op] ? VALUE_OPS[test.op].label : test.op}${rightSide(test)}`
const describeWhere = (where) => (where || []).map((test) => describeTest(test.field, test)).join(' and ')

function describeEntry(entry) {
  if (!entry) return ''
  if (entry.group) {
    const g = entry.group
    return `${g.mode === 'any' ? 'any of' : 'all of'}${g.label ? ` (${g.label})` : ''}: ${(g.entries || []).map(describeEntry).join('; ')}`
  }
  if (entry.quantifier) {
    return `${entry.var}: ${QUANTIFIERS[entry.quantifier] || entry.quantifier} where ${describeWhere(entry.where)}`
  }
  return describeTest(entry.var, entry)
}

// The value of a variable for a test, or why the test can't be decided. An item field the item doesn't
// have is `absent`: like a field test inside an array test, that makes the test false, not a failure
// (Plan 11 ruling 3 — an app may read `!!board?.starred`, so the backend may leave the flag out).
function read(vars, name, { allowMissing, ctx }) {
  if (isItemName(name)) {
    if (!ctx || !ctx.hasItem) return { failure: `${name} can only be read inside a "for each" check` }
    const found = readPath(ctx.item, itemField(name))
    return found.found ? { value: found.value } : { value: undefined, absent: true }
  }
  const v = vars && vars.get(name)
  if (!v) return { failure: `${name} couldn't be read: it was never captured` }
  if (v.status !== 'ok') return { failure: `${name} couldn't be read: ${v.reason || 'unknown reason'}` }
  if (v.missing && !allowMissing) return { failure: `${name} is missing` }
  return { value: v.missing ? undefined : v.value, missing: Boolean(v.missing) }
}

function compare(test, left, vars, ctx) {
  let right = test.value
  if (test.ref) {
    const r = read(vars, test.ref, { allowMissing: false, ctx })
    if (r.failure) return { failure: r.failure }
    if (r.absent) return { ok: false, absent: test.ref }
    right = r.value
  }
  const result = compareValues(test.op, left, right)
  if (!result.ok && result.reason) return { failure: result.reason }
  return { ok: result.ok }
}

// One item against field tests, all of which must hold. A field the item doesn't have makes the test
// false, not a failure; a `ref` that can't be read is a failure.
function itemMatches(item, where, vars, ctx) {
  for (const test of where || []) {
    const found = readPath(item, test.field)
    if (!found.found) return { ok: false }
    const r = compare(test, found.value, vars, ctx)
    if (r.failure) return { ok: false, failure: r.failure }
    if (!r.ok) return { ok: false }
  }
  return { ok: true }
}

// "The first item where …" (Plan 18, I10): an item-targeted step's or a value's pick from an array
// variable. No tests means the first item.
function firstWhere(items, where, vars) {
  const list = Array.isArray(items) ? items : []
  for (let index = 0; index < list.length; index++) {
    const r = itemMatches(list[index], where, vars)
    if (r.failure) return { index: null, failure: r.failure }
    if (r.ok) return { index }
  }
  return { index: null }
}

const mark = (ok) => (ok ? '✓' : '✗')

function evaluateEntry(entry, vars, trace, indent, ctx) {
  if (entry.group) {
    const g = entry.group
    trace.push(`${indent}${g.mode === 'any' ? 'any of' : 'all of'}${g.label ? ` (${g.label})` : ''}:`)
    const at = trace.length - 1
    const r = combine(g.mode, g.entries || [], vars, trace, `${indent}  `, ctx)
    trace[at] += ` ${mark(r.result)}`
    return r
  }
  if (entry.quantifier) {
    const v = read(vars, entry.var, { allowMissing: true, ctx })
    if (v.failure) {
      trace.push(`${indent}${describeEntry(entry)} — ${v.failure}`)
      return { result: false, failure: v.failure }
    }
    let items = v.value
    let note = ''
    if (v.missing) {
      items = []
      note = ', missing, treated as empty'
    } else if (!Array.isArray(items)) {
      const failure = `${entry.var} is not an array (${show(items)})`
      trace.push(`${indent}${describeEntry(entry)} — ${failure}`)
      return { result: false, failure }
    }
    let decider = -1
    let failure
    const matchesItem = (item) => {
      const r = itemMatches(item, entry.where, vars, ctx)
      if (r.failure) failure = failure || r.failure
      return r.ok
    }
    const hits = items.map(matchesItem)
    let result
    let why
    if (entry.quantifier === 'every') {
      decider = hits.indexOf(false)
      result = items.length > 0 && decider < 0
      why = !items.length ? 'none to check' : decider >= 0 ? `item ${decider} doesn't` : 'all match'
    } else {
      decider = hits.indexOf(true)
      result = entry.quantifier === 'any' ? decider >= 0 : decider < 0
      why = decider >= 0 ? `item ${decider} matches` : 'none match'
    }
    const count = `${items.length} item${items.length === 1 ? '' : 's'}${note}`
    if (failure) {
      trace.push(`${indent}${describeEntry(entry)} — ${failure}`)
      return { result: false, failure }
    }
    trace.push(`${indent}${describeEntry(entry)} — ${count}: ${why} ${mark(result)}`)
    return { result }
  }
  const allowMissing = entry.op === 'exists' || entry.op === 'isMissing'
  const v = read(vars, entry.var, { allowMissing, ctx })
  if (v.failure) {
    trace.push(`${indent}${describeEntry(entry)} — ${v.failure}`)
    return { result: false, failure: v.failure }
  }
  if (v.absent && !allowMissing) {
    trace.push(`${indent}${describeEntry(entry)} — ${entry.var} missing ✗`)
    return { result: false }
  }
  const r = compare(entry, v.value, vars, ctx)
  if (r.failure) {
    trace.push(`${indent}${describeEntry(entry)} — ${r.failure}`)
    return { result: false, failure: r.failure }
  }
  if (r.absent) {
    trace.push(`${indent}${describeEntry(entry)} — ${r.absent} missing ✗`)
    return { result: false }
  }
  trace.push(`${indent}${describeEntry(entry)} — ${entry.var} = ${show(v.value)} ${mark(r.ok)}`)
  return { result: r.ok }
}

// Every entry is evaluated, not short-circuited: the trace is the report's "why", and an unread
// variable anywhere fails the checkpoint (V11) even when another entry would have decided it.
function combine(mode, entries, vars, trace, indent, ctx) {
  let failure
  const results = entries.map((entry) => {
    const r = evaluateEntry(entry, vars, trace, indent, ctx)
    if (r.failure && !failure) failure = r.failure
    return r.result
  })
  if (failure) return { result: false, failure }
  return { result: mode === 'any' ? results.some(Boolean) : results.every(Boolean) }
}

// `item` (Plan 11): the API item paired with the card being checked, for `item.<path>` names.
function evaluateWhen(when, vars, { item } = {}) {
  const trace = []
  const ctx = { item, hasItem: item !== undefined }
  if (!when || !(when.entries || []).length) return { result: true, trace }
  // Up front as well as per test: a variable the evaluation never reaches (a ref inside an array test
  // over an empty array) still fails the checkpoint that names it.
  for (const name of namesIn(when)) {
    if (isItemName(name)) continue
    const v = vars && vars.get(name)
    if (!v || v.status !== 'ok') {
      const failure = read(vars, name, { allowMissing: true }).failure
      trace.push(failure)
      return { result: false, failure, trace }
    }
  }
  const r = combine(when.mode, when.entries, vars, trace, '', ctx)
  return { result: r.result, ...(r.failure ? { failure: r.failure } : {}), trace }
}

module.exports = { normaliseWhen, normaliseWhere, evaluateWhen, itemMatches, firstWhere, namesIn, describeEntry, describeWhere, isItemName, itemField, MAX_ENTRIES, MAX_WHERE, QUANTIFIERS }
