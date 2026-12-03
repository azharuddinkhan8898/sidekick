// plugins/sidekick/cli/win-procs.js
// What ps, pgrep and lsof tell Sidekick on macOS and Linux, on Windows: the process table (pid, parent,
// start time, command line), who listens on a port, and ending a process tree. Through Windows PowerShell
// 5.1 and taskkill, both in every Windows 10/11, each called by its full path so nothing in the current
// directory (a project) can stand in for them. Every query resolves on failure (empty answer), never
// rejects: callers fail safe on "nothing seen", exactly as they do when pgrep finds nothing.
'use strict'
const path = require('path')
const { execFile } = require('child_process')

const systemRoot = (env = process.env) => env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows'
const POWERSHELL = (env) => path.win32.join(systemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const TASKKILL = (env) => path.win32.join(systemRoot(env), 'System32', 'taskkill.exe')

// UTF-8 out, or a profile path with an accented user name comes back in the console's code page.
function runPowerShell(script, { execFileImpl = execFile, env = process.env, timeout = 20000 } = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`]
  return new Promise((resolve) => {
    execFileImpl(POWERSHELL(env), args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || '') })
    })
  })
}

// ConvertTo-Json gives one object for one row and nothing for none.
function parseJsonRows(stdout) {
  const text = String(stdout || '').trim()
  if (!text) return []
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : [value]
  } catch {
    return []
  }
}

// PowerShell 5.1 serialises a DateTime as "/Date(1731766000000)/"; 7 as an ISO string. Both, and a number.
function parseStart(value) {
  if (typeof value === 'number') return value
  const m = /\/Date\((-?\d+)/.exec(String(value || ''))
  if (m) return Number(m[1])
  const t = Date.parse(String(value || ''))
  return Number.isFinite(t) ? t : 0
}

const PROCESS_SCRIPT = 'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ' +
  'ppid = $_.ParentProcessId; start = $_.CreationDate; cmd = $_.CommandLine } } | ConvertTo-Json -Compress'

// [{ pid, ppid, startedAt (ms), commandLine }] — every process this user can see.
async function listProcesses(opts = {}) {
  const { stdout } = await runPowerShell(PROCESS_SCRIPT, opts)
  return parseJsonRows(stdout)
    .map((r) => ({ pid: Number(r.pid), ppid: Number(r.ppid), startedAt: parseStart(r.start), commandLine: String(r.cmd || '') }))
    .filter((r) => Number.isInteger(r.pid) && r.pid > 0)
}

// Pids listening on a TCP port (any local address).
async function listeners(port, opts = {}) {
  const n = Number(port)
  if (!Number.isInteger(n) || n <= 0 || n > 65535) return []
  const script = `Get-NetTCPConnection -State Listen -LocalPort ${n} -ErrorAction SilentlyContinue | ` +
    'Select-Object -ExpandProperty OwningProcess | ConvertTo-Json -Compress'
  const { stdout } = await runPowerShell(script, opts)
  return [...new Set(parseJsonRows(stdout).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))]
}

// `pid` and everything under it, from a process table. A parent that died leaves its children with a ppid
// nothing has any more; they are not included (Sidekick only acts on a tree it can still see whole).
function treeOf(rows, pid) {
  const children = new Map()
  for (const r of rows) {
    if (!children.has(r.ppid)) children.set(r.ppid, [])
    children.get(r.ppid).push(r.pid)
  }
  const seen = new Set()
  const stack = rows.some((r) => r.pid === pid) ? [pid] : []
  while (stack.length) {
    const p = stack.pop()
    if (seen.has(p)) continue
    seen.add(p)
    for (const c of children.get(p) || []) if (c !== p) stack.push(c)
  }
  return seen
}

// taskkill /T ends the tree. Without /F it asks windows to close (a browser closes cleanly); console
// programs such as a dev server only stop with /F. Resolves with taskkill's exit code.
function killTree(pid, { force = false, execFileImpl = execFile, env = process.env } = {}) {
  const args = ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])]
  return new Promise((resolve) => {
    execFileImpl(TASKKILL(env), args, { windowsHide: true, timeout: 15000 }, (err) => resolve(err ? (typeof err.code === 'number' ? err.code : 1) : 0))
  })
}

// Whether a pid exists: signal 0 works on Windows too.
function isAlive(pid, killImpl = process.kill) {
  try { killImpl(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

module.exports = { runPowerShell, parseJsonRows, parseStart, listProcesses, listeners, treeOf, killTree, isAlive, POWERSHELL, TASKKILL }
