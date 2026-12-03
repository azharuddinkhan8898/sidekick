// plugins/sidekick/extension/input-ui.js
// The two forms that make a recorded step take its row or its value from an input or a variable
// (Plan 18, spec §5.2 and §5.3), as pure string functions like record-ui.js and checkpoint-ui.js.
//
// The item form: which list (Narrower / Wider over the levels the recorder stored), what a row is
// matched on (its text, or an id / data-* attribute every row has), what it matches (a new or existing
// input, or a variable captured earlier, with "first item where …" over an array), which control inside
// the row, and the live check. Save waits for the check to say exactly one row, or "not verified".
// The value form is the same without the list.
//
// Loads after record-ui.js (nounOf) and checkpoint-ui.js (VALUE_OPS), before panel.js. Every value here
// came off the page or out of an API response, so nothing reaches the DOM unescaped.
;(function (root) {
  'use strict'

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const option = (value, label, selected) =>
    `<option value="${escape(value)}"${value === selected ? ' selected' : ''}>${escape(label)}</option>`
  const ops = () => (root.DEV_CHAT_CHECKPOINT_UI && root.DEV_CHAT_CHECKPOINT_UI.VALUE_OPS) || {}
  const nounOf = (hint) => (root.DEV_CHAT_RECORD_UI && root.DEV_CHAT_RECORD_UI.nounOf ? root.DEV_CHAT_RECORD_UI.nounOf(hint) : null)

  const MAX_WHERE = 4 // bridge/conditions.js MAX_WHERE
  const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/ // bridge/rules.js NAME
  const norm = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
  const clone = (value) => JSON.parse(JSON.stringify(value))

  const candidateLabel = (c) => {
    if (!c) return ''
    if (c.kind === 'role') return `${c.role} "${c.name}"`
    if (c.kind === 'text') return `text "${c.text}"`
    if (c.css === ':scope') return 'the row itself'
    return `${c.kind} ${c.css}`
  }

  function uniqueName(base, taken) {
    const used = new Set(Array.isArray(taken) ? taken : [...(taken || [])])
    if (!used.has(base)) return base
    for (let i = 2; ; i += 1) if (!used.has(`${base}${i}`)) return `${base}${i}`
  }

  // A field's label as a name: "New todo" → newTodo, or `value` when nothing usable is left.
  function nameFrom(text) {
    const words = String(text || '').normalize('NFKD').replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean)
    const name = words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join('').slice(0, 40)
    return NAME.test(name) ? name : 'value'
  }

  const levelsOf = (step) => (step && step.listHint && Array.isArray(step.listHint.levels) ? step.listHint.levels : [])
  const clickedRow = (level) => (level.rows || [])[Number.isInteger(level.index) ? level.index : 0] || { lines: [], attrs: {} }

  // The attributes every row of the level has, the clicked row's order with `id` first.
  function sharedAttrs(level) {
    const rows = level.rows || []
    const names = Object.keys(clickedRow(level).attrs || {}).sort((a, b) => (a === 'id' ? -1 : b === 'id' ? 1 : 0))
    return names.filter((name) => rows.length && rows.every((row) => row.attrs && row.attrs[name]))
  }

  // An attribute when one names every row uniquely (board cards: id = TODO-1001), else text.
  function defaultKey(level) {
    const unique = sharedAttrs(level).find((name) => new Set(level.rows.map((row) => norm(row.attrs[name]))).size === level.rows.length)
    return unique ? { by: 'attr', attr: unique } : { by: 'text' }
  }

  // For a text key: the clicked row's first line no other row has, else its shortest line that holds no
  // other row's whole first line, else its first line (spec §11; the live check then says how it fares).
  // A line at the cap may have been cut mid-word, so it is never suggested (final review I2).
  const MAX_LINE = 200 // bridge/row-match.js MAX_LINE
  function defaultText(level) {
    const rows = level.rows || []
    const clicked = clickedRow(level)
    const others = rows.filter((row) => row !== clicked)
    const otherLines = new Set(others.flatMap((row) => row.lines || []))
    const whole = (clicked.lines || []).filter((line) => line.length < MAX_LINE)
    const unique = whole.find((line) => !otherLines.has(line))
    if (unique) return unique
    const firsts = others.map((row) => (row.lines || [])[0]).filter(Boolean)
    const clean = whole.filter((line) => !firsts.some((first) => line.includes(first))).sort((a, b) => a.length - b.length)
    return clean[0] || whole[0] || (clicked.lines || [])[0] || ''
  }

  const defaultValue = (level, key) => (key.by === 'attr' ? String((clickedRow(level).attrs || {})[key.attr] || '') : defaultText(level))

  function defaultItemDraft(step, { taken = [], levelIndex } = {}) {
    const levels = levelsOf(step)
    const at = Number.isInteger(levelIndex) && levels[levelIndex] ? levelIndex : (Number.isInteger(step.listHint && step.listHint.level) && levels[step.listHint.level] ? step.listHint.level : 0)
    const level = levels[at] || { rows: [], control: { candidates: [] } }
    const key = defaultKey(level)
    const noun = nounOf(step.listHint)
    return {
      level: at, key, source: 'input',
      name: uniqueName(noun ? noun.replace(/[^a-z]/g, '') : 'value', taken),
      default: defaultValue(level, key), var: '', field: '', where: [], control: defaultControl(level)
    }
  }

  // The first control candidate counted unique in its row, else the first not counted ambiguous, else 0.
  function defaultControl(level) {
    const control = (level.control && level.control.candidates) || []
    const unique = control.findIndex((c) => c.unique === true)
    if (unique >= 0) return unique
    const open = control.findIndex((c) => c.unique !== false)
    return open >= 0 ? open : 0
  }

  // A control the recorder counted more than once (or never) inside its row can't resolve at replay.
  const controlAmbiguous = (level, draft) => {
    const control = (level && level.control && level.control.candidates) || []
    return Boolean(control[draft.control]) && control[draft.control].unique === false
  }

  function defaultValueDraft(step, { taken = [] } = {}) {
    return { source: 'input', name: uniqueName(nameFrom(step.field), taken), default: step.secret ? '' : String(step.value == null ? '' : step.value), var: '', field: '', where: [] }
  }

  // One change from the form, as a new draft. `step` (optional) recomputes the default when the key or
  // the level changes, so the suggestion always matches what the form shows.
  function applyItemInput(draft, path, value, step) {
    const d = clone(draft)
    const levels = step ? levelsOf(step) : []
    if (path === 'key') {
      d.key = String(value).startsWith('attr:') ? { by: 'attr', attr: String(value).slice(5) } : { by: 'text' }
      if (levels[d.level]) d.default = defaultValue(levels[d.level], d.key)
    } else if (path === 'level') {
      const next = Number(value)
      if (step && levels[next]) return { ...defaultItemDraft(step, { levelIndex: next, taken: [] }), source: d.source, name: d.name, var: d.var, field: d.field, where: d.where }
      d.level = next
    } else if (path === 'source') d.source = value === 'var' ? 'var' : 'input'
    else if (path === 'var') {
      d.var = String(value)
      d.field = ''
      d.where = []
    } else if (path === 'control') d.control = Math.max(0, Number(value) || 0)
    else if (path === 'add-where') {
      if (d.where.length < MAX_WHERE) d.where.push({ field: '', op: 'isTrue', value: '' })
    } else if (path === 'remove-where') d.where.splice(Number(value), 1)
    else if (/^where\.\d+\.(field|op|value)$/.test(path)) {
      const [, i, prop] = path.split('.')
      if (d.where[i]) d.where[i][prop] = String(value)
    } else if (['name', 'default', 'field'].includes(path)) d[path] = String(value)
    return d
  }

  function matchOf(draft) {
    if (draft.source !== 'var') return { input: String(draft.name || '').trim() }
    const out = { var: draft.var }
    if (draft.field) out.field = draft.field
    const where = (draft.where || []).filter((t) => t.field).map((t) => ({
      field: t.field, op: t.op, ...((ops()[t.op] || {}).needsValue ? { value: t.value } : {})
    }))
    if (draft.field && where.length) out.where = where
    return out
  }

  const inputPart = (draft) => (draft.source === 'var' ? {} : { input: { name: String(draft.name || '').trim(), default: String(draft.default == null ? '' : draft.default) } })

  // `/api/record/match`'s body (ruling 7): what the live check evaluates — for an input that already exists,
  // its own default, the value replay will use (the bridge keeps it; final review I3).
  function matchBody(step, draft, inputs = []) {
    const existing = inputs.find((input) => input.name === String(draft.name || '').trim())
    const value = existing ? existing.default : draft.default
    return { n: step.n, level: draft.level, key: draft.key, match: matchOf(draft), ...(draft.source === 'var' ? {} : { value }) }
  }

  // `/api/record/target`'s body: the step made item-targeted, with its input when it names one.
  function targetBody(step, draft, check) {
    const level = levelsOf(step)[draft.level] || { candidates: [], count: 0, tag: '', control: { candidates: [] } }
    const control = (level.control && level.control.candidates) || []
    return {
      n: step.n, ...inputPart(draft),
      item: {
        list: { candidates: level.candidates, count: level.count, tag: level.tag },
        key: draft.key, match: matchOf(draft),
        control: { candidates: control[draft.control] ? [control[draft.control]] : control },
        ...(check && check.verified === false ? { unverified: true } : {})
      }
    }
  }

  const valueBody = (step, draft) => ({ n: step.n, ...inputPart(draft), valueFrom: matchOf(draft) })

  const canSaveItem = (check) => Boolean(check) && (check.verified === false || check.count === 1)

  function checkLine(check, draft) {
    if (!check) return '<div class="if-check">Checking…</div>'
    if (check.verified === false) return `<div class="if-check if-warn">⚠ not verified: ${escape(check.reason || 'the value could not be read')}</div>`
    const total = Number(check.total) || 0
    if (check.count === 1) {
      const lead = draft.source === 'var' ? `${escape(draft.var)} → ${escape(check.value)} →` : 'Default matches'
      return `<div class="if-check if-ok">✓ ${lead} 1 of ${total} rows</div>`
    }
    const why = check.reason ? ` — ${escape(check.reason)}` : ''
    if (!check.count) return `<div class="if-check if-bad">✗ 0 of ${total} rows match${why}</div>`
    return `<div class="if-check if-bad">✗ ${Number(check.count)} of ${total} rows match: be more specific${why}</div>`
  }

  // An input's name and default, or a variable (with a field and "first item where" over an array).
  function renderSource(draft, { inputs = [], variables = [], secret = false, defaultNote = '' } = {}) {
    const chosen = variables.find((v) => v.name === draft.var)
    const existing = inputs.find((input) => input.name === String(draft.name || '').trim())
    const source = `<label class="if-row">Its value comes from <select data-input="source">${option('input', 'an input', draft.source)}` +
      `${variables.length ? option('var', 'a variable', draft.source) : ''}</select></label>`
    if (draft.source !== 'var') {
      return source +
        `<label class="if-row">Name <input data-input="name" value="${escape(draft.name)}" spellcheck="false"></label>` +
        (secret
          ? '<div class="if-note">This is a secret input: its value stays the one recorded, and an export reads it from the environment.</div>'
          : `<label class="if-row">Default <input data-input="default" value="${escape(existing ? existing.default : draft.default)}"${existing ? ' disabled' : ''} spellcheck="false"></label>` +
            `<div class="if-note">${existing ? `Uses the input ${escape(existing.name)} already in this recording.` : escape(defaultNote)}</div>`)
    }
    const vars = variables.filter((v) => !v.input)
    let html = source + `<label class="if-row">Variable <select data-input="var">${option('', '(variable)', draft.var)}${vars.map((v) => option(v.name, v.name, draft.var)).join('')}</select></label>`
    if (chosen && chosen.isArray) {
      const fields = chosen.itemFields || []
      const fieldControl = (p, value) => (fields.length
        ? `<select data-input="${p}">${option('', '(field)', value)}${fields.map((f) => option(f, f, value)).join('')}</select>`
        : `<input data-input="${p}" value="${escape(value)}" placeholder="field">`)
      const opSelect = (p, op) => `<select data-input="${p}">${Object.keys(ops()).map((k) => option(k, ops()[k].label, op)).join('')}</select>`
      html += `<label class="if-row">Its field ${fieldControl('field', draft.field)}</label>` +
        '<div class="if-row">Pick the first item where</div>' +
        (draft.where || []).map((t, i) => '<div class="if-row if-where">' + fieldControl(`where.${i}.field`, t.field) + opSelect(`where.${i}.op`, t.op) +
          ((ops()[t.op] || {}).needsValue ? `<input data-input="where.${i}.value" value="${escape(t.value)}" placeholder="value">` : '') +
          `<button class="if-remove" data-input-remove-where="${i}" title="Remove">✕</button></div>`).join('') +
        ((draft.where || []).length < MAX_WHERE ? '<button class="if-add" data-input-add-where="1">＋ test</button>' : '') +
        '<div class="if-note">No test means the first item.</div>'
    }
    return html
  }

  function renderItemForm({ step, level, draft, check, inputs = [], variables = [] } = {}) {
    const lvl = level || { rows: [], count: 0, control: { candidates: [] } }
    const levels = levelsOf(step)
    const noun = nounOf(step.listHint)
    const label = (step.target && step.target.text) || step.verb
    const keys = sharedAttrs(lvl)
    const keyValue = draft.key.by === 'attr' ? `attr:${draft.key.attr}` : 'text'
    const control = (lvl.control && lvl.control.candidates) || []
    const ambiguous = controlAmbiguous(lvl, draft)
    return '<div class="inputform" data-input-form="item">' +
      `<div class="if-head">Step ${Number(step.n) || 0} · ${escape(step.verb)} ${escape(label)} · which ${escape(noun || 'row')}?</div>` +
      `<div class="if-row">The list: ${Number(lvl.count) || 0} ${noun ? `${escape(noun)} ` : ''}rows on this page ` +
      `<button data-input-level="narrower"${draft.level <= 0 ? ' disabled' : ''}>Narrower</button>` +
      `<button data-input-level="wider"${draft.level >= levels.length - 1 ? ' disabled' : ''}>Wider</button></div>` +
      `<label class="if-row">The row is the one whose <select data-input="key">${option('text', 'text', keyValue)}` +
      `${keys.map((k) => option(`attr:${k}`, `attribute: ${k}`, keyValue)).join('')}</select> matches</label>` +
      renderSource(draft, { inputs, variables, defaultNote: '(from the row you clicked)' }) +
      `<label class="if-row">Inside the row, ${escape(step.verb)} <select data-input="control">` +
      `${control.map((c, i) => option(String(i), candidateLabel(c), String(draft.control))).join('')}</select></label>` +
      checkLine(check, draft) +
      (ambiguous ? '<div class="if-check if-bad">✗ That control isn\'t unique inside the row: replay can\'t tell which one to use. Pick another.</div>' : '') +
      '<div class="if-actions"><button data-input-cancel="1">Cancel</button>' +
      `<button class="if-save" data-input-save="1"${canSaveItem(check) && !ambiguous ? '' : ' disabled'}>Save</button></div>` +
      '</div>'
  }

  function renderValueForm({ step, draft, inputs = [], variables = [] } = {}) {
    const chosen = variables.find((v) => v.name === draft.var)
    const ready = draft.source === 'var'
      ? Boolean(chosen) && (!chosen.isArray || Boolean(draft.field))
      : NAME.test(String(draft.name || '').trim())
    return '<div class="inputform" data-input-form="value">' +
      `<div class="if-head">Step ${Number(step.n) || 0} · ${escape(step.verb)} ${escape(step.field || '')} · from input</div>` +
      renderSource(draft, { inputs, variables, secret: step.secret === true, defaultNote: '(what you typed)' }) +
      '<div class="if-actions"><button data-input-cancel="1">Cancel</button>' +
      `<button class="if-save" data-input-save="1"${ready ? '' : ' disabled'}>Save</button></div>` +
      '</div>'
  }

  root.DEV_CHAT_INPUT_UI = {
    defaultItemDraft, defaultValueDraft, applyItemInput, matchBody, targetBody, valueBody, canSaveItem,
    renderItemForm, renderValueForm, candidateLabel, escape, MAX_WHERE
  }
})(globalThis)
