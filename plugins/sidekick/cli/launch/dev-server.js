// plugins/sidekick/cli/launch/dev-server.js
// Starting the project's dev server when an env says how, and knowing when it answers. Ported from
// the launcher Sidekick grew out of; the command now comes from .sidekick/config.js instead of being hard-coded.
'use strict'
const fs = require('fs')
const path = require('path')
const { execFile, spawn } = require('child_process')

// An unauthenticated SSR request can answer 403, so "up" means *any* HTTP status. '000' = nothing listening.
const isUp = (status) => status !== '000'

async function probeStatus({ url, fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { redirect: 'manual', signal: controller.signal })
    return String(res.status)
  } catch {
    return '000'
  } finally {
    clearTimeout(timer)
  }
}

// Resolves true once up, false if `signal` aborts first (the launch gave up for another reason, and a
// poll left running would hold the process open for the rest of the timeout).
async function waitForServer({ probeImpl, url, timeoutMs, intervalMs, signal, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal && signal.aborted) return false
    if (isUp(await probeImpl({ url }))) return true
    if (signal && signal.aborted) return false
    if (Date.now() >= deadline) {
      throw new Error(`[sidekick] ${url} did not answer within ${Math.round(timeoutMs / 1000)}s. ` +
        "Check the dev server's window or log for the build output.")
    }
    await sleep(intervalMs)
  }
}

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`

// `tee` rather than a redirect, so the window the user watches is unchanged and the agent can still
// read the output (`sidekick context --server-log`).
function terminalCommand({ command, cwd, serverLog }) {
  return `cd ${shq(cwd)} && mkdir -p ${shq(path.dirname(serverLog))} && ${command} 2>&1 | tee -a ${shq(serverLog)}`
}

function osascriptArgs(command) {
  const escaped = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  // The new tab's tty goes back to the caller: the server-log marker records it, so `sidekick kill` can
  // find the job running in that tab.
  return ['-e', `tell application "Terminal"\nactivate\nset t to do script "${escaped}"\nreturn tty of t\nend tell`]
}

// Resolves the new tab's tty (/dev/ttysNNN), or '' if Terminal reported none.
function launchTerminal(command, { execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl('osascript', osascriptArgs(command), (err, stdout) => (err ? reject(err) : resolve(String(stdout || '').trim())))
  })
}

// Not macOS: no Terminal to open, so a detached process with its output appended to the same log.
//   Linux: a login shell (nvm is a shell function and needs one); its process group is what kill stops.
//   Windows: cmd.exe, through Node's own `shell: true` (cmd.exe /d /s /c "<command>"), hidden; npm, nvm-windows
//   and Volta all work from PATH there. Its process tree is what kill stops.
// A shell that cannot start throws here, never as an unhandled 'error' event that would kill the launcher.
function startDetached({
  command, cwd, serverLog, spawnImpl = spawn, platform = process.platform,
  shell = process.env.SHELL || '/bin/sh', fsImpl = fs
}) {
  fsImpl.mkdirSync(path.dirname(serverLog), { recursive: true })
  const fd = fsImpl.openSync(serverLog, 'a')
  let child
  try {
    child = platform === 'win32'
      ? spawnImpl(command, { cwd, detached: true, windowsHide: true, shell: true, stdio: ['ignore', fd, fd] })
      : spawnImpl(shell, ['-lic', command], { cwd, detached: true, stdio: ['ignore', fd, fd] })
  } finally {
    if (fsImpl.closeSync) try { fsImpl.closeSync(fd) } catch { /* the child holds its own copy */ }
  }
  if (child.on) child.on('error', () => {}) // reported below, through the missing pid
  if (!child.pid) {
    throw new Error(`[sidekick] could not start the dev server (${platform === 'win32' ? 'cmd.exe' : shell} did not start). ` +
      `Start it yourself (${command}) and launch again — Sidekick reuses a server that already answers.`)
  }
  child.unref()
  return child.pid
}

// The hosts file the OS reads: /etc/hosts, or %SystemRoot%\System32\drivers\etc\hosts on Windows.
function hostsFile({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return '/etc/hosts'
  return path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
}

function checkHosts({ url, hostsContents, file = '/etc/hosts' }) {
  const host = new URL(url).hostname
  const lines = hostsContents.split(/\r?\n/).map((line) => line.replace(/#.*/, ''))
  if (!lines.some((line) => line.trim().split(/\s+/).slice(1).includes(host))) {
    throw new Error(`[sidekick] ${host} is not in ${file}, so the app is unreachable. Add:\n  127.0.0.1 ${host}`)
  }
}

module.exports = { isUp, probeStatus, waitForServer, terminalCommand, osascriptArgs, launchTerminal, startDetached, hostsFile, checkHosts }
