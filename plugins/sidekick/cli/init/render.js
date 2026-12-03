// plugins/sidekick/cli/init/render.js
// (answers, schema, style) → the text of .sidekick/config.js (spec §6.5). Every schema field appears: a set
// one with its value, the rest commented out showing an example, each under its anchor
// `// <field> — <what it does>` — the line update.js finds blocks by. Pure: no fs, no clock.
'use strict'
const { childrenOf, keyOf } = require('./schema')
const { VERSION } = require('../../bridge/version')

const MARKER_VERSION = 1
const MARKER = /^\/\/ @sidekick-init (\d+) — written by `sidekick init` \(Sidekick ([^)\s]+)\)\.$/
const ANCHOR = /^(\s*)\/\/ (\S+) — /
const DEFAULT_STYLE = { quote: 'single', indent: 2, semi: false, trailingComma: 'none' }
const IDENT = /^[A-Za-z_$][\w$]*$/
// An env name is part of every anchor in its block (`envs.<name>.url`), so it stays one token.
const ENV_NAME = /^[A-Za-z0-9_-]+$/
const MAX_LINE = 100

function normaliseStyle(style = {}) {
  const s = { ...DEFAULT_STYLE, ...style }
  if (s.quote !== 'single' && s.quote !== 'double') throw new Error(`[sidekick] style.quote must be 'single' or 'double' (got ${JSON.stringify(s.quote)})`)
  if (s.indent !== 'tab' && !(Number.isInteger(s.indent) && s.indent >= 1 && s.indent <= 8)) throw new Error(`[sidekick] style.indent must be 1–8 or 'tab' (got ${JSON.stringify(s.indent)})`)
  if (typeof s.semi !== 'boolean') throw new Error('[sidekick] style.semi must be true or false')
  if (s.trailingComma !== 'none' && s.trailingComma !== 'all') throw new Error("[sidekick] style.trailingComma must be 'none' or 'all'")
  return { ...s, unit: s.indent === 'tab' ? '\t' : ' '.repeat(s.indent) }
}

function header(version) {
  return [
    "// Sidekick's description of this project, read by `sidekick launch`. `sidekick init --fields` explains every field.",
    `// @sidekick-init ${MARKER_VERSION} — written by \`sidekick init\` (Sidekick ${version}).`,
    '// Re-running /sidekick:init adds the fields this file lacks, commented out; it never changes a value you set.',
    '// Paths are relative to this .sidekick/ folder, except export.dir, which is relative to the project root.'
  ]
}

function quoted(text, style) {
  const q = style.quote === 'double' ? '"' : "'"
  const body = String(text).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').split(q).join(`\\${q}`)
  return `${q}${body}${q}`
}

const keyText = (key, style) => (IDENT.test(key) ? key : quoted(key, style))

function inline(value, style, where) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map((v) => inline(v, style, where)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    return entries.length ? `{ ${entries.map(([k, v]) => `${keyText(k, style)}: ${inline(v, style, `${where}.${k}`)}`).join(', ')} }` : '{}'
  }
  if (typeof value === 'string') return quoted(value, style)
  if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') return String(value)
  throw new Error(`[sidekick] init cannot write ${where} (${typeof value}) — config.js holds plain values only`)
}

// A set leaf: one line, or an array with one item per line when the line would be long.
function leafLines(pad, key, value, style, comma, where) {
  const one = `${pad}${keyText(key, style)}: ${inline(value, style, where)}${comma}`
  if (one.length <= MAX_LINE || !Array.isArray(value) || !value.length) return [one]
  const inner = pad + style.unit
  const last = value.length - 1
  return [
    `${pad}${keyText(key, style)}: [`,
    ...value.map((v, i) => `${inner}${inline(v, style, where)}${i < last || style.trailingComma === 'all' ? ',' : ''}`),
    `${pad}]${comma}`
  ]
}

const has = (obj, key) => Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined

// The members of one object as lines. `parent` is its schema path ('' / 'envs.*' / 'envs.*.devServer'),
// `label` the anchor prefix with the real env name ('' / 'envs.local' / 'envs.local.devServer').
function members(obj, parent, label, depth, style) {
  const pad = style.unit.repeat(depth)
  const items = childrenOf(parent).map((f) => {
    const key = keyOf(f.path)
    const name = label ? `${label}.${key}` : key
    const comment = [`${pad}// ${name} — ${f.comment[0]}`, ...f.comment.slice(1).map((c) => `${pad}// ${c}`)]
    if (!has(obj, key)) return { set: false, comment, body: () => [`${pad}// ${keyText(key, style)}: ${inline(f.example, style, name)},`] }
    const value = obj[key]
    if (f.path === 'envs') return { set: true, comment, body: (comma) => envsLines(value, pad, depth, style, comma) }
    if (childrenOf(f.path).length) {
      return { set: true, comment, body: (comma) => [`${pad}${keyText(key, style)}: {`, ...members(value, f.path, name, depth + 1, style), `${pad}}${comma}`] }
    }
    return { set: true, comment, body: (comma) => leafLines(pad, key, value, style, comma, name) }
  })
  const lines = []
  items.forEach((item, i) => {
    const laterSet = items.slice(i + 1).some((x) => x.set)
    const comma = item.set && (laterSet || style.trailingComma === 'all') ? ',' : ''
    if (depth === 1 && i > 0) lines.push('')
    lines.push(...item.comment, ...item.body(comma))
  })
  return lines
}

function envsLines(envs, pad, depth, style, comma) {
  const names = Object.keys(envs)
  const inner = style.unit.repeat(depth + 1)
  const lines = [`${pad}envs: {`]
  names.forEach((envName, i) => {
    if (!ENV_NAME.test(envName)) throw new Error(`[sidekick] init writes env names of letters, digits, - and _ only (got "${envName}")`)
    const more = i < names.length - 1 || style.trailingComma === 'all' ? ',' : ''
    lines.push(`${inner}${keyText(envName, style)}: {`, ...members(envs[envName], 'envs.*', `envs.${envName}`, depth + 2, style), `${inner}}${more}`)
  })
  lines.push(`${pad}}${comma}`)
  return lines
}

function render(config, { style = {}, version = VERSION } = {}) {
  const s = normaliseStyle(style)
  return [...header(version), 'module.exports = {', ...members(config, '', '', 1, s), `}${s.semi ? ';' : ''}`, ''].join('\n')
}

function markerOf(text) {
  for (const line of String(text).split('\n').slice(0, 4)) {
    const m = line.replace(/\r$/, '').match(MARKER)
    if (m) return { markerVersion: Number(m[1]), sidekickVersion: m[2] }
  }
  return null
}

module.exports = { render, markerOf, inline, quoted, keyText, normaliseStyle, MARKER, ANCHOR, DEFAULT_STYLE, ENV_NAME, MARKER_VERSION }
