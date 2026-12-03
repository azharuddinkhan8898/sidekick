// live-check-next is opt-in and, like live-check, must never touch the caller's bridge, port or state, nor
// pick a port a real session uses (spec §17.3). These run it with no browser: no project, a project with no
// Next, and `--plan`.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { execFile, spawn } = require('child_process')

const SCRIPT = path.resolve(__dirname, '../verify/live-check-next.js')
const runScript = (args, env) => new Promise((resolve) => execFile(process.execPath, [SCRIPT, ...args], { env, timeout: 20000 },
  (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })))
const cleanEnv = (extra = {}) => {
  const env = { ...process.env, ...extra }
  if (!('SIDEKICK_NEXT_PROJECT' in extra)) delete env.SIDEKICK_NEXT_PROJECT
  delete env.SIDEKICK_NEXT_BUNDLER
  return env
}

test('with no SIDEKICK_NEXT_PROJECT it explains itself and exits 0, having run nothing', async () => {
  const res = await runScript([], cleanEnv())
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /opt-in: set SIDEKICK_NEXT_PROJECT/)
})

test('a project without node_modules/next is refused by name', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-nonext-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const res = await runScript([], cleanEnv({ SIDEKICK_NEXT_PROJECT: dir }))
  assert.equal(res.code, 2)
  assert.match(res.stderr, /has no node_modules\/next/)
})

test("--plan uses its own ports and state, never the caller's or a real session's", async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-fakenext-'))
  fs.mkdirSync(path.join(project, 'node_modules', 'next'), { recursive: true })
  fs.writeFileSync(path.join(project, 'node_modules', 'next', 'package.json'), JSON.stringify({ name: 'next', version: '16.2.9' }))
  t.after(() => fs.rmSync(project, { recursive: true, force: true }))
  const seen = []
  const bridge = http.createServer((req, res) => { seen.push(req.url); res.end('{}') })
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r))
  t.after(() => bridge.close())
  const callerPort = String(bridge.address().port)
  const res = await runScript(['--plan'], cleanEnv({ SIDEKICK_NEXT_PROJECT: project, SIDEKICK_PORT: callerPort, SIDEKICK_STATE_DIR: '/tmp/caller-state' }))
  assert.equal(res.code, 0, res.stderr)
  const board = JSON.parse(res.stdout.trim().split('\n').pop())
  const ports = [Number(board.bridgePort), Number(board.nextPort)]
  assert.ok(!ports.includes(Number(callerPort)), JSON.stringify(board))
  for (const reserved of [3000, 3001, 4599, 4698]) assert.ok(!ports.includes(reserved), `${reserved} is a real session's port`)
  assert.notEqual(board.stateDir, '/tmp/caller-state')
  assert.equal(board.projectRoot, fs.realpathSync(project))
  assert.equal(board.nextVersion, '16.2.9')
  assert.equal(board.bundler, 'turbopack')
  assert.deepEqual(seen, [], "the caller's bridge got no requests at all")
  assert.equal(fs.existsSync(path.dirname(board.stateDir)), false, '--plan leaves no sk-next-* dir behind')
})

// Plan 6: a next dev already serving the project shares .next/ with ours. Next 16 locks it; 14 and 15 do not.
// The fake is a project whose node_modules/.bin/next idles, run as npm and npx run it: node <that path> dev.
// The folder name has a space, as a real project's may.
function fakeNextAt(dir) {
  fs.mkdirSync(path.join(dir, 'node_modules', 'next'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'node_modules', 'next', 'package.json'), JSON.stringify({ name: 'next', version: '14.2.35' }))
  fs.mkdirSync(path.join(dir, 'node_modules', '.bin'))
  fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'next'), 'setInterval(() => {}, 1000)\n')
  return dir
}
async function runFakeNextDev(t, dir) {
  const child = spawn(process.execPath, [path.join(dir, 'node_modules', '.bin', 'next'), 'dev'], { stdio: 'ignore' })
  t.after(() => child.kill())
  await new Promise((resolve) => child.once('spawn', resolve))
  return child
}
const tempBase = (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk next-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return base
}

test('a next dev already running in the project is refused by pid, before anything starts', async (t) => {
  const project = fakeNextAt(path.join(tempBase(t), 'my app'))
  const running = await runFakeNextDev(t, project)
  const res = await runScript(['--plan'], cleanEnv({ SIDEKICK_NEXT_PROJECT: project }))
  assert.equal(res.code, 2, res.stdout)
  assert.match(res.stderr, new RegExp(`next dev is already running in .*my app \\(pid ${running.pid}\\)`))
  assert.equal(res.stdout, '')
})

test("a next dev in a sibling whose path shares the prefix is not this project's", async (t) => {
  const base = tempBase(t)
  const project = fakeNextAt(path.join(base, 'app'))
  await runFakeNextDev(t, fakeNextAt(path.join(base, 'app2')))
  const res = await runScript(['--plan'], cleanEnv({ SIDEKICK_NEXT_PROJECT: project }))
  assert.equal(res.code, 0, res.stderr)
  assert.equal(JSON.parse(res.stdout.trim().split('\n').pop()).projectRoot, project)
})
