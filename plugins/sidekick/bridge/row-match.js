// plugins/sidekick/bridge/row-match.js
// Which row of a list an item-targeted step acts on (run-inputs spec §5.2, I3; Plan 18 ruling 4).
//
// One implementation, three readers: replay (item-exec.js), the recorder's live check
// (/api/record/match), and the exported spec, which emits `skMatchRow` and `skDescribeMatch` with
// `.toString()`. So both are self-contained: no require, nothing from module scope. A test runs each
// from its own source.
//
// Text key: case, NFKC and spacing ignored. A row with a line equal to the value wins when exactly one
// row has one ("Get milk" over "Get milk + eggs"); otherwise the value must appear on word
// boundaries in exactly one row's whole text. Attribute key: the attribute equals the value. Anything
// else is no match, with how many matched: never a guess.
'use strict'

// Final review I2: wide enough for a todo's name and its description; a row cut past this is marked
// `clipped` in the recorder's hint, and the live check won't vouch for a text match over it.
const MAX_LINES = 12
const MAX_LINE = 200

function skMatchRow(rows, key, value) {
  const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
  const list = Array.isArray(rows) ? rows : []
  const total = list.length
  const want = typeof value === 'string' ? norm(value) : typeof value === 'number' && Number.isFinite(value) ? norm(String(value)) : ''
  const pick = (hits, how) => (hits.length === 1 ? { index: hits[0], count: 1, total, how } : { index: null, count: hits.length, total, how: null })
  if (!want) return pick([], null)
  const where = (test) => list.reduce((hits, row, i) => (test(row || {}) ? hits.concat(i) : hits), [])
  if (key && key.by === 'attr') return pick(where((row) => norm(row.attr) === want), 'attr')
  const linesOf = (row) => (Array.isArray(row.lines) ? row.lines : String(row.text == null ? '' : row.text).split('\n')).map(norm)
  const exact = where((row) => linesOf(row).includes(want))
  if (exact.length) return pick(exact, 'exact')
  const escaped = want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u')
  return pick(where((row) => re.test(norm(row.text == null || row.text === '' ? (row.lines || []).join('\n') : row.text))), 'contained')
}

// What a match did, for a report row or a thrown error: `0 of 9 rows matched "Get milk" (text, any
// case)`, `2 of 14 rows have id "TODO-1002"`, `row 3 of 9 · text matches "…"`.
function skDescribeMatch(result, key, value) {
  const r = result || {}
  const total = Number(r.total) || 0
  const rows = `${total} row${total === 1 ? '' : 's'}`
  const shown = JSON.stringify(String(value == null ? '' : value))
  const attr = key && key.by === 'attr' ? key.attr : null
  if (r.index === null || r.index === undefined) {
    return attr ? `${r.count || 0} of ${rows} have ${attr} ${shown}` : `${r.count || 0} of ${rows} matched ${shown} (text, any case)`
  }
  return `row ${r.index + 1} of ${total} · ${attr ? `${attr} is` : 'text matches'} ${shown}`
}

// A row's text lines as the matcher compares them: non-empty, normalised, at most 12 of 200 characters
// (ruling 6's bounds, which the recorder's hint shares).
const allLines = (text) => String(text == null ? '' : text).split('\n')
  .map((s) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()).filter(Boolean)
function rowLinesOf(text) {
  return allLines(text).slice(0, MAX_LINES).map((line) => line.slice(0, MAX_LINE))
}

// Whether rowLinesOf cut something off: then the hint's lines aren't the row's whole text.
function rowsClipped(text) {
  const lines = allLines(text)
  return lines.length > MAX_LINES || lines.some((line) => line.length > MAX_LINE)
}

module.exports = { skMatchRow, skDescribeMatch, rowLinesOf, rowsClipped, MAX_LINES, MAX_LINE }
