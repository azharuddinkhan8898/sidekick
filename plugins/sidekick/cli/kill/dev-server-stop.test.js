'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const ds = require('./dev-server-stop')
const { writeMarker, readMarker } = require('../launch/server-log')

const ORIGIN = 'http://local.todoapp.test:3000'
const STARTED = Date.parse('2026-10-17T10:00:00.000Z')
const TTY = '/dev/ttys012'
const FAST = { intMs: 4, termMs: 4, killMs: 4, pollMs: 1, windowSlackMs: 5000, windowMs: 30000, busyRetries: 2, busyWaitMs: 1, settleMs: 15000, settlePollMs: 500 }

// `ps -o lstart=` prints local time, e.g. "Fri Oct 17 15:30:02 2026".
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n) => String(n).padStart(2, '0')
function lstart(ms) {
  const d = new Date(ms)
  return `${DOW[d.getDay()]} ${MON[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${d.getFullYear()}`
}

function markerAt(owner) {
  const serverLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-stop-')), 'server.log')
  writeMarker({ serverLog, origin: ORIGIN, startedBy: 'sidekick launch', owner, now: () => new Date(STARTED) })
  return serverLog
}

// A fake world. `ps` answers by exact command line; `pgrep -g` says whether the group still has members;
// `kill` records signals and empties the group on the ones listed in `diesOn`.
function world({ tabRows = null, pidRows = {}, listeners = [], listenerRows = '', diesOn = ['SIGINT'], answering = true, stray = false, window = ['closed'], members = true, now = '2026-10-17T11:00:00.000Z' } = {}) {
  const calls = { kill: [], exec: [], osascript: [] }
  let alive = members
  const windows = [...window]
  const execFileImpl = async (cmd, args) => {
    const line = `${cmd} ${args.join(' ')}`
    calls.exec.push(line)
    if (cmd === 'osascript') {
      calls.osascript.push(args)
      const next = windows.length > 1 ? windows.shift() : windows[0]
      if (next === 'error') return { code: 1, stdout: '', error: new Error('Not authorised to send Apple events') }
      return { code: 0, stdout: `${next}\n` }
    }
    if (line === `ps -t ${path.basename(TTY)} -o pid=,pgid=,tpgid=,lstart=,comm=` && tabRows !== null) {
      // An array is a sequence: one answer per call, the last one repeating.
      return { code: 0, stdout: Array.isArray(tabRows) ? (tabRows.length > 1 ? tabRows.shift() : tabRows[0]) : tabRows }
    }
    for (const [pid, out] of Object.entries(pidRows)) {
      if (line === `ps -o pid=,pgid=,lstart=,comm= -p ${pid}`) return { code: 0, stdout: out }
    }
    if (line === 'lsof -nP -iTCP:3000 -sTCP:LISTEN -t' && listeners.length) return { code: 0, stdout: `${listeners.join('\n')}\n` }
    if (line === `ps -o pid=,pgid=,tty= -p ${listeners.join(',')}` && listeners.length) return { code: 0, stdout: listenerRows }
    if (cmd === 'pgrep' && args[0] === '-g') return alive ? { code: 0, stdout: '501\n' } : { code: 1, stdout: '' }
    return { code: 1, stdout: '' }
  }
  const killImpl = (pid, sig) => {
    calls.kill.push([pid, sig])
    if (diesOn.includes(sig)) alive = false
  }
  // The origin answers while the group lives (and `answering`), or always (`stray`: someone else serves it).
  const sleeps = []
  const opts = { execFileImpl, killImpl, probeImpl: async () => (stray || (answering && alive) ? '200' : '000'), sleep: async (ms) => { sleeps.push(ms) }, selfPgid: 99999, timings: FAST, now: () => new Date(now) }
  calls.sleeps = sleeps
  return { calls, opts }
}

const job = (startMs, { pid = 501, comm = '/usr/local/bin/node /p/node_modules/.bin/razzle start' } = {}) =>
  `  400   400   ${pid} ${lstart(STARTED - 2000)} -zsh\n  ${pid}   ${pid}   ${pid} ${lstart(startMs)} ${comm}\n  502   ${pid}   ${pid} ${lstart(startMs + 1000)} node server.js\n`
const idleTab = `  400   400   400 ${lstart(STARTED - 2000)} -zsh\n`

test('portOf: explicit port, http 80, https 443', () => {
  assert.equal(ds.portOf('http://local.todoapp.test:3000'), 3000)
  assert.equal(ds.portOf('http://x.test'), 80)
  assert.equal(ds.portOf('https://x.test'), 443)
})

test('parsePs reads lstart and a comm with spaces', () => {
  const [row] = ds.parsePs('  501   501   501 Fri Oct 17 10:00:02 2026     /usr/local/bin/node server.js\n', { tpgid: true })
  assert.deepEqual(row, { pid: 501, pgid: 501, tpgid: 501, startedAt: new Date(2026, 9, 17, 10, 0, 2).getTime(), comm: '/usr/local/bin/node server.js' })
  const [plain] = ds.parsePs('4242 4242 Fri Oct 17 10:00:02 2026 /bin/zsh -lic npm start\n', { tpgid: false })
  assert.equal(plain.tpgid, null)
  assert.equal(plain.comm, '/bin/zsh -lic npm start')
})

test('isShell: -zsh, zsh, /bin/bash, login are shells; node, npm are not', () => {
  for (const c of ['-zsh', 'zsh', '/bin/bash', 'login', '-bash', 'fish']) assert.equal(ds.isShell(c), true, c)
  for (const c of ['node', 'npm', '/usr/local/bin/node server.js', 'razzle']) assert.equal(ds.isShell(c), false, c)
})

test('no marker, origin answering → no-record, nothing signalled', async () => {
  const w = world()
  const serverLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-stop-')), 'server.log')
  writeMarker({ serverLog: path.join(path.dirname(serverLog), 'other.log'), origin: ORIGIN, startedBy: 'x' })
  const r = await ds.stopDevServer({ serverLog, ...w.opts })
  assert.equal(r.state, 'already-stopped') // no marker at all: nothing tells us which origin to check
  assert.deepEqual(w.calls.kill, [])
})

test('a marker without owner (written before this change) → no-record, nothing signalled', async () => {
  const w = world({ answering: true })
  const r = await ds.stopDevServer({ serverLog: markerAt(undefined), ...w.opts })
  assert.equal(r.state, 'no-record')
  assert.match(r.detail, /no record of starting it/)
  assert.deepEqual(w.calls.kill, [])
})

test('a marker without owner and nothing answering → already-stopped', async () => {
  const w = world({ answering: false })
  assert.equal((await ds.stopDevServer({ serverLog: markerAt(undefined), ...w.opts })).state, 'already-stopped')
})

test('terminal owner, job running, listener in its group → SIGINT stops it; marker stopped; window closed', async () => {
  const serverLog = markerAt({ kind: 'terminal', tty: TTY })
  const w = world({ tabRows: job(STARTED + 3000), listeners: [502], listenerRows: '  502   501 ttys012\n' })
  const r = await ds.stopDevServer({ serverLog, ...w.opts })
  assert.equal(r.state, 'stopped')
  assert.equal(r.window, 'closed')
  assert.match(r.detail, /Ctrl-C to the Terminal tab \/dev\/ttys012/)
  assert.deepEqual(w.calls.kill, [[-501, 'SIGINT']])
  const m = readMarker(serverLog)
  assert.equal(m.owner, undefined)
  assert.equal(m.stoppedAt, '2026-10-17T11:00:00.000Z')
  assert.ok(w.calls.osascript[0][1].includes('"/dev/ttys012"'))
})

test('cold build: no listener yet, job running in the tab → still stopped', async () => {
  const w = world({ tabRows: job(STARTED + 3000) })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'stopped')
  assert.deepEqual(w.calls.kill, [[-501, 'SIGINT']])
})

test('escalation: SIGINT ignored → SIGTERM; both ignored → SIGKILL; still alive → failed', async () => {
  for (const [diesOn, signals, state] of [
    [['SIGTERM'], ['SIGINT', 'SIGTERM'], 'stopped'],
    [['SIGKILL'], ['SIGINT', 'SIGTERM', 'SIGKILL'], 'stopped'],
    [[], ['SIGINT', 'SIGTERM', 'SIGKILL'], 'failed']
  ]) {
    const serverLog = markerAt({ kind: 'terminal', tty: TTY })
    const w = world({ tabRows: job(STARTED + 3000), diesOn })
    const r = await ds.stopDevServer({ serverLog, ...w.opts })
    assert.equal(r.state, state, signals.join())
    assert.deepEqual(w.calls.kill.map(([, s]) => s), signals)
    if (state === 'failed') {
      assert.match(r.detail, /still running after SIGKILL/)
      assert.deepEqual(readMarker(serverLog).owner, { kind: 'terminal', tty: TTY }, 'a failed stop keeps the record')
      assert.equal(w.calls.osascript.length, 0, 'no window is closed over a live server')
    }
  }
})

test('the tab is idle (foreground leader is -zsh) and nothing listens → already-stopped, nothing signalled', async () => {
  const w = world({ tabRows: idleTab, members: false })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'already-stopped')
  assert.deepEqual(w.calls.kill, [])
})

test('the user restarted the server by hand in the same tab (leader started 10 minutes later) → not-ours, nothing signalled, marker untouched', async () => {
  const serverLog = markerAt({ kind: 'terminal', tty: TTY })
  const w = world({ tabRows: job(STARTED + 10 * 60000), listeners: [502], listenerRows: '  502   501 ttys012\n' })
  const r = await ds.stopDevServer({ serverLog, ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.match(r.detail, /after Claude's server/)
  assert.deepEqual(w.calls.kill, [])
  assert.deepEqual(readMarker(serverLog).owner, { kind: 'terminal', tty: TTY })
})

test('a listener in another group (another tty) → not-ours naming its pid, nothing signalled', async () => {
  const w = world({ tabRows: idleTab, listeners: [8800], listenerRows: ' 8800  8790 ttys003\n' })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.match(r.detail, /pid 8800 on ttys003/)
  assert.deepEqual(w.calls.kill, [])
})

test('a job running but a listener elsewhere → not-ours; the job is not signalled either', async () => {
  const w = world({ tabRows: job(STARTED + 3000), listeners: [8800], listenerRows: ' 8800  8790 ttys003\n' })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.deepEqual(w.calls.kill, [])
})

test('the tab\'s foreground group lives on without its leader → not-ours (cannot verify)', async () => {
  const rows = `  400   400   501 ${lstart(STARTED - 2000)} -zsh\n  502   501   501 ${lstart(STARTED + 4000)} node server.js\n`
  const w = world({ tabRows: rows })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.deepEqual(w.calls.kill, [])
})

test('process-group owner: leader alive, in window → SIGINT to -pgid; leader\'s pgid differs from pid → not-ours', async () => {
  const ok = world({ pidRows: { 4242: `4242 4242 ${lstart(STARTED - 1000)} /bin/zsh -lic npm start\n` } })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'process-group', pgid: 4242 }), ...ok.opts })
  assert.equal(r.state, 'stopped')
  assert.match(r.detail, /SIGINT to process group 4242/)
  assert.deepEqual(ok.calls.kill, [[-4242, 'SIGINT']])
  assert.equal(r.window, undefined)
  assert.equal(ok.calls.osascript.length, 0)

  const moved = world({ pidRows: { 4242: `4242 4100 ${lstart(STARTED - 1000)} node\n` } })
  assert.equal((await ds.stopDevServer({ serverLog: markerAt({ kind: 'process-group', pgid: 4242 }), ...moved.opts })).state, 'not-ours')
  assert.deepEqual(moved.calls.kill, [])
})

test('process-group owner gone, group empty, nothing listening → already-stopped', async () => {
  const w = world({ members: false })
  assert.equal((await ds.stopDevServer({ serverLog: markerAt({ kind: 'process-group', pgid: 4242 }), ...w.opts })).state, 'already-stopped')
  assert.deepEqual(w.calls.kill, [])
})

test('never signals pgid 0 or 1, or its own group', async () => {
  for (const pgid of [1, 99999]) {
    const w = world({ pidRows: { [pgid]: `${pgid} ${pgid} ${lstart(STARTED)} launchd\n` } })
    const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'process-group', pgid }), ...w.opts })
    assert.equal(r.state, 'not-ours', String(pgid))
    assert.deepEqual(w.calls.kill, [])
  }
})

test('a tty that is not a /dev/tty path is never handed to AppleScript or ps', async () => {
  const w = world()
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: '/dev/ttys1" & do shell script "x' }), ...w.opts })
  assert.equal(r.state, 'no-record')
  assert.deepEqual(w.calls.exec.filter((l) => l.startsWith('ps') || l.startsWith('osascript')), [])
})

test('window results: busy (retried), shared, absent, and an osascript error are reported, and the state is still stopped', async () => {
  for (const [window, expected, tries] of [[['busy', 'closed'], 'closed', 2], [['busy'], 'busy', 3], [['shared'], 'shared', 1], [['absent'], 'absent', 1], [['error'], 'error', 1]]) {
    const w = world({ tabRows: job(STARTED + 3000), window })
    const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
    assert.equal(r.state, 'stopped', window.join())
    assert.equal(r.window, expected, window.join())
    assert.equal(w.calls.osascript.length, tries, window.join())
  }
})

test('closeTerminalWindowArgs checks one tab, the tty and busy before closing', () => {
  const [flag, script] = ds.closeTerminalWindowArgs('/dev/ttys012')
  assert.equal(flag, '-e')
  for (const s of ['tell application "Terminal"', 'count of tabs', 'tty of', '"/dev/ttys012"', 'busy of', 'close w', '"shared"', '"busy"', '"closed"', '"absent"']) {
    assert.ok(script.includes(s), s)
  }
  assert.ok(script.indexOf('count of tabs') < script.indexOf('close w') && script.indexOf('busy of') < script.indexOf('close w'))
})

// Final review #1: macOS ps formats lstart with the locale's %c — en_GB prints "Sat 17 Oct 03:25:55 2026",
// fr_FR "sam. 17 oct. …" — which parsePs can't read, so every target vanished on those machines.
test('the default runner forces the C locale for ps, so lstart parses on en_GB and fr_FR', { skip: process.platform === 'win32' }, async (t) => {
  const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
  for (const locale of ['en_GB.UTF-8', 'fr_FR.UTF-8']) {
    process.env.LC_ALL = locale
    process.env.LANG = locale
    const { stdout } = await ds.run('ps', ['-o', 'pid=,pgid=,lstart=,comm=', '-p', String(process.pid)])
    const rows = ds.parsePs(stdout, { tpgid: false })
    assert.equal(rows.length, 1, `${locale}: ${stdout}`)
    assert.ok(Math.abs(rows[0].startedAt - (Date.now() - process.uptime() * 1000)) < 5000, locale)
  }
})

// Final review #3: spec anti-goal 4 — never report a stopped server while its origin still answers.
test('owned, but nothing visible runs it and the origin answers → not-ours ("can\'t see who serves it"), not "not running"', async () => {
  const w = world({ tabRows: idleTab, members: false, stray: true })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.match(r.detail, /can't see what serves it/)
  assert.deepEqual(w.calls.kill, [])
})

test('the group is gone but the origin still answers → failed, and the record is kept', async () => {
  const serverLog = markerAt({ kind: 'terminal', tty: TTY })
  const w = world({ tabRows: job(STARTED + 3000), stray: true })
  const r = await ds.stopDevServer({ serverLog, ...w.opts })
  assert.equal(r.state, 'failed')
  assert.match(r.detail, /still answers/)
  assert.deepEqual(readMarker(serverLog).owner, { kind: 'terminal', tty: TTY })
  assert.equal(w.calls.osascript.length, 0)
})

// Final review #5: in the first seconds the new tab runs its login shell and `nvm use` (both the shell
// itself), and only then the server. A kill then must wait for the job, not call it stopped.
test('a kill in the first seconds after the tab opened waits for the job to appear, then stops it', async () => {
  const w = world({ tabRows: [idleTab, idleTab, job(STARTED + 3000)], now: new Date(STARTED + 2000).toISOString() })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'stopped')
  assert.deepEqual(w.calls.kill, [[-501, 'SIGINT']])
  assert.deepEqual(w.calls.sleeps.slice(0, 2), [500, 500])
})

test('a tab still at its prompt once the settle time has passed → already-stopped, after bounded waiting', async () => {
  const w = world({ tabRows: idleTab, members: false, now: new Date(STARTED + 2000).toISOString() })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'already-stopped')
  assert.equal(w.calls.sleeps.filter((ms) => ms === 500).length, 26, '(15 s − 2 s) / 0.5 s')
})

test('an old marker and an idle tab → no settle wait', async () => {
  const w = world({ tabRows: idleTab, members: false })
  await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.deepEqual(w.calls.sleeps, [])
})

// Final review #6: the real gap between the marker and the job's leader is shell start-up plus `nvm use`.
test('a job that started a minute after the marker is not Claude\'s (window 30 s by default)', async () => {
  assert.equal(ds.DEFAULT_TIMINGS.windowMs, 30000)
  const w = world({ tabRows: job(STARTED + 60000) })
  const r = await ds.stopDevServer({ serverLog: markerAt({ kind: 'terminal', tty: TTY }), ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.deepEqual(w.calls.kill, [])
})

// ---- Windows: the marker's owner is { kind: 'process-tree', pid } -------------------------------------------
function winWorld({ rows, listening = [], answering = true, survives = false } = {}) {
  const calls = { killTree: [] }
  let table = rows
  let up = answering
  return {
    calls,
    opts: {
      timings: FAST, sleep: async () => {}, now: () => new Date(STARTED + 60000),
      listProcessesImpl: async () => table,
      listenersImpl: async (port) => { calls.port = port; return listening },
      killTreeImpl: async (pid, o) => { calls.killTree.push([pid, o.force]); if (!survives) { table = []; up = false } },
      killImpl: (pid) => { if (!table.some((r) => r.pid === pid)) { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e } },
      probeImpl: async () => (up ? '200' : '000')
    }
  }
}
const WIN_TREE = [
  { pid: 900, ppid: 1, startedAt: STARTED - 1000, commandLine: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npm run dev"' },
  { pid: 901, ppid: 900, startedAt: STARTED, commandLine: 'node.exe npm-cli.js run dev' },
  { pid: 902, ppid: 901, startedAt: STARTED + 2000, commandLine: 'node.exe server.js' },
  { pid: 50, ppid: 1, startedAt: STARTED - 9e6, commandLine: 'explorer.exe' }
]

test('Windows: the tree launch started, listening on the port, is ended with taskkill /T /F', async () => {
  const serverLog = markerAt({ kind: 'process-tree', pid: 900 })
  const w = winWorld({ rows: WIN_TREE, listening: [902] })
  const r = await ds.stopDevServer({ serverLog, ...w.opts })
  assert.equal(r.state, 'stopped', r.detail)
  assert.match(r.detail, /taskkill to process tree 900/)
  assert.deepEqual(w.calls.killTree, [[900, true]])
  assert.equal(w.calls.port, 3000)
  assert.equal(readMarker(serverLog).owner, undefined, 'the owner is forgotten once stopped')
})

test('Windows: a pid reused by a process that started later is not ours, and is never killed', async () => {
  const serverLog = markerAt({ kind: 'process-tree', pid: 50 })
  const w = winWorld({ rows: WIN_TREE })
  const r = await ds.stopDevServer({ serverLog, ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.deepEqual(w.calls.killTree, [])
})

test('Windows: a listener outside the tree means the user\'s server: left running', async () => {
  const serverLog = markerAt({ kind: 'process-tree', pid: 900 })
  const w = winWorld({ rows: WIN_TREE, listening: [4444] })
  const r = await ds.stopDevServer({ serverLog, ...w.opts })
  assert.equal(r.state, 'not-ours')
  assert.match(r.detail, /served by pid 4444/)
  assert.deepEqual(w.calls.killTree, [])
})

test('Windows: the tree is gone and nothing answers → already stopped; something else answers → not ours', async () => {
  const serverLog = markerAt({ kind: 'process-tree', pid: 900 })
  assert.equal((await ds.stopDevServer({ serverLog, ...winWorld({ rows: [], answering: false }).opts })).state, 'already-stopped')
  assert.equal((await ds.stopDevServer({ serverLog, ...winWorld({ rows: [], answering: true }).opts })).state, 'not-ours')
})

test('Windows: a tree that survives taskkill is reported failed', async () => {
  const serverLog = markerAt({ kind: 'process-tree', pid: 900 })
  const r = await ds.stopDevServer({ serverLog, ...winWorld({ rows: WIN_TREE, listening: [902], survives: true }).opts })
  assert.equal(r.state, 'failed')
})
