'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { runKill, stopLauncher, isLauncherCommand } = require('./kill')
const { writeLauncher } = require('../launch/session-files')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sk-kill-'))

// Every seam stubbed: nothing here may touch the developer's browser, launcher, server or bridge.
function deps(over = {}) {
  const dir = tmp()
  const order = []
  const lines = []
  const seen = { posts: [] }
  const opts = {
    log: (m) => lines.push(m),
    stateFiles: { launcherFile: path.join(dir, 'launcher.json'), killedFile: path.join(dir, 'killed.json') },
    profileDir: path.join(dir, 'profile'),
    serverLog: path.join(dir, 'server.log'),
    replayDir: path.join(dir, 'replay'),
    readLauncherImpl: () => { order.push('read-launcher'); return { pid: 51190, projectRoot: '/p', startedAt: 'x' } },
    findProfileOwnerPidsImpl: async () => [51234],
    closeProfileOwnerImpl: async () => { order.push('browser'); return true },
    stopLauncherImpl: async (o) => { order.push('launcher'); seen.launcherArgs = o; return { state: 'exited', pid: 51190 } },
    stopDevServerImpl: async () => { order.push('dev-server'); return { state: 'stopped', detail: 'http://local.todoapp.test:3000 (Ctrl-C to the Terminal tab /dev/ttys012)', window: 'closed' } },
    writeKilledImpl: (o) => { order.push('tombstone'); seen.killed = o },
    isUpImpl: async () => true,
    requestImpl: async (p, o) => { order.push('shutdown'); seen.posts.push([p, o]); return { status: 200, body: {} } },
    ...over
  }
  return { opts, order, lines, seen, dir }
}

test('the order is browser, launcher, dev server, tombstone, bridge', async () => {
  const d = deps()
  assert.equal(await runKill(d.opts), 0)
  assert.deepEqual(d.order, ['read-launcher', 'browser', 'launcher', 'dev-server', 'tombstone', 'shutdown'])
  assert.deepEqual(d.seen.posts, [['/api/shutdown', { method: 'POST', body: { reason: 'kill' } }]])
  assert.deepEqual(d.seen.launcherArgs.record, { pid: 51190, projectRoot: '/p', startedAt: 'x' }, 'read before the browser closed: its exit deletes the file')
  assert.deepEqual(d.lines, [
    '[sidekick] browser: closed (pid 51234)',
    '[sidekick] launcher: exited (pid 51190)',
    '[sidekick] dev server: stopped http://local.todoapp.test:3000 (Ctrl-C to the Terminal tab /dev/ttys012); window closed',
    '[sidekick] bridge: stopped; the poll was told the session ended',
    '[sidekick] everything Sidekick started is down.'
  ])
})

const allDown = {
  readLauncherImpl: () => null,
  findProfileOwnerPidsImpl: async () => [],
  stopLauncherImpl: async () => ({ state: 'none' }),
  stopDevServerImpl: async () => ({ state: 'already-stopped', detail: '' }),
  isUpImpl: async () => false
}

test('everything already down: one "not running" line each, the summary, exit 0, and the tombstone is still written', async () => {
  const d = deps(allDown)
  assert.equal(await runKill(d.opts), 0)
  assert.deepEqual(d.lines, [
    '[sidekick] browser: not running',
    '[sidekick] launcher: not running',
    '[sidekick] dev server: not running',
    '[sidekick] bridge: not running',
    '[sidekick] everything Sidekick started is down.'
  ])
  assert.ok(!d.order.includes('browser') && !d.order.includes('shutdown'))
  assert.deepEqual(d.seen.killed, { file: d.opts.stateFiles.killedFile })
})

test('run twice: the second run prints the already-down lines and exits 0', async () => {
  const dir = tmp()
  const files = { launcherFile: path.join(dir, 'launcher.json'), killedFile: path.join(dir, 'killed.json') }
  const first = deps({ ...allDown, stateFiles: files, writeKilledImpl: undefined })
  delete first.opts.writeKilledImpl
  assert.equal(await runKill(first.opts), 0)
  assert.ok(fs.existsSync(files.killedFile))
  const second = deps({ ...allDown, stateFiles: files })
  delete second.opts.writeKilledImpl
  assert.equal(await runKill(second.opts), 0)
  assert.match(second.lines.at(-1), /everything Sidekick started is down/)
})

test('a dev server kill failed → exit 1 and the "still running" summary', async () => {
  const d = deps({ stopDevServerImpl: async () => ({ state: 'failed', detail: 'http://x:3000 — group 501 is still running after SIGKILL', pgid: 501 }) })
  assert.equal(await runKill(d.opts), 1)
  assert.ok(d.lines.includes('[sidekick] dev server: still running — http://x:3000 — group 501 is still running after SIGKILL'))
  assert.equal(d.lines.at(-1), '[sidekick] something Sidekick started is still running — see above.')
  assert.ok(d.order.includes('shutdown'), 'the bridge still goes')
})

test('a server the user started → its "left running" line, and exit 0', async () => {
  const d = deps({ stopDevServerImpl: async () => ({ state: 'not-ours', detail: 'http://x:3000 — it is served by pid 8800 on ttys003, not by the job Claude started; Ctrl-C it in its own window' }) })
  assert.equal(await runKill(d.opts), 0)
  assert.ok(d.lines.includes('[sidekick] dev server: left running — http://x:3000 — it is served by pid 8800 on ttys003, not by the job Claude started; Ctrl-C it in its own window'))
})

test('window phrases: left open with the reason', async () => {
  for (const [window, phrase] of [['busy', '; window left open — its tab is busy'], ['shared', '; window left open — it has other tabs'], ['error', "; window left open — Terminal didn't answer"], ['absent', '']]) {
    const d = deps({ stopDevServerImpl: async () => ({ state: 'stopped', detail: 'http://x:3000 (Ctrl-C to the Terminal tab /dev/ttys012)', window }) })
    await runKill(d.opts)
    assert.equal(d.lines[2], `[sidekick] dev server: stopped http://x:3000 (Ctrl-C to the Terminal tab /dev/ttys012)${phrase}`, window)
  }
})

test('a launcher that could not be stopped → exit 1', async () => {
  const d = deps({ stopLauncherImpl: async () => ({ state: 'failed', pid: 51190 }) })
  assert.equal(await runKill(d.opts), 1)
  assert.ok(d.lines.includes('[sidekick] launcher: still running (pid 51190) — kill it by hand'))
})

// stopLauncher, with a fake process table: `alive` pids answer kill(pid, 0); SIGTERM ends the ones in `diesOnTerm`.
function procs({ alive = [], commands = {}, diesOnTerm = [], exitsOnItsOwn = [] } = {}) {
  const live = new Set(alive)
  const calls = []
  let ticks = 0
  const killImpl = (pid, sig) => {
    calls.push([pid, sig])
    if (sig === 0) { if (!live.has(pid)) { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e } return }
    if (sig === 'SIGTERM' && diesOnTerm.includes(pid)) live.delete(pid)
  }
  const sleep = async () => { ticks += 1; if (ticks === 2) for (const p of exitsOnItsOwn) live.delete(p) }
  const execFileImpl = async (cmd, args) => ({ code: 0, stdout: commands[args[args.length - 1]] || '' })
  return { killImpl, sleep, execFileImpl, calls }
}
const LAUNCHER_CMD = '/Users/a/.nvm/versions/node/v22.21.1/bin/node /p/plugins/sidekick/cli/sidekick.js launch local --user a@b.com'

test('stopLauncher: a launcher that exits once its browser closes → exited, never signalled', async () => {
  const file = path.join(tmp(), 'launcher.json')
  writeLauncher({ file, pid: 700, projectRoot: '/p' })
  const p = procs({ alive: [700], commands: { 700: LAUNCHER_CMD }, exitsOnItsOwn: [700] })
  const r = await stopLauncher({ record: { pid: 700 }, file, ...p, waitMs: 50, pollMs: 10 })
  assert.deepEqual(r, { state: 'exited', pid: 700 })
  assert.ok(!p.calls.some(([, s]) => s === 'SIGTERM'))
})

test('stopLauncher: a launcher still waiting on a build (no browser) gets SIGTERM after waitMs', async () => {
  const file = path.join(tmp(), 'launcher.json')
  writeLauncher({ file, pid: 701, projectRoot: '/p' })
  const p = procs({ alive: [701], commands: { 701: LAUNCHER_CMD }, diesOnTerm: [701] })
  const r = await stopLauncher({ record: { pid: 701 }, file, ...p, waitMs: 30, pollMs: 10, termWaitMs: 30 })
  assert.deepEqual(r, { state: 'stopped', pid: 701 })
  assert.deepEqual(p.calls.filter(([, s]) => s !== 0), [[701, 'SIGTERM']])
})

test('stopLauncher: SIGTERM ignored → failed', async () => {
  const p = procs({ alive: [702], commands: { 702: LAUNCHER_CMD } })
  const r = await stopLauncher({ record: { pid: 702 }, file: path.join(tmp(), 'launcher.json'), ...p, waitMs: 20, pollMs: 10, termWaitMs: 20 })
  assert.deepEqual(r, { state: 'failed', pid: 702 })
})

test('stopLauncher: a recycled pid whose command line isn\'t the launcher is never signalled; the stale file is removed', async () => {
  const file = path.join(tmp(), 'launcher.json')
  writeLauncher({ file, pid: 703, projectRoot: '/p' })
  const p = procs({ alive: [703], commands: { 703: '/Applications/Safari.app/Contents/MacOS/Safari' } })
  const r = await stopLauncher({ record: { pid: 703 }, file, ...p, waitMs: 20, pollMs: 10 })
  assert.deepEqual(r, { state: 'not-launcher', pid: 703 })
  assert.deepEqual(p.calls.filter(([, s]) => s !== 0), [])
  assert.equal(fs.existsSync(file), false)
})

test('stopLauncher: a file naming a dead pid is removed, state none; no record at all is none', async () => {
  const file = path.join(tmp(), 'launcher.json')
  writeLauncher({ file, pid: 704, projectRoot: '/p' })
  const p = procs({ alive: [] })
  assert.deepEqual(await stopLauncher({ record: { pid: 704 }, file, ...p }), { state: 'none' })
  assert.equal(fs.existsSync(file), false)
  assert.deepEqual(await stopLauncher({ record: null, file, ...p }), { state: 'none' })
})

test('kill deletes the replay folder, after the bridge, and says so', async () => {
  const d = deps()
  fs.mkdirSync(path.join(d.opts.replayDir, 'rec_a_0001'), { recursive: true })
  fs.writeFileSync(path.join(d.opts.replayDir, 'rec_a_0001', '1.ndjson.gz'), 'x')
  assert.equal(await runKill(d.opts), 0)
  assert.equal(fs.existsSync(d.opts.replayDir), false)
  const at = d.lines.indexOf('[sidekick] replay: deleted')
  assert.ok(at > d.lines.indexOf('[sidekick] bridge: stopped; the poll was told the session ended'), d.lines.join('\n'))
  assert.equal(at, d.lines.length - 2, 'before the summary')
})

// Windows shows the launcher as `"C:\…\node.exe" C:\…\bin\..\cli\sidekick.js launch …` (bin/sidekick.cmd), or
// with forward slashes when Git Bash started it.
test('isLauncherCommand accepts either slash, and still needs `launch`', () => {
  assert.equal(isLauncherCommand('"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\a\\.claude\\plugins\\cache\\sidekick\\sidekick\\0.42.0\\bin\\..\\cli\\sidekick.js launch local'), true)
  assert.equal(isLauncherCommand('C:\\nodejs\\node.exe C:/Users/a/sidekick/cli/sidekick.js launch'), true)
  assert.equal(isLauncherCommand('C:\\nodejs\\node.exe C:\\Users\\a\\sidekick\\cli\\sidekick.js poll'), false)
  assert.equal(isLauncherCommand(LAUNCHER_CMD), true)
})

test('stopLauncher on Windows: the command line comes from the process table, and the tree is ended with taskkill', async () => {
  const file = path.join(tmp(), 'launcher.json')
  writeLauncher({ file, pid: 705, projectRoot: 'C:\\p' })
  const live = new Set([705])
  const trees = []
  const r = await stopLauncher({
    record: { pid: 705 }, file, platform: 'win32', waitMs: 20, pollMs: 10, termWaitMs: 20, sleep: async () => {},
    execFileImpl: async () => ({ code: 0, stdout: 'C:\\n\\node.exe C:\\sk\\cli\\sidekick.js launch' }),
    killImpl: (pid, sig) => { if (sig !== 0) throw new Error('no signals on Windows'); if (!live.has(pid)) { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e } },
    killTreeImpl: async (pid, opts) => { trees.push([pid, opts.force]); live.delete(pid) }
  })
  assert.deepEqual(r, { state: 'stopped', pid: 705 })
  assert.deepEqual(trees, [[705, true]])
  assert.equal(fs.existsSync(file), false)
})
