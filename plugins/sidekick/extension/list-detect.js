// plugins/sidekick/extension/list-detect.js
// Finding a repeated list on the page from one picked card, for a "for each" check (Plan 11, spec §7.1
// step 1), and selectors for elements relative to a card.
//
// From the clicked element up to <body>, a *level* is a node whose parent has two or more visible
// children built the same way (alike: same tag, and the same test id, a shared class, or no class on
// either). The narrowest level is the guess; Wider and Narrower step through the others. Each level gets
// selectors that match every one of its cards — replay finds them again with the first that matches
// anything, and counts only the visible ones (bridge/list-exec.js).
//
// Loads after selectors.js (it reuses pathFor and candidatesFor) and before panel.js.
;(function (root) {
  'use strict'

  const MAX_PATH_PARTS = 6
  const attr = (el, name) => (el && el.getAttribute ? el.getAttribute(name) : null) || ''
  const testIdAttr = () => (root.DEV_CHAT_SESSION_CONFIG && root.DEV_CHAT_SESSION_CONFIG.testIdAttribute) || 'data-testid'
  const cssEscape = (value) => (root.CSS && root.CSS.escape ? root.CSS.escape(value) : String(value).replace(/[^\w-]/g, (c) => `\\${c}`))
  const quoted = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')

  // styled-components and friends: a hashed class can differ between a local and a staging build, so a
  // list selector built on one would find nothing on the other (ruling 12).
  function looksGenerated(className) {
    const c = String(className)
    if (/^(sc-|css-|jsx-)/i.test(c) || /-sc-/.test(c)) return true
    return /^[A-Za-z]{5,8}$/.test(c) && /[a-z]/.test(c) && /[A-Z]/.test(c)
  }

  const classesOf = (el) => Array.from((el && el.classList) || [])

  function alike(a, b) {
    if (!a || !b || a.tagName !== b.tagName) return false
    const attrName = testIdAttr()
    const ta = attr(a, attrName)
    const tb = attr(b, attrName)
    if (ta && ta === tb) return true
    // Different test ids don't rule a pair out: a list often stamps each card with its own
    // (`test-TODO-1001`, a board page), so shared classes decide, as they do with none.
    const ca = classesOf(a)
    const cb = classesOf(b)
    if (!ca.length && !cb.length) return true
    return ca.some((c) => cb.includes(c))
  }

  function isVisible(el) {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false
    const view = el.ownerDocument && el.ownerDocument.defaultView
    return !view || view.getComputedStyle(el).visibility !== 'hidden'
  }

  function countOf(scope, css) {
    try {
      return scope.querySelectorAll(css).length
    } catch {
      return -1
    }
  }

  function matchesAll(doc, css, items) {
    try {
      const matched = Array.from(doc.querySelectorAll(css))
      return items.every((el) => matched.includes(el))
    } catch {
      return false
    }
  }

  // The container's own name when it has a unique one, else its DOM path.
  function anchorOf(container, doc) {
    const attrName = testIdAttr()
    const testId = attr(container, attrName)
    if (testId) {
      const css = `[${attrName}="${quoted(testId)}"]`
      if (countOf(doc, css) === 1) return css
    }
    if (container.id) {
      const css = `#${cssEscape(container.id)}`
      if (countOf(doc, css) === 1) return css
    }
    return root.DEV_CHAT_SELECTORS.pathFor(container, doc)
  }

  // The longest common prefix of the values, cut back to its last separator, or '' when that leaves fewer
  // than two characters.
  function sharedStem(values) {
    let prefix = values[0]
    for (const v of values) while (!v.startsWith(prefix)) prefix = prefix.slice(0, -1)
    const cut = Math.max(prefix.lastIndexOf('-'), prefix.lastIndexOf('_'), prefix.lastIndexOf('.'), prefix.lastIndexOf(':'))
    const stem = cut >= 0 ? prefix.slice(0, cut + 1) : ''
    return stem.length >= 2 ? stem : ''
  }

  // The clicked element's own repeated children, if it has some: the largest set of visible children
  // alike to one another.
  function inwardItems(el) {
    const children = Array.from((el && el.children) || []).filter(isVisible)
    let best = []
    for (const child of children) {
      const group = children.filter((other) => alike(child, other))
      if (group.length > best.length) best = group
    }
    return best.length >= 2 ? best : []
  }

  function levelFor(node, items, doc) {
    const container = node.parentElement
    const tag = String(node.tagName).toLowerCase()
    const anchor = anchorOf(container, doc)
    const attrName = testIdAttr()
    const out = []
    const testIds = items.map((el) => attr(el, attrName))
    if (testIds[0] && testIds.every((t) => t === testIds[0])) out.push({ kind: 'testid', css: `${anchor} > [${attrName}="${quoted(testIds[0])}"]` })
    else if (testIds.every(Boolean)) {
      // Per-card test ids with a shared stem (`todo-card-TASK-`): the stem names the list on any account.
      const prefix = sharedStem(testIds)
      if (prefix) out.push({ kind: 'testid', css: `${anchor} > [${attrName}^="${quoted(prefix)}"]` })
    }
    const shared = classesOf(items[0]).filter((c) => !looksGenerated(c) && items.every((el) => classesOf(el).includes(c)))
    if (shared.length) {
      // As few shared classes as name the list as precisely as all of them would: Tailwind items share a
      // dozen utilities, and every one of them in the selector made it longer than the bridge keeps (a tab
      // bar's class selector can easily run past 300 characters).
      const base = `${anchor} > ${tag}`
      const withClasses = (list) => `${base}${list.map((c) => `.${cssEscape(c)}`).join('')}`
      const precise = countOf(doc, withClasses(shared))
      let picked = []
      for (const c of shared) {
        picked = [...picked, c]
        if (countOf(doc, withClasses(picked)) === precise) break
      }
      out.push({ kind: 'css', css: withClasses(picked) })
    }
    out.push({ kind: 'path', css: `${anchor} > ${tag}` })
    const seen = new Set()
    const candidates = out.filter((c) => {
      if (seen.has(c.css) || !matchesAll(doc, c.css, items)) return false
      seen.add(c.css)
      return true
    })
    return { container, items, candidates, count: items.length, tag }
  }

  // Levels run narrowest first: the clicked element's own repeated children (looking inwards), then the
  // element and each ancestor that repeats. The default is the narrowest level a test id names (one shared
  // test id, or a shared stem like `todo-card-TASK-`), else the level with the most items (the narrowest on a
  // tie). Narrowest alone lost on Tailwind cards: a card's header and body share `flex`, so they look
  // like a list of 2, and most elements inside such a card would default to that pair.
  function defaultLevel(levels) {
    const named = levels.findIndex((level) => level.candidates.some((c) => c.kind === 'testid'))
    if (named >= 0) return named
    let best = 0
    levels.forEach((level, i) => { if (level.count > levels[best].count) best = i })
    return best
  }

  function detect(el, doc) {
    const levels = []
    const body = doc && doc.body
    const inner = el && el !== body ? inwardItems(el) : []
    if (inner.length) {
      const level = levelFor(inner[0], inner, doc)
      if (level.candidates.length) levels.push(level)
    }
    let node = el
    while (node && node !== body && node.parentElement) {
      const items = Array.from(node.parentElement.children).filter((child) => alike(child, node) && isVisible(child))
      if (items.length >= 2 && items.includes(node)) {
        const level = levelFor(node, items, doc)
        if (level.candidates.length) levels.push(level)
      }
      node = node.parentElement
    }
    return { levels, index: defaultLevel(levels) }
  }

  // Approximations of getByRole and getByText({ exact: true }) inside one card: the isolated world has no
  // accessibility tree, so the role and name come from selectors.js's own reading, and text matches only
  // the innermost element whose whole text it is.
  const squash = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  const roleCount = (card, c) => Array.from(card.querySelectorAll('*'))
    .filter((e) => root.DEV_CHAT_SELECTORS.roleOf(e) === c.role && root.DEV_CHAT_SELECTORS.nameOf(e) === c.name).length
  const textCount = (card, text) => Array.from(card.querySelectorAll('*'))
    .filter((e) => squash(e.innerText) === text && !Array.from(e.children).some((child) => squash(child.innerText) === text)).length

  // An element inside a card, found again inside every card: no id (an id names one card only), and a
  // path that starts at the card (`:scope > …`).
  function candidatesWithin(el, card) {
    const out = []
    const attrName = testIdAttr()
    const testId = attr(el, attrName)
    if (testId) {
      const css = `[${attrName}="${quoted(testId)}"]`
      const n = countOf(card, css)
      out.push(n === -1 ? { kind: 'testid', css } : { kind: 'testid', css, unique: n === 1 })
    }
    const doc = el.ownerDocument
    const S = root.DEV_CHAT_SELECTORS
    // Counted inside the card, unlike candidatesFor's page-wide role and text: a card is small enough to
    // walk, and a design-system default aria-label (the same label on every Button of a UI kit) repeats
    // inside one card, which replay rejects as ambiguous. A clipped name is left uncounted.
    const counted = (c) => (c.prefix ? c : { ...c, unique: (c.kind === 'role' ? roleCount(card, c) : textCount(card, c.text)) === 1 })
    for (const c of S.candidatesFor(el, doc)) if (c.kind === 'role' || c.kind === 'text') out.push(counted(c))
    // The aria-label wins the accessible name, so the words a person sees were never a candidate.
    const visible = String(el.innerText || '').replace(/\s+/g, ' ').trim()
    if (visible && visible.length <= S.MAX_TEXT && visible !== S.nameOf(el)) out.push(counted({ kind: 'text', text: visible }))
    const parts = []
    let node = el
    while (node && node !== card && node.parentElement && parts.length < MAX_PATH_PARTS) {
      const parent = node.parentElement
      const tag = String(node.tagName).toLowerCase()
      const siblings = Array.from(parent.children).filter((c) => c.tagName === node.tagName)
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag)
      node = parent
    }
    if (node === card && parts.length) {
      const css = `:scope > ${parts.join(' > ')}`
      const n = countOf(card, css)
      out.push(n === -1 ? { kind: 'path', css } : { kind: 'path', css, unique: n === 1 })
    }
    // The row was clicked itself (a tab bar's button): nothing inside it is the control, the row is.
    if (el === card) out.unshift({ kind: 'css', css: ':scope', unique: true })
    return out
  }

  // A control is "found again inside every card", so one that no other row has was read off the clicked
  // row's own content (a tab's label) and can only ever find that row: counted as not unique.
  function countIn(row, c) {
    if (c.kind === 'role') return roleCount(row, c)
    if (c.kind === 'text') return c.prefix ? -1 : textCount(row, c.text)
    return c.css ? countOf(row, c.css) : -1
  }
  function acrossRows(candidates, rows, row) {
    const others = rows.filter((r) => r !== row)
    if (!others.length) return candidates
    return candidates.map((c) => (c.css === ':scope' || !others.every((r) => countIn(r, c) === 0) ? c : { ...c, unique: false }))
  }

  // Plan 12: the attributes a card can pair on — its own id and data-*, never Sidekick's data-dc-* stamps
  // and never a child's. The same rules as bridge/pairing.js cleanCardAttrs (a test runs both on one input).
  const PAIR_ATTR = /^data-[a-z0-9][a-z0-9_.-]{0,62}$/
  const MAX_CARD_ATTRS = 12
  const MAX_ATTR_VALUE = 200
  function pairAttrs(el) {
    const out = {}
    if (!el || !el.attributes) return out
    for (const { name, value } of Array.from(el.attributes)) {
      if (Object.keys(out).length >= MAX_CARD_ATTRS) break
      if (!(name === 'id' || (PAIR_ATTR.test(name) && !name.startsWith('data-dc-'))) || !value) continue
      out[name] = String(value).slice(0, MAX_ATTR_VALUE)
    }
    return out
  }

  // Plan 18 ruling 6: the list an action happened in, kept with the step so the save card can make it
  // "act on the row whose … matches" after the page has moved on. Each level: its selectors and count, the
  // clicked row's position, every row's text lines and pairing attributes, and the clicked element's
  // selectors inside its row. Bounded like bridge/rules.js normaliseListHint, which clips it again: the
  // narrowest 3 levels (the default kept), 200 rows, 12 lines of 200. Lines are normalised exactly as
  // bridge/row-match.js rowLinesOf does (a test runs both on one page); a row cut short is `clipped`.
  const HINT_LEVELS = 3
  const HINT_ROWS = 200
  const HINT_LINES = 12
  const HINT_LINE = 200
  const allLines = (text) => String(text == null ? '' : text).split('\n')
    .map((line) => line.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()).filter(Boolean)
  function rowOf(item) {
    const lines = allLines(item.innerText)
    const clipped = lines.length > HINT_LINES || lines.some((line) => line.length > HINT_LINE)
    return { lines: lines.slice(0, HINT_LINES).map((line) => line.slice(0, HINT_LINE)), attrs: pairAttrs(item), ...(clipped ? { clipped: true } : {}) }
  }

  // A container whose test id repeats (a todo app: one data-testid="todos-list" per section, and a
  // different number of sections per tab) is one list to an item step: which row is settled by its text,
  // so the shared test id names every section's rows, where anchorOf's path named one section by position.
  // Item steps only — a For each list pairs its own section's cards.
  function spanning(level, doc) {
    const attrName = testIdAttr()
    const testId = attr(level.container, attrName)
    if (!testId) return null
    const spans = countOf(doc, `[${attrName}="${quoted(testId)}"]`)
    if (spans < 2) return null
    const css = `[${attrName}="${quoted(testId)}"] > ${level.tag}`
    const items = Array.from(doc.querySelectorAll(css)).filter(isVisible)
    if (!level.items.every((item) => items.includes(item))) return null
    return { candidate: { kind: 'testid', css, spans }, items }
  }

  function rowHint(el, doc) {
    if (!el) return null
    const found = detect(el, doc)
    if (!found.levels.length) return null
    let picks = found.levels.map((_, i) => i).slice(0, HINT_LEVELS)
    if (!picks.includes(found.index)) picks = [...picks.slice(0, HINT_LEVELS - 1), found.index]
    const levels = picks.map((i) => {
      const level = found.levels[i]
      const span = spanning(level, doc)
      const items = span ? span.items : level.items
      const index = items.findIndex((item) => item === el || item.contains(el))
      const row = index >= 0 ? items[index] : null
      return {
        candidates: span ? [span.candidate, ...level.candidates] : level.candidates, count: items.length, tag: level.tag,
        index: index >= 0 ? index : null,
        rows: items.slice(0, HINT_ROWS).map(rowOf),
        control: { candidates: row ? acrossRows(candidatesWithin(el, row), items, row) : [] }
      }
    })
    return { levels, level: picks.indexOf(found.index) }
  }

  root.DEV_CHAT_LIST = { detect, candidatesWithin, looksGenerated, alike, isVisible, pairAttrs, rowHint }
})(globalThis)
