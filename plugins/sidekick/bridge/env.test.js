'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { execFileSync } = require('child_process')
const { env } = require('./env')

const ROOT = path.resolve(__dirname, '..')
// Read a value the way the real modules do — at require time, in a fresh process with only the
// environment given here.
const probe = (expr, extra) => execFileSync(process.execPath, ['-e', `process.stdout.write(String(${expr}))`],
  { cwd: ROOT, env: { PATH: process.env.PATH, HOME: '/home/sk', ...extra } }).toString()

test('SIDEKICK_* wins, DEV_CHAT_* is the fallback, empty counts as unset', () => {
  assert.equal(env('PORT', { SIDEKICK_PORT: '4698', DEV_CHAT_PORT: '4700' }), '4698')
  assert.equal(env('PORT', { DEV_CHAT_PORT: '4700' }), '4700')
  assert.equal(env('PORT', { SIDEKICK_PORT: '', DEV_CHAT_PORT: '4700' }), '4700')
  assert.equal(env('PORT', {}), undefined)
})

test('the state dir defaults to ~/.claude-sidekick and honours both names', () => {
  assert.equal(probe("require('./bridge/state').STATE_DIR", {}), '/home/sk/.claude-sidekick')
  assert.equal(probe("require('./bridge/state').STATE_DIR", { DEV_CHAT_STATE_DIR: '/tmp/old' }), '/tmp/old')
  assert.equal(probe("require('./bridge/state').STATE_DIR", { SIDEKICK_STATE_DIR: '/tmp/new', DEV_CHAT_STATE_DIR: '/tmp/old' }), '/tmp/new')
})

test('the port honours both names, SIDEKICK_PORT first, 4599 by default', () => {
  assert.equal(probe("require('./bridge/constants').PORT", {}), '4599')
  assert.equal(probe("require('./bridge/constants').PORT", { DEV_CHAT_PORT: '4700' }), '4700')
  assert.equal(probe("require('./bridge/constants').PORT", { SIDEKICK_PORT: '4698', DEV_CHAT_PORT: '4700' }), '4698')
})

test('shots and the server log live under the state dir, not a hard-coded ~/.claude-devchat', () => {
  const out = probe("(() => { const c = require('./cli/sidekick'); return [c.SHOTS_DIR, c.SERVER_LOG_FILE].join('|') })()", { SIDEKICK_STATE_DIR: '/tmp/sk' })
  assert.equal(out, '/tmp/sk/shots|/tmp/sk/server.log')
})

test('the MCP server reads its settings through env(); the hooks read both port names inline', () => {
  const fs = require('fs')
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8')
  const mcp = read('mcp/server.js')
  assert.doesNotMatch(mcp, /process\.env\.DEV_CHAT_/, 'mcp/server.js reads the old name directly')
  assert.match(mcp, /require\('\.\.\/bridge\/env'\)/, 'mcp/server.js uses bridge/env')
  // Hooks may not require plugin code (activity-hook.test.js), so they carry the fallback themselves.
  for (const file of ['hooks/stop-hook.js', 'hooks/activity-hook.js']) {
    assert.match(read(file), /process\.env\.SIDEKICK_PORT \|\| process\.env\.DEV_CHAT_PORT \|\| 4599/, file)
  }
})
