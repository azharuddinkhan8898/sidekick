// plugins/sidekick/bridge/project-root.js
// Which project this session belongs to. The plugin runs from a version-stamped cache directory, so
// nothing about the project can be read off __dirname any more. The answer keys the transcript
// (state.js hashes it), and Plan 2's config and export paths hang off it.
'use strict'
const fs = require('fs')
const path = require('path')

function nearestAncestorWith(start, marker, exists) {
  let dir = start
  for (;;) {
    if (exists(path.join(dir, marker))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// One spelling per project: on macOS /tmp is /private/tmp, and CLAUDE_PROJECT_DIR arrives unresolved
// while cwd is already resolved. Two spellings would be two session keys, and ensureBridge would
// restart a bridge that was serving this very project. A path that does not exist is kept as given.
function resolveProjectRoot({ env = process.env, cwd = process.cwd(), exists = fs.existsSync, realpath = fs.realpathSync } = {}) {
  const real = (p) => { try { return realpath(p) } catch { return p } }
  const here = path.resolve(cwd)
  if (env.CLAUDE_PROJECT_DIR) return real(path.resolve(here, env.CLAUDE_PROJECT_DIR))
  return real(nearestAncestorWith(here, '.sidekick', exists) ||
    nearestAncestorWith(here, '.git', exists) ||
    here)
}

// Whether `child` is `root` or under it. Lexical by default: an export.dir names a folder that may not
// exist yet. `real: true` also accepts two spellings of the same place (a hook's cwd arrives as
// /tmp/… while the project root is /private/tmp/…), resolving symlinks on both sides.
function isInside(child, root, { real = false, realpath = fs.realpathSync } = {}) {
  const under = (c, r) => {
    const rel = path.relative(r, c)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  }
  if (under(path.resolve(child), path.resolve(root))) return true
  if (!real) return false
  const resolved = (p) => { try { return realpath(p) } catch { return path.resolve(p) } }
  return under(resolved(child), resolved(root))
}

module.exports = { resolveProjectRoot, isInside }
