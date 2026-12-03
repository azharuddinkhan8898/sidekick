// plugins/sidekick/cli/init/scan-files.js
// The scan's only way into a repo (spec §6.4, §3): a bounded, read-only walk, and readers. A `.env*` value
// that is not an origin, a port or a hostname never leaves envEntries(): it is dropped before any detector,
// finding or printout can hold it.
'use strict'
const fs = require('fs')
const path = require('path')

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', 'out'])
const MAX_FILE_BYTES = 1024 * 1024
const MAX_FILES = 20000
const MAX_DEPTH = 8
const SOURCE_EXT = /\.(m?[jt]sx?|cjs|html)$/
const ENV_FILE = /(^|\/)\.env(\.[\w.-]+)?$/
const TEST_FILE = /(\.|\/)(test|spec)\.[mc]?[jt]sx?$|(^|\/)(__tests__|__mocks__)\//
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/

const isTestFile = (rel) => TEST_FILE.test(rel)
const lineOf = (text, index) => text.slice(0, Math.max(0, index)).split('\n').length
const json = (text) => {
  if (text == null) return null
  try { return JSON.parse(text) } catch { return null }
}
const depsOf = (pkg) => ({ ...((pkg && pkg.dependencies) || {}), ...((pkg && pkg.devDependencies) || {}) })

// Repo-relative posix paths of every file, sorted. Skipped: build and dependency folders, dot-folders other
// than .sidekick (tooling: .vscode, .husky, .superpowers…), and a nested folder that is its own git repo.
function walk(root, { fsImpl = fs, maxFiles = MAX_FILES } = {}) {
  const files = []
  let truncated = false
  const visit = (rel, depth) => {
    let entries
    try {
      entries = fsImpl.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true })
    } catch {
      return
    }
    if (rel && entries.some((e) => e.name === '.git')) return
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      if (truncated) return
      const child = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.sidekick')) continue
        if (depth < MAX_DEPTH) visit(child, depth + 1)
      } else if (e.isFile()) {
        if (files.length >= maxFiles) { truncated = true; return }
        files.push(child)
      }
    }
  }
  visit('', 0)
  return { files, truncated }
}

function readAbsolute(file, { fsImpl = fs } = {}) {
  try {
    if (fsImpl.statSync(file).size > MAX_FILE_BYTES) return null
    return fsImpl.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function reader(root, { fsImpl = fs } = {}) {
  const cache = new Map()
  return (rel) => {
    if (!cache.has(rel)) cache.set(rel, readAbsolute(path.join(root, rel), { fsImpl }))
    return cache.get(rel)
  }
}

// `.env*` text → [{ key, kind, value, line }]. An origin keeps only scheme, host and port (no credentials,
// path or query). Every other value is dropped here.
function envEntries(text) {
  const out = []
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=\s*(.*?)\s*$/)
    if (!m) return
    const key = m[1]
    const value = m[2].replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2')
    if (/PORT$/i.test(key) && /^\d{2,5}$/.test(value)) {
      out.push({ key, kind: 'port', value: Number(value), line: i + 1 })
    } else if (/^https?:\/\//i.test(value)) {
      // `https://${HOST}/x` parses (`$`, `{` and `}` are legal in a URL host), so the host must be a real one.
      let u = null
      try { u = new URL(value) } catch { u = null }
      if (u && HOSTNAME.test(u.hostname)) out.push({ key, kind: 'origin', value: u.origin, line: i + 1 })
    } else if (/HOST(NAME)?$/i.test(key) && HOSTNAME.test(value)) {
      out.push({ key, kind: 'host', value, line: i + 1 })
    }
  })
  return out
}

// JSONC → JSON: drops // and /* */ comments outside strings, and trailing commas.
function stripJsonComments(text) {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === '\\') { out += text[i + 1] || ''; i += 1 } else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
    } else {
      out += c
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

module.exports = {
  walk, reader, readAbsolute, envEntries, stripJsonComments, isTestFile, lineOf, json, depsOf,
  ENV_FILE, SOURCE_EXT, MAX_FILE_BYTES
}
