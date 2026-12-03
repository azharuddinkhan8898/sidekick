// plugins/sidekick/bridge/rules.js
// Validation for the step shapes Plan 10 added: a `capture` step, which defines a variable, and a *rule
// checkpoint* (a checkpoint with a `then` list), which checks elements, the page or variables, and may
// branch on a *when* (spec §4, §5). Also home to the target and wait normalisers every checkpoint
// shares, moved here from server.js so there is one copy.
//
// Everything arriving here came from the panel (or an imported file), so it is whitelisted field by
// field, as server.js always did for steps: a recording that reaches disk is one replay and export can
// read without guessing.
'use strict'
const assertVocab = require('./asserts')
const conditions = require('./conditions')
const { parsePath } = require('./values')
const pairing = require('./pairing')
const { redact } = require('./redact')
const { shapeOf } = require('./run-responses')
const sessionOrigins = require('./session-origins')

const SCREENSHOT_MODES = ['none', 'element', 'viewport', 'fullpage']
const SEVERITIES = ['blocking', 'warning']
const WAIT_STATES = ['visible', 'attached']
const WAIT_MODES = ['element', 'networkIdle']
const MAX_CANDIDATES = 8
const MAX_STEP_TEXT = 120
const MAX_LABEL = 120
const MAX_NOTE = 500
const MAX_ORIGIN = 200
const DEFAULT_WAIT_MS = 10000
const MAX_WAIT_MS = 60000

const MAX_VARIABLES = 20
const MAX_PATH = 300
const MAX_PARAMS = 30
const MAX_PARAM_TEXT = 500
const MAX_OPERATION = 200
const MAX_ITEM_FIELDS = 30
// A string sample longer than a short code (an account state, a price) is kept as its shape only: a
// name or an address read off the page has no key the redaction rules recognise (spec §4.2, V13).
const SAMPLE_TEXT = 20

const clipText = (value, max) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
const oneOf = (value, allowed, fallback) => (allowed.includes(String(value)) ? String(value) : fallback)
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, String(key))

// Candidates arrive from the page, so they are whitelisted field by field rather than passed through.
function normaliseTarget(target) {
  const source = target || {}
  const candidates = (Array.isArray(source.candidates) ? source.candidates : [])
    .slice(0, MAX_CANDIDATES)
    .map((candidate) => {
      if (!candidate || typeof candidate !== 'object') return { kind: '' } // dropped by the filter below
      const out = { kind: String(candidate.kind || '') }
      if (candidate.css !== undefined) out.css = String(candidate.css)
      if (candidate.role !== undefined) out.role = String(candidate.role)
      if (candidate.name !== undefined) out.name = clipText(candidate.name, MAX_STEP_TEXT)
      if (candidate.text !== undefined) out.text = clipText(candidate.text, MAX_STEP_TEXT)
      if (typeof candidate.unique === 'boolean') out.unique = candidate.unique
      // A name clipped by the panel, or by the line above, is only a prefix of the real one — matched
      // exactly it can never resolve. Only a literal true from the page counts.
      const clippedHere = ['name', 'text'].some((field) =>
        candidate[field] !== undefined && out[field].length < clipText(candidate[field], Infinity).length)
      if (candidate.prefix === true || clippedHere) out.prefix = true
      return out
    })
    .filter((candidate) => candidate.kind)
  const out = { candidates }
  if (source.tag) out.tag = String(source.tag).toLowerCase()
  if (source.text) out.text = clipText(source.text, MAX_STEP_TEXT)
  if (source.box) {
    out.box = {
      x: Math.round(Number(source.box.x) || 0), y: Math.round(Number(source.box.y) || 0),
      w: Math.round(Number(source.box.w) || 0), h: Math.round(Number(source.box.h) || 0)
    }
  }
  return out
}

// Falls back to the session's primary origin on anything unparsable. A network-idle wait scoped to
// nothing meaningful (an empty string, a typo) would report idle instantly — the same silent-pass
// failure mode retargeting the checkpoint was meant to fix in the first place. With no session yet it
// is '', and replay falls back to its own primary when it runs.
function normaliseOrigin(value) {
  const raw = String(value || '').trim()
  if (!raw) return sessionOrigins.primary()
  try {
    return new URL(raw).origin.slice(0, MAX_ORIGIN)
  } catch {
    return sessionOrigins.primary()
  }
}

function normaliseWaitFor(waitFor) {
  if (!waitFor) return undefined
  const mode = oneOf(waitFor.mode, WAIT_MODES, 'element')
  const out = {
    mode,
    state: oneOf(waitFor.state, WAIT_STATES, 'visible'),
    timeoutMs: Math.min(MAX_WAIT_MS, Math.max(0, Number(waitFor.timeoutMs) || DEFAULT_WAIT_MS))
  }
  // Only meaningful in networkIdle mode — an 'element' wait already has its target from the
  // checkpoint's own selector, so no origin field is stored for it.
  if (mode === 'networkIdle') out.origin = normaliseOrigin(waitFor.origin)
  // Kept beside the origin, not instead of it (an export and an older bridge read the origin), so a
  // replay on another env can find the same origin by position (spec §7.8).
  if (mode === 'networkIdle') {
    const index = sessionOrigins.snapshot().origins.indexOf(out.origin)
    if (index !== -1) out.originIndex = index
  }
  return out
}

// ---- variables -----------------------------------------------------------------------------------

// They become `const <name> = …` in an exported spec (spec §4.2), inside a test body that already has
// these names in scope: a variable called `page` would shadow the page, one called `skPath` the helper.
const RESERVED = new Set(('break case catch class const continue debugger default delete do else enum export extends ' +
  'false finally for function if import in instanceof new null return super switch this throw true try typeof var ' +
  'void while with yield let static implements interface package private protected public await arguments eval ' +
  'undefined NaN Infinity').split(' '))
const SPEC_NAMES = new Set(['page', 'expect', 'test', 'responses', 'baseURL', 'item',
  'process', 'collectResponses', 'waitForNetworkIdle', 'require', 'module',
  // Globals the emitted code itself calls (String(ref), new URL(…), JSON.parse).
  'String', 'Number', 'Boolean', 'Object', 'Array', 'JSON', 'Math', 'Date', 'URL', 'Promise', 'Error', 'RegExp',
  'Map', 'Set', 'Symbol', 'BigInt'])
// Sidekick's own emitted helpers are all sk<Upper>…, present and future.
const HELPER_NAME = /^sk[A-Z]/
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/

function validName(name, taken = new Set()) {
  const text = String(name == null ? '' : name)
  if (!text) return 'it needs a name'
  if (!NAME.test(text)) return `"${text.slice(0, 50)}" isn't a usable name: letters, digits and _, starting with a letter or _, at most 40`
  if (RESERVED.has(text)) return `"${text}" is a JavaScript word — pick another name`
  if (SPEC_NAMES.has(text) || HELPER_NAME.test(text)) return `"${text}" is already a name in the exported spec — pick another name`
  if (taken.has(text)) return `there is already something called "${text}"`
  return null
}

const capturesIn = (steps) => (steps || []).filter((step) => step && step.verb === 'capture')

function variablesBefore(steps, n) {
  const out = new Map()
  for (const step of capturesIn(steps)) if (step.n < n && step.name) out.set(step.name, step)
  return out
}

const isRuleCheckpoint = (step) => Boolean(step) && step.verb === 'checkpoint' && Array.isArray(step.then)

function namesInCheck(check) {
  const names = []
  if (check && check.subject && check.subject.kind === 'var' && check.subject.name) names.push(check.subject.name)
  if (check && check.ref) names.push(check.ref)
  return names
}

// The captures a rule checkpoint depends on: a for-each's array as well (Plan 11), never its item fields.
function namesInRule(step) {
  return new Set([
    ...conditions.namesIn(step.when),
    ...[...(step.then || []), ...(step.otherwise || [])].flatMap(namesInCheck),
    ...(step.forEach && step.forEach.array ? [step.forEach.array] : [])
  ].filter((name) => !conditions.isItemName(name)))
}

// The names an item-targeted or valueFrom step reads (Plan 18): its variable, and any `where` refs.
function namesInMatch(match) {
  if (!match) return []
  return [match.var, match.input, ...(match.where || []).map((test) => test.ref)].filter(Boolean)
}
const matchOf = (step) => (step && step.item ? step.item.match : step && step.valueFrom)

function usersOf(steps, name) {
  return (steps || []).filter((step) => (isRuleCheckpoint(step) && namesInRule(step).has(name)) ||
    namesInMatch(matchOf(step)).includes(name)).map((step) => step.n)
}

// What the recording file keeps of the value seen while recording: display only, never an expected
// value (spec §4.2), and redacted (V13, ruling 12).
function sampleOf(value, key) {
  if (value === undefined) return undefined
  if (value !== null && typeof value === 'object') return shapeOf(redact(value, { key }))
  const safe = redact(value, { key })
  if (typeof safe === 'string' && safe.length > SAMPLE_TEXT) return `<str:${safe.length}>`
  return safe
}

// An imported sample was written by sampleOf, so an object one is already a shape: its `<str:5>` tokens
// are kept rather than shaped again (which would read `<str:7>`), and anything that isn't a token — the
// file is someone else's — is shaped as sampleOf would have. Bounded like shapeOf.
const SHAPE_TOKEN = /^<[a-z-]+:[^<>]*>$/
function reshape(value, depth = 0) {
  if (typeof value === 'string') return SHAPE_TOKEN.test(value) ? value : `<str:${value.length}>`
  if (Array.isArray(value)) return shapeOf(value)
  if (value && typeof value === 'object') {
    if (depth >= 4) return `<obj:${Object.keys(value).length} keys>`
    const out = {}
    for (const key of Object.keys(value).slice(0, 21)) out[key] = reshape(value[key], depth + 1)
    return out
  }
  return value
}

function importedSample(value, key) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return reshape(redact(value, { key }))
  return sampleOf(value, key)
}

function itemFieldsOf(value) {
  if (!Array.isArray(value) || !value.length) return undefined
  const first = value[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) return undefined
  return Object.keys(first)
    .filter((k) => first[k] === null || ['string', 'number', 'boolean'].includes(typeof first[k]))
    .filter((k) => parsePath(k))
    .slice(0, MAX_ITEM_FIELDS)
}

function normaliseMatch(raw) {
  const match = raw || {}
  const method = String(match.method || '').toUpperCase()
  if (!/^[A-Z]{1,10}$/.test(method)) return { reason: 'the call has no method' }
  const path = String(match.path || '')
  if (!path.startsWith('/') || path.length > MAX_PATH || /[\u0000-\u001f\u007f?#]/.test(path)) {
    return { reason: 'the call\'s path must be an origin-relative path with no query' }
  }
  const operation = match.operation ? String(match.operation).slice(0, MAX_OPERATION) : null
  const params = (Array.isArray(match.params) ? match.params : []).slice(0, MAX_PARAMS)
    .filter((p) => p && typeof p === 'object' && p.name)
    .map((p) => ({
      name: String(p.name).slice(0, 100),
      value: String(p.value == null ? '' : p.value).slice(0, MAX_PARAM_TEXT),
      on: p.on === true
    }))
  return { match: { method, path, operation, params } }
}

// `body.requestTs` (when the picked call's request started) becomes `after`: the last step that had
// started by then, from the in-flight steps' `t` stamps (ruling 4). An imported capture has no
// requestTs and brings its own `after` instead (`fromFile`).
// `inputs` (Plan 18 ruling 2): the recording's inputs share the namespace, so their names are taken too.
function normaliseCapture(body, { steps = [], fromFile = false, inputs = [] } = {}) {
  const source = body || {}
  const captures = capturesIn(steps)
  if (captures.length >= MAX_VARIABLES) return { ok: false, reason: `at most ${MAX_VARIABLES} variables in a recording` }
  const name = String(source.name == null ? '' : source.name).trim()
  const problem = validName(name, new Set([...captures.map((step) => step.name), ...inputs.map((input) => input.name)]))
  if (problem) return { ok: false, reason: problem }

  const raw = source.source || {}
  const step = { verb: 'capture', name }
  if (raw.kind === 'api') {
    const m = normaliseMatch(raw.match)
    if (m.reason) return { ok: false, reason: m.reason }
    const field = String(raw.field || '')
    if (field !== '$status' && (field.length > MAX_PATH || !parsePath(field))) {
      return { ok: false, reason: `"${field.slice(0, 60)}" isn't a field path in the response` }
    }
    step.source = { kind: 'api', match: m.match, field }
    if (fromFile) {
      const after = Number(source.after)
      step.after = Number.isInteger(after) && after >= 0 ? after : 0
    } else {
      const requestTs = Number(source.requestTs)
      if (source.requestTs === undefined || source.requestTs === null || !Number.isFinite(requestTs)) {
        return { ok: false, reason: 'the picked call doesn\'t say when its request started — pick it again' }
      }
      step.after = steps.filter((s) => typeof s.t === 'number' && s.t <= requestTs).reduce((max, s) => Math.max(max, s.n), 0)
    }
  } else if (raw.kind === 'page') {
    const target = normaliseTarget(raw.target)
    if (!target.candidates.length) return { ok: false, reason: 'a page variable needs an element — pick one' }
    step.source = { kind: 'page', target, ...(raw.asNumber === true ? { asNumber: true } : {}) }
  } else {
    return { ok: false, reason: 'a variable comes from the page or an API call' }
  }

  const key = raw.kind === 'api' ? String(step.source.field.split(/[.[\]]/).filter(Boolean).pop() || name) : name
  if (fromFile) {
    if (source.sample !== undefined) step.sample = importedSample(source.sample, key)
    if (Array.isArray(source.itemFields)) {
      step.itemFields = source.itemFields.map(String).filter((k) => parsePath(k)).slice(0, MAX_ITEM_FIELDS)
    }
  } else {
    const sample = sampleOf(source.sample, key)
    if (sample !== undefined) step.sample = sample
    const itemFields = itemFieldsOf(source.sample)
    if (itemFields) step.itemFields = itemFields
  }
  return { ok: true, step }
}

// ---- rule checkpoints ----------------------------------------------------------------------------

const notKnown = (name) => `${name} is not a variable captured before this check`

// A variable a check names (its subject or its ref): a capture in scope, or — only in a for-each — a
// field of the paired item (Plan 11 ruling 2).
function checkName(name, known, forEach) {
  if (String(name).startsWith('item.')) {
    if (!forEach) return 'item fields are only for a "for each" check'
    return conditions.isItemName(name) ? null : `"${String(name).slice(0, 60)}" isn't a field an item can have`
  }
  return known.has(name) ? null : notKnown(name || '(no name)')
}

// ---- for-each list checks (Plan 11, spec §7) -----------------------------------------------------

const LIST_KINDS = ['testid', 'css', 'path']
const MAX_LIST_CANDIDATES = 4
const MAX_LIST_CSS = 300
const CARD_KINDS = ['containsText', 'equalsText']

// The list's selectors come from the panel's detector (extension/list-detect.js): each one matches every
// card. Whitelisted like any target, in their stored order (ruling 1: never rank.order, which has no `css`).
function normaliseListTarget(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const list = Array.isArray(source.candidates) ? source.candidates : []
  if (!list.length) return { ok: false, reason: 'pick the list on the page — one card of it' }
  if (list.length > MAX_LIST_CANDIDATES) return { ok: false, reason: `at most ${MAX_LIST_CANDIDATES} ways to find the list` }
  const candidates = []
  for (const c of list) {
    if (!c || typeof c !== 'object' || !LIST_KINDS.includes(c.kind)) return { ok: false, reason: 'the list\'s selector is malformed — pick the list again' }
    const css = typeof c.css === 'string' ? c.css : ''
    if (!css || css.length > MAX_LIST_CSS || /[\u0000-\u001f\u007f]/.test(css)) {
      return { ok: false, reason: 'the list\'s selector is malformed — pick the list again' }
    }
    candidates.push({ kind: c.kind, css })
  }
  const count = Number(source.count)
  const out = { candidates, count: Number.isInteger(count) && count >= 0 ? count : 0 }
  if (source.tag) out.tag = String(source.tag).toLowerCase().slice(0, 20)
  return { ok: true, list: out }
}

// A capture that read an array: its first item's fields were kept, or its sample is an array's shape.
function isArrayCapture(step) {
  if (!step) return false
  if (Array.isArray(step.itemFields)) return true
  const sample = step.sample
  if (typeof sample === 'string') return /^<arr:\d+>$/.test(sample)
  if (sample && typeof sample === 'object') {
    const keys = Object.keys(sample)
    return keys.length === 1 && keys[0].startsWith('<arr:')
  }
  return false
}

function normaliseForEach(raw, { steps, n }) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const list = normaliseListTarget(source.list)
  if (!list.ok) return { reason: list.reason }
  const array = String(source.array || '')
  const vars = variablesBefore(steps, n)
  if (!vars.has(array)) return { reason: notKnown(array || '(no list variable)') }
  if (!isArrayCapture(vars.get(array))) return { reason: `${array} isn't a list — pick a variable captured from an array` }
  const by = source.pairBy && typeof source.pairBy === 'object' ? source.pairBy : null
  let pairBy
  if (by && by.position === true) pairBy = { position: true }
  else if (by && by.field !== undefined) {
    const field = String(by.field)
    if (!parsePath(field) || field.length > MAX_PATH) return { reason: `"${field.slice(0, 60)}" isn't a field the items can have` }
    pairBy = { field }
    if (by.attr !== undefined) {
      const attr = String(by.attr)
      if (!pairing.isPairAttr(attr)) return { reason: `"${attr.slice(0, 60)}" isn't an attribute cards can pair on — use id or a data-* attribute` }
      pairBy.attr = attr
    }
  } else return { reason: 'choose how the cards pair with the items' }
  return { out: { list: list.list, array, pairBy } }
}

function normaliseCheck(raw, known, where, { forEach = false } = {}) {
  const check = raw || {}
  const subject = check.subject || {}
  const kind = String(check.kind || '')
  let out
  let spec
  if (subject.kind === 'element') {
    const target = normaliseTarget(subject.target)
    if (!target.candidates.length) return { reason: `${where}: pick the element this check is about` }
    if (!assertVocab.isKind(kind)) return { reason: `${where}: an element check can't be "${kind}"` }
    out = { subject: { kind: 'element', target }, kind }
    spec = assertVocab.KINDS[kind]
  } else if (subject.kind === 'page') {
    if (forEach) return { reason: `${where}: a page check can't be in a "for each" check` }
    if (!own(assertVocab.PAGE_KINDS, kind)) return { reason: `${where}: a page check can't be "${kind}"` }
    out = { subject: { kind: 'page' }, kind }
    spec = assertVocab.PAGE_KINDS[kind]
  } else if (subject.kind === 'card') {
    if (!forEach) return { reason: `${where}: a card check is only for a "for each" check` }
    if (!CARD_KINDS.includes(kind)) return { reason: `${where}: a card check can't be "${kind}"` }
    out = { subject: { kind: 'card' }, kind }
    spec = assertVocab.KINDS[kind]
  } else if (subject.kind === 'var') {
    const name = String(subject.name || '')
    const problem = checkName(name, known, forEach)
    if (problem) return { reason: problem }
    if (!own(assertVocab.VALUE_OPS, kind)) return { reason: `${where}: a variable check can't be "${kind}"` }
    out = { subject: { kind: 'var', name }, kind }
    spec = assertVocab.VALUE_OPS[kind]
  } else {
    return { reason: `${where}: a check is about an element, the page or a variable` }
  }
  if (!spec.needsValue) return { out }
  if (check.ref !== undefined && check.ref !== null && check.ref !== '') {
    const ref = String(check.ref)
    const problem = checkName(ref, known, forEach)
    if (problem) return { reason: problem }
    out.ref = ref
  } else {
    const value = String(check.value == null ? '' : check.value).slice(0, assertVocab.MAX_VALUE)
    if (!value) return { reason: `${where}: "${spec.label}" needs a value` }
    out.value = value
  }
  if ((kind === 'containsText' || kind === 'equalsText') && check.ignoreCase === true) out.ignoreCase = true
  return { out }
}

function normaliseChecks(list, known, branch, opts) {
  const raw = Array.isArray(list) ? list : []
  if (raw.length > assertVocab.MAX_ASSERTS) return { reason: `at most ${assertVocab.MAX_ASSERTS} checks under "${branch}"` }
  const out = []
  for (let i = 0; i < raw.length; i += 1) {
    const r = normaliseCheck(raw[i], known, `${branch} check ${i + 1}`, opts)
    if (r.reason) return r
    out.push(r.out)
  }
  return { out }
}

// `n` is this checkpoint's own number: the one being edited, or the next one when adding. Only
// captures before it are in scope (ruling 9), and every input (Plan 18, I16).
function normaliseRuleCheckpoint(body, { steps = [], n, inputs = [] } = {}) {
  const source = body || {}
  const known = new Set([...variablesBefore(steps, n).keys(), ...inputs.filter((input) => !input.secret).map((input) => input.name)])
  let forEach = null
  if (source.forEach !== undefined && source.forEach !== null) {
    const f = normaliseForEach(source.forEach, { steps, n })
    if (f.reason) return { ok: false, reason: f.reason }
    forEach = f.out
  }
  const opts = { forEach: Boolean(forEach) }
  const when = conditions.normaliseWhen(source.when, { known, allowItem: Boolean(forEach) })
  if (!when.ok) return { ok: false, reason: when.reason }
  const then = normaliseChecks(source.then, known, 'then', opts)
  if (then.reason) return { ok: false, reason: then.reason }
  const otherwise = when.when ? normaliseChecks(source.otherwise, known, 'otherwise', opts) : { out: [] }
  if (otherwise.reason) return { ok: false, reason: otherwise.reason }
  const note = clipText(source.note, MAX_NOTE)
  // A for-each with no checks still checks something: every card pairs with exactly one item (ruling 5).
  if (!then.out.length && !note && !forEach) {
    return { ok: false, reason: 'nothing to check — add a check under "then", or a note for the agent to judge' }
  }
  const step = {
    verb: 'checkpoint',
    label: clipText(source.label, MAX_LABEL),
    note,
    screenshot: oneOf(source.screenshot, SCREENSHOT_MODES, 'element'),
    severity: oneOf(source.severity, SEVERITIES, 'blocking')
  }
  const waitFor = normaliseWaitFor(source.waitFor)
  if (waitFor) step.waitFor = waitFor
  if (forEach) step.forEach = forEach
  if (when.when) step.when = when.when
  step.then = then.out
  if (otherwise.out.length) step.otherwise = otherwise.out
  if (source.recorded) step.recorded = { text: clipText(source.recorded.text, MAX_STEP_TEXT) }
  return { ok: true, step }
}

// ---- Plan 18: item-targeted steps and values from inputs -------------------------------------------

// What a step's value or row key comes from (ruling 1): `{ input }`, `{ var }`, or, over an array capture,
// `{ var, field, where? }` ("the first item where …", I10). `inputNames` holds the recording's inputs;
// only captures before `n` are in scope, as for a checkpoint. A secret input (`secretNames`) is only ever
// a fill's value (`allowSecret`): as a row key, a where ref or a check its value would reach a report
// (final review I4b).
function normaliseValueMatch(raw, { steps = [], n, inputNames = new Set(), secretNames = new Set(), allowSecret = false } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const hasInput = source.input !== undefined && source.input !== null && source.input !== ''
  const hasVar = source.var !== undefined && source.var !== null && source.var !== ''
  if (hasInput && hasVar) return { reason: 'a value comes from an input or a variable, not both' }
  if (hasInput) {
    const input = String(source.input)
    if (!inputNames.has(input)) return { reason: `no input called "${input.slice(0, 60)}"` }
    if (secretNames.has(input) && !allowSecret) return { reason: `${input} is a secret input — only a fill can take its value` }
    return { out: { input } }
  }
  if (!hasVar) return { reason: 'choose an input or a variable for the value' }
  const name = String(source.var)
  const vars = variablesBefore(steps, n)
  if (!vars.has(name)) return { reason: notKnown(name) }
  const isArray = isArrayCapture(vars.get(name))
  const hasField = source.field !== undefined && source.field !== null && source.field !== ''
  if (!hasField) {
    if (isArray) return { reason: `${name} is a list — pick a field of the item to use` }
    return { out: { var: name } }
  }
  if (!isArray) return { reason: `${name} isn't a list — pick a variable captured from an array` }
  const field = String(source.field)
  if (!parsePath(field) || field.length > MAX_PATH) return { reason: `"${field.slice(0, 60)}" isn't a field the items can have` }
  const out = { var: name, field }
  if (source.where !== undefined && source.where !== null) {
    const known = new Set([...vars.keys(), ...[...inputNames].filter((name) => !secretNames.has(name))])
    const where = conditions.normaliseWhere(source.where, { known, subject: name })
    if (!where.ok) return { reason: where.reason }
    if (where.where.length) out.where = where.where
  }
  return { out }
}

// "Act on this control in the row whose key matches …" (spec §5.4). The list is a for-each's, the control
// is found inside the row like a card check's element, and the key is the row's text or a pairing attribute.
function normaliseItemTarget(raw, ctx = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const list = normaliseListTarget(source.list)
  if (!list.ok) return { reason: list.reason }
  const rawKey = source.key && typeof source.key === 'object' ? source.key : {}
  let key
  if (rawKey.by === 'text') key = { by: 'text' }
  else if (rawKey.by === 'attr') {
    const attr = String(rawKey.attr || '')
    if (!pairing.isPairAttr(attr)) return { reason: `"${attr.slice(0, 60)}" isn't an attribute rows can match on — use id or a data-* attribute` }
    key = { by: 'attr', attr }
  } else return { reason: 'a row is matched by its text or an attribute' }
  const match = normaliseValueMatch(source.match, ctx)
  if (match.reason) return { reason: match.reason }
  const control = normaliseTarget(source.control)
  if (!control.candidates.length) return { reason: 'pick the control inside the row' }
  const out = { list: list.list, key, match: match.out, control: { candidates: control.candidates } }
  if (source.unverified === true) out.unverified = true
  return { out }
}

// The recorder's list context for a step (ruling 6), kept while recording so the save card can make the
// step item-targeted after the page has moved on. Bounded: 3 levels (the narrowest, plus the default when
// it is wider), 200 rows each, 12 lines of 200 characters a row (a row cut here, or by the recorder, is
// marked `clipped`); then outer levels go until it fits 64 KB.
const MAX_HINT_LEVELS = 3
const MAX_HINT_ROWS = 200
const MAX_HINT_LINES = 12
const MAX_HINT_LINE = 200
const MAX_HINT_BYTES = 64 * 1024

function normaliseHintLevel(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  // A selector over the cap costs only itself: the level stays when another of its selectors is usable
  // (a CSS-in-JS class selector can easily run to hundreds of characters).
  const usable = (Array.isArray(source.candidates) ? source.candidates : [])
    .filter((c) => !(c && typeof c.css === 'string' && c.css.length > MAX_LIST_CSS))
  const list = normaliseListTarget({ ...source, candidates: usable })
  if (!list.ok) return null
  const rows = (Array.isArray(source.rows) ? source.rows : []).slice(0, MAX_HINT_ROWS).map((row) => {
    const r = row && typeof row === 'object' ? row : {}
    const raw = (Array.isArray(r.lines) ? r.lines : []).map((line) => String(line == null ? '' : line))
    const lines = raw.slice(0, MAX_HINT_LINES).map((line) => line.slice(0, MAX_HINT_LINE))
    const clipped = r.clipped === true || raw.length > MAX_HINT_LINES || raw.some((line) => line.length > MAX_HINT_LINE)
    return { lines, attrs: pairing.cleanCardAttrs([r.attrs])[0] || {}, ...(clipped ? { clipped: true } : {}) }
  })
  const index = Number(source.index)
  return {
    candidates: list.list.candidates, count: list.list.count, tag: list.list.tag || '',
    index: Number.isInteger(index) && index >= 0 && index < rows.length ? index : null,
    rows, control: { candidates: normaliseTarget(source.control).candidates }
  }
}

function normaliseListHint(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.levels)) return null
  const all = raw.levels.map(normaliseHintLevel)
  const wanted = Number.isInteger(raw.level) && all[raw.level] ? raw.level : 0
  let kept = all.map((level, i) => ({ level, i })).filter((entry) => entry.level)
  if (!kept.length) return null
  if (kept.length > MAX_HINT_LEVELS) {
    const narrow = kept.slice(0, MAX_HINT_LEVELS)
    kept = narrow.some((entry) => entry.i === wanted) ? narrow
      : [...narrow.slice(0, MAX_HINT_LEVELS - 1), ...kept.filter((entry) => entry.i === wanted)]
  }
  const build = (entries) => {
    const at = entries.findIndex((entry) => entry.i === wanted)
    return { levels: entries.map((entry) => entry.level), level: at >= 0 ? at : 0 }
  }
  let hint = build(kept)
  while (JSON.stringify(hint).length > MAX_HINT_BYTES && kept.length > 1) {
    // The outermost level that isn't the default goes first.
    let drop = kept.length - 1
    if (kept[drop].i === wanted) drop -= 1
    kept = kept.filter((_, j) => j !== drop)
    hint = build(kept)
  }
  return JSON.stringify(hint).length > MAX_HINT_BYTES ? null : hint
}

module.exports = {
  normaliseCapture, normaliseRuleCheckpoint, variablesBefore, usersOf, isRuleCheckpoint, validName,
  normaliseListTarget, isArrayCapture, CARD_KINDS,
  normaliseValueMatch, normaliseItemTarget, normaliseListHint, namesInMatch,
  normaliseTarget, normaliseOrigin, normaliseWaitFor, clipText, oneOf,
  MAX_VARIABLES, SCREENSHOT_MODES, SEVERITIES, WAIT_STATES, WAIT_MODES, MAX_CANDIDATES, MAX_STEP_TEXT,
  MAX_LABEL, MAX_NOTE, MAX_ORIGIN, DEFAULT_WAIT_MS, MAX_WAIT_MS
}
