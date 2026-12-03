// plugins/sidekick/extension/checkpoint-ui.js
// The rule checkpoint modal (Plan 10, spec §5.2): a draft object, pure operations on it, and a renderer.
//
// The modal is rendered from the draft every time, never edited in place: panel.js reads every
// `data-draft` input back into the draft (applyInput) before it re-renders or hides the modal for a pick,
// so a label typed before an Alt+click is still there afterwards. Draft paths are dot paths with numeric
// array indices (`when.entries.0.group.entries.1.where.0.field`), the same strings the inputs carry.
//
// The vocabularies are restated from bridge/asserts.js, as record-ui.js restates its own: a content
// script can't require() the bridge. checkpoint-ui.test.js pins them against it, and the bridge refuses
// anything else.
;(function (root) {
  'use strict'

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const option = (value, label, selected) =>
    `<option value="${escape(value)}"${value === selected ? ' selected' : ''}>${escape(label)}</option>`

  const ELEMENT_KINDS = {
    exists: { needsValue: false, label: 'exists' },
    visible: { needsValue: false, label: 'is visible' },
    notPresent: { needsValue: false, label: 'is not present' },
    enabled: { needsValue: false, label: 'is enabled' },
    containsText: { needsValue: true, label: 'contains text' },
    equalsText: { needsValue: true, label: 'equals text' }
  }
  const PAGE_KINDS = {
    urlContains: { needsValue: true, label: 'URL contains' },
    containsText: { needsValue: true, label: 'page contains' }
  }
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
  // Plan 11: what a for-each can check about the card itself (rules.js CARD_KINDS, pinned by a test).
  const CARD_KINDS = { containsText: ELEMENT_KINDS.containsText, equalsText: ELEMENT_KINDS.equalsText }
  const QUANTIFIERS = { any: 'any item', every: 'every item', none: 'no item' }
  const SCREENSHOT_MODES = ['none', 'element', 'viewport', 'fullpage']
  const SEVERITIES = ['blocking', 'warning']
  const WAIT_MODES = { '': "Don't wait", element: 'Wait for the first element', networkIdle: 'Wait for network idle' }
  const TEXT_KINDS = ['containsText', 'equalsText']
  const DEFAULT_KIND = { element: 'visible', page: 'containsText', var: 'equals', card: 'containsText' }
  const vocabFor = (subject) => {
    const kind = subject && subject.kind
    if (kind === 'page') return PAGE_KINDS
    if (kind === 'card') return CARD_KINDS
    if (kind === 'var') return VALUE_OPS
    return ELEMENT_KINDS
  }

  // ---- the draft ---------------------------------------------------------------------------------

  const clone = (value) => JSON.parse(JSON.stringify(value))
  const newTest = () => ({ var: '', op: 'equals', value: '', ref: '' })
  const newArrayTest = () => ({ var: '', quantifier: 'any', where: [newWhere()] })
  const newWhere = () => ({ field: '', op: 'isTrue', value: '', ref: '' })
  // Inside a for-each a check is about the card by default; the page isn't a subject there.
  const newCheck = (inList) => ({ subject: { kind: inList ? 'card' : 'page' }, kind: 'containsText', value: '', ref: '' })

  function emptyDraft(subject) {
    return {
      label: '',
      note: '',
      screenshot: 'element',
      severity: 'blocking',
      waitFor: { mode: '', timeoutMs: 10000 },
      when: { mode: 'all', entries: [] },
      then: subject ? [{ subject: clone(subject), kind: subject.kind === 'element' ? 'visible' : DEFAULT_KIND[subject.kind] || 'visible', value: '', ref: '' }] : [],
      otherwise: [],
      referenceImage: false,
      hasCondition: false,
      forEach: null
    }
  }

  // ---- Plan 11: for each ----------------------------------------------------------------------------

  // The rule is for one card ↔ item pair, so the plain checks it replaces are cleared (spec §7.1).
  function setForEach(draft, { list }) {
    const next = clone(draft)
    next.forEach = { list: clone(list), array: '', pairBy: null }
    next.when = { mode: 'all', entries: [] }
    next.then = []
    next.otherwise = []
    return withCondition(next)
  }

  function clearForEach(draft) {
    const next = clone(draft)
    next.forEach = null
    next.when = { mode: 'all', entries: [] }
    next.then = []
    next.otherwise = []
    return withCondition(next)
  }

  // Wider / Narrower: another list, the same rule.
  function setForEachList(draft, list) {
    if (!draft.forEach) return draft
    const next = clone(draft)
    next.forEach.list = clone(list)
    return next
  }

  function itemVariables(variables, arrayName) {
    const array = (variables || []).find((v) => v.name === arrayName && v.isArray)
    return ((array && array.itemFields) || []).map((field) => ({ name: `item.${field}`, n: 0, isArray: false, itemFields: [] }))
  }

  const parse = (path) => String(path).split('.').filter(Boolean).map((part) => (/^\d+$/.test(part) ? Number(part) : part))
  const FORBIDDEN = ['__proto__', 'prototype', 'constructor']

  function getAt(draft, path) {
    let current = draft
    for (const part of parse(path)) {
      if (current == null) return undefined
      current = current[part]
    }
    return current
  }

  function setAt(draft, path, value) {
    const parts = parse(path)
    if (!parts.length || parts.some((p) => FORBIDDEN.includes(p))) return draft
    const next = clone(draft)
    let current = next
    for (const part of parts.slice(0, -1)) {
      if (current[part] == null || typeof current[part] !== 'object') return draft
      current = current[part]
    }
    current[parts[parts.length - 1]] = value
    return withCondition(next)
  }

  function removeAt(draft, path) {
    const parts = parse(path)
    const index = parts.pop()
    const next = clone(draft)
    const list = parts.length ? getAt(next, parts.join('.')) : next
    if (!Array.isArray(list) || typeof index !== 'number') return draft
    list.splice(index, 1)
    return withCondition(next)
  }

  const withCondition = (draft) => {
    draft.hasCondition = Boolean(draft.when && draft.when.entries && draft.when.entries.length)
    return draft
  }

  // An entry in the top-level list, or in group `groupIndex` (an add from inside a group).
  function addEntry(draft, entry, groupIndex) {
    const next = clone(draft)
    const group = Number.isInteger(groupIndex) && next.when.entries[groupIndex] && next.when.entries[groupIndex].group
    if (group) group.entries.push(entry)
    else next.when.entries.push(entry)
    return withCondition(next)
  }

  const addCondition = (draft, groupIndex) => addEntry(draft, newTest(), groupIndex)
  const addArrayTest = (draft, groupIndex) => addEntry(draft, newArrayTest(), groupIndex)
  // One level of groups (V18): a group is only ever added at the top, whatever is passed.
  const addGroup = (draft) => addEntry(draft, { group: { mode: 'all', label: '', entries: [newTest()] } })

  function addWhere(draft, entryPath) {
    const entry = getAt(draft, entryPath)
    if (!entry || !Array.isArray(entry.where)) return draft
    return setAt(draft, `${entryPath}.where`, [...entry.where, newWhere()])
  }

  function addCheck(draft, branch) {
    if (branch !== 'then' && branch !== 'otherwise') return draft
    const next = clone(draft)
    next[branch].push(newCheck(Boolean(draft.forEach)))
    return withCondition(next)
  }

  // One raw input from the modal. A subject select carries `element`, `page` or `var:<name>`; a kind the
  // new subject can't take is reset to its default, so the draft never holds a check the bridge refuses.
  function applyInput(draft, { path, value, checked, type } = {}) {
    if (!path) return draft
    if (type === 'checkbox') return setAt(draft, path, Boolean(checked))
    if (path === 'forEach.pairBy') {
      if (!draft.forEach) return draft
      const v = String(value || '')
      // attr:<attr>:<field> — an attribute name has no colon (Plan 12 ruling 2), so the first two split it.
      const attrMatch = /^attr:([^:]+):(.+)$/.exec(v)
      const pairBy = v === 'position' ? { position: true }
        : attrMatch ? { field: attrMatch[2], attr: attrMatch[1] }
          : v.startsWith('field:') ? { field: v.slice(6) } : null
      const next = clone(draft)
      next.forEach.pairBy = pairBy
      return next
    }
    if (/\.subject$/.test(path)) {
      const current = getAt(draft, path) || {}
      let subject
      if (value === 'page') subject = { kind: 'page' }
      else if (value === 'card') subject = { kind: 'card' }
      else if (String(value).startsWith('var:')) subject = { kind: 'var', name: String(value).slice(4) }
      else subject = current.kind === 'element' ? current : { kind: 'element', target: null }
      let next = setAt(draft, path, subject)
      const checkPath = path.replace(/\.subject$/, '')
      const kind = getAt(next, `${checkPath}.kind`)
      if (!Object.prototype.hasOwnProperty.call(vocabFor(subject), kind)) next = setAt(next, `${checkPath}.kind`, DEFAULT_KIND[subject.kind])
      return next
    }
    if (/(^|\.)waitFor\.timeoutMs$/.test(path)) return setAt(draft, path, Math.max(0, Number(value) || 0))
    return setAt(draft, path, value == null ? '' : String(value))
  }

  // ---- the body ----------------------------------------------------------------------------------

  // A right-hand side: a variable (`ref`) when one is chosen, the typed value otherwise; nothing at all
  // when the comparison takes none.
  const rightOf = (item, needsValue) => {
    if (!needsValue) return {}
    if (item.ref) return { ref: item.ref }
    return { value: item.value == null ? '' : String(item.value) }
  }

  function bodyEntry(entry) {
    if (entry.group) {
      const g = entry.group
      return { group: { mode: g.mode === 'any' ? 'any' : 'all', ...(g.label ? { label: g.label } : {}), entries: (g.entries || []).map(bodyEntry) } }
    }
    if (entry.quantifier) {
      return {
        var: entry.var,
        quantifier: entry.quantifier,
        where: (entry.where || []).map((t) => ({ field: t.field, op: t.op, ...rightOf(t, (VALUE_OPS[t.op] || {}).needsValue) }))
      }
    }
    return { var: entry.var, op: entry.op, ...rightOf(entry, (VALUE_OPS[entry.op] || {}).needsValue) }
  }

  function bodyCheck(check) {
    const spec = vocabFor(check.subject)[check.kind] || {}
    return {
      subject: check.subject,
      kind: check.kind,
      ...rightOf(check, spec.needsValue),
      ...(TEXT_KINDS.includes(check.kind) && check.ignoreCase === true ? { ignoreCase: true } : {})
    }
  }

  function toBody(draft) {
    const entries = (draft.when && draft.when.entries) || []
    const wait = draft.waitFor || {}
    return {
      label: draft.label || '',
      note: draft.note || '',
      screenshot: draft.screenshot || 'element',
      severity: draft.severity || 'blocking',
      ...(wait.mode ? { waitFor: { mode: wait.mode, timeoutMs: Number(wait.timeoutMs) || 10000 } } : {}),
      ...(draft.forEach
        ? { forEach: { list: draft.forEach.list, array: draft.forEach.array || '', ...(draft.forEach.pairBy ? { pairBy: draft.forEach.pairBy } : {}) } }
        : {}),
      ...(entries.length ? { when: { mode: draft.when.mode === 'any' ? 'any' : 'all', entries: entries.map(bodyEntry) } } : {}),
      then: (draft.then || []).map(bodyCheck),
      ...(entries.length && (draft.otherwise || []).length ? { otherwise: draft.otherwise.map(bodyCheck) } : {})
    }
  }

  // A saved rule checkpoint, back as a draft for the modal (editing it from a chip). Every value/ref pair
  // gets both fields, as a fresh draft has, so the inputs render and toBody gives back what was saved.
  function draftFromStep(step) {
    const s = clone(step || {})
    const pair = (item) => ({ value: '', ref: '', ...item })
    const entry = (e) => {
      if (e.group) return { group: { mode: e.group.mode || 'all', label: e.group.label || '', entries: (e.group.entries || []).map(entry) } }
      if (e.quantifier) return { ...e, where: (e.where || []).map(pair) }
      return pair(e)
    }
    return withCondition({
      label: s.label || '',
      note: s.note || '',
      screenshot: s.screenshot || 'element',
      severity: s.severity || 'blocking',
      waitFor: s.waitFor ? { mode: s.waitFor.mode || 'element', timeoutMs: Number(s.waitFor.timeoutMs) || 10000 } : { mode: '', timeoutMs: 10000 },
      when: { mode: (s.when && s.when.mode) || 'all', entries: ((s.when && s.when.entries) || []).map(entry) },
      then: (s.then || []).map(pair),
      otherwise: (s.otherwise || []).map(pair),
      referenceImage: Boolean(s.referenceImage),
      hasCondition: false,
      forEach: s.forEach ? { list: s.forEach.list, array: s.forEach.array || '', pairBy: s.forEach.pairBy || null } : null
    })
  }

  // The recording's variables a checkpoint at `beforeN` may use (ruling 9), from the in-flight steps. Plan 18
  // (I16): the recording's inputs come first, marked `input` — they exist before step 1.
  function variablesOf(steps, beforeN, inputs = []) {
    // A secret input is never offered: a check's value goes into the report (final review I4b).
    const fromInputs = (Array.isArray(inputs) ? inputs : []).filter((input) => input && input.name && !input.secret)
      .map((input) => ({ name: input.name, n: 0, isArray: false, itemFields: [], input: true }))
    return fromInputs.concat((Array.isArray(steps) ? steps : [])
      .filter((step) => step && step.verb === 'capture' && step.name && step.n < beforeN)
      .map((step) => {
        const sample = step.sample
        const shapedArray = (sample && typeof sample === 'object' && Object.keys(sample).some((k) => k.startsWith('<arr:'))) ||
          (typeof sample === 'string' && /^<arr:\d+>$/.test(sample))
        return {
          name: step.name,
          n: step.n,
          isArray: Array.isArray(step.itemFields) || Boolean(shapedArray),
          itemFields: Array.isArray(step.itemFields) ? step.itemFields.slice() : []
        }
      }))
  }

  const varLabel = (v) => (v.input ? `${v.name} (input)` : v.name)

  // ---- the modal ---------------------------------------------------------------------------------

  const varOptions = (variables, selected, { arraysOnly = false } = {}) =>
    option('', '(variable)', selected || '') +
    variables.filter((v) => !arraysOnly || v.isArray).map((v) => option(v.name, varLabel(v), selected)).join('')

  function rightControl(path, item, needsValue, variables) {
    if (!needsValue) return ''
    return `<input class="rm-value" data-draft="${path}.value" value="${escape(item.value)}" placeholder="value"${item.ref ? ' disabled' : ''}>` +
      `<select class="rm-ref" data-draft="${path}.ref">${option('', 'or a variable…', item.ref || '')}` +
      variables.map((v) => option(v.name, varLabel(v), item.ref)).join('') + '</select>'
  }

  const opSelect = (path, op) =>
    `<select data-draft="${path}.op">${Object.keys(VALUE_OPS).map((k) => option(k, VALUE_OPS[k].label, op)).join('')}</select>`
  const removeButton = (path) => `<button class="rm-remove" data-remove="${path}" title="Remove">✕</button>`

  function renderTest(path, entry, variables) {
    return '<div class="rm-row">' +
      `<select data-draft="${path}.var">${varOptions(variables, entry.var)}</select>` +
      opSelect(path, entry.op) +
      rightControl(path, entry, (VALUE_OPS[entry.op] || {}).needsValue, variables) +
      removeButton(path) +
      '</div>'
  }

  // Inside a For each, an array test over the For each's own array asks about the whole list, so every card
  // gets the same answer: almost always `item.<field>` was meant.
  function wholeListWarning(entry, listArray) {
    if (!listArray || entry.var !== listArray) return ''
    const fields = [...new Set((entry.where || []).map((t) => t.field).filter(Boolean))]
    const meant = (fields.length ? fields : ['<field>']).map((f) => `item.${f}`).join(' / ')
    return `<div class="rm-warn">This tests the whole ${escape(listArray)} list, not this card's item, so every card gets the same answer. ` +
      `Did you mean ${escape(meant)}? Use ＋ Condition for that.</div>`
  }

  function renderArrayTest(path, entry, variables, listArray) {
    const chosen = variables.find((v) => v.name === entry.var)
    const fields = (chosen && chosen.itemFields) || []
    const where = (entry.where || []).map((t, i) => {
      const p = `${path}.where.${i}`
      const field = fields.length
        ? `<select data-draft="${p}.field">${option('', '(field)', t.field || '')}${fields.map((f) => option(f, f, t.field)).join('')}</select>`
        : `<input data-draft="${p}.field" value="${escape(t.field)}" placeholder="field">`
      return `<div class="rm-row rm-where">${field}${opSelect(p, t.op)}` +
        rightControl(p, t, (VALUE_OPS[t.op] || {}).needsValue, variables) + removeButton(p) + '</div>'
    }).join('')
    return '<div class="rm-array">' +
      '<div class="rm-row">' +
      `<select data-draft="${path}.var">${varOptions(variables, entry.var, { arraysOnly: true })}</select>` +
      `<select data-draft="${path}.quantifier">${Object.keys(QUANTIFIERS).map((q) => option(q, QUANTIFIERS[q], entry.quantifier)).join('')}</select>` +
      '<span class="rm-word">where</span>' + removeButton(path) +
      '</div>' + where +
      `<button class="rm-add" data-add="where" data-entry="${path}">＋ Field test</button>` +
      wholeListWarning(entry, listArray) +
      '</div>'
  }

  const renderEntry = (path, entry, variables, listArray) =>
    (entry.quantifier ? renderArrayTest(path, entry, variables, listArray) : renderTest(path, entry, variables))

  const modeSelect = (path, mode) =>
    `<select data-draft="${path}">${option('all', 'all of', mode)}${option('any', 'any of', mode)}</select>`

  function renderGroup(i, group, variables, listArray) {
    const path = `when.entries.${i}.group`
    return '<div class="rm-group">' +
      `<div class="rm-row">${modeSelect(`${path}.mode`, group.mode)}` +
      `<input data-draft="${path}.label" value="${escape(group.label)}" placeholder="what this group means">` +
      removeButton(`when.entries.${i}`) + '</div>' +
      (group.entries || []).map((e, j) => renderEntry(`${path}.entries.${j}`, e, variables, listArray)).join('') +
      `<button class="rm-add" data-add="condition" data-group="${i}">＋ Condition</button>` +
      `<button class="rm-add" data-add="array" data-group="${i}">＋ Array test</button>` +
      '</div>'
  }

  const subjectText = (subject, inList) => {
    const pick = inList ? 'an element in the card (Pick one)' : 'an element (Pick one)'
    if (!subject || subject.kind !== 'element') return pick
    const target = subject.target || {}
    const first = (target.candidates || [])[0] || {}
    if (!target.candidates || !target.candidates.length) return pick
    return `<${target.tag || 'element'}> ${target.text || first.name || first.text || first.css || ''}`.trim()
  }

  function renderCheck(path, check, variables, { inList = false } = {}) {
    const subject = check.subject || { kind: inList ? 'card' : 'page' }
    const choice = subject.kind === 'var' ? `var:${subject.name}` : subject.kind
    const vocab = vocabFor(subject)
    const spec = vocab[check.kind] || {}
    return '<div class="rm-row rm-check">' +
      `<select data-draft="${path}.subject">` +
      (inList ? option('card', 'the card', choice) : '') +
      option('element', subjectText(subject.kind === 'element' ? subject : null, inList), choice) +
      (inList ? '' : option('page', 'the page', choice)) +
      variables.map((v) => option(`var:${v.name}`, varLabel(v), choice)).join('') +
      '</select>' +
      `<button class="rm-pick" data-pick="${path}" title="Hide this and Alt+click the element">Pick</button>` +
      `<select data-draft="${path}.kind">${Object.keys(vocab).map((k) => option(k, vocab[k].label, check.kind)).join('')}</select>` +
      rightControl(path, check, spec.needsValue, variables) +
      (TEXT_KINDS.includes(check.kind)
        ? `<label class="rm-case"><input type="checkbox" data-draft="${path}.ignoreCase"${check.ignoreCase ? ' checked' : ''}> any case</label>`
        : '') +
      removeButton(path) +
      '</div>'
  }

  // `chips` is record-ui's own list of the other checks on the same element (already escaped HTML), so
  // the rule modal and the legacy one offer the same way to switch between them.
  // `imageName`: a reference image chosen in this modal but not saved yet. The file input itself is
  // re-created on every render, so panel.js keeps the File and says which one is chosen.
  // The For each section (Plan 11): the list on the page, the array it pairs with, and how they pair.
  // `list` is the panel's live detection (count, whether Wider / Narrower can move); `pairing` the bridge's
  // answer for the chosen array: field names and card counts, never item values.
  function renderForEach(d, { variables, list, pairing, pairingError, allowNewArray }) {
    const f = d.forEach
    const count = list ? list.count : (f.list && f.list.count) || 0
    const arrays = variables.filter((v) => v.isArray)
    const total = pairing && pairing.best ? pairing.best.total : count
    const allScored = (pairing && pairing.fields) || []
    const scored = allScored.filter((x) => !x.attr)
    const attrScored = allScored.filter((x) => x.attr)
    const chosenArray = arrays.find((v) => v.name === f.array)
    const fieldNames = [...new Set([...scored.map((x) => x.field), ...((chosenArray && chosenArray.itemFields) || [])])]
    const savedAttr = f.pairBy && !f.pairBy.position && f.pairBy.attr
    const pairValue = f.pairBy ? (f.pairBy.position ? 'position' : savedAttr ? `attr:${f.pairBy.attr}:${f.pairBy.field}` : `field:${f.pairBy.field}`) : ''
    if (f.pairBy && f.pairBy.field && !savedAttr && !fieldNames.includes(f.pairBy.field)) fieldNames.push(f.pairBy.field)
    // Attribute pairings first (Plan 12 ruling 8); a saved one the latest answer doesn't list keeps its option.
    // Only pairings that pair a card: 6 attributes × 30 fields of zeroes would bury the text fields (final review).
    const attrOptions = attrScored.filter((x) => x.paired > 0 || `attr:${x.attr}:${x.field}` === pairValue)
      .map((x) => ({ value: `attr:${x.attr}:${x.field}`, name: `${x.field} ↔ card ${x.attr}`, score: x }))
    if (savedAttr && !attrOptions.some((o) => o.value === pairValue)) attrOptions.unshift({ value: pairValue, name: `${f.pairBy.field} ↔ card ${f.pairBy.attr}`, score: null })
    const fieldLabel = (name) => {
      const score = scored.find((x) => x.field === name)
      return score ? `${name} — ${score.paired} of ${total} cards` : name
    }
    let matched = ''
    if (savedAttr) {
      const chosen = attrOptions.find((o) => o.value === pairValue)
      if (chosen && chosen.score) matched = `Matched by ${chosen.name}: ${chosen.score.paired} of ${total} cards`
    } else if (f.pairBy && f.pairBy.field) {
      const score = scored.find((x) => x.field === f.pairBy.field)
      if (score) matched = `Matched by ${f.pairBy.field}: ${score.paired} of ${total} cards`
    } else if (f.pairBy && f.pairBy.position && pairing) {
      matched = `Matched by position: ${Math.min(pairing.itemCount || 0, total)} of ${total} cards`
    }
    const disabled = (on) => (on ? '' : ' disabled')
    return '<div class="rm-section rm-foreach">' +
      '<div class="rm-head">For each card ↔ ' +
      `<select data-draft="forEach.array">${option('', '(a list variable)', f.array || '')}${arrays.map((v) => option(v.name, v.name, f.array)).join('')}</select>` +
      (allowNewArray ? '<button class="rm-add" data-add="foreach-array-new">＋ New from API</button>' : '') +
      '<button class="rm-remove" data-remove-foreach="1" title="Back to plain checks">✕</button></div>' +
      `<div class="rm-row"><span class="rm-count">${Number(count) || 0} cards</span>` +
      `<button class="rm-add" data-list="narrower"${disabled(list && list.canNarrower)}>Narrower</button>` +
      `<button class="rm-add" data-list="wider"${disabled(list && list.canWider)}>Wider</button></div>` +
      '<div class="rm-row"><label>Matched by <select data-draft="forEach.pairBy">' +
      option('', '(choose how cards pair)', pairValue) +
      attrOptions.map((o) => option(o.value, o.score ? `${o.name} — ${o.score.paired} of ${total} cards` : o.name, pairValue)).join('') +
      fieldNames.map((name) => option(`field:${name}`, fieldLabel(name), pairValue)).join('') +
      option('position', 'by position', pairValue) +
      '</select></label></div>' +
      (matched ? `<div class="rm-hint">${escape(matched)}</div>` : '') +
      (pairingError ? `<div class="rm-error">${escape(pairingError)}</div>` : '') +
      '<div class="rm-hint">Pick elements inside a card: they are found again inside every card. A field an item doesn\'t have makes its test false.</div>' +
      '</div>'
  }

  function renderRuleModal(draft, { variables = [], editingN, chips = '', imageName = '', list = null, pairing = null, pairingError = '', allowNewArray = false } = {}) {
    const d = draft || emptyDraft()
    const entries = (d.when && d.when.entries) || []
    const wait = d.waitFor || {}
    const inList = Boolean(d.forEach)
    const listVariables = inList ? [...variables, ...itemVariables(variables, d.forEach.array)] : variables
    const listArray = inList ? d.forEach.array : ''
    return '<div class="cpmodal">' +
      `<div class="cpmodal-card rulemodal"${editingN ? ` data-rule-n="${Number(editingN) || 0}"` : ''}>` +
      `<div class="cpmodal-head">${editingN ? `Edit check #${Number(editingN) || 0}` : 'What should be true here?'}</div>` +
      chips +
      `<label>Label<input data-draft="label" value="${escape(d.label)}" placeholder="Overdue badge shown only on unarchived lists"></label>` +
      `<label>Note for the agent (optional)<textarea data-draft="note" rows="2">${escape(d.note)}</textarea></label>` +
      (inList
        ? renderForEach(d, { variables, list, pairing, pairingError, allowNewArray })
        : '<div class="rm-row"><button class="rm-add" data-add="foreach">＋ For each</button>' +
          '<span class="rm-hint">check every card of a list against an array from the API</span></div>') +

      '<div class="rm-section"><div class="rm-head">When ' + modeSelect('when.mode', (d.when && d.when.mode) || 'all') +
      '<button class="rm-add" data-add="condition">＋ Condition</button>' +
      '<button class="rm-add" data-add="array">＋ Array test</button>' +
      '<button class="rm-add" data-add="group">＋ Group</button></div>' +
      (entries.length
        ? entries.map((e, i) => (e.group ? renderGroup(i, e.group, listVariables, listArray) : renderEntry(`when.entries.${i}`, e, listVariables, listArray))).join('')
        : `<div class="rm-hint">${listVariables.length ? 'No condition: the checks below always apply.' : 'No variables yet — add one with {x} Variable to make this conditional.'}</div>`) +
      '</div>' +

      '<div class="rm-section"><div class="rm-head">Then<button class="rm-add" data-add="check-then">＋ Check</button></div>' +
      (d.then || []).map((c, i) => renderCheck(`then.${i}`, c, listVariables, { inList })).join('') +
      (inList && !(d.then || []).length && !entries.length
        ? '<div class="rm-hint">No checks: each card is still checked to pair with exactly one item.</div>'
        : '') + '</div>' +
      (entries.length
        ? '<div class="rm-section"><div class="rm-head">Otherwise<button class="rm-add" data-add="check-otherwise">＋ Check</button></div>' +
          ((d.otherwise || []).length
            ? d.otherwise.map((c, i) => renderCheck(`otherwise.${i}`, c, listVariables, { inList })).join('')
            : '<div class="rm-hint">No checks: when the condition is false this checkpoint is reported "not applicable", never as a pass.</div>') +
          '</div>'
        : '') +

      '<div class="rm-hint">You can only pick an element that is on screen while recording, so record the branch where it shows.</div>' +
      '<div class="rm-row">' +
      `<label>Screenshot<select data-draft="screenshot">${SCREENSHOT_MODES.map((m) => option(m, m, d.screenshot)).join('')}</select></label>` +
      `<label>If this fails<select data-draft="severity">${SEVERITIES.map((s) => option(s, s === 'blocking' ? 'stop the run' : 'note it and continue', d.severity)).join('')}</select></label>` +
      '</div><div class="rm-row">' +
      `<label>Wait<select data-draft="waitFor.mode">${Object.keys(WAIT_MODES).map((m) => option(m, WAIT_MODES[m], wait.mode || '')).join('')}</select></label>` +
      `<label class="cpmodal-wait">Timeout<input data-draft="waitFor.timeoutMs" value="${Number(wait.timeoutMs) || 10000}" size="6"> ms</label>` +
      '</div>' +
      // A design comp to compare the screenshot against (spec §5.2 keeps the legacy modal's fields).
      '<label>Compare against (optional)' +
      '<input type="file" accept="image/png,image/jpeg" data-rule-image="1"></label>' +
      (imageName ? `<div class="rm-hint">Chosen: ${escape(imageName)}</div>` : '') +
      (d.referenceImage
        ? '<label class="cpmodal-wait"><input type="checkbox" data-rule-image-remove="1"> Remove the attached reference image</label>'
        : '') +
      '<div class="rm-error" data-rule-error="1"></div>' +
      '<div class="cpmodal-actions">' +
      '<button class="cpmodal-cancel" data-rule-cancel="1">Cancel</button>' +
      '<button class="cpmodal-save" data-rule-save="1">Save check</button>' +
      '</div></div></div>'
  }

  root.DEV_CHAT_CHECKPOINT_UI = {
    emptyDraft, draftFromStep, addCondition, addGroup, addArrayTest, addWhere, addCheck, removeAt, setAt, getAt, applyInput,
    toBody, variablesOf, renderRuleModal, escape,
    setForEach, clearForEach, setForEachList, itemVariables,
    VALUE_OPS, PAGE_KINDS, ELEMENT_KINDS, CARD_KINDS, QUANTIFIERS
  }
})(globalThis)
