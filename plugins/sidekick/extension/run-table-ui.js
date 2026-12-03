// plugins/sidekick/extension/run-table-ui.js
// The Run table (Plan 19, spec §7.1): the rows a recording with inputs runs, one test each — edited, added,
// pasted from a spreadsheet or reset, and saved with the recording when Run is pressed. A pure string
// function like record-ui.js; panel.js holds the draft and wires the buttons.
//
// Loads after record-ui.js and rows-text.js, before panel.js. Input names, defaults and cells are the
// user's own or came from a page, so nothing reaches the DOM unescaped.
;(function (root) {
  'use strict'

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const MAX_ROWS = 20 // bridge/inputs.js MAX_ROWS

  // ▶ Run, ▶ Run 3 rows, plus what the confirmation would count (ruling 15).
  function runLabel(rowCount, gate) {
    const head = rowCount > 1 ? `▶ Run ${rowCount} rows` : '▶ Run'
    const k = gate && Number(gate.changing) > 0 ? Number(gate.changing) : 0
    if (!k) return head
    const what = gate.kind === 'change' ? `account change${k === 1 ? '' : 's'}` : `real purchase${k === 1 ? '' : 's'}`
    return `${head} · ${k} ${what}`
  }

  // Plan 20 (ruling 16): the last form of a folder run — every test, plus what the confirmation would count.
  function folderRunLabel(tests, gate) {
    const n = Number(tests) || 0
    const head = `▶ Run folder · ${n} test${n === 1 ? '' : 's'}`
    const k = gate && Number(gate.changing) > 0 ? Number(gate.changing) : 0
    if (!k) return head
    const what = gate.kind === 'change' ? `account change${k === 1 ? '' : 's'}` : `real purchase${k === 1 ? '' : 's'}`
    return `${head} · ${k} ${what}`
  }

  // `step` (Plan 20): this table is form `index` of `of` in a folder run's inputs — its title counts the
  // forms, Back goes to the one before, and the primary button is Next until the last, which runs the
  // folder (`primaryLabel`). Without `step` it is Plan 19's table, byte for byte.
  function renderRunTable({ name, inputs = [], secrets = [], rows = [{}], gate = null, paste = {}, error = '', step = null, primaryLabel = '', back = false } = {}) {
    const many = rows.length > 1
    const head = '<tr><th>#</th>' + inputs.map((input) => `<th>${escape(input.name)}</th>`).join('') + '<th></th></tr>'
    const body = rows.map((row, r) => '<tr>' +
      `<td class="rt-n">${r + 1}</td>` +
      inputs.map((input) => {
        const value = row[input.name] == null ? '' : row[input.name]
        return `<td><input type="text" data-rt-cell="${r}:${escape(input.name)}" value="${escape(value)}" ` +
          `placeholder="${escape(input.default)}"></td>`
      }).join('') +
      `<td>${many ? `<button class="rt-remove" data-rt-remove="${r}" title="Remove this row">✕</button>` : ''}</td>` +
      '</tr>').join('')
    const pasteBox = paste && paste.open
      ? '<div class="rt-paste">' +
        '<div class="rt-hint">Copy rows from a spreadsheet, with a header row of input names, and paste them here.</div>' +
        `<textarea data-rt-paste-text rows="5">${escape(paste.text)}</textarea>` +
        '<div class="rt-paste-actions"><button data-rt-paste-use>Use these rows</button>' +
        '<button data-rt-paste-cancel>Cancel</button></div>' +
        (paste.error ? `<div class="rt-error">${escape(paste.error)}</div>` : '') +
        '</div>'
      : ''
    // Fixed copy, so only the secret names in it are escaped.
    const lines = [
      secrets.length ? `Secret inputs (${secrets.map(escape).join(', ')}) aren't in rows: replay types the recorded value.` : '',
      'Rows run one after another in this signed-in browser; what one row leaves (a cart, a changed board) is there for the next.'
    ].filter(Boolean)
    return '<div class="cpmodal"><div class="cpmodal-card runtable">' +
      (step
        ? `<div class="cpmodal-head">Inputs · ${Number(step.index)} of ${Number(step.of)} · ${escape(step.recording)}</div>`
        : `<div class="cpmodal-head">Run "${escape(name)}"</div>`) +
      `<table class="rt-table"><thead>${head}</thead><tbody>${body}</tbody></table>` +
      '<div class="rt-tools">' +
      `<button data-rt-add${rows.length >= MAX_ROWS ? ' disabled' : ''}>＋ Row</button>` +
      '<button data-rt-paste>Paste rows</button>' +
      '<button data-rt-reset>Reset to default</button>' +
      '</div>' +
      pasteBox +
      `<div class="rt-error" data-rt-error>${escape(error)}</div>` +
      lines.map((line) => `<div class="rt-note">${line}</div>`).join('') +
      '<div class="cpmodal-actions">' +
      (step && back ? '<button data-rt-back>Back</button>' : '') +
      '<button data-rt-cancel>Cancel</button>' +
      (step && Number(step.index) < Number(step.of)
        ? `<button class="cpmodal-save" data-rt-next${error ? ' disabled' : ''}>${escape(primaryLabel || 'Next')}</button>`
        : `<button class="cpmodal-save" data-rt-run${error ? ' disabled' : ''}>${escape(step ? primaryLabel : runLabel(rows.length, gate))}</button>`) +
      '</div>' +
      '</div></div>'
  }

  root.DEV_CHAT_RUN_TABLE = { renderRunTable, runLabel, folderRunLabel, MAX_ROWS }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DEV_CHAT_RUN_TABLE
})(typeof globalThis !== 'undefined' ? globalThis : this)
