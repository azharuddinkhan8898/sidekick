// Spec §13: user-visible strings name `sidekick launch` and the session's origins, not an older in-repo
// copy's state dir. Comments may still tell history, so this checks string literals and template text only.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const CODE = ['bridge', 'cli', 'extension', 'mcp', 'hooks']
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name)
  if (e.isDirectory()) return e.name === 'vendor' ? [] : files(full)
  return e.name.endsWith('.js') && !e.name.endsWith('.test.js') ? [full] : []
})
const literals = (src) => [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].map((m) => m[2])

test('no user-visible string names ~/.claude-devchat outside migrate-state', () => {
  const hits = []
  for (const file of CODE.flatMap((d) => files(path.join(ROOT, d)))) {
    for (const text of literals(fs.readFileSync(file, 'utf8'))) {
      const legit = path.relative(ROOT, file) === path.join('cli', 'migrate-state.js') || /migrate-state/.test(text)
      if (!legit && /\.claude-devchat/.test(text)) hits.push(`${path.relative(ROOT, file)}: ${text.slice(0, 80)}`)
    }
  }
  assert.deepEqual(hits, [])
})
