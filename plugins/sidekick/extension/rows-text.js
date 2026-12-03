// plugins/sidekick/extension/rows-text.js
// Plan 19 (ruling 14): rows pasted from a spreadsheet or a CSV file — a header line of input names, then
// one line per row. Used by the panel's Run table (isolated world) and by `sidekick run --rows <file>`
// (Node), so it requires nothing. It knows nothing about inputs: the panel and the bridge check the names.
'use strict'
;(function (root) {
  // The same limit as the bridge's inputs.MAX_ROWS: a batch is never longer than runs.js keeps.
  const MAX_ROWS = 20

  // One pass over the characters (a null delimiter: one column). A cell that starts with a double quote
  // runs to the next lone quote and may hold the delimiter or a newline; "" inside it is a quote. \r\n and \n both end a line; a blank
  // line is no record. Each record keeps the line it starts on, for the refusals.
  function records(text, delimiter) {
    const out = []
    let cells = []
    let cell = ''
    let quoted = false
    let wasQuoted = false
    let line = 1
    let startLine = 1
    const end = () => {
      cells.push(cell)
      if (!(cells.length === 1 && cells[0] === '' && !wasQuoted)) out.push({ cells, line: startLine })
      cells = []
      cell = ''
      wasQuoted = false
    }
    for (let i = 0; i < text.length; i += 1) {
      const c = text[i]
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            cell += '"'
            i += 1
          } else {
            quoted = false
          }
        } else {
          if (c === '\n') line += 1
          cell += c
        }
        continue
      }
      if (c === '"' && cell === '') {
        quoted = true
        wasQuoted = true
      } else if (c === delimiter) {
        cells.push(cell)
        cell = ''
      } else if (c === '\r' && text[i + 1] === '\n') {
        // The \n ends the line.
      } else if (c === '\n' || c === '\r') {
        end()
        line += 1
        startLine = line
      } else {
        cell += c
      }
    }
    if (cell !== '' || cells.length || wasQuoted) end()
    return out
  }

  function parseRowsText(text) {
    const source = String(text == null ? '' : text)
    const firstLine = source.split(/\r?\n/).find((l) => l.trim() !== '') || ''
    // A tab when the header has one (a spreadsheet's copy), else a comma when it has one (CSV), else one
    // column — a single-column copy is never quoted, so a value's own comma must not split it.
    const delimiter = firstLine.includes('\t') ? '\t' : firstLine.includes(',') ? ',' : null
    const [header, ...data] = records(source, delimiter)
    if (!header) return { ok: false, reason: 'no rows under the header' }
    const names = header.cells.map((name) => name.trim())
    for (let i = 0; i < names.length; i += 1) {
      if (!names[i]) return { ok: false, reason: `the header's column ${i + 1} has no name` }
      if (names.indexOf(names[i]) !== i) return { ok: false, reason: `the header names ${names[i]} twice` }
    }
    if (!data.length) return { ok: false, reason: 'no rows under the header' }
    if (data.length > MAX_ROWS) return { ok: false, reason: `at most ${MAX_ROWS} rows (got ${data.length})` }
    const rows = []
    for (const record of data) {
      if (record.cells.length > names.length) {
        return { ok: false, reason: `line ${record.line} has ${record.cells.length} cells; the header has ${names.length}` }
      }
      const row = {}
      names.forEach((name, i) => { row[name] = i < record.cells.length ? record.cells[i] : '' })
      rows.push(row)
    }
    return { ok: true, names, rows }
  }

  root.DEV_CHAT_ROWS_TEXT = { parseRowsText }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DEV_CHAT_ROWS_TEXT
})(typeof globalThis !== 'undefined' ? globalThis : this)
