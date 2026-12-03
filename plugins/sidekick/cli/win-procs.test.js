'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const w = require('./win-procs')

const ENV = { SystemRoot: 'C:\\WINDOWS' }
// A fake execFile: records the call, answers with `stdout` (or an error).
const fake = (stdout, err = null) => {
  const calls = []
  const execFileImpl = (cmd, args, opts, cb) => { calls.push({ cmd, args, opts }); cb(err, stdout) }
  return { calls, execFileImpl }
}

test('PowerShell and taskkill are called by full path, never looked up in the current directory', async () => {
  const ps = fake('[]')
  await w.listProcesses({ execFileImpl: ps.execFileImpl, env: ENV })
  assert.equal(ps.calls[0].cmd, 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(ps.calls[0].args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'])
  assert.match(ps.calls[0].args[5], /^\[Console\]::OutputEncoding = \[System\.Text\.Encoding\]::UTF8; Get-CimInstance Win32_Process/)
  assert.equal(ps.calls[0].opts.windowsHide, true)
  const tk = fake('')
  assert.equal(await w.killTree(77, { force: true, execFileImpl: tk.execFileImpl, env: ENV }), 0)
  assert.equal(tk.calls[0].cmd, 'C:\\WINDOWS\\System32\\taskkill.exe')
  assert.deepEqual(tk.calls[0].args, ['/PID', '77', '/T', '/F'])
  await w.killTree(77, { execFileImpl: tk.execFileImpl, env: ENV })
  assert.deepEqual(tk.calls[1].args, ['/PID', '77', '/T'], 'without force: ask windows to close')
})

test('listProcesses parses PowerShell 5.1 and 7 output, one row or many, and fails to []', async () => {
  const many = JSON.stringify([
    { pid: 4, ppid: 0, start: '/Date(1731766000000)/', cmd: null },
    { pid: 900, ppid: 4, start: '2026-11-16T10:00:00.000Z', cmd: 'cmd.exe /c "npm run dev"' }
  ])
  assert.deepEqual(await w.listProcesses({ execFileImpl: fake(many).execFileImpl, env: ENV }), [
    { pid: 4, ppid: 0, startedAt: 1731766000000, commandLine: '' },
    { pid: 900, ppid: 4, startedAt: Date.parse('2026-11-16T10:00:00.000Z'), commandLine: 'cmd.exe /c "npm run dev"' }
  ])
  const one = JSON.stringify({ pid: 5, ppid: 4, start: '/Date(1)/', cmd: 'x' })
  assert.equal((await w.listProcesses({ execFileImpl: fake(one).execFileImpl, env: ENV })).length, 1)
  assert.deepEqual(await w.listProcesses({ execFileImpl: fake('', new Error('not windows')).execFileImpl, env: ENV }), [])
  assert.deepEqual(await w.listProcesses({ execFileImpl: fake('not json').execFileImpl, env: ENV }), [])
})

test('listeners: a number, an array, or nothing; a bad port asks nothing', async () => {
  const f = fake('[1234,1234,5678]')
  assert.deepEqual(await w.listeners(3000, { execFileImpl: f.execFileImpl, env: ENV }), [1234, 5678])
  assert.match(f.calls[0].args[5], /Get-NetTCPConnection -State Listen -LocalPort 3000 /)
  assert.deepEqual(await w.listeners(3000, { execFileImpl: fake('4321').execFileImpl, env: ENV }), [4321])
  assert.deepEqual(await w.listeners(3000, { execFileImpl: fake('').execFileImpl, env: ENV }), [])
  const none = fake('[]')
  assert.deepEqual(await w.listeners('3000; Remove-Item x', { execFileImpl: none.execFileImpl, env: ENV }), [])
  assert.equal(none.calls.length, 0)
})

test('treeOf: the root and every descendant; nothing for a root that is gone', () => {
  const rows = [{ pid: 1, ppid: 0 }, { pid: 2, ppid: 1 }, { pid: 3, ppid: 2 }, { pid: 4, ppid: 9 }, { pid: 5, ppid: 5 }]
  assert.deepEqual([...w.treeOf(rows, 1)].sort(), [1, 2, 3])
  assert.deepEqual([...w.treeOf(rows, 5)], [5])
  assert.deepEqual([...w.treeOf(rows, 9)], [])
})

test('isAlive: signal 0 answers, EPERM is alive, ESRCH is not', () => {
  assert.equal(w.isAlive(1, () => {}), true)
  assert.equal(w.isAlive(1, () => { throw Object.assign(new Error('x'), { code: 'EPERM' }) }), true)
  assert.equal(w.isAlive(1, () => { throw Object.assign(new Error('x'), { code: 'ESRCH' }) }), false)
})
