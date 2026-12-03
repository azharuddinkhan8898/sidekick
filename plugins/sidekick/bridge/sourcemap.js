// plugins/sidekick/bridge/sourcemap.js
// Every console stack points at a dev server's bundle URL — webpack's localhost:3000/static/js/<chunk>,
// Vite's /src/App.jsx?t=… — which is not a place anyone can open. Dev builds ship source maps; decoding
// them turns a warning into a file and a line, which is the difference between "there is a bug
// somewhere" and a clickable location. ~70 lines of VLQ beats adding a dependency to a skill that has
// none.
//
// Everything here is best-effort. An unmappable frame is left exactly as it was, because a wrong
// file:line is worse than an honest bundle URL. Any session or asset origin is mapped (spec §7.3);
// a frame anywhere else is never fetched.
'use strict'
const fs = require('fs')
const path = require('path')
const { fileURLToPath, pathToFileURL } = require('url')
const { isInside } = require('./project-root')

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// A project root without its trailing separator (either slash), unless it is the filesystem root itself.
const trimRoot = (root) => {
  const s = String(root || '')
  const trimmed = s.replace(/[\\/]+$/, '')
  return trimmed === '' || /^[A-Za-z]:$/.test(trimmed) ? s : trimmed
}

// Base64 VLQ: six bits per digit, the top bit continues, and in the assembled value the *low* bit
// is the sign. So 'D' is 3 -> odd -> -1, not 3.
function decodeVlq(segment) {
  const values = []
  let shift = 0
  let value = 0
  for (const char of segment) {
    const digit = B64.indexOf(char)
    if (digit === -1) return values
    const cont = digit & 32
    value += (digit & 31) << shift
    if (cont) {
      shift += 5
    } else {
      const negative = value & 1
      value >>= 1
      values.push(negative ? -value : value)
      value = 0
      shift = 0
    }
  }
  return values
}

// Every field is a delta from the previous segment, and only the generated column resets per line.
// A four-field segment carries a source mapping; a one-field segment marks generated code with no
// original, and is recorded so the column search still sees it.
function decodeMappings(mappings) {
  const rows = []
  let sourceIndex = 0
  let originalLine = 0
  let generatedLine = 0
  const text = String(mappings == null ? '' : mappings)
  if (!text) return rows
  for (const lineText of text.split(';')) {
    generatedLine += 1
    let generatedColumn = 0
    for (const segment of lineText.split(',')) {
      if (!segment) continue
      const fields = decodeVlq(segment)
      generatedColumn += fields[0] || 0
      if (fields.length >= 4) {
        sourceIndex += fields[1]
        originalLine += fields[2]
      }
      // Source maps count lines from zero; every editor and every stack trace counts from one.
      rows.push({ generatedLine, generatedColumn, sourceIndex, originalLine: originalLine + 1 })
    }
  }
  return rows
}

// Bundler prefixes and query noise make a source unusable as a repo path; strip them so the result
// is something the agent can hand straight to Read. Turbopack names sources by file URL, percent-encoded
// (a project path with a space arrives as %20); Next's webpack puts a layer in front of the module path:
// `(app-pages-browser)/./src/…`, `(rsc)/./src/…`.
function cleanSource(source) {
  const s = String(source == null ? '' : source)
  if (/^file:\/\//i.test(s)) {
    try { return fileURLToPath(s) } catch { return s }
  }
  return s
    .replace(/^webpack-internal:\/\/\//, '')
    .replace(/^webpack:\/\/\//, '')
    .replace(/^webpack:\/\/[^/]*\//, '')
    .replace(/^\([^\s()/]*\)\//, '')
    .replace(/^\/@fs(?=\/)/, '')
    .replace(/[?#].*$/, '')
    .replace(/^\.\//, '')
}

// Where each generated line starts in `mappings`, and the source index and original line carried into
// it — the two fields that accumulate across lines. Built in one pass per parsed map, so a frame decodes
// only its own line. Decoding the whole map per frame can cost a pull its 10s budget: an
// ~12MB chunk map, 50 console entries of ~20 frames each. Full rows for a map that size would hold a few
// hundred MB in the bridge, so this keeps offsets and two numbers per line instead.
const lineIndexCache = new WeakMap()

function lineIndexOf(map) {
  let index = lineIndexCache.get(map)
  if (index) return index
  const text = String(map.mappings == null ? '' : map.mappings)
  const starts = [0]
  const sourceAt = [0]
  const originalAt = [0]
  let sourceIndex = 0
  let originalLine = 0
  let at = 0
  for (;;) {
    const end = text.indexOf(';', at)
    const lineText = end === -1 ? text.slice(at) : text.slice(at, end)
    for (const segment of lineText.split(',')) {
      if (!segment) continue
      const fields = decodeVlq(segment)
      if (fields.length >= 4) {
        sourceIndex += fields[1]
        originalLine += fields[2]
      }
    }
    if (end === -1) break
    at = end + 1
    starts.push(at)
    sourceAt.push(sourceIndex)
    originalAt.push(originalLine)
  }
  index = { text, starts, sourceAt, originalAt }
  lineIndexCache.set(map, index)
  return index
}

function bestRow(map, line, column) {
  if (!map || typeof map !== 'object') return null
  const { text, starts, sourceAt, originalAt } = lineIndexOf(map)
  const i = line - 1
  if (!text || i < 0 || i >= starts.length) return null
  const end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length
  let sourceIndex = sourceAt[i]
  let originalLine = originalAt[i]
  let generatedColumn = 0
  let best = null
  for (const segment of text.slice(starts[i], end).split(',')) {
    if (!segment) continue
    const fields = decodeVlq(segment)
    generatedColumn += fields[0] || 0
    if (fields.length >= 4) {
      sourceIndex += fields[1]
      originalLine += fields[2]
    }
    if (generatedColumn > column) continue
    if (!best || generatedColumn > best.generatedColumn) {
      best = { generatedLine: line, generatedColumn, sourceIndex, originalLine: originalLine + 1 }
    }
  }
  return best
}

// Where a generated position comes from: the decoded row plus the sources it indexes into. `line` counts
// from 1, as stack traces do. An index map — Turbopack's chunks: `{ version, sources, sections: [{ offset:
// { line, column }, map }] }`, no top-level mappings (spec §17.2 item 2) — is looked up in the last section
// whose offset is at or before the position, with the offset taken off: a section's offset counts lines from
// 0, and its column offset applies to its first line only. A section that points elsewhere (`url`) is never
// followed, and a position inside one has no mapping — the previous section's would be a wrong line.
function positionIn(map, line, column, depth = 0) {
  if (!map || typeof map !== 'object') return null
  if (Array.isArray(map.sections)) {
    if (depth > 0) return null // index maps do not nest (source map v3)
    let section = null
    for (const s of map.sections) {
      const o = s && s.offset
      if (!o || !Number.isInteger(o.line) || !Number.isInteger(o.column)) continue
      if (o.line + 1 < line || (o.line + 1 === line && o.column <= column)) section = s
    }
    if (!section || !section.map || typeof section.map.mappings !== 'string') return null
    const localLine = line - section.offset.line
    const localColumn = localLine === 1 ? column - section.offset.column : column
    return positionIn(section.map, localLine, localColumn, depth + 1)
  }
  const row = bestRow(map, line, column)
  return row ? { row, sources: map.sources || [], sourceRoot: map.sourceRoot } : null
}

function originalPositionFor(map, line, column) {
  const pos = positionIn(map, line, column)
  if (!pos) return null
  return { source: cleanSource(pos.sources[pos.row.sourceIndex]), line: pos.row.originalLine }
}

// A URL, then :line:col, then the end of the frame. Which frames are ours to map is decided by
// origin (mapFrame), not by this pattern.
const FRAME_RE = /(https?:\/\/[^\s()'"]+?):(\d+):(\d+)(?=[\s)'"]|$)/g

// scriptUrl -> { map, mapUrl, at }. A null map means "tried and failed", cached deliberately.
//
// The TTL is what keeps this honest. Dev chunk names are stable — `client.chunk.js` is the same URL
// before and after a rebuild — so an unbounded cache would keep rewriting frames against a map for
// code that no longer exists, and report a confidently wrong file:line. Thirty seconds is long enough
// that one forty-frame stack makes one request, short enough that the next question asked after a
// rebuild gets the new map.
const MAP_TTL_MS = 30000
const mapCache = new Map()
const topDirsCache = new Map()
// realMapPath -> { map, mtimeMs, size }. A Server Component pick asks for the same server chunk map on every
// message; on disk, a stat says exactly whether it changed, so there is no TTL. Only parsed maps are kept: a
// map caught mid-write is read again next time.
const fileMapCache = new Map()

async function fetchText(fetchImpl, url) {
  const res = await fetchImpl(url)
  return res && res.ok ? res.text() : null
}

function withoutQuery(url) {
  const u = new URL(url)
  return `${u.origin}${u.pathname}`
}

// The script's last sourceMappingURL comment, as browsers read it.
function mappingUrlIn(script) {
  const at = script.lastIndexOf('sourceMappingURL=')
  if (at === -1 || !/\/\/[#@]\s*$/.test(script.slice(Math.max(0, at - 8), at))) return null
  return script.slice(at + 'sourceMappingURL='.length).split(/\s/)[0] || null
}

function inlineMap(dataUrl) {
  const m = /^data:application\/json(?:;charset=[^;,]+)?(;base64)?,(.*)$/i.exec(dataUrl)
  if (!m) return null
  return JSON.parse(m[1] ? Buffer.from(m[2], 'base64').toString('utf8') : decodeURIComponent(m[2]))
}

// A map counts if it can be looked up: plain `mappings`, or an index map with at least one section that
// carries its own (spec §17.2 item 2).
function isMap(map) {
  if (!map || typeof map !== 'object') return false
  if (typeof map.mappings === 'string') return true
  return Array.isArray(map.sections) && map.sections.some((s) => s && s.map && typeof s.map.mappings === 'string')
}

// A response counts as a map only if it parses and is one. "Missing" is not always a 404: Vite's
// SPA fallback answers any unmatched GET that accepts */* — Node's fetch does — with index.html and a
// 200, so a .map that is not there arrives as HTML.
function asMap(text) {
  if (!text) return null
  try {
    const map = JSON.parse(text)
    return isMap(map) ? map : null
  } catch {
    return null
  }
}

// The conventional <script>.map first: one small request, and what webpack serves. Only
// when that is missing (or is not a map) is the script itself fetched for its sourceMappingURL — a dev
// bundle can be megabytes, and Vite serves inline maps with no .map file at all.
// `origins` (the settle origins, from mapFrame) fences where a sourceMappingURL may point. The cache key
// stays the script URL: in practice the origins are always the session's settle origins.
async function mapFor(scriptUrl, fetchImpl, now = Date.now, { origins } = {}) {
  const cached = mapCache.get(scriptUrl)
  if (cached && now() - cached.at < MAP_TTL_MS) return cached
  let entry = { map: null, mapUrl: '', at: now() }
  try {
    const conventional = `${withoutQuery(scriptUrl)}.map`
    const conventionalMap = asMap(await fetchText(fetchImpl, conventional))
    if (conventionalMap) {
      entry = { map: conventionalMap, mapUrl: conventional, at: now() }
    } else {
      const script = await fetchText(fetchImpl, scriptUrl)
      const ref = script && mappingUrlIn(script)
      if (ref && ref.startsWith('data:')) {
        const map = inlineMap(ref)
        if (isMap(map)) entry = { map, mapUrl: scriptUrl, at: now() }
      } else if (ref) {
        const mapUrl = new URL(ref, scriptUrl).href
        // A blind GET to wherever a script points is not ours to make: only session and asset origins.
        if (origins && !origins.includes(new URL(mapUrl).origin)) throw new Error('map on another origin')
        const map = asMap(await fetchText(fetchImpl, mapUrl))
        if (map) entry = { map, mapUrl, at: now() }
      }
    }
  } catch {
    // The dev server may be gone, or the script may ship without a map. Cache the failure so a stack
    // with forty frames does not make forty doomed requests.
  }
  mapCache.set(scriptUrl, entry)
  return entry
}

function topDirsOf(projectRoot) {
  if (!topDirsCache.has(projectRoot)) {
    let dirs = []
    try {
      dirs = fs.readdirSync(projectRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
        .map((d) => d.name)
    } catch { /* an unreadable root has no subdirectories worth trying */ }
    topDirsCache.set(projectRoot, dirs)
  }
  return topDirsCache.get(projectRoot)
}

// A source path from a map, as a path relative to projectRoot that exists — or null. A file that
// exists nowhere under the project (another checkout's map, a path built elsewhere) is not a place to
// send anyone. One directory down is tried too: webpack's `webpack://app/src/X` names `src/X` relative
// to the app package, which lives at `app/` in a monorepo laid out that way.
function projectPathFor(source, { projectRoot, exists = fs.existsSync, topDirs } = {}) {
  if (!projectRoot) return null
  let p = String(source || '')
  if (/^https?:\/\//i.test(p)) {
    try { p = new URL(p).pathname } catch { return null }
  }
  if (path.isAbsolute(p)) p = path.normalize(p)
  const root = trimRoot(projectRoot)
  // isInside, not `${root}/`: a Windows root is C:\…, and its paths compare without case.
  if (path.isAbsolute(p) && isInside(p, root)) return exists(p) ? path.relative(root, p) : null
  const rel = path.normalize(p.replace(/^\/+/, ''))
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  if (exists(path.join(root, rel))) return rel
  for (const dir of topDirs || topDirsOf(root)) {
    if (exists(path.join(root, dir, rel))) return path.join(dir, rel)
  }
  return null
}

// A path built elsewhere — another checkout, a container, a symlinked cwd — named by its longest tail that
// exists under the project (spec §8, Plan 3a ruling). Null when none does. Shared with source-resolve.js.
function longestSuffixIn(abs, { projectRoot, exists = fs.existsSync } = {}) {
  const root = trimRoot(projectRoot)
  if (!root) return null
  const parts = path.normalize(String(abs || '')).split(/[\\/]/).filter(Boolean)
  for (let i = 1; i < parts.length; i += 1) {
    const candidate = parts.slice(i).join('/')
    if (exists(path.join(root, candidate))) return candidate
  }
  return null
}

const joinRoot = (sourceRoot, source) => {
  const s = String(source == null ? '' : source)
  if (!sourceRoot || /^[a-z][\w+.-]*:/i.test(s) || s.startsWith('/')) return s
  return `${String(sourceRoot).replace(/\/+$/, '')}/${s}`
}

// The project file a looked-up position names, or null: the source as given, then (for a relative one) the
// same source resolved against the map's own URL (a `file:` URL for a map read from disk). A file URL that is not under the project — Turbopack built
// it from another path — falls back to its longest existing tail (spec §17.2 item 2).
function fileFor(pos, mapUrl, opts = {}) {
  if (!pos) return null
  const raw = joinRoot(pos.sourceRoot, pos.sources[pos.row.sourceIndex])
  const candidates = [cleanSource(raw)]
  if (mapUrl && !/^[a-z][\w+.-]*:/i.test(raw) && !raw.startsWith('/')) {
    try {
      const resolved = new URL(raw, mapUrl)
      // A file: base (a server chunk's map on disk) decodes to a path; .pathname would keep a space as %20.
      candidates.push(resolved.protocol === 'file:' ? fileURLToPath(resolved) : resolved.pathname)
    } catch { /* not resolvable against the map */ }
  }
  for (const candidate of candidates) {
    const file = projectPathFor(candidate, opts)
    if (file) return { file, line: pos.row.originalLine }
  }
  if (/^file:\/\//i.test(raw)) {
    const file = longestSuffixIn(candidates[0], opts)
    if (file) return { file, line: pos.row.originalLine }
  }
  return null
}

async function mapFrame(url, line, column, opts = {}) {
  const { fetchImpl = globalThis.fetch, origins = [] } = opts
  let origin
  try { origin = new URL(url).origin } catch { return null }
  if (!origins.includes(origin)) return null
  const { map, mapUrl } = await mapFor(url, fetchImpl, Date.now, { origins })
  if (!map) return null
  return fileFor(positionIn(map, line, column), mapUrl, opts)
}

// A Server Component frame on a file the dev server built — Turbopack's `.next/dev/server/chunks/ssr/<chunk>.js`
// (spec §17.2 item 3). Its map sits beside it on disk, so it is read, never fetched. The URL came from the
// page, so nothing outside the project is opened whatever it names: the chunk and its `.map` are each
// decoded, real-pathed (a symlink out of the project is refused) and fenced before the one read. Parsed maps
// are cached by real path until the file's mtime or size changes; the fences run first, every time.
async function mapFileFrame(fileUrl, line, column, opts = {}) {
  const { projectRoot, readFile = fs.promises.readFile, realpath = fs.realpathSync, stat = fs.statSync } = opts
  if (!projectRoot) return null
  let mapPath
  try {
    const real = realpath(fileURLToPath(fileUrl))
    if (!isInside(real, projectRoot, { real: true, realpath })) return null
    mapPath = realpath(`${real}.map`)
  } catch {
    return null
  }
  if (!isInside(mapPath, projectRoot, { real: true, realpath })) return null
  let st = null
  try { st = stat(mapPath) } catch { /* unstat-able: read, never cache */ }
  const cached = st && fileMapCache.get(mapPath)
  let map = cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size ? cached.map : null
  if (!map) {
    try { map = asMap(await readFile(mapPath, 'utf8')) } catch { return null }
    if (map && st) fileMapCache.set(mapPath, { map, mtimeMs: st.mtimeMs, size: st.size })
  }
  return map ? fileFor(positionIn(map, line, column), pathToFileURL(mapPath).href, opts) : null
}

async function mapStack(stack, opts = {}) {
  const text = String(stack == null ? '' : stack)
  const jobs = []
  text.replace(FRAME_RE, (match, url, line, column) => {
    jobs.push({ match, url, line: Number(line), column: Number(column) })
    return match
  })
  let out = text
  for (const job of jobs) {
    const pos = await mapFrame(job.url, job.line, job.column, opts)
    if (pos) out = out.split(job.match).join(`${pos.file}:${pos.line}`)
  }
  return out
}

// Exposed so a reset — or a test — starts from no maps at all.
const clearMapCache = () => { mapCache.clear(); topDirsCache.clear(); fileMapCache.clear() }

module.exports = {
  decodeVlq, decodeMappings, originalPositionFor, cleanSource, mapStack, mapFrame, mapFileFrame, mapFor, projectPathFor,
  longestSuffixIn, positionIn, fileFor, isMap, asMap, clearMapCache, MAP_TTL_MS
}
