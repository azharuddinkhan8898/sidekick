'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const ds = require('./dev-server')

test('isUp treats 000 as down and any HTTP status as up', () => {
  assert.equal(ds.isUp('000'), false)
  assert.equal(ds.isUp('403'), true)
  assert.equal(ds.isUp('200'), true)
})

test('probeStatus: any response is its status; a refused connection is 000; redirects are not followed', async () => {
  let seen
  assert.equal(await ds.probeStatus({ url: 'http://x.test/a', fetchImpl: async (u, o) => { seen = o; return { status: 302 } } }), '302')
  assert.equal(seen.redirect, 'manual')
  assert.equal(await ds.probeStatus({ url: 'http://x.test/a', fetchImpl: async () => { throw new Error('ECONNREFUSED') } }), '000')
})

test('terminalCommand runs the configured command from the project root and tees it to the log', () => {
  const cmd = ds.terminalCommand({ command: 'nvm use 22.21.1 && cd web && npm run dev', cwd: '/p/my app', serverLog: '/s/server.log' })
  assert.equal(cmd, "cd '/p/my app' && mkdir -p '/s' && nvm use 22.21.1 && cd web && npm run dev 2>&1 | tee -a '/s/server.log'")
})

test("terminalCommand survives a single quote in a path", () => {
  assert.match(ds.terminalCommand({ command: 'x', cwd: "/p/it's", serverLog: '/s/l' }), /cd '\/p\/it'\\''s'/)
})

test('osascriptArgs escapes quotes and backslashes for AppleScript', () => {
  const [, script] = ds.osascriptArgs('echo "a\\b"')
  assert.match(script, /do script "echo \\"a\\\\b\\""/)
})

test('osascriptArgs sets the tab and returns its tty', () => {
  const [, script] = ds.osascriptArgs('npm start')
  assert.match(script, /tell application "Terminal"/)
  assert.match(script, /set t to do script "npm start"/)
  assert.match(script, /return tty of t/)
})

test('launchTerminal resolves the tty osascript prints', async () => {
  const via = (err, stdout) => ({ execFileImpl: (cmd, args, cb) => cb(err, stdout) })
  assert.equal(await ds.launchTerminal('x', via(null, '/dev/ttys012\n')), '/dev/ttys012')
  assert.equal(await ds.launchTerminal('x', via(null, '')), '')
  await assert.rejects(ds.launchTerminal('x', via(new Error('not allowed'))), /not allowed/)
})

test('waitForServer polls until up, and times out with the URL in the message', async () => {
  let n = 0
  await ds.waitForServer({ url: 'http://x.test', probeImpl: async () => (++n < 3 ? '000' : '200'), timeoutMs: 1000, intervalMs: 1 })
  assert.equal(n, 3)
  await assert.rejects(ds.waitForServer({ url: 'http://x.test', probeImpl: async () => '000', timeoutMs: 5, intervalMs: 1 }),
    /http:\/\/x\.test did not answer within/)
})

test('startDetached runs the command in a login shell (so nvm works), detached, output appended to the log', () => {
  const calls = []
  const fsImpl = { mkdirSync: () => {}, openSync: (p, f) => { calls.push(['open', p, f]); return 9 } }
  const pid = ds.startDetached({
    command: 'npm start', cwd: '/p', serverLog: '/s/server.log', shell: '/bin/zsh', fsImpl,
    spawnImpl: (cmd, args, opts) => { calls.push(['spawn', cmd, args, opts.cwd, opts.detached, opts.stdio]); return { pid: 77, unref: () => {} } }
  })
  assert.equal(pid, 77)
  assert.deepEqual(calls, [['open', '/s/server.log', 'a'], ['spawn', '/bin/zsh', ['-lic', 'npm start'], '/p', true, ['ignore', 9, 9]]])
})

test('checkHosts names the exact line to add, and passes when it is there', () => {
  assert.throws(() => ds.checkHosts({ url: 'http://local.todoapp.test:3000/x', hostsContents: '127.0.0.1 localhost' }),
    /local\.todoapp\.test is not in \/etc\/hosts[\s\S]*127\.0\.0\.1 local\.todoapp\.test/)
  ds.checkHosts({ url: 'http://local.todoapp.test:3000/x', hostsContents: '127.0.0.1 local.todoapp.test' })
})

test('waitForServer stops polling once its signal aborts, without throwing', async () => {
  const controller = new AbortController()
  let n = 0
  const waiting = ds.waitForServer({
    url: 'http://x.test', timeoutMs: 60000, intervalMs: 1, signal: controller.signal,
    probeImpl: async () => { n += 1; if (n === 3) controller.abort(); return '000' }
  })
  assert.equal(await waiting, false)
  assert.equal(n, 3)
})

test('startDetached on Windows: cmd.exe through shell: true, hidden, detached, output appended to the log', () => {
  const calls = []
  const fsImpl = { mkdirSync: () => {}, openSync: () => 9, closeSync: (fd) => calls.push(['close', fd]) }
  const pid = ds.startDetached({
    command: 'npm run dev', cwd: 'C:\\app', serverLog: 'C:\\s\\server.log', platform: 'win32', fsImpl,
    spawnImpl: (cmd, opts) => { calls.push(['spawn', cmd, opts]); return { pid: 88, on: () => {}, unref: () => {} } }
  })
  assert.equal(pid, 88)
  assert.deepEqual(calls[0], ['spawn', 'npm run dev', { cwd: 'C:\\app', detached: true, windowsHide: true, shell: true, stdio: ['ignore', 9, 9] }])
  assert.deepEqual(calls[1], ['close', 9], 'the parent closes its copy of the log fd')
})

// spawn reports a missing shell as an 'error' event after it returns; unhandled, that killed the launcher.
test('startDetached: a shell that cannot start throws a plain error, and its error event is handled', () => {
  let handled = false
  const child = { pid: undefined, on: (ev) => { if (ev === 'error') handled = true }, unref: () => {} }
  assert.throws(() => ds.startDetached({
    command: 'npm start', cwd: '/p', serverLog: '/s/server.log', shell: '/no/such/shell', platform: 'linux',
    fsImpl: { mkdirSync: () => {}, openSync: () => 9 }, spawnImpl: () => child
  }), /could not start the dev server.*\/no\/such\/shell.*npm start/s)
  assert.equal(handled, true)
})

test('hostsFile is /etc/hosts, or the Windows one under %SystemRoot%', () => {
  assert.equal(ds.hostsFile({ platform: 'darwin' }), '/etc/hosts')
  assert.equal(ds.hostsFile({ platform: 'linux' }), '/etc/hosts')
  assert.equal(ds.hostsFile({ platform: 'win32', env: { SystemRoot: 'D:\\Win' } }), 'D:\\Win\\System32\\drivers\\etc\\hosts')
  assert.equal(ds.hostsFile({ platform: 'win32', env: {} }), 'C:\\Windows\\System32\\drivers\\etc\\hosts')
})

test('checkHosts reads CRLF files, skips comments, and names the file', () => {
  ds.checkHosts({ url: 'http://app.test:3000', hostsContents: '# hosts\r\n127.0.0.1 app.test\r\n' })
  assert.throws(() => ds.checkHosts({ url: 'http://app.test:3000', hostsContents: '# 127.0.0.1 app.test\r\n', file: 'C:\\hosts' }),
    /app\.test is not in C:\\hosts/)
})
