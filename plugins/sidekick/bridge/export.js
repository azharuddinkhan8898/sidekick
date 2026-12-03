// plugins/sidekick/bridge/export.js
// A recording, as a Playwright spec someone can run.
//
// The core walks the steps — that part is the same for every project — and a template frames them:
// imports, the test signature, any login prelude, the file name and the command that runs it (spec
// §7.7). A project with its own harness ships .sidekick/export-template.js; any other gets
// defaultTemplate, plain @playwright/test against the Playwright config's baseURL.
//
// Two rules keep the output honest rather than merely valid, whatever the template:
//   - A value redact.js considers sensitive is never a literal. It becomes process.env, and the header
//     lists what has to be set. This is the property that makes an exported spec safe to commit.
//   - An English note becomes a `// TODO manual check` comment rather than a guessed assertion. A spec
//     that quietly asserts something the human did not ask for is worse than one that says what is
//     missing.
'use strict'
const { dropCredentials } = require('./credentials')
const path = require('path')
const rank = require('./selector-rank')
const { looksSecret } = require('./redact')
const { slugify } = require('./recordings')
const assertVocab = require('./asserts')
const pairing = require('./pairing')
const { skMatchRow, skDescribeMatch } = require('./row-match')

// A string literal in the configured quote style. Only the quote and the backslash need escaping; a
// selector's own double quotes are fine inside a single-quoted string.
function lit(value, quote = 'single') {
  const mark = quote === 'double' ? '"' : "'"
  // U+2028 / U+2029 are legal in a string literal but read as line breaks by every editor and diff, and a
  // line splitter takes them for one (final review, Plan 11); escaped, the value is the same.
  const text = String(value == null ? '' : value).replace(/\\/g, '\\\\').split(mark).join(`\\${mark}`)
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return `${mark}${text}${mark}`
}

// `scope` (Plan 11): the expression the lookup starts from — `skCard` for an element inside a card.
function locatorExpr(candidate, { quote = 'single', scope = 'page' } = {}) {
  const s = (v) => lit(v, quote)
  if (!candidate) return null
  if (candidate.kind === 'role') {
    if (!candidate.role) return null
    return `${scope}.getByRole(${s(candidate.role)}, { name: ${s(candidate.name)} })`
  }
  if (candidate.kind === 'text') {
    if (!candidate.text) return null
    // The same anchored prefix replay matched, so a passing run cannot export as a failing spec.
    if (candidate.prefix) return `${scope}.getByText(new RegExp(${s(rank.prefixPattern(candidate.text))}))`
    return `${scope}.getByText(${s(candidate.text)}, { exact: true })`
  }
  // A testid candidate's css already names the project's testIdAttribute, so this never assumes
  // getByTestId's data-testid.
  if (!candidate.css) return null
  return `${scope}.locator(${s(candidate.css)})`
}

// Exhaustive over asserts.KINDS — export.test.js asserts that, so a kind added there without a case
// here fails loudly instead of disappearing from every exported spec.
function expectExpr(assertion, locatorExpression, { quote = 'single' } = {}) {
  const kind = String((assertion && assertion.kind) || '')
  if (kind === 'exists') return `await expect(${locatorExpression}).toHaveCount(1)`
  if (kind === 'visible') return `await expect(${locatorExpression}).toBeVisible()`
  if (kind === 'notPresent') return `await expect(${locatorExpression}).toHaveCount(0)`
  if (kind === 'enabled') return `await expect(${locatorExpression}).toBeEnabled()`
  if (kind === 'containsText') {
    const options = assertion.ignoreCase ? ', { ignoreCase: true }' : ''
    return `await expect(${locatorExpression}).toContainText(${lit(assertion.value, quote)}${options})`
  }
  if (kind === 'equalsText') {
    const options = assertion.ignoreCase ? ', { ignoreCase: true }' : ''
    return `await expect(${locatorExpression}).toHaveText(${lit(assertion.value, quote)}${options})`
  }
  return null
}

// A recording's URLs, ready to join to wherever the spec runs. New recordings store paths (spec §7.8);
// an older one's absolute start URL was always the page the recording began on — a session origin at
// the time — so any http(s) origin is stripped, never kept as `${URL}https://…`.
// A spec is committed to the project, so a sign-in landing URL's `#id_token=…` never reaches it (Backlog S1).
function pathOf(url) {
  const raw = String(url || '')
  const m = /^https?:\/\/[^/?#]+(.*)$/i.exec(raw)
  return dropCredentials((m ? m[1] : raw).replace(/^\/+/, ''))
}

const envVarFor = (field, prefix = 'SIDEKICK_') => {
  const cleaned = String(field || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2') // cardNumber -> card_Number
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return `${prefix}${cleaned || 'VALUE'}`
}

// Emitted once, only when a checkpoint used the networkIdle wait mode. Mirrors the origin-scoped
// pending/quiet-window tracking replay-exec.js's createNetworkTracker does live during a run, so a
// recording that passes here means the same thing it meant there — not the coarser
// page.waitForLoadState('networkidle'), which watches every origin the page talks to and is exactly
// what a dev network's third-party ad/analytics traffic can stall indefinitely.
function networkIdleHelper({ tool = 'Sidekick', quote = 'single' } = {}) {
  const code = [
    '// Waits for fetch/XHR activity on `origin` to settle before the checkpoint reads the page — mirrors',
    `// the origin-scoped tracking ${tool} used live when this recording was run.`,
    'async function waitForNetworkIdle(page, origin, timeoutMs) {',
    '  let pending = 0',
    '  let lastActivityAt = Date.now()',
    '  const touch = (request, delta) => {',
    "    if (!['fetch', 'xhr'].includes(request.resourceType())) return",
    '    let requestOrigin',
    '    try {',
    '      requestOrigin = new URL(request.url()).origin',
    '    } catch {',
    '      return',
    '    }',
    '    if (requestOrigin !== origin) return',
    '    pending = Math.max(0, pending + delta)',
    '    lastActivityAt = Date.now()',
    '  }',
    '  const onStart = (request) => touch(request, 1)',
    '  const onEnd = (request) => touch(request, -1)',
    "  page.on('request', onStart)",
    "  page.on('requestfinished', onEnd)",
    "  page.on('requestfailed', onEnd)",
    '  const deadline = Date.now() + timeoutMs',
    '  while (Date.now() < deadline) {',
    '    if (pending === 0 && Date.now() - lastActivityAt >= 300) break',
    '    await new Promise((resolve) => setTimeout(resolve, 250))',
    '  }',
    "  page.off('request', onStart)",
    "  page.off('requestfinished', onEnd)",
    "  page.off('requestfailed', onEnd)",
    '}'
  ].join('\n')
  // The helper's only quotes are its own string literals (its comments use backticks).
  return quote === 'double' ? code.replace(/'/g, '"') : code
}

// ---- Plan 10: the helpers a spec with variables or rule checkpoints needs ----------------------------
//
// Emitted once, top level, only when a recording uses them (`helperBlocks`). Each mirrors one of the
// bridge's own modules, so the spec decides what replay decided: skPath/skHas = values.readPath,
// skNumber = values.parseNumber, skCompare = asserts.compareValues (throwing where that gives a reason,
// as a condition that can't be decided fails the checkpoint), skQuantify = conditions' array tests
// (empty is "any" false, "every" false, "none" true; missing reads as empty), and skRequire = "a missing
// variable fails the checkpoint" (Plan 10 ruling 3). export.test.js runs these against the bridge's.
// Their only quotes are their own string literals, so a double-quoted project can swap them.
const quoteHelper = (code, quote) => (quote === 'double' ? code.replace(/'/g, '"') : code)

function valueHelpers({ quote = 'single' } = {}) {
  const code = [
    '// Variables and conditions, the way Sidekick read and decided them when this recording was replayed.',
    'function skSegments(path) {',
    '  const out = []',
    '  let rest = String(path)',
    '  let first = true',
    '  while (rest) {',
    '    const m = (first ? /^(?:([^.[\\]]+)|\\[(\\d+)\\])/ : /^(?:\\.([^.[\\]]+)|\\[(\\d+)\\])/).exec(rest)',
    "    if (!m || ['__proto__', 'prototype', 'constructor'].includes(m[1])) return null",
    '    out.push(m[1] !== undefined ? m[1] : Number(m[2]))',
    '    rest = rest.slice(m[0].length)',
    '    first = false',
    '  }',
    '  return out.length ? out : null',
    '}',
    'function skRead(obj, path) {',
    '  const segments = skSegments(path)',
    '  if (!segments) return { found: false }',
    '  let current = obj',
    '  for (const segment of segments) {',
    "    if (typeof segment === 'number') {",
    '      if (!Array.isArray(current) || segment >= current.length) return { found: false }',
    "    } else if (current === null || typeof current !== 'object' || Array.isArray(current) ||",
    '      !Object.prototype.hasOwnProperty.call(current, segment)) {',
    '      return { found: false }',
    '    }',
    '    current = current[segment]',
    '  }',
    '  return { found: true, value: current }',
    '}',
    'function skPath(obj, path) {',
    '  return skRead(obj, path).value',
    '}',
    'function skHas(obj, path) {',
    '  return skRead(obj, path).found',
    '}',
    'function skNumber(input) {',
    "  if (typeof input === 'number') return Number.isFinite(input) ? input : null",
    "  if (typeof input !== 'string') return null",
    '  const m = /-?\\d{1,3}(?:[\\s\\u00a0\\u202f]\\d{3})+(?!\\d)(?:[.,]\\d+)?|-?\\d[\\d.,]*/.exec(input)',
    '  if (!m) return null',
    "  let s = m[0].replace(/[\\s\\u00a0\\u202f]/g, '').replace(/[.,]+$/, '')",
    "  const comma = s.lastIndexOf(',')",
    "  const dot = s.lastIndexOf('.')",
    '  if (comma >= 0 && dot >= 0) {',
    "    const decimal = comma > dot ? ',' : '.'",
    "    s = s.split(decimal === ',' ? '.' : ',').join('').replace(decimal, '.')",
    '  } else if (comma >= 0 || dot >= 0) {',
    "    const mark = comma >= 0 ? ',' : '.'",
    '    const last = s.lastIndexOf(mark)',
    '    const tail = s.length - last - 1',
    "    s = tail >= 1 && tail <= 2 ? `${s.slice(0, last).split(mark).join('')}.${s.slice(last + 1)}` : s.split(mark).join('')",
    '  }',
    '  const n = Number(s)',
    '  return Number.isFinite(n) ? n : null',
    '}',
    'function skCompare(op, left, right) {',
    '  const asNumber = (value) => {',
    "    if (typeof value === 'number') return Number.isFinite(value) ? value : null",
    "    return typeof value === 'string' && /^[\\s$€£¢-]*[\\d\\s\\u00a0\\u202f.,-]+[\\s$€£¢]*$/.test(value) ? skNumber(value) : null",
    '  }',
    '  const equal = (a, b) => {',
    '    const x = asNumber(a)',
    '    const y = asNumber(b)',
    '    return x !== null && y !== null ? x === y : String(a).trim() === String(b).trim()',
    '  }',
    '  const missing = (value) => value === undefined || value === null',
    "  if (op === 'equals') return equal(left, right)",
    "  if (op === 'notEquals') return !equal(left, right)",
    "  if (op === 'contains') return Array.isArray(left) ? left.some((item) => equal(item, right)) : !missing(left) && String(left).includes(String(right))",
    "  if (op === 'isTrue') return left === true || left === 'true'",
    "  if (op === 'isFalse') return left === false || left === 'false'",
    "  if (op === 'exists') return !missing(left)",
    "  if (op === 'isMissing') return missing(left)",
    "  if (op === 'greaterThan' || op === 'lessThan') {",
    '    const a = skNumber(left)',
    '    const b = skNumber(right)',
    '    if (a === null || b === null) throw new Error(`${JSON.stringify(a === null ? left : right)} is not a number`)',
    "    return op === 'greaterThan' ? a > b : a < b",
    '  }',
    '  throw new Error(`unknown comparison ${op}`)',
    '}',
    'function skQuantify(quantifier, array, test) {',
    '  const items = array === undefined || array === null ? [] : array',
    "  if (!Array.isArray(items)) throw new Error(`${JSON.stringify(array)} is not an array`)",
    "  if (quantifier === 'every') return items.length > 0 && items.every(test)",
    "  if (quantifier === 'none') return !items.some(test)",
    '  return items.some(test)',
    '}',
    'function skRequire(values) {',
    '  for (const [name, value] of Object.entries(values)) {',
    '    if (value === undefined || value === null) throw new Error(`${name} is missing`)',
    '  }',
    '}'
  ].join('\n')
  return quoteHelper(code, quote)
}

// ---- Plan 11: the list helpers an exported for-each check calls -----------------------------------
//
// Real functions, so the spec gets exactly this code: listHelpers() emits their source. They are never
// called here. skPair mirrors pairing.pair (export.test.js runs both on one table); skRead comes from
// valueHelpers(), which every recording with a rule checkpoint also gets.
/* global skRead */
function skNormalise(text) {
  return String(text == null ? '' : text).normalize('NFKC').toLowerCase().replace(/[\s\u00a0\u202f]+/g, ' ').trim()
}
function skPairValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  if (typeof value !== 'string') return null
  const text = skNormalise(value)
  return text || null
}
function skHasText(text, value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(text)
}
function skPair(entries, items, pairBy) {
  const list = Array.isArray(items) ? items : []
  const cards = (Array.isArray(entries) ? entries : []).slice(0, 200).map((entry, index) => {
    const raw = typeof entry === 'string' ? entry : (entry && entry.text)
    const card = entry && typeof entry === 'object' ? entry.card : undefined
    return { card, index, text: skNormalise(String(raw == null ? '' : raw).slice(0, 2000)) }
  })
  const how = pairBy && pairBy.position ? 'by position' : `by ${pairBy && pairBy.field}`
  if (pairBy && pairBy.position) {
    for (const c of cards) {
      if (c.index < list.length) Object.assign(c, { status: 'paired', itemIndex: c.index })
      else c.status = 'unmatched'
    }
  } else {
    const values = list.map((item) => {
      const found = skRead(item, pairBy && pairBy.field)
      return found.found ? skPairValue(found.value) : null
    })
    for (const c of cards) {
      const hits = values.map((v, j) => (v !== null && skHasText(c.text, v) ? j : -1)).filter((j) => j >= 0)
      const kept = hits.filter((j) => !hits.some((k) => values[k].length > values[j].length && skHasText(values[k], values[j])))
      if (!kept.length) c.status = 'unmatched'
      else if (kept.length > 1) Object.assign(c, { status: 'ambiguous', candidates: kept })
      else Object.assign(c, { status: 'paired', itemIndex: kept[0] })
    }
    const byItem = new Map()
    for (const c of cards) if (c.status === 'paired') byItem.set(c.itemIndex, [...(byItem.get(c.itemIndex) || []), c.index])
    for (const claimants of byItem.values()) {
      if (claimants.length < 2) continue
      for (const index of claimants) Object.assign(cards[index], { status: 'duplicate', other: claimants.find((i) => i !== index) })
    }
  }
  const claimed = new Set(cards.filter((c) => c.itemIndex !== undefined).map((c) => c.itemIndex))
  for (const c of cards) {
    if (c.status === 'paired') c.item = list[c.itemIndex]
    else if (c.status === 'unmatched') c.problem = `no item matches this card (${how})`
    else if (c.status === 'ambiguous') c.problem = `matches items ${c.candidates.join(', ')} ${how}`
    else c.problem = `pairs with the same item as card ${c.other}`
  }
  return { cards, ignored: list.map((_, j) => j).filter((j) => !claimed.has(j)) }
}
async function skCards(list) {
  const out = []
  const count = await list.count()
  for (let i = 0; i < count; i += 1) {
    const card = list.nth(i)
    if (await card.isVisible()) out.push({ card, text: await card.innerText() })
  }
  return out
}
// Plan 12: the cards' attribute values in place of their texts, for a list paired by a card attribute.
// Emitted only when a recording has one, so skCards and skPair stay byte-identical for every other spec.
async function skAttrCards(list, attr) {
  const out = []
  const count = await list.count()
  for (let i = 0; i < count; i += 1) {
    const card = list.nth(i)
    if (await card.isVisible()) out.push({ card, text: (await card.getAttribute(attr)) || '' })
  }
  return out
}
function skItem(item, field) {
  const found = skRead(item, field)
  if (!found.found) throw new Error(`item.${field} is missing`)
  return found.value
}

function listHelpers({ quote = 'single', attr = false } = {}) {
  const code = [
    '// "For each" checks: pair the visible cards with the API items, the way Sidekick did on replay.',
    ...[skNormalise, skPairValue, skHasText, skPair, skCards, skItem, ...(attr ? [skAttrCards] : [])].map((fn) => fn.toString())
  ].join('\n')
  return quoteHelper(code, quote)
}

// ---- Plan 18: inputs, rows and item-targeted steps --------------------------------------------------
//
// Real functions again, emitted with .toString(). skMatchRow and skDescribeMatch are row-match.js's own,
// so a step matches its row in the spec exactly as replay matched it (no mirror to keep in step).
/* global expect */

// One test per row (I5): each row's values over the inputs' defaults, a blank cell meaning the default.
// When any non-secret input's env var is set, one row of those values instead (I14). A secret input comes
// only from the environment and never counts as set. Titles name the non-default values, made unique.
// A key that names no input, or a secret one, stops the spec at collection (Plan 19, M5): a typo would
// otherwise run the default quietly. The env row is built from known names, so it is never checked.
function skEachRow(rows, inputs) {
  const env = (input) => (process.env[input.env] === undefined ? '' : String(process.env[input.env]))
  const plain = inputs.filter((input) => !input.secret)
  const secrets = {}
  for (const input of inputs) if (input.secret) secrets[input.name] = env(input)
  const overridden = plain.some((input) => env(input) !== '')
  const source = overridden
    ? [Object.fromEntries(plain.filter((input) => env(input) !== '').map((input) => [input.name, env(input)]))]
    : (Array.isArray(rows) && rows.length ? rows : [{}])
  if (!overridden) {
    source.forEach((row, i) => {
      for (const key of Object.keys(row || {})) {
        const input = inputs.find((candidate) => candidate.name === key)
        if (!input) throw new Error(`skRows row ${i + 1}: no input called "${key}" — inputs: ${plain.map((p) => p.name).join(', ')}`)
        if (input.secret) throw new Error(`skRows row ${i + 1}: ${key} is a secret input — set ${input.env}`)
      }
    })
  }
  const seen = new Set()
  return source.map((row, i) => {
    const values = { ...secrets }
    const changed = []
    for (const input of plain) {
      const cell = row && row[input.name] !== undefined && row[input.name] !== null ? String(row[input.name]) : ''
      values[input.name] = cell === '' ? input.default : cell
      if (cell !== '' && cell !== input.default) changed.push(`${input.name} = ${cell}`)
    }
    let skTitle = changed.length ? changed.join(' · ') : 'defaults'
    if (seen.has(skTitle)) skTitle = `${skTitle} (row ${i + 1})`
    seen.add(skTitle)
    return { ...values, skTitle }
  })
}

// The one visible row of `css` whose key matches `value`, or a throw saying how many did (I3).
async function skOneRow(page, css, key, value) {
  const list = page.locator(css)
  const rows = []
  const count = await list.count()
  for (let i = 0; i < count; i += 1) {
    const row = list.nth(i)
    if (!await row.isVisible()) continue
    rows.push({ row, text: await row.innerText(), attr: key.by === 'attr' ? (await row.getAttribute(key.attr)) || '' : '' })
  }
  const match = skMatchRow(rows, key, value)
  if (match.index === null) throw new Error(skDescribeMatch(match, key, value))
  return rows[match.index].row
}

// "The first item where …" (I10), as replay's conditions.firstWhere: the field of the first item `test`
// passes, or a throw saying why.
function skPick(items, field, test, name) {
  if (!Array.isArray(items)) throw new Error(`${name} is not a list`)
  const item = items.find((candidate) => test(candidate))
  if (item === undefined) throw new Error(`${name}: no item matches`)
  const found = skRead(item, field)
  if (!found.found || found.value === null || found.value === undefined) throw new Error(`${name} has no ${field}`)
  return found.value
}

function inputHelpers({ quote = 'single', item = false, pick = false } = {}) {
  const code = [
    '// Inputs: one test per row of skRows, and the row an item-targeted step acts on, matched the way Sidekick matched it.',
    ...[skEachRow, ...(item ? [skMatchRow, skDescribeMatch, skOneRow] : []), ...(pick ? [skPick] : [])].map((fn) => fn.toString())
  ].join('\n')
  return quoteHelper(code, quote)
}

// Plan 19 (ruling 17, I7): a re-export over a spec QA edited keeps QA's rows in their order, then adds
// each saved row that runs something no kept row already does — compared by what the row would run (its
// non-secret values, a blank meaning the default), so `{ todo: '' }` and the default are one row.
function mergeRows(oldRows = [], savedRows = [], declared = []) {
  const plain = (declared || []).filter((input) => !input.secret)
  const runs = (row) => JSON.stringify(plain.map((input) => {
    const cell = row && row[input.name] !== undefined && row[input.name] !== null ? String(row[input.name]) : ''
    return cell === '' ? input.default : cell
  }))
  const out = [...(oldRows || [])]
  const seen = new Set(out.map(runs))
  for (const row of savedRows || []) {
    if (seen.has(runs(row))) continue
    seen.add(runs(row))
    out.push(row)
  }
  return out
}

const ROWS_START = '// ── sidekick:rows ──'
const ROWS_END = '// ── end sidekick:rows ──'
const ROWS_DECL = 'const skRows = '

// The rows block as data, never run: one array of objects whose values are strings. JSON, or the same
// literal after a formatter has had it (final review I1: a project's Prettier unquotes the keys and single-quotes
// the strings) — bare or quoted keys, '…' or "…" strings, and comments. Anything else, a trailing comma
// included, is refused with where it went wrong.
function parseRowsLiteral(text) {
  let i = 0
  const fail = (what) => { throw new Error(`${what} at character ${i + 1}`) }
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i += 1
      if (text.startsWith('//', i)) { while (i < text.length && text[i] !== '\n') i += 1; continue }
      if (text.startsWith('/*', i)) { const end = text.indexOf('*/', i + 2); if (end < 0) fail('an unclosed comment'); i = end + 2; continue }
      return
    }
  }
  const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }
  const string = () => {
    const mark = text[i]
    i += 1
    let out = ''
    while (i < text.length && text[i] !== mark) {
      if (text[i] === '\n') fail('a line break inside a string')
      if (text[i] !== '\\') { out += text[i]; i += 1; continue }
      const c = text[i + 1]
      if (c === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16)); i += 6; continue }
      out += c in ESCAPES ? ESCAPES[c] : c
      i += 2
    }
    if (i >= text.length) fail('an unclosed string')
    i += 1
    return out
  }
  const expect = (c, what) => { skip(); if (text[i] !== c) fail(`expected ${what}`); i += 1 }
  const list = (open, close, item) => {
    expect(open, open)
    const out = []
    skip()
    if (text[i] === close) { i += 1; return out }
    for (;;) {
      out.push(item())
      skip()
      if (text[i] === close) { i += 1; return out }
      if (text[i] !== ',') fail(`expected , or ${close}`)
      i += 1
      skip()
      if (text[i] === close) fail('a trailing comma')
    }
  }
  const key = () => {
    skip()
    if (text[i] === '"' || text[i] === "'") return string()
    const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i))
    if (!m) fail('expected a key')
    i += m[0].length
    return m[0]
  }
  const value = () => {
    skip()
    if (text[i] !== '"' && text[i] !== "'") fail('expected a quoted string')
    return string()
  }
  const row = () => {
    const out = {}
    for (const [k, v] of list('{', '}', () => { const k = key(); expect(':', ':'); return [k, value()] })) out[k] = v
    return out
  }
  skip()
  if (text[i] !== '[') throw new Error('skRows must be one array')
  const rows = list('[', ']', row)
  skip()
  if (text[i] === ';') { i += 1; skip() }
  if (i < text.length) fail('something after the array')
  return rows
}

// The rows QA edited in an exported spec (ruling 14): the literal between the markers, never the file run.
function readRows(content) {
  const text = String(content == null ? '' : content)
  const at = text.indexOf(ROWS_START)
  if (at < 0) return { absent: true }
  const decl = text.indexOf(ROWS_DECL, at)
  const end = text.indexOf(ROWS_END, at)
  if (decl < 0 || end < 0 || decl > end) return { error: `no ${ROWS_DECL.trim()} [ … ] before the end marker` }
  let rows
  try {
    rows = parseRowsLiteral(text.slice(decl + ROWS_DECL.length, end))
  } catch (err) {
    return { error: String(err.message).replace(/\s+/g, ' ') }
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.values(row).every((v) => typeof v === 'string')) {
      return { error: `row ${i + 1} must be an object of strings` }
    }
  }
  return { rows }
}

// The value an item or valueFrom step uses, as an expression: an input or a scalar capture by its bare
// name (both are in scope), or skPick over an array capture with its `where` as one predicate, built the
// way an array test's is.
function matchExpr(match, s) {
  if (match.input) return match.input
  if (!match.field) return match.var
  const right = (t) => (t.ref ? `, ${t.ref}` : t.value === undefined ? '' : `, ${s(t.value)}`)
  const tests = (match.where || []).map((t) => `skHas(skEl, ${s(t.field)}) && skCompare(${s(t.op)}, skPath(skEl, ${s(t.field)})${right(t)})`)
  return `skPick(${match.var}, ${s(match.field)}, (skEl) => ${tests.length ? tests.join(' && ') : 'true'}, ${s(match.var)})`
}

const oneLine = (text) => String(text == null ? '' : text).replace(/\s+/g, ' ')

function actionCall(step, valueExpr, s) {
  if (step.verb === 'fill') return `.fill(${valueExpr || s(step.value)})`
  if (step.verb === 'select') return `.selectOption(${valueExpr || s(step.value)})`
  return '.click()'
}

function itemLines(step, { s, used, quote, networkIdleOrigin, warnings, envPrefix, envVars }) {
  const item = step.item
  const stored = (item.list && item.list.candidates) || []
  const proven = used[`${step.n}.list`]
  const list = (proven && proven.css && proven) || stored[0] || { css: '' }
  const control = rank.best((item.control && item.control.candidates) || [], used[`${step.n}.control`])
  const scope = `skHit${step.n}`
  const located = locatorExpr(control, { quote, scope })
  const keyLit = item.key.by === 'attr' ? `{ by: ${s('attr')}, attr: ${s(item.key.attr)} }` : `{ by: ${s('text')} }`
  const label = (step.target && step.target.text) || step.verb
  const lines = [`  // step ${step.n}: ${oneLine(label)} in the row whose ${item.key.by === 'attr' ? oneLine(item.key.attr) : 'text'} matches ${oneLine(item.match.input || item.match.var)}`]
  if (!located) {
    lines.push(`  // step ${step.n}: no selector could be emitted for the control inside the row — re-record it`)
    warnings.push(`step ${step.n}: no usable selector`)
    return lines
  }
  if (list.kind === 'path' || rank.isFragile(control)) {
    lines.push('  // ⚠ fragile: the list or the control is found by its DOM path. Add a data-testid to make it stable.')
    warnings.push(`step ${step.n}: fragile selector (${list.kind === 'path' ? list.css : control.css})`)
  }
  let value = step.valueFrom ? `String(${matchExpr(step.valueFrom, s)})` : null
  // A secret fill's literal never reaches a spec, item-targeted or not (final review I4a).
  if (!value && step.verb === 'fill' && (step.secret || looksSecret(step.field, step.value))) {
    const name = envVarFor(step.field, envPrefix)
    if (!envVars.includes(name)) envVars.push(name)
    value = `process.env.${name} || ${s('')}`
  }
  lines.push(
    `  await expect(page.locator(${s(list.css)}).first()).toBeAttached({ timeout: 90000 })`,
    `  await waitForNetworkIdle(page, ${networkIdleOrigin}, 10000)`,
    '  await page.waitForTimeout(1000)',
    `  const ${scope} = await skOneRow(page, ${s(list.css)}, ${keyLit}, ${matchExpr(item.match, s)})`,
    `  await ${located}${actionCall(step, value, s)}`
  )
  return lines
}

function responseCollectorHelper({ tool = 'Sidekick', quote = 'single' } = {}) {
  const code = [
    '// Every app API response from before the first navigation on, so a variable reads the response it was',
    `// recorded from: the newest match whose request started after the step it follows — as ${tool} replays it.`,
    '// A request is dated by when the browser started it, not when this process heard about it.',
    'function collectResponses(page) {',
    '  const seen = []',
    '  const marks = { 0: Date.now() }',
    '  const started = new WeakMap()',
    "  page.on('request', (request) => started.set(request, Date.now()))",
    "  page.on('response', (response) => {",
    '    const request = response.request()',
    "    if (!['fetch', 'xhr'].includes(request.resourceType())) return",
    '    seen.push({ response, request, at: started.has(request) ? started.get(request) : Date.now() })',
    '  })',
    '  const describe = (request) => {',
    '    const url = new URL(request.url())',
    '    const params = []',
    "    let operation = url.searchParams.get('operationName')",
    '    let variables = {}',
    '    for (const [key, value] of url.searchParams) {',
    "      if (!operation || !['operationName', 'query', 'variables', 'extensions'].includes(key)) params.push({ name: `query.${key}`, value })",
    '    }',
    '    if (operation) {',
    '      try {',
    "        variables = JSON.parse(url.searchParams.get('variables') || '{}') || {}",
    '      } catch {',
    '        variables = {}',
    '      }',
    '    }',
    "    const body = request.postData() || ''",
    '    if (body && body.length <= 65536) {',
    '      try {',
    '        const json = JSON.parse(body)',
    "        if (json && !Array.isArray(json) && typeof json.operationName === 'string' && json.operationName) {",
    '          operation = json.operationName',
    '          variables = json.variables || {}',
    '        }',
    '      } catch {',
    '        // not a GraphQL body',
    '      }',
    '    }',
    "    if (variables && typeof variables === 'object' && !Array.isArray(variables)) {",
    '      for (const [key, value] of Object.entries(variables)) {',
    "        params.push({ name: `variables.${key}`, value: typeof value === 'string' ? value : JSON.stringify(value) })",
    '      }',
    '    }',
    '    return { method: request.method().toUpperCase(), path: url.pathname, operation: operation || null, params }',
    '  }',
    '  const matches = (match, request) => {',
    '    let call',
    '    try {',
    '      call = describe(request)',
    '    } catch {',
    '      return false',
    '    }',
    '    if (call.method !== match.method || call.path !== match.path || call.operation !== match.operation) return false',
    '    return match.params.every((p) => call.params.some((q) => q.name === p.name && q.value === p.value))',
    '  }',
    '  return {',
    '    mark(n) {',
    '      marks[n] = Date.now()',
    '    },',
    '    async latest(match, { after = 0, timeoutMs = 90000 } = {}) {',
    '      const since = marks[after] !== undefined ? marks[after] : marks[0]',
    '      const deadline = Date.now() + timeoutMs',
    '      for (;;) {',
    '        for (let i = seen.length - 1; i >= 0; i -= 1) {',
    '          const { response, request, at } = seen[i]',
    "          const timing = typeof request.timing === 'function' ? request.timing() : null",
    '          const started = timing && timing.startTime > 0 ? timing.startTime : at',
    '          if (started < since || !matches(match, request)) continue',
    '          const text = await response.text()',
    '          return {',
    '            status: response.status(),',
    '            get json() {',
    '              try {',
    '                return JSON.parse(text)',
    '              } catch {',
    '                throw new Error(`the ${match.method} ${match.path} response is not JSON`)',
    '              }',
    '            }',
    '          }',
    '        }',
    '        if (Date.now() >= deadline) {',
    "          const name = `${match.method} ${match.path}${match.operation ? ` · ${match.operation}` : ''}`",
    '          throw new Error(`no ${name} response within ${Math.round(timeoutMs / 1000)}s`)',
    '        }',
    '        await new Promise((resolve) => setTimeout(resolve, 250))',
    '      }',
    '    }',
    '  }',
    '}'
  ].join('\n')
  return quoteHelper(code, quote)
}

// A condition (conditions.js's shape) as a JS expression over the spec's variables. Inside a for-each
// (Plan 11), `item.<path>` reads the card's item: a test on a field the item doesn't have is false, as
// replay reads it (ruling 3), so it is guarded with skHas; an array test's element is then `skEl`, so
// `item` stays the card's item.
const ITEM_PREFIX = 'item.'
const isItemName = (name) => typeof name === 'string' && name.startsWith(ITEM_PREFIX)
const itemFieldOf = (name) => name.slice(ITEM_PREFIX.length)

function conditionExpr(when, s, { inList = false } = {}) {
  const el = inList ? 'skEl' : 'item'
  const value = (name) => (isItemName(name) ? `skPath(item, ${s(itemFieldOf(name))})` : name)
  const guard = (name) => (isItemName(name) ? [`skHas(item, ${s(itemFieldOf(name))})`] : [])
  const right = (test) => {
    if (test.ref) return `, ${value(test.ref)}`
    return test.value === undefined ? '' : `, ${s(test.value)}`
  }
  const entry = (e) => {
    if (e.group) return `(${(e.group.entries || []).map(entry).join(e.group.mode === 'any' ? ' || ' : ' && ')})`
    if (e.quantifier) {
      const where = (e.where || []).map((t) => [`skHas(${el}, ${s(t.field)})`, ...guard(t.ref),
        `skCompare(${s(t.op)}, skPath(${el}, ${s(t.field)})${right(t)})`].join(' && ')).join(' && ')
      return `skQuantify(${s(e.quantifier)}, ${e.var}, (${el}) => ${where})`
    }
    const about = e.op === 'exists' || e.op === 'isMissing' ? [] : guard(e.var)
    return [...about, ...guard(e.ref), `skCompare(${s(e.op)}, ${value(e.var)}${right(e)})`].join(' && ')
  }
  return (when.entries || []).map(entry).join(when.mode === 'any' ? ' || ' : ' && ')
}

// The variables a missing value would fail the checkpoint on (ruling 3): every scalar use, except
// exists / is missing; array tests read a missing array as empty instead. The condition's are required
// before the `if`; a branch's checks' only inside that branch, because replay fails a missing variable
// only in the branch it takes (final review).
// Item fields are never required: they are read per card (skPath / skItem), not up front.
const addName = (names, name) => { if (name && !isItemName(name) && !names.includes(name)) names.push(name) }

function conditionNames(when) {
  const names = []
  const visit = (e) => {
    if (e.group) return (e.group.entries || []).forEach(visit)
    if (e.quantifier) return (e.where || []).forEach((t) => addName(names, t.ref))
    if (e.op !== 'exists' && e.op !== 'isMissing') addName(names, e.var)
    addName(names, e.ref)
  }
  for (const e of (when && when.entries) || []) visit(e)
  return names
}

function checkNames(checks, already = []) {
  const names = []
  for (const check of checks || []) {
    if (check.subject && check.subject.kind === 'var' && check.kind !== 'exists' && check.kind !== 'isMissing') addName(names, check.subject.name)
    addName(names, check.ref)
  }
  return names.filter((name) => !already.includes(name))
}

// The part every template shares: one line (or comment) per step. `goto(path)` frames a navigation
// for the template's harness; `networkIdleOrigin` is the JS expression a networkIdle wait uses — the
// env the spec runs against, never the origin the recording happened to be made on.
// `rows` (Plan 18): the rows to export in the skRows block — the old file's, when it had a block —
// else the recording's saved rows (Plan 19), else one row of the inputs' defaults.
function steps(recording, { goto, envPrefix = 'SIDEKICK_', quote = 'single', networkIdleOrigin = "''", rows = null } = {}) {
  if (typeof goto !== 'function') throw new Error("steps() needs { goto: (path) => '<a navigation line>' } — the template's own page.goto line")
  const source = recording || {}
  const s = (v) => lit(v, quote)
  const used = (source.lastRun && source.lastRun.usedCandidates) || {}
  const lines = []
  const envVars = []
  const warnings = []
  let manualChecks = 0
  let needsNetworkIdleHelper = false
  // Plan 10 (ruling 10): top-level helper code, and lines that must run before any navigation.
  const all = source.steps || []
  const usesApi = all.some((step) => step.verb === 'capture' && step.source && step.source.kind === 'api')
  const usesValues = all.some((step) => step.verb === 'capture' || (step.verb === 'checkpoint' && Array.isArray(step.then)))
  const usesList = all.some((step) => step.verb === 'checkpoint' && Array.isArray(step.then) && step.forEach)
  const usesAttr = usesList && all.some((step) => step.verb === 'checkpoint' && Array.isArray(step.then) &&
    step.forEach && step.forEach.pairBy && typeof step.forEach.pairBy.attr === 'string')
  const marked = new Set(all.filter((step) => step.verb === 'capture' && Number(step.after) > 0).map((step) => Number(step.after)))
  // Plan 18: inputs, item-targeted steps and values from inputs.
  const declared = Array.isArray(source.inputs) ? source.inputs : []
  const isItem = (step) => Boolean(step.item) && ['click', 'fill', 'select'].includes(step.verb)
  const matches = all.flatMap((step) => [isItem(step) ? step.item.match : null, step.valueFrom || null]).filter(Boolean)
  const usesItem = all.some(isItem)
  const usesPick = matches.some((match) => match.field)
  const inputs = declared.map((input) => ({
    name: input.name, env: envVarFor(input.name, envPrefix), ...(input.secret ? { secret: true } : { default: String(input.default == null ? '' : input.default) })
  }))
  for (const input of inputs) if (!envVars.includes(input.env)) envVars.push(input.env)

  for (const step of all) {
    // A capture's freshness starts when the step it follows does (spec §4.3).
    if (marked.has(step.n)) lines.push(`  responses.mark(${step.n})`)
    if (step.verb === 'capture') {
      lines.push(...captureLines(step, { s, used, warnings, quote, envPrefix, envVars }))
      continue
    }
    if (step.verb === 'checkpoint' && Array.isArray(step.then) && step.forEach) {
      const list = listLines(step, { s, used, quote, networkIdleOrigin })
      lines.push(...list.lines)
      manualChecks += list.manualChecks
      needsNetworkIdleHelper = true
      continue
    }
    if (step.verb === 'checkpoint' && Array.isArray(step.then)) {
      const rule = ruleLines(step, { s, used, quote, networkIdleOrigin, warnings })
      lines.push(...rule.lines)
      manualChecks += rule.manualChecks
      if (rule.needsNetworkIdleHelper) needsNetworkIdleHelper = true
      continue
    }
    if (isItem(step)) {
      lines.push(...itemLines(step, { s, used, quote, networkIdleOrigin, warnings, envPrefix, envVars }))
      needsNetworkIdleHelper = true
      continue
    }
    const valueExpr = step.valueFrom && (step.verb === 'fill' || step.verb === 'select') ? `String(${matchExpr(step.valueFrom, s)})` : null
    const candidates = (step.target && step.target.candidates) || []
    // The candidate a previous run resolved wins: after one green run the emitted selector is a proven
    // one rather than a theoretically-best one.
    const chosen = rank.best(candidates, used[step.n])
    const locator = locatorExpr(chosen, { quote })

    if (step.verb === 'navigate') {
      lines.push(goto(pathOf(step.url)))
      continue
    }

    if (!locator) {
      // Commented out rather than emitted broken: a spec that compiles and is visibly incomplete beats
      // one that fails to parse and hides every other step behind a syntax error.
      lines.push(`  // step ${step.n}: no selector could be emitted for this ${step.verb} — re-record it`)
      warnings.push(`step ${step.n}: no usable selector`)
      continue
    }
    if (rank.isFragile(chosen)) {
      lines.push('  // ⚠ fragile: no testid or id on this element, so it is a DOM path. Add a data-testid to make it stable.')
      warnings.push(`step ${step.n}: fragile selector (${chosen.css})`)
    }

    if (step.verb === 'click') lines.push(`  await ${locator}.click()`)
    if (step.verb === 'press') lines.push(`  await ${locator}.press(${s(step.key)})`)
    if (step.verb === 'check') lines.push(`  await ${locator}.${step.checked ? 'check' : 'uncheck'}()`)
    if (step.verb === 'select') lines.push(`  await ${locator}.selectOption(${valueExpr || s(step.value)})`)
    if (step.verb === 'fill' && valueExpr) lines.push(`  await ${locator}.fill(${valueExpr})`)
    else if (step.verb === 'fill') {
      // `secret` is set at record time; looksSecret is checked again so an older recording made before
      // that rule existed cannot export a credential as a literal.
      const secret = step.secret || looksSecret(step.field, step.value)
      if (secret) {
        const name = envVarFor(step.field, envPrefix)
        if (!envVars.includes(name)) envVars.push(name)
        lines.push(`  await ${locator}.fill(process.env.${name} || ${s('')})`)
      } else {
        lines.push(`  await ${locator}.fill(${s(step.value)})`)
      }
    }

    if (step.verb === 'checkpoint') {
      if (step.waitFor && step.waitFor.mode === 'networkIdle') {
        const timeout = Number(step.waitFor.timeoutMs) || 10000
        lines.push(`  await waitForNetworkIdle(page, ${networkIdleOrigin}, ${timeout})`)
        needsNetworkIdleHelper = true
      } else if (step.waitFor) {
        const timeout = Number(step.waitFor.timeoutMs) || 10000
        lines.push(`  await expect(${locator}).toBeVisible({ timeout: ${timeout} })`)
      }
      for (const assertion of step.asserts || []) {
        const emitted = expectExpr(assertion, locator, { quote })
        if (emitted) lines.push(`  ${emitted}`)
      }
      if (step.note) {
        manualChecks += 1
        lines.push(`  // TODO manual check — "${String(step.note).replace(/\*\//g, '* /')}"`)
      }
      if (step.referenceImage) {
        // No expect(page).toHaveScreenshot() here on purpose — see replay-exec.js's diffImages
        // comment: a reference image is for design fidelity, not content, and Playwright's own
        // screenshot assertion has no way to ignore dynamic text the way the run report's review
        // step does. Staying manual here is the honest export, not a missing feature.
        manualChecks += 1
        lines.push('  // TODO manual check — compare against this checkpoint\'s reference image (see `sidekick run --report` for the comparison)')
      }
      if (step.label) lines.push(`  // ↑ ${step.label}`)
    }
  }

  if (!lines.length) lines.push('  // no steps were recorded')
  // The network-idle helper goes through `needsNetworkIdleHelper`, which every template already emits,
  // so a recording that needs it twice over still gets one copy.
  const helperBlocks = [
    ...(usesApi ? [responseCollectorHelper({ quote })] : []),
    ...(usesValues || usesPick ? [valueHelpers({ quote })] : []),
    ...(usesList ? [listHelpers({ quote, attr: usesAttr })] : []),
    ...(inputs.length ? [inputHelpers({ quote, item: usesItem, pick: usesPick })] : [])
  ]
  const preamble = [
    ...(inputs.length ? [`  const { ${inputs.map((input) => input.name).join(', ')} } = skRow`] : []),
    ...(usesApi ? ['  const responses = collectResponses(page)'] : [])
  ]
  // Ruling 14 and 15: the editable rows block, and the loop a template wraps its test in.
  const saved = Array.isArray(source.rows) && source.rows.length ? source.rows : null
  const exported = Array.isArray(rows) ? rows : saved || [Object.fromEntries(inputs.filter((input) => !input.secret).map((input) => [input.name, input.default]))]
  const inputLit = (input) => `{ name: ${s(input.name)}, env: ${s(input.env)}, ${input.secret ? 'secret: true' : `default: ${s(input.default)}`} }`
  const rowsBlock = inputs.length
    ? [
        `${ROWS_START} one test per row; edit freely, re-export keeps the rows here (string values only).`,
        `${ROWS_DECL}${JSON.stringify(exported, null, 2)}`,
        ROWS_END,
        `const skInputs = [${inputs.map(inputLit).join(', ')}]`
      ]
    : []
  const rowLoop = inputs.length
    ? { open: 'for (const skRow of skEachRow(skRows, skInputs)) {', close: '}', title: '${skRow.skTitle}' }
    : { open: '', close: '', title: '' }
  return { lines, envVars, warnings, manualChecks, needsNetworkIdleHelper, helperBlocks, preamble, inputs, rowsBlock, rowLoop }
}

// A ticked param whose value looks personal or secret becomes process.env, like a secret fill value.
function matchLiteral(match, s, { envPrefix = 'SIDEKICK_', envVars = [] } = {}) {
  const params = (match.params || []).filter((p) => p.on).map((p) => {
    const field = String(p.name).split('.').pop()
    if (!looksSecret(field, p.value)) return `{ name: ${s(p.name)}, value: ${s(p.value)} }`
    const name = envVarFor(field, envPrefix)
    if (!envVars.includes(name)) envVars.push(name)
    return `{ name: ${s(p.name)}, value: process.env.${name} || ${s('')} }`
  })
  return `{ method: ${s(match.method)}, path: ${s(match.path)}, operation: ${match.operation ? s(match.operation) : 'null'}, ` +
    `params: [${params.join(', ')}] }`
}

function captureLines(step, { s, used, warnings, quote, envPrefix, envVars }) {
  const source = step.source || {}
  if (source.kind === 'api') {
    const read = `(await responses.latest(${matchLiteral(source.match || {}, s, { envPrefix, envVars })}, { after: ${Number(step.after) || 0}, timeoutMs: 90000 }))`
    return [source.field === '$status'
      ? `  const ${step.name} = ${read}.status`
      : `  const ${step.name} = skPath(${read}.json, ${s(source.field)})`]
  }
  const candidates = (source.target && source.target.candidates) || []
  const locator = locatorExpr(rank.best(candidates, used[step.n]), { quote })
  if (!locator) {
    warnings.push(`step ${step.n}: no usable selector`)
    return [`  // step ${step.n}: no selector could be emitted for variable ${step.name} — re-record it`, `  const ${step.name} = undefined`]
  }
  const text = `(await ${locator}.innerText()).replace(/\\s+/g, ' ').trim()`
  return [`  const ${step.name} = ${source.asNumber ? `skNumber(${text})` : text}`]
}

// One check of a rule checkpoint, as expect() lines. Absence is every candidate absent (ruling 6).
function checkLines(check, { s, quote, preferred }) {
  const subject = check.subject || {}
  if (subject.kind === 'var') {
    const right = check.ref ? `, ${check.ref}` : (check.value === undefined ? '' : `, ${s(check.value)}`)
    const words = `${subject.name} ${(assertVocab.VALUE_OPS[check.kind] || {}).label || check.kind}` +
      `${check.ref ? ` ${check.ref}` : check.value === undefined ? '' : ` ${check.value}`}`
    return [`expect(skCompare(${s(check.kind)}, ${subject.name}${right}), ${s(words)}).toBe(true)`]
  }
  const options = check.ignoreCase ? ', { ignoreCase: true }' : ''
  const value = check.ref ? `String(${check.ref})` : s(check.value)
  if (subject.kind === 'page') {
    if (check.kind === 'urlContains') return [`expect(page.url()).toContain(${value})`]
    return [`await expect(page.locator(${s('body')})).toContainText(${value}${options})`]
  }
  const candidates = (subject.target && subject.target.candidates) || []
  if (check.kind === 'notPresent') {
    const all = rank.identifying(candidates).map((c) => locatorExpr(c, { quote })).filter(Boolean)
    return all.length ? all.map((l) => `await expect(${l}).toHaveCount(0)`) : ['// no selector could be emitted for this check — re-record it']
  }
  const locator = locatorExpr(rank.best(candidates, preferred), { quote })
  if (!locator) return ['// no selector could be emitted for this check — re-record it']
  if (check.ref && check.kind === 'containsText') return [`await expect(${locator}).toContainText(${value}${options})`]
  if (check.ref && check.kind === 'equalsText') return [`await expect(${locator}).toHaveText(${value}${options})`]
  const emitted = expectExpr(check, locator, { quote })
  return emitted ? [emitted] : [`// check "${check.kind}" has no emitter`]
}

function branchLines(step, branch, { s, used, quote, networkIdleOrigin, required = [] }) {
  const checks = step[branch] || []
  const out = []
  const own = checkNames(checks, required)
  if (own.length) out.push(`skRequire({ ${own.join(', ')} })`)
  const element = checks.filter((c) => c.subject && c.subject.kind === 'element')
  const positive = element.filter((c) => c.kind !== 'notPresent')
  const waitFor = step.waitFor
  let needsNetworkIdleHelper = false
  const timeout = (waitFor && Number(waitFor.timeoutMs)) || 10000
  if (waitFor && waitFor.mode === 'networkIdle') {
    out.push(`await waitForNetworkIdle(page, ${networkIdleOrigin}, ${timeout})`)
    needsNetworkIdleHelper = true
  } else if (element.length && !positive.length) {
    // Absence is checked once the page has settled, never polled for (spec §5.4).
    out.push(`await waitForNetworkIdle(page, ${networkIdleOrigin}, ${timeout})`, 'await page.waitForTimeout(1000)')
    needsNetworkIdleHelper = true
  } else if (waitFor && positive.length) {
    const i = checks.indexOf(positive[0])
    const locator = locatorExpr(rank.best(positive[0].subject.target.candidates || [], used[`${step.n}.${branch}.${i}`]), { quote })
    if (locator) out.push(`await expect(${locator}).toBeVisible({ timeout: ${timeout} })`)
  }
  checks.forEach((check, i) => {
    out.push(...checkLines(check, { s, quote, preferred: used[`${step.n}.${branch}.${i}`] }))
  })
  return { out, needsNetworkIdleHelper }
}

function ruleLines(step, { s, used, quote, networkIdleOrigin }) {
  const lines = [`  // ↓ ${step.label || `checkpoint ${step.n}`}`]
  let manualChecks = 0
  let needsNetworkIdleHelper = false
  const required = conditionNames(step.when)
  if (required.length) lines.push(`  skRequire({ ${required.join(', ')} })`)
  const then = branchLines(step, 'then', { s, used, quote, networkIdleOrigin, required })
  needsNetworkIdleHelper = needsNetworkIdleHelper || then.needsNetworkIdleHelper
  if (step.when && (step.when.entries || []).length) {
    lines.push(`  if (${conditionExpr(step.when, s)}) {`, ...then.out.map((l) => `    ${l}`), '  } else {')
    if ((step.otherwise || []).length) {
      const otherwise = branchLines(step, 'otherwise', { s, used, quote, networkIdleOrigin, required })
      needsNetworkIdleHelper = needsNetworkIdleHelper || otherwise.needsNetworkIdleHelper
      lines.push(...otherwise.out.map((l) => `    ${l}`))
    } else {
      // V6: the data took a branch with no checks — reported, never a silent pass.
      lines.push(`    test.info().annotations.push({ type: ${s('not applicable')}, description: ${s(step.label || `checkpoint ${step.n}`)} })`)
    }
    lines.push('  }')
  } else {
    lines.push(...then.out.map((l) => `  ${l}`))
  }
  if (step.note) {
    manualChecks += 1
    lines.push(`  // TODO manual check — "${String(step.note).replace(/\*\//g, '* /')}"`)
  }
  if (step.referenceImage) {
    manualChecks += 1
    lines.push('  // TODO manual check — compare against this checkpoint\'s reference image (see `sidekick run --report` for the comparison)')
  }
  return { lines, manualChecks, needsNetworkIdleHelper }
}

// ---- Plan 11: a for-each check as a loop over the paired cards (spec §8) ---------------------------

function listCheckLines(check, { s, quote, preferred }) {
  const subject = check.subject || {}
  const itemValue = (name) => `skItem(item, ${s(itemFieldOf(name))})`
  const refExpr = check.ref ? (isItemName(check.ref) ? itemValue(check.ref) : check.ref) : null
  const options = check.ignoreCase ? ', { ignoreCase: true }' : ''
  const text = refExpr ? `String(${refExpr})` : s(check.value)
  if (subject.kind === 'var') {
    const lenient = check.kind === 'exists' || check.kind === 'isMissing'
    const left = isItemName(subject.name)
      ? (lenient ? `skPath(item, ${s(itemFieldOf(subject.name))})` : itemValue(subject.name))
      : subject.name
    const right = refExpr ? `, ${refExpr}` : (check.value === undefined ? '' : `, ${s(check.value)}`)
    const words = `${subject.name} ${(assertVocab.VALUE_OPS[check.kind] || {}).label || check.kind}` +
      `${check.ref ? ` ${check.ref}` : check.value === undefined ? '' : ` ${check.value}`}`
    return [`expect(skCompare(${s(check.kind)}, ${left}${right}), ${s(words)}).toBe(true)`]
  }
  if (subject.kind === 'card') {
    if (check.kind === 'equalsText') return [`await expect(skCard).toHaveText(${text}${options})`]
    return [`await expect(skCard).toContainText(${text}${options})`]
  }
  const candidates = (subject.target && subject.target.candidates) || []
  if (check.kind === 'notPresent') {
    const all = rank.identifying(candidates).map((c) => locatorExpr(c, { quote, scope: 'skCard' })).filter(Boolean)
    return all.length ? all.map((l) => `await expect(${l}).toHaveCount(0)`) : ['// no selector could be emitted for this check — re-record it']
  }
  const locator = locatorExpr(rank.best(candidates, preferred), { quote, scope: 'skCard' })
  if (!locator) return ['// no selector could be emitted for this check — re-record it']
  if (refExpr && check.kind === 'containsText') return [`await expect(${locator}).toContainText(${text}${options})`]
  if (refExpr && check.kind === 'equalsText') return [`await expect(${locator}).toHaveText(${text}${options})`]
  const emitted = expectExpr(check, locator, { quote })
  return emitted ? [emitted] : [`// check "${check.kind}" has no emitter`]
}

function listBranchLines(step, branch, { s, used, quote, required }) {
  const checks = step[branch] || []
  const out = []
  const own = checkNames(checks, required)
  if (own.length) out.push(`skRequire({ ${own.join(', ')} })`)
  checks.forEach((check, i) => out.push(...listCheckLines(check, { s, quote, preferred: used[`${step.n}.${branch}.${i}`] })))
  return out
}

function listLines(step, { s, used, quote, networkIdleOrigin }) {
  const f = step.forEach || {}
  const stored = (f.list && f.list.candidates) || []
  const proven = used[`${step.n}.list`]
  const chosen = (proven && proven.css && proven) || stored[0] || { css: '' }
  const attr = f.pairBy && !f.pairBy.position && typeof f.pairBy.attr === 'string' ? f.pairBy.attr : null
  const pairBy = f.pairBy && f.pairBy.position
    ? '{ position: true }'
    : `{ field: ${s((f.pairBy && f.pairBy.field) || '')}${attr ? `, attr: ${s(attr)}` : ''} }`
  const how = pairing.describePairBy(f.pairBy)
  const cardsExpr = attr ? `skAttrCards(skList, ${s(attr)})` : 'skCards(skList)'
  const timeout = (step.waitFor && Number(step.waitFor.timeoutMs)) || 10000
  const required = conditionNames(step.when)
  const inner = [
    `const skList = page.locator(${s(chosen.css)})`,
    'await expect(skList.first()).toBeAttached({ timeout: 90000 })',
    `await waitForNetworkIdle(page, ${networkIdleOrigin}, ${timeout})`,
    'await page.waitForTimeout(1000)',
    `const skPairs = skPair(await ${cardsExpr}, ${f.array} || [], ${pairBy})`,
    `expect(skPairs.cards.length, ${s('cards found')}).toBeGreaterThan(0)`,
    ...(required.length ? [`skRequire({ ${required.join(', ')} })`] : []),
    'for (const { card: skCard, item, problem } of skPairs.cards) {',
    `  expect(problem, ${s('card pairs with one item')}).toBeUndefined()`
  ]
  const then = listBranchLines(step, 'then', { s, used, quote, required })
  if (step.when && (step.when.entries || []).length) {
    inner.push(`  if (${conditionExpr(step.when, s, { inList: true })}) {`, ...then.map((l) => `    ${l}`), '  } else {')
    if ((step.otherwise || []).length) {
      inner.push(...listBranchLines(step, 'otherwise', { s, used, quote, required }).map((l) => `    ${l}`))
    } else {
      // V6, per card: the data took a branch with no checks — reported, never a silent pass.
      inner.push(`    test.info().annotations.push({ type: ${s('not applicable')}, description: ${s(step.label || `checkpoint ${step.n}`)} })`)
    }
    inner.push('  }')
  } else {
    inner.push(...then.map((l) => `  ${l}`))
  }
  inner.push('}')
  // One line whatever the recording holds: a line separator in a comment would end it (final review).
  const oneLine = (text) => String(text).replace(/\s+/g, ' ')
  const lines = [`  // ↓ ${oneLine(step.label || `checkpoint ${step.n}`)} — for each card ↔ ${oneLine(f.array)} (${oneLine(how)})`, '  {', ...inner.map((l) => `    ${l}`), '  }']
  let manualChecks = 0
  if (step.note) {
    manualChecks += 1
    lines.push(`  // TODO manual check — "${String(step.note).replace(/\*\//g, '* /')}"`)
  }
  if (step.referenceImage) {
    manualChecks += 1
    lines.push('  // TODO manual check — compare against this checkpoint\'s reference image (see `sidekick run --report` for the comparison)')
  }
  return { lines, manualChecks, needsNetworkIdleHelper: true }
}

// What every template is handed. Quote-aware wrappers, so a template never has to thread the style.
function helpersFor({ quote = 'single', exportDir = '', rows = null } = {}) {
  return {
    quote,
    exportDir,
    slugify,
    rank,
    looksSecret,
    pathOf,
    lit: (value, q = quote) => lit(value, q),
    // Text for inside a JS template literal: an imported recording's name and URLs are someone else's,
    // and a backtick or `${` must stay text, never close the literal or run.
    tlit: (text) => String(text == null ? '' : text).replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${'),
    envVarFor,
    locatorExpr: (candidate) => locatorExpr(candidate, { quote }),
    expectExpr: (assertion, locator) => expectExpr(assertion, locator, { quote }),
    networkIdleHelper: (tool = 'Sidekick') => networkIdleHelper({ tool, quote }),
    responseCollectorHelper: (tool = 'Sidekick') => responseCollectorHelper({ tool, quote }),
    valueHelpers: () => valueHelpers({ quote }),
    listHelpers: (opts = {}) => listHelpers({ quote, ...opts }),
    steps: (recording, opts = {}) => steps(recording, { quote, rows, ...opts })
  }
}

// The core default (spec §7.7, names per §4.0): plain @playwright/test, navigation relative to the
// Playwright config's baseURL, no login prelude — a project that needs one ships its own template.
function defaultTemplate(recording, h) {
  const source = recording || {}
  const slug = source.slug || h.slugify(source.name)
  const tag = `@sidekick-${slug}`
  const filename = `sidekick-${slug}.spec.ts`
  const s = (v) => h.lit(v)
  const goto = (p) => `  await page.goto(new URL(${s(`/${p}`)}, baseURL).href)`
  const walked = h.steps(source, { goto, envPrefix: 'SIDEKICK_', networkIdleOrigin: 'new URL(baseURL).origin' })
  const title = source.name || slug
  const total = (source.steps || []).length
  const checks = (source.steps || []).filter((x) => x.verb === 'checkpoint').length
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  const header = [
    `// Generated by Sidekick from recording "${title}" (${plural(total, 'step')}, ${plural(checks, 'checkpoint')})` +
      `${source.recordedAs ? `, recorded as ${source.recordedAs}` : ''}.`,
    '// Navigates relative to baseURL: set `use.baseURL` in your Playwright config to the env to run it against.',
    ...(walked.envVars.length ? [`// Requires: ${walked.envVars.join(', ')}`] : []),
    ...(walked.manualChecks ? [`// ${plural(walked.manualChecks, 'manual check')} could not be emitted as an assertion — see the TODOs below.`] : []),
    ...(walked.warnings.length ? [`// ${plural(walked.warnings.length, 'selector warning')} — see the ⚠ comments.`] : []),
    ...inputsNote(walked)
  ]
  // Plan 18: with inputs, one test per row of skRows, titled by the row (ruling 15).
  const loop = walked.rowLoop && walked.rowLoop.open ? walked.rowLoop : null
  const testTitle = loop ? `\`${h.tlit(`${title} · `)}${loop.title}${h.tlit(` ${tag}`)}\`` : s(`${title} ${tag}`)
  const block = [
    `test(${testTitle}, async ({ page, baseURL }) => {`,
    // Before the first navigation, so the start page's own API calls are collected (spec §8).
    ...(walked.preamble || []),
    ...(source.startUrl ? [goto(h.pathOf(source.startUrl)), ''] : []),
    ...walked.lines,
    '})'
  ]
  const content = [
    ...header,
    `import { test, expect } from ${s('@playwright/test')}`,
    '',
    ...(walked.needsNetworkIdleHelper ? [h.networkIdleHelper('Sidekick'), ''] : []),
    ...(walked.helperBlocks || []).flatMap((block) => [block, '']),
    ...((walked.rowsBlock || []).length ? [...walked.rowsBlock, ''] : []),
    ...(loop ? [loop.open, ...block.map((line) => (line ? `  ${line}` : line)), loop.close] : block),
    ''
  ].join('\n')
  const file = h.exportDir ? path.posix.join(h.exportDir.split(path.sep).join('/'), filename) : filename
  const env = walked.envVars.length ? `${walked.envVars.map((n) => `${n}=…`).join(' ')} ` : ''
  return {
    filename, content, tag, runCommand: `${env}npx playwright test ${file} --grep ${tag}`,
    envVars: walked.envVars, warnings: walked.warnings, manualChecks: walked.manualChecks
  }
}

// Spec §8: the one line a spec with inputs carries about its env vars, which aren't scoped per spec.
function inputsNote(walked) {
  const plain = (walked.inputs || []).filter((input) => !input.secret)
  if (!plain.length) return []
  return [`// Setting an input's env var (${plain[0].env}${plain.length > 1 ? ', …' : ''}) runs one row instead of skRows, in every spec that has that input — set it for one spec at a time.`]
}

// A plain file name: the bridge joins it under export.dir, and a template must not be able to steer
// that write anywhere else.
const SAFE_FILENAME = /^[A-Za-z0-9][\w.-]*$/

// `rows` (Plan 18, I7): the rows already in the spec being overwritten, kept in its skRows block.
function exportRecording(recording, { template = defaultTemplate, quote = 'single', exportDir = '', rows = null } = {}) {
  let out
  try {
    out = template(recording, helpersFor({ quote, exportDir, rows }))
  } catch (err) {
    throw new Error(`the export template threw: ${err && err.message}`)
  }
  if (out && typeof out.then === 'function') {
    throw new Error('the export template must return { filename, content, runCommand } synchronously, not a Promise')
  }
  if (!out || typeof out !== 'object') throw new Error('the export template must return { filename, content, runCommand }')
  if (typeof out.filename !== 'string' || !SAFE_FILENAME.test(out.filename) || out.filename.includes('..')) {
    throw new Error(`the export template returned an unsafe filename ${JSON.stringify(out.filename)} — a plain file name, no folders`)
  }
  if (typeof out.content !== 'string') throw new Error('the export template returned no content string')
  // Ruling 15: a spec that silently ignores a recording's inputs is never exported.
  if (recording && Array.isArray(recording.inputs) && recording.inputs.length && !out.content.includes(ROWS_START)) {
    throw new Error('the export template predates inputs — it must emit walked.rowsBlock and walked.rowLoop')
  }
  return {
    filename: out.filename,
    content: out.content,
    runCommand: typeof out.runCommand === 'string' ? out.runCommand : '',
    tag: typeof out.tag === 'string' ? out.tag : '',
    envVars: Array.isArray(out.envVars) ? out.envVars.map(String) : [],
    warnings: Array.isArray(out.warnings) ? out.warnings.map(String) : [],
    manualChecks: Number(out.manualChecks) || 0
  }
}

// Fresh on every export, so an edit to the template, or to a module beside it that it requires (its
// fixtures, its helpers), takes effect without restarting the bridge. node_modules and Sidekick's own
// code stay cached.
const OWN_DIR = path.resolve(__dirname, '..') + path.sep
function loadTemplate(file) {
  const resolved = require.resolve(file)
  const dir = path.dirname(resolved) + path.sep
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(dir) && !key.startsWith(OWN_DIR) && !key.includes(`${path.sep}node_modules${path.sep}`)) delete require.cache[key]
  }
  const template = require(resolved)
  if (typeof template !== 'function') {
    throw new Error(`${file} must export a function (recording, helpers) => { filename, content, runCommand }`)
  }
  return template
}

module.exports = {
  exportRecording, defaultTemplate, loadTemplate, helpersFor, steps, lit, locatorExpr, expectExpr, pathOf,
  envVarFor, networkIdleHelper, responseCollectorHelper, valueHelpers, listHelpers, inputHelpers, readRows, mergeRows,
  skEachRow, skPick
}
