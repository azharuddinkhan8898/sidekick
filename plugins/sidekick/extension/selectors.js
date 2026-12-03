// plugins/sidekick/extension/selectors.js
// Turning a live DOM node into a ranked list of ways to find it again.
//
// This is the record-time half of the selector story; bridge/selector-rank.js is the decide-time
// half. They are deliberately separate files in separate processes: deriving candidates needs a DOM
// and cannot be require()d from Node, while ordering them needs to happen in the launcher and the
// exporter, which have no DOM. The shared thing is the candidate *shape*, documented in both.
//
// The rule throughout: record what is true, including inconvenient truths. A testid that already
// matches six nodes is recorded as `unique: false` rather than dropped, because "this selector was
// never good" and "the page changed since" are different diagnoses and the report has to be able to
// tell them apart.
;(function (root) {
  'use strict'

  const MAX_TEXT = 60 // an accessible name long enough to identify a control, short enough to read
  const MAX_FIELD = 40
  const MAX_PATH_PARTS = 6 // same bound as capture.js's selectorFor, for the same reason

  // Implicit ARIA roles, only for the tags flows commonly click. A wrong role produces a
  // candidate that fails to resolve and gets skipped, so the cost of a gap is one wasted attempt —
  // but a *guess* that resolves to the wrong node would be silent, so the table stays small.
  const ROLE_BY_TAG = { button: 'button', a: 'link', select: 'combobox', textarea: 'textbox' }
  const ROLE_BY_INPUT_TYPE = {
    checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button'
  }

  const tagOf = (el) => String(el && el.tagName ? el.tagName : '').toLowerCase()
  const attr = (el, name) => (el && el.getAttribute ? el.getAttribute(name) : null) || ''

  const clip = (value, max) => {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
    return text.length > max ? text.slice(0, max) : text
  }

  function roleOf(el) {
    const explicit = attr(el, 'role')
    if (explicit) return explicit
    const tag = tagOf(el)
    if (tag === 'input') {
      const type = String(attr(el, 'type') || 'text').toLowerCase()
      return ROLE_BY_INPUT_TYPE[type] || 'textbox'
    }
    return ROLE_BY_TAG[tag] || ''
  }

  // Close enough to an accessible name for `getByRole(role, { name })` to find the node, without
  // implementing the accessible-name algorithm. aria-label first because when it is present it is
  // the name; inner text next because that is what a human would say.
  const rawNameOf = (el) =>
    clip(attr(el, 'aria-label') || (el && el.innerText) || attr(el, 'title') || attr(el, 'placeholder'), Infinity)
  const nameOf = (el) => clip(rawNameOf(el), MAX_TEXT)

  // What to call this input in a report row and, on export, in its env-var name. Not a selector.
  const fieldNameFor = (el) =>
    clip(attr(el, 'name') || attr(el, 'aria-label') || (el && el.id) || attr(el, 'placeholder') || tagOf(el), MAX_FIELD)

  function pathFor(el, doc) {
    const parts = []
    const body = doc && doc.body
    let node = el
    while (node && node.nodeType === 1 && parts.length < MAX_PATH_PARTS && node !== body) {
      const tag = tagOf(node)
      const parent = node.parentElement
      if (!parent) {
        parts.unshift(tag)
        break
      }
      const siblings = Array.from(parent.children || []).filter((c) => c.tagName === node.tagName)
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag)
      node = parent
    }
    return parts.join(' > ')
  }

  // -1 means the engine refused the selector — a malformed id, most likely. Distinguished from 0 so
  // the caller can omit `unique` entirely rather than claim `false`.
  function countOf(doc, css) {
    try {
      return doc.querySelectorAll(css).length
    } catch {
      return -1
    }
  }

  // Whether two candidate lists plausibly name the same element — used to decide whether an Alt+click
  // is re-visiting an element that already has a checkpoint recorded against it, rather than a
  // different element that happens to look similar. Field-wise equality, restated from
  // bridge/selector-rank.js's `sameCandidate`: a content script cannot require() the bridge, so the
  // identity rule is duplicated here rather than imported, the same way record-ui.js restates
  // bridge/asserts.js's vocabulary.
  //
  // testid and id are checked first and, if either side offers one, are the only signal trusted — they
  // are stable identifiers by construction. Only when neither side has one does the comparison fall
  // back to role/text/path, which is the one place this can misfire: two structurally identical rows
  // in a repeated list (a "Remove" button on every cart line, say) can share a role and accessible
  // name, and would be read as the same element. There is no better signal available client-side, so
  // that risk is accepted rather than hidden — it means at most a false "this was already annotated"
  // on an untagged, repeated control, never a missed match on anything with a testid or id.
  const STRONG_KINDS = ['testid', 'id']

  const sameCandidate = (a, b) => Boolean(a && b) &&
    a.kind === b.kind && a.css === b.css && a.role === b.role && a.name === b.name && a.text === b.text

  const anyMatch = (as, bs) => as.some((ca) => bs.some((cb) => sameCandidate(ca, cb)))

  function sameElement(a, b) {
    const as = Array.isArray(a) ? a : []
    const bs = Array.isArray(b) ? b : []
    const strongA = as.filter((c) => c && STRONG_KINDS.includes(c.kind))
    const strongB = bs.filter((c) => c && STRONG_KINDS.includes(c.kind))
    if (strongA.length || strongB.length) return anyMatch(strongA, strongB)
    return anyMatch(as, bs)
  }

  // Every checkpoint already recorded against this element, in step order.
  //
  // Plural on purpose. One element is legitimately checked several times in a flow — the cart total
  // before adding an item and again after it is the same node read at two different moments — and because a
  // checkpoint's position among the steps is what fixes *when* it runs, those have to be separate
  // steps rather than one step edited twice. The panel offers this list for editing and adds a new
  // check by default; see the checkpoint modal.
  // A rule checkpoint (Plan 10) has no target of its own: it is "on" an element when one of its checks,
  // under then or otherwise, is about that element.
  // A for-each check (Plan 11) is "on" an element inside one of its cards: `el` is the picked node and
  // `doc` the page, because its list selectors match every card rather than naming one element.
  function insideList(step, el, doc) {
    if (!el || !doc) return false
    return ((step.forEach.list && step.forEach.list.candidates) || []).some((candidate) => {
      try {
        return Array.from(doc.querySelectorAll(candidate.css)).some((card) => card === el || (card.contains && card.contains(el)))
      } catch {
        return false
      }
    })
  }

  function checkpointsOn(steps, candidates, { el, doc } = {}) {
    const list = Array.isArray(steps) ? steps : []
    const subjectsOf = (step) => [...(step.then || []), ...(step.otherwise || [])]
      .filter((check) => check && check.subject && check.subject.kind === 'element')
      .map((check) => (check.subject.target && check.subject.target.candidates) || [])
    return list.filter((step) => step && step.verb === 'checkpoint' && (step.forEach ? insideList(step, el, doc) : Array.isArray(step.then)
      ? subjectsOf(step).some((subject) => sameElement(subject, candidates))
      : sameElement((step.target && step.target.candidates) || [], candidates)))
  }

  function candidatesFor(el, doc) {
    if (!el) return []
    const out = []
    // Only CSS-shaped candidates get a count. role and text would need the accessibility tree, which
    // the isolated world does not have, so they carry no `unique` at all — see selector-rank.
    const withUnique = (kind, css) => {
      const n = countOf(doc, css)
      return n === -1 ? { kind, css } : { kind, css, unique: n === 1 }
    }

    const testIdAttr = (root.DEV_CHAT_SESSION_CONFIG && root.DEV_CHAT_SESSION_CONFIG.testIdAttribute) || 'data-testid'
    const testId = attr(el, testIdAttr)
    if (testId) out.push(withUnique('testid', `[${testIdAttr}="${testId}"]`))
    if (el.id) out.push(withUnique('id', `#${el.id}`))

    const role = roleOf(el)
    const name = nameOf(el)
    // A clipped name is only the start of the element's text, and replay matches text exactly — so
    // unmarked, it is a candidate that can never resolve. `prefix` tells replay and export to match it
    // as an anchored prefix instead. Absent, not false, when the name fits.
    const clipped = name.length < rawNameOf(el).length ? { prefix: true } : {}
    if (role && name) out.push({ kind: 'role', role, name, ...clipped })
    if (name) out.push({ kind: 'text', text: name, ...clipped })

    const domPath = pathFor(el, doc)
    if (domPath) out.push(withUnique('path', domPath))

    return out
  }

  root.DEV_CHAT_SELECTORS = {
    candidatesFor, fieldNameFor, pathFor, roleOf, nameOf, sameElement, checkpointsOn,
    ROLE_BY_TAG, ROLE_BY_INPUT_TYPE, MAX_TEXT, MAX_PATH_PARTS
  }
})(globalThis)
