// The verify scripts run on a fresh temp state dir, but Sidekick's own Playwright lives in the caller's
// (`sidekick setup-browser`). They read the caller's runtime dir before they override SIDEKICK_STATE_DIR.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..')

// Both answers from one fresh process, so neither sees a module cached under another env.
function both(env) {
  const code = `const p=require(${JSON.stringify(path.join(ROOT, 'cli/launch/playwright'))});` +
    `const c=require(${JSON.stringify(path.join(ROOT, 'verify/caller-runtime'))});` +
    'process.stdout.write(JSON.stringify([c.callerRuntimeDir(), p.RUNTIME_DIR]))'
  const clean = { ...process.env }
  delete clean.SIDEKICK_STATE_DIR
  delete clean.DEV_CHAT_STATE_DIR
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { env: { ...clean, ...env } }).toString())
}

test("callerRuntimeDir agrees with playwright.js's RUNTIME_DIR, by default and under either state-dir name", () => {
  for (const env of [{}, { SIDEKICK_STATE_DIR: '/tmp/sk-a' }, { DEV_CHAT_STATE_DIR: '/tmp/sk-b' }]) {
    const [caller, runtime] = both(env)
    assert.equal(caller, runtime, JSON.stringify(env))
  }
  assert.equal(both({ SIDEKICK_STATE_DIR: '/tmp/sk-a' })[0], '/tmp/sk-a/runtime')
})

test('each verify script reads the caller runtime before it points SIDEKICK_STATE_DIR at its own temp dir', () => {
  for (const file of ['verify/live-check.js', 'verify/live-check-next.js', 'verify/bench-drive.js']) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8')
    const read = src.indexOf('callerRuntimeDir()')
    const override = src.indexOf('process.env.SIDEKICK_STATE_DIR =')
    assert.ok(read !== -1, `${file} reads callerRuntimeDir()`)
    assert.ok(override !== -1 && read < override, `${file} reads it before the override`)
    assert.match(src, /getChromium\(\{ runtimeDir: CALLER_RUNTIME \}\)/, `${file} loads Playwright from it`)
  }
})
