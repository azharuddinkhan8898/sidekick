// plugins/sidekick/cli/init/update.js
// A marked config.js (one `sidekick init` wrote) gains the blocks of the fields it lacks, commented out, and
// nothing else changes (spec §6.6): values, extra comments, `process.env` reads and `require`s stay byte for
// byte. Blocks are found by their anchor, `// <field> — `; a deleted or renamed anchor counts as missing.
// Placement is by indentation, relative to what is in the file, so a reformatted file works too.
'use strict'
const { childrenOf, keyOf } = require('./schema')
const { markerOf, inline, keyText, normaliseStyle, ANCHOR } = require('./render')

const leading = (line) => line.match(/^\s*/)[0]
// The file's string quotes, from its first quoted value, so an inserted example matches what is there.
const inferQuote = (lines) => {
  for (const l of lines) {
    const m = l.match(/^\s*['"]?[\w$-]+['"]?\s*:\s*(['"])/)
    if (m) return m[1] === '"' ? 'double' : 'single'
  }
  return null
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Where the block starting at `at` ends (exclusive): the next anchor at its indent or less, or the closing
// brace of the object it sits in. Trailing blank lines belong to the gap, not the block.
function blockEnd(lines, at) {
  const own = leading(lines[at]).length
  let j = at + 1
  for (; j < lines.length; j += 1) {
    const line = lines[j]
    if (!line.trim()) continue
    const ind = leading(line).length
    if (ANCHOR.test(line) && ind <= own) break
    if (/^[}\]]/.test(line.trim()) && ind < own) break
  }
  while (j - 1 > at && !lines[j - 1].trim()) j -= 1
  return j
}

// The `key: {` line between `from` and `to` (bare, single- or double-quoted key), or -1.
function openingLine(lines, key, from, to) {
  const k = escapeRe(key)
  const re = new RegExp(`^\\s*(?:${k}|'${k}'|"${k}")\\s*:\\s*\\{\\s*$`)
  for (let i = Math.max(0, from); i < Math.min(to, lines.length); i += 1) if (re.test(lines[i])) return i
  return -1
}

// The line closing the object opened at `open`: the first `}` at its indent or less.
function closingLine(lines, open) {
  const own = leading(lines[open]).length
  for (let j = open + 1; j < lines.length; j += 1) if (lines[j].trim().startsWith('}') && leading(lines[j]).length <= own) return j
  return lines.length
}

function update(text, { config, style = {} } = {}) {
  if (!markerOf(text)) {
    throw new Error('[sidekick] .sidekick/config.js was not written by `sidekick init` (no @sidekick-init marker) — use `sidekick init --suggest`, which leaves it untouched')
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const quote = inferQuote(lines)
  const s = normaliseStyle({ ...(quote ? { quote } : {}), ...style })
  const top = lines.findIndex((l) => /^module\.exports\s*=\s*\{\s*$/.test(l))
  if (top < 0) throw new Error('[sidekick] .sidekick/config.js has no `module.exports = {` line to add fields under — use `sidekick init --suggest`')
  const firstAnchor = lines.find((l, i) => i > top && ANCHOR.test(l))
  const unit = firstAnchor && leading(firstAnchor) ? leading(firstAnchor) : s.unit
  const inserted = []
  const skipped = []

  const anchors = () => {
    const map = new Map()
    lines.forEach((l, i) => {
      const m = l.match(ANCHOR)
      if (m && !map.has(m[2])) map.set(m[2], i)
    })
    return map
  }

  // One object: each missing child goes after the nearest anchored sibling before it, else before the nearest
  // after it, else under the object's opening line (`open()`). Top-level blocks keep their blank-line gaps.
  function fill(parent, label, topLevel, open) {
    const kids = childrenOf(parent)
    const nameOf = (f) => (label ? `${label}.${keyOf(f.path)}` : keyOf(f.path))
    kids.forEach((f, idx) => {
      const name = nameOf(f)
      const found = anchors()
      if (found.has(name)) return
      const before = kids.slice(0, idx).reverse().map(nameOf).find((n) => found.has(n))
      const after = kids.slice(idx + 1).map(nameOf).find((n) => found.has(n))
      let at
      let pad
      if (before) {
        const b = found.get(before)
        at = blockEnd(lines, b)
        pad = leading(lines[b])
      } else if (after) {
        at = found.get(after)
        pad = leading(lines[at])
      } else {
        const o = open()
        // No `key: {` line of its own (an env written on one line): named once, by the object, never by the
        // fields it may already set. A child object of one already named is part of it.
        if (o < 0) {
          if (!skipped.some((p) => label === p || label.startsWith(`${p}.`))) skipped.push(label)
          return
        }
        at = o + 1
        pad = leading(lines[o]) + unit
      }
      const key = keyOf(f.path)
      const block = [`${pad}// ${name} — ${f.comment[0]}`, ...f.comment.slice(1).map((c) => `${pad}// ${c}`), `${pad}// ${keyText(key, s)}: ${inline(f.example, s, name)},`]
      lines.splice(at, 0, ...(topLevel && before ? ['', ...block] : topLevel && after ? [...block, ''] : block))
      inserted.push(name)
    })
  }

  fill('', '', true, () => top)
  const envsOpen = () => openingLine(lines, 'envs', top + 1, lines.length)
  for (const [envName, env] of Object.entries((config && config.envs) || {})) {
    const envOpen = () => {
      const e = envsOpen()
      return e < 0 ? -1 : openingLine(lines, envName, e + 1, closingLine(lines, e))
    }
    fill('envs.*', `envs.${envName}`, false, envOpen)
    if (env && env.devServer && typeof env.devServer === 'object') {
      fill('envs.*.devServer', `envs.${envName}.devServer`, false, () => {
        const e = envOpen()
        return e < 0 ? -1 : openingLine(lines, 'devServer', e + 1, closingLine(lines, e))
      })
    }
  }
  for (const key of ['redact', 'export']) {
    if (config && config[key] && typeof config[key] === 'object') fill(key, key, false, () => openingLine(lines, key, top + 1, lines.length))
  }
  return { text: lines.join(eol), inserted, skipped }
}

module.exports = { update, blockEnd }
