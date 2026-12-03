// plugins/sidekick/bridge/source-resolve.js
// Turns the source a pick arrived with into one the agent can open (spec §8). The page knows the
// rung it reached and the raw value — an absolute build path, a data-source path, or a React 19
// _debugStack frame URL — but not where the project lives on disk, nor how to read a source map.
// The bridge knows both, so it finishes the job once, when the message arrives.
'use strict'
const fs = require('fs')
const path = require('path')
const { mapFrame, mapFileFrame, projectPathFor, cleanSource, longestSuffixIn } = require('./sourcemap')
const { isInside } = require('./project-root')

// Under the project → relative. Built elsewhere (a container, another checkout) → the longest suffix
// that exists here. Neither → as given: an honest absolute path beats a guessed relative one.
function relativeToProject(file, { projectRoot, exists = fs.existsSync } = {}) {
  const raw = String(file || '')
  if (!projectRoot || !path.isAbsolute(raw)) return raw
  // `/a/src/../src/X` names `/a/src/X`; normalised first, no suffix below can climb out of the project.
  const f = path.normalize(raw)
  const root = path.resolve(projectRoot)
  // isInside, not `${root}/`: a Windows root is C:\…, and its paths compare without case.
  if (f !== root && isInside(f, root)) return path.relative(root, f)
  return longestSuffixIn(f, { projectRoot: root, exists }) || f
}

function withTimeout(promise, ms) {
  let timer
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, ms)) })
  ]).finally(() => clearTimeout(timer))
}

const NODE_MODULES = /(^|\/)node_modules\//

async function resolveElementSources(elements, {
  projectRoot, origins = [], exists = fs.existsSync, readFile, realpath, stat, budgetMs = 3000,
  mapFrameImpl = (url, line, col) => mapFrame(url, line, col, { origins, projectRoot }),
  mapFileFrameImpl = (url, line, col) => mapFileFrame(url, line, col, { projectRoot, exists, readFile, realpath, stat })
} = {}) {
  const deadline = Date.now() + budgetMs
  const out = []
  for (const element of elements || []) {
    const source = element && element.react && element.react.source
    if (!source || !source.file) { out.push(element); continue }
    let next
    if (source.via === 'debugStack') {
      // A Server Component's source keeps its mark whether or not it maps (spec §17.2 item 3).
      const mark = (s) => (source.server === true ? { ...s, server: true } : s)
      if (/^webpack-internal:\/\/\//.test(source.file)) {
        // webpack's eval devtools (Next.js dev): no map to fetch, but the module path — once its layer,
        // `(app-pages-browser)/` or `(rsc)/`, is stripped — is the project path. The line is the transpiled
        // module's, so it is marked rather than passed off as the source line.
        const file = projectPathFor(cleanSource(source.file), { projectRoot, exists })
        if (!file) next = { ...source, mapped: false }
        else if (NODE_MODULES.test(file)) next = null // Next's or React's own code: rung 4
        else next = mark({ file, line: source.line, via: 'debugStack', mapped: 'path' })
      } else {
        // A file URL is a server chunk on this machine (Turbopack): its map is read from disk. Anything else
        // is a dev-server URL, mapped through the maps it serves.
        const lookup = /^file:\/\//i.test(source.file) ? mapFileFrameImpl : mapFrameImpl
        const pos = await withTimeout(lookup(source.file, source.line, source.col), deadline - Date.now())
        if (pos && NODE_MODULES.test(pos.file)) next = null // React's own code or its placeholder: rung 4
        else if (pos) next = mark({ file: pos.file, line: pos.line, via: 'debugStack' })
        else next = { ...source, mapped: false }
      }
    } else {
      next = { ...source, file: relativeToProject(source.file, { projectRoot, exists }) }
    }
    out.push({ ...element, react: { ...element.react, source: next } })
  }
  return out
}

module.exports = { resolveElementSources, relativeToProject }
