// player/scripts/source-hash.cjs
// The stamp of the player's sources (ruling 5): written into the built file by csp.mjs, and recomputed by
// the plugin's test/player-vendor.test.js, which fails when vendor/player.html is older than the sources.
// CommonJS so the plugin's node --test suite can require it.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const TOP_FILES = ['player.html', 'vite.config.js', 'components.json', 'jsconfig.json', 'package-lock.json',
  'scripts/csp.mjs', 'scripts/source-hash.cjs']

function filesUnder(dir, rel, out) {
  for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
    // Dotfiles (a Finder .DS_Store) aren't sources; hashing one would make a fresh clone look stale.
    if (name.startsWith('.')) continue
    const relPath = rel ? `${rel}/${name}` : name
    if (fs.statSync(path.join(dir, relPath)).isDirectory()) filesUnder(dir, relPath, out)
    else out.push(relPath)
  }
  return out
}

function sourceHash(playerDir) {
  const files = [...filesUnder(playerDir, 'src', []), ...TOP_FILES].sort()
  const hash = crypto.createHash('sha256')
  for (const rel of files) {
    hash.update(`${rel}\0`)
    hash.update(fs.readFileSync(path.join(playerDir, rel)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

module.exports = { sourceHash }
