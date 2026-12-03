// The player (replay spec §8) is built from the repo's player/ folder into one file the plugin ships,
// vendor/player.html: Plan 16's `investigate --at` loads it, and it's what a team hosts. This checks the
// shipped copy is the build of today's sources (Plan 15 ruling 5) and keeps its no-network CSP (ruling 4).
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const VENDORED = path.resolve(__dirname, '..', 'vendor', 'player.html')
const PLAYER_DIR = path.resolve(__dirname, '..', '..', '..', 'player')
const MAX_BYTES = 4 * 1024 * 1024
const POLICY_REST = "style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; " +
  "connect-src 'none'; frame-src 'self' blob: data:; base-uri 'none'; form-action 'none'; object-src 'none'"

test("player: the shipped vendor/player.html carries the stamp of the player's sources", (t) => {
  if (!fs.existsSync(path.join(PLAYER_DIR, 'scripts', 'source-hash.cjs'))) {
    t.skip('no player/ folder beside the plugin (an installed copy)')
    return
  }
  const { sourceHash } = require(path.join(PLAYER_DIR, 'scripts', 'source-hash.cjs'))
  const html = fs.readFileSync(VENDORED, 'utf8')
  const stamp = (html.match(/<meta name="sidekick-player-source" content="([0-9a-f]+)">/) || [])[1]
  assert.equal(stamp, sourceHash(PLAYER_DIR), 'plugins/sidekick/vendor/player.html is stale: run npm run build in player/')
})

test("player: vendor/player.html is at most 4 MB and starts its <head> with ruling 4's CSP", () => {
  assert.ok(fs.statSync(VENDORED).size <= MAX_BYTES, `${fs.statSync(VENDORED).size} bytes`)
  const html = fs.readFileSync(VENDORED, 'utf8')
  const csp = html.match(/<head><meta http-equiv="Content-Security-Policy" content="([^"]*)">/)
  assert.ok(csp, 'the CSP is the first thing in <head>')
  assert.match(csp[1], /^default-src 'none'; script-src 'sha256-[A-Za-z0-9+/=]+'(?: 'sha256-[A-Za-z0-9+/=]+')*; /)
  assert.ok(csp[1].endsWith(`; ${POLICY_REST}`), csp[1])
})
