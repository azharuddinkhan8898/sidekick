// plugins/sidekick/bridge/asserts.js
// The machine-checkable half of a checkpoint.
//
// A checkpoint carries two things: an English note, which only the agent can judge, and zero or more
// of these, which anybody can. Keeping them separate is what keeps the export honest — a preset
// becomes a real expect() in the emitted spec, while a note becomes a `// TODO manual check` comment,
// and the report never presents an unjudged note as a pass.
//
// This vocabulary has three consumers in three processes:
//   - server.js validates what the panel sends, so a malformed check never reaches disk
//   - replay-exec.js evaluates one against a live locator by *reading* it — there is no expect() in
//     the launcher, which is a plain Node process holding a Playwright page, not a test runner
//   - export.js emits one as expect(...)
//
// One table, three readers. A kind added here without a case in the other two is caught by
// export.test.js's exhaustiveness test rather than by a silent no-op at replay time.
'use strict'
const { parseNumber, isMissing } = require('./values')

const MAX_ASSERTS = 6 // per checkpoint; past this it is a test, not a check
const MAX_VALUE = 200

const KINDS = {
  exists: { needsValue: false, label: 'exists' },
  visible: { needsValue: false, label: 'is visible' },
  notPresent: { needsValue: false, label: 'is not present' },
  enabled: { needsValue: false, label: 'is enabled' },
  containsText: { needsValue: true, label: 'contains' },
  equalsText: { needsValue: true, label: 'equals' }
}

// What a check whose subject is the page itself (not one element) can say about it.
const PAGE_KINDS = {
  urlContains: { needsValue: true, label: 'URL contains' },
  containsText: { needsValue: true, label: 'page contains' }
}

// Comparisons between values: a captured variable, a typed value, or another variable (spec V12). Used by
// a rule checkpoint's conditions and by its checks on variables.
const VALUE_OPS = {
  equals: { needsValue: true, label: 'equals' },
  notEquals: { needsValue: true, label: 'does not equal' },
  contains: { needsValue: true, label: 'contains' },
  isTrue: { needsValue: false, label: 'is true' },
  isFalse: { needsValue: false, label: 'is false' },
  greaterThan: { needsValue: true, label: 'is greater than' },
  lessThan: { needsValue: true, label: 'is less than' },
  exists: { needsValue: false, label: 'exists' },
  isMissing: { needsValue: false, label: 'is missing' }
}

// hasOwnProperty, so `constructor` and `toString` are not kinds.
const isKind = (kind) => Object.prototype.hasOwnProperty.call(KINDS, String(kind))

// Returns null rather than a corrected object: a check the user meant and we misread is worse than a
// check the panel is told to fix. The one exception is length, which is clipped.
function normalise(assertion) {
  if (!assertion) return null
  const kind = String(assertion.kind || '')
  if (!isKind(kind)) return null
  const spec = KINDS[kind]
  if (!spec.needsValue) return { kind }
  const value = String(assertion.value == null ? '' : assertion.value).slice(0, MAX_VALUE)
  // An empty containsText (or equalsText) passes against anything at all, so it would be a check that always passes
  // and reads as coverage. Refused outright.
  if (!value) return null
  // Case-sensitive unless the checkpoint said otherwise. Absent rather than false, so every check
  // recorded before the option existed reads exactly as it did.
  return assertion.ignoreCase === true ? { kind, value, ignoreCase: true } : { kind, value }
}

const normaliseAll = (list) => (Array.isArray(list) ? list : [])
  .map(normalise)
  .filter(Boolean)
  .slice(0, MAX_ASSERTS)

function describe(assertion) {
  const normalised = normalise(assertion)
  if (!normalised) return ''
  const spec = KINDS[normalised.kind]
  if (!spec.needsValue) return spec.label
  return `${spec.label} "${normalised.value}"${normalised.ignoreCase ? ' (any case)' : ''}`
}

// A string compares as a number only when it is nothing but a number and money marks ("$34.00",
// "34,00 €"): "List 2" equals "List 2" as text, never as 2.
const NUMBER_ONLY = /^[\s$€£¢-]*[\d\s\u00a0\u202f.,-]+[\s$€£¢]*$/
const asNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && NUMBER_ONLY.test(value)) return parseNumber(value)
  return null
}
const text = (value) => String(value).trim()

function valuesEqual(left, right) {
  const a = asNumber(left)
  const b = asNumber(right)
  if (a !== null && b !== null) return a === b
  return text(left) === text(right)
}

const show = (value) => JSON.stringify(value === undefined ? null : value)

// { ok } and, when it fails for a reason other than "the values differ", why. The caller says which
// values it compared; this only says when a comparison could not be made.
function compareValues(op, left, right) {
  if (!Object.prototype.hasOwnProperty.call(VALUE_OPS, String(op))) return { ok: false, reason: `unknown comparison "${op}"` }
  switch (op) {
    case 'equals': return { ok: valuesEqual(left, right) }
    case 'notEquals': return { ok: !valuesEqual(left, right) }
    case 'contains':
      if (Array.isArray(left)) return { ok: left.some((item) => valuesEqual(item, right)) }
      return { ok: !isMissing(left) && String(left).includes(String(right)) }
    case 'isTrue': return { ok: left === true || left === 'true' }
    case 'isFalse': return { ok: left === false || left === 'false' }
    case 'greaterThan':
    case 'lessThan': {
      const a = parseNumber(left)
      const b = parseNumber(right)
      if (a === null) return { ok: false, reason: `${show(left)} is not a number` }
      if (b === null) return { ok: false, reason: `${show(right)} is not a number` }
      return { ok: op === 'greaterThan' ? a > b : a < b }
    }
    case 'exists': return { ok: !isMissing(left) }
    case 'isMissing': return { ok: isMissing(left) }
  }
  return { ok: false, reason: `unknown comparison "${op}"` }
}

module.exports = {
  KINDS, PAGE_KINDS, VALUE_OPS, isKind, normalise, normaliseAll, describe, compareValues, MAX_ASSERTS, MAX_VALUE
}
