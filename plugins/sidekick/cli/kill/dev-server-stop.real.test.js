'use strict'
// Real processes, real signals: a detached parent (its own process group) with a child that listens, the
// shape of `sh -lic 'npm run dev'` → the server. Only this test's own group is ever signalled.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const { spawn, execFileSync } = require('child_process')
const { stopDevServer } = require('./dev-server-stop')
const { writeMarker } = require('../launch/server-log')

const PARENT = `
const { spawn } = require('child_process')
const child = spawn(process.execPath, ['-e', "require('http').createServer((q, s) => s.end('ok')).listen(0, '127.0.0.1', function () { process.stdout.write(String(this.address().port) + '\\\\n') })"], { stdio: ['ignore', 'inherit', 'inherit'] })
process.on('SIGINT', () => {}) // like npm: the parent waits for its child rather than dying first
child.on('exit', () => process.exit(0))
`

const groupAlive = (pgid) => {
  try { return execFileSync('pgrep', ['-g', String(pgid)], { encoding: 'utf8' }).trim() !== '' } catch { return false }
}
const refused = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1')
  s.on('connect', () => { s.destroy(); resolve(false) })
  s.on('error', () => resolve(true))
})

test('a real detached group (a parent with a listening child) is stopped by its recorded pgid', { skip: process.platform === 'win32' }, async (t) => {
  const parent = spawn(process.execPath, ['-e', PARENT], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] })
  const pgid = parent.pid
  t.after(() => { try { process.kill(-pgid, 'SIGKILL') } catch { /* already gone */ } })
  const port = await new Promise((resolve, reject) => {
    parent.stdout.once('data', (d) => resolve(Number(String(d).trim())))
    parent.once('exit', () => reject(new Error('parent exited before its child listened')))
  })
  assert.ok(port > 0)
  assert.equal(groupAlive(pgid), true)

  const serverLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-stop-real-')), 'server.log')
  writeMarker({ serverLog, origin: `http://127.0.0.1:${port}`, startedBy: 'sidekick launch', owner: { kind: 'process-group', pgid } })

  const result = await stopDevServer({ serverLog })
  assert.equal(result.state, 'stopped', JSON.stringify(result))
  assert.equal(groupAlive(pgid), false, 'every process in the group is gone')
  assert.equal(await refused(port), true, 'the port is free')
})
