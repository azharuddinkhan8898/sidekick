// Stylesheets back where Plan 14's recorder left `@sheet:<hash>` (ruling 9). The five places are the ones
// extension/replay-rules.js `sheetSlots` writes: a full snapshot's _cssText, a mutation's added trees and
// attribute changes, a CSS hot update's text (an added text node, a texts[] change), and an adopted sheet.
const REF = /^@sheet:([0-9a-f]{32})$/

// `sheets` comes with its fonts already rewritten (Plan 15b); `rewrite` is for the CSS that was never a sheet
// reference: a small <style>'s inline _cssText and an adopted sheet's inline rules.
export function restoreSheets(events, sheets, { rewrite = (text) => text } = {}) {
  const missing = new Set()
  const textOf = (hash) => {
    if (sheets.has(hash)) return sheets.get(hash)
    missing.add(hash)
    return ''
  }
  const restore = (value) => {
    const m = typeof value === 'string' ? REF.exec(value) : null
    return m ? textOf(m[1]) : value
  }
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.attributes && typeof node.attributes._cssText === 'string') {
      const css = node.attributes._cssText
      node.attributes._cssText = REF.test(css) ? restore(css) : rewrite(css)
    }
    if (node.type === 3 && typeof node.textContent === 'string') node.textContent = restore(node.textContent)
    if (Array.isArray(node.childNodes)) node.childNodes.forEach(walk)
  }
  for (const event of events || []) {
    const data = event && event.data
    if (!data) continue
    if (event.type === 2) walk(data.node)
    if (event.type === 3 && data.source === 0) {
      for (const add of data.adds || []) walk(add && add.node)
      for (const change of data.attributes || []) walk(change)
      for (const t of data.texts || []) if (t) t.value = restore(t.value)
    }
    if (event.type === 3 && data.source === 15) {
      for (const style of data.styles || []) {
        if (style && typeof style._sheet !== 'string' && Array.isArray(style.rules)) {
          for (const r of style.rules) if (r && typeof r.rule === 'string') r.rule = rewrite(r.rule)
        }
        if (!style || typeof style._sheet !== 'string' || !/^[0-9a-f]{32}$/.test(style._sheet)) continue
        style.rules = splitRules(textOf(style._sheet)).map((rule) => ({ rule }))
        delete style._sheet
      }
    }
  }
  return { events, missingSheets: [...missing] }
}

// The recorder joined an adopted sheet's rules with '\n', and a rule's own text can hold newlines (@media),
// so rules are split at top-level ends: a '}' that closes depth 1, or a ';' at depth 0 (@import, @charset).
// Comments and quoted strings are skipped.
export function splitRules(text) {
  const rules = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 1
    } else if (c === '"' || c === "'") {
      for (i += 1; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i += 1
    } else if (c === '{') {
      depth += 1
    } else if (c === '}' || (c === ';' && depth === 0)) {
      if (c === '}') depth = Math.max(0, depth - 1)
      if (depth === 0) {
        const rule = text.slice(start, i + 1).trim()
        if (rule) rules.push(rule)
        start = i + 1
      }
    }
  }
  const rest = text.slice(start).trim()
  if (rest) rules.push(rest)
  return rules
}
