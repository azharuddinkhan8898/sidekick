// plugins/sidekick/extension/variable-ui.js
// The variable chooser and the API picker (Plan 10, spec §4.1), as pure string functions.
//
// Split out for the reason record-ui.js is: panel.js needs chrome.runtime and a live document, so only
// pure renderers can be tested outside a browser. Everything here interpolates either page text or the
// body of an API response the page received — the user's real data, shown on the user's own screen
// (spec §6) — so all of it is escaped. Nothing reaches the DOM unescaped.
;(function (root) {
  'use strict'

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

  // ---- the chooser -----------------------------------------------------------------------------

  function renderVariableChooser({ error } = {}) {
    return '<div class="cpmodal"><div class="cpmodal-card vpick">' +
      '<div class="cpmodal-head">Save a value as a variable</div>' +
      '<div class="vpick-sources">' +
      '<button class="vpick-source" data-var-source="page">From the page<span>Alt+click an element; its text is the value</span></button>' +
      '<button class="vpick-source" data-var-source="api">From an API call<span>A field of a response this page already received</span></button>' +
      '</div>' +
      (error ? `<div class="vpick-error">${escape(error)}</div>` : '') +
      '<div class="cpmodal-actions"><button class="cpmodal-cancel" data-var-cancel="1">Cancel</button></div>' +
      '</div></div>'
  }

  // ---- the call list -----------------------------------------------------------------------------

  const timeOf = (ts) => {
    const d = new Date(Number(ts))
    if (!Number(ts) || Number.isNaN(d.getTime())) return ''
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
  }

  // Newest first, as the bridge sends them. A call whose body was never kept (a login or token
  // response, a body that couldn't be read) is listed, greyed, with why — and can't be picked.
  function renderCallList(calls, { filter = '' } = {}) {
    const needle = String(filter || '').trim().toLowerCase()
    const shown = (Array.isArray(calls) ? calls : [])
      .filter((call) => !needle || String(call.label || '').toLowerCase().includes(needle))
    const rows = shown.map((call) => {
      const head = `<span class="vcall-label">${escape(call.label)}</span>` +
        `<span class="vcall-status">${escape(call.status)}</span>` +
        `<span class="vcall-time">${escape(timeOf(call.ts))}</span>`
      if (call.bodySkipped) {
        return `<div class="vcall skipped" title="${escape(call.bodySkipped)}">${head}` +
          `<span class="vcall-why">${escape(call.bodySkipped)}</span></div>`
      }
      return `<div class="vcall" data-call-id="${escape(call.id)}">${head}</div>`
    })
    return '<div class="vcalls">' +
      `<input class="vcall-filter" data-call-filter="1" value="${escape(filter)}" placeholder="Filter calls (path or operation)">` +
      (rows.length
        ? rows.join('')
        : `<div class="vcall-empty">${needle ? 'No call matches that filter.' : 'No API calls yet — use the page so it fetches its data, then look again.'}</div>`) +
      '</div>'
  }

  // ---- the JSON tree -----------------------------------------------------------------------------

  const FORBIDDEN = ['__proto__', 'prototype', 'constructor']
  // A key that can't be written as a dot/bracket path segment is shown but can't be picked: the bridge
  // would refuse its path.
  const pathKey = (key) => /^[^.[\]]+$/.test(key) && !FORBIDDEN.includes(key)
  const childPath = (path, key) => (path ? `${path}.${key}` : key)
  const scalarText = (value) => clip(value === undefined ? 'undefined' : JSON.stringify(value), 80)

  // Containers more than two levels deep start collapsed (array items sit at their array's level, so
  // `data.todoDetails[0].isArchived` is open from the start). Past `maxNodes` it says how many more.
  // `arraysOnly` (Plan 11): picking the API side of a for-each, where only a list can be the variable.
  function renderJsonTree(value, { expanded = new Set(), maxNodes = 400, arraysOnly = false } = {}) {
    let budget = maxNodes
    const node = (key, child, path, pickable, depth) => {
      budget -= 1
      const pick = pickable && (!arraysOnly || Array.isArray(child)) ? ` data-json-path="${escape(path)}"` : ''
      const label = `<span class="jt-key">${escape(key)}</span>`
      if (child !== null && typeof child === 'object') {
        const isArray = Array.isArray(child)
        const size = isArray ? child.length : Object.keys(child).length
        const open = depth <= 2 || expanded.has(path)
        const summary = isArray ? `[${size}]` : `{${size}}`
        return '<div class="jt-node">' +
          `<button class="jt-toggle" data-json-toggle="${escape(path)}">${open ? '▾' : '▸'}</button>` +
          `<span class="jt-pick"${pick}>${label} <span class="jt-type">${summary}</span></span>` +
          (open ? `<div class="jt-children">${children(child, path, pickable, depth)}</div>` : '') +
          '</div>'
      }
      return `<div class="jt-node"><span class="jt-pick"${pick}>${label}: <span class="jt-value">${escape(scalarText(child))}</span></span></div>`
    }
    const children = (container, path, pickable, depth) => {
      const isArray = Array.isArray(container)
      const keys = isArray ? container.map((_, i) => i) : Object.keys(container)
      const out = []
      for (let i = 0; i < keys.length; i += 1) {
        if (budget <= 0) {
          out.push(`<div class="jt-more">… ${keys.length - i} more</div>`)
          break
        }
        const key = keys[i]
        const nextPath = isArray ? `${path}[${key}]` : childPath(path, key)
        const ok = pickable && (isArray || pathKey(key))
        out.push(node(isArray ? `[${key}]` : key, container[key], nextPath, ok, isArray ? depth : depth + 1))
      }
      return out.join('')
    }
    if (value === null || typeof value !== 'object') {
      return `<div class="jtree"><span class="jt-value">${escape(scalarText(value))}</span></div>`
    }
    return `<div class="jtree">${children(value, '', true, 0)}</div>`
  }

  // ---- the capture form ---------------------------------------------------------------------------

  function renderCaptureForm({ source, path, value, params, suggestedName, error, asNumber } = {}) {
    const shown = typeof value === 'string' ? clip(value, 120) : scalarText(value)
    const paramRows = (params || []).map((p) =>
      '<label class="vcap-param">' +
      `<input type="checkbox" data-param="${escape(p.name)}"${p.on ? ' checked' : ''}> ` +
      `${escape(p.name)} = <code>${escape(clip(String(p.value), 60))}</code></label>`).join('')
    return '<div class="cpmodal"><div class="cpmodal-card vcap">' +
      '<div class="cpmodal-head">Name this variable</div>' +
      (path ? `<div class="vcap-path"><code>${escape(path)}</code></div>` : '') +
      `<div class="vcap-value">currently <code>${escape(shown)}</code></div>` +
      '<label>Name' +
      `<input data-capture-name="1" value="${escape(suggestedName)}" placeholder="isArchived"></label>` +
      (source === 'page'
        ? `<label class="cpmodal-wait"><input type="checkbox" data-capture-number="1"${asNumber ? ' checked' : ''}> Read as number ("$34.00" and "34,00 €" read as 34)</label>`
        : '') +
      (paramRows
        ? '<div class="vcap-params"><div class="vcap-params-head">Only a call with the ticked values counts. ' +
          'A ticked value must be the same on every account you replay on — untick an account\'s own id.</div>' +
          `${paramRows}</div>`
        : '') +
      (error ? `<div class="vpick-error">${escape(error)}</div>` : '') +
      '<div class="cpmodal-actions">' +
      '<button class="cpmodal-cancel" data-capture-cancel="1">Cancel</button>' +
      '<button class="cpmodal-save" data-capture-save="1">Save variable</button>' +
      '</div></div></div>'
  }

  // ---- names ------------------------------------------------------------------------------------

  const camel = (words) => words
    .map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1) : w.charAt(0).toUpperCase() + w.slice(1)))
    .join('')

  // From a field path, its last named segment (`data.todoDetails[0].is_archived` → isArchived);
  // from page text, its first few words. Unique among `taken`, with a number when it has to be.
  function suggestName(source, taken = new Set()) {
    const text = String(source == null ? '' : source).trim()
    let words
    if (text && /^[$A-Za-z0-9_.[\]-]+$/.test(text)) {
      const segments = text.replace(/^\$/, '').split(/[.[\]]/).filter((s) => s && !/^\d+$/.test(s))
      words = (segments.pop() || '').split(/[_\-]+/).filter(Boolean)
    } else {
      words = (text.match(/[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*/g) || []).slice(0, 3)
    }
    let base = camel(words).replace(/[^A-Za-z0-9_]/g, '').slice(0, 36) || 'value'
    if (/^[0-9]/.test(base)) base = `v${base}`
    if (!taken.has(base)) return base
    for (let i = 2; ; i += 1) if (!taken.has(`${base}${i}`)) return `${base}${i}`
  }

  // The value at a path the tree produced (`data.todoDetails[0].isArchived`), own properties only —
  // the bridge's values.readPath, restated for a content script.
  function valueAt(value, path) {
    let current = value
    let rest = String(path || '')
    let first = true
    while (rest) {
      const m = (first ? /^(?:([^.[\]]+)|\[(\d+)\])/ : /^(?:\.([^.[\]]+)|\[(\d+)\])/).exec(rest)
      if (!m) return undefined
      if (m[1] !== undefined) {
        if (current === null || typeof current !== 'object' || Array.isArray(current) || FORBIDDEN.includes(m[1]) ||
          !Object.prototype.hasOwnProperty.call(current, m[1])) return undefined
        current = current[m[1]]
      } else {
        const i = Number(m[2])
        if (!Array.isArray(current) || i >= current.length) return undefined
        current = current[i]
      }
      rest = rest.slice(m[0].length)
      first = false
    }
    return current
  }

  root.DEV_CHAT_VARIABLE_UI = {
    renderVariableChooser, renderCallList, renderJsonTree, renderCaptureForm, suggestName, valueAt, escape
  }
})(globalThis)
