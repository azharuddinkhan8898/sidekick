// plugins/sidekick/cli/kill/kill.js
// `sidekick kill` (spec 2026-10-17): end the session completely — the Sidekick browser, the launcher, the
// dev server Claude started, the bridge and Claude's poll — and leave alone anything the user started.
// `sidekick stop` still stops only the bridge.
'use strict'
const fs = require('fs')
const { execFile } = require('child_process')
const browser = require('../launch/browser')
const { PROFILE_DIR, SERVER_LOG } = require('../launch/run')
const { LAUNCHER_FILE, KILLED_FILE, readLauncher, writeKilled } = require('../launch/session-files')
const { stopDevServer } = require('./dev-server-stop')
const path = require('path')
const { STATE_DIR } = require('../../bridge/state')
const winProcs = require('../win-procs')

// A pid's command line: `ps` on macOS and Linux, the process table on Windows (there is no ps).
const psCommand = (pid, { platform = process.platform, listProcessesImpl = winProcs.listProcesses } = {}) => {
  if (platform === 'win32') {
    return listProcessesImpl().then((rows) => {
      const row = rows.find((r) => r.pid === Number(pid))
      return { code: row ? 0 : 1, stdout: row ? row.commandLine : '' }
    })
  }
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }, (err, stdout) => resolve({ code: err ? 1 : 0, stdout: stdout || '' }))
  })
}

// Its command line is `node …/cli/sidekick.js launch …` (bin/sidekick → with-node.cmd → node), so a pid
// the OS has since given to something else is never signalled. Either slash: Windows shows `cli\sidekick.js`.
const isLauncherCommand = (cmd) => /cli[\\/]sidekick\.js\b/.test(cmd) && /\slaunch(\s|$)/.test(cmd)

// SIGTERM on macOS and Linux (the launcher's handler exits cleanly). Windows has no SIGTERM to catch, so
// the launcher's tree is ended with taskkill.
const terminate = (pid, { platform = process.platform, killImpl = process.kill, killTreeImpl = winProcs.killTree } = {}) => {
  if (platform === 'win32') return killTreeImpl(pid, { force: true })
  try { killImpl(pid, 'SIGTERM') } catch { /* exited between the check and the signal */ }
  return undefined
}

// `record` is read before the browser closes: the launcher exits with its browser and deletes the file.
async function stopLauncher({
  record, file = LAUNCHER_FILE, platform = process.platform,
  execFileImpl = (cmd, args) => psCommand(args[args.length - 1], { platform }), killImpl = process.kill,
  killTreeImpl = winProcs.killTree,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), waitMs = 3000, pollMs = 100, termWaitMs = 2000, fsImpl = fs
} = {}) {
  if (!record) return { state: 'none' }
  const { pid } = record
  const alive = () => {
    try { killImpl(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
  }
  const dropFile = () => {
    try {
      const current = JSON.parse(fsImpl.readFileSync(file, 'utf8'))
      if (current && current.pid === pid) fsImpl.unlinkSync(file)
    } catch { /* gone already */ }
  }
  const waitGone = async (ms) => {
    for (let i = 0; i < Math.max(1, Math.ceil(ms / pollMs)); i += 1) {
      if (!alive()) return true
      await sleep(pollMs)
    }
    return !alive()
  }
  if (!alive()) { dropFile(); return { state: 'none' } }
  const { stdout } = await execFileImpl('ps', ['-o', 'command=', '-p', String(pid)])
  if (!isLauncherCommand(stdout)) { dropFile(); return { state: 'not-launcher', pid } }
  if (await waitGone(waitMs)) { dropFile(); return { state: 'exited', pid } }
  await terminate(pid, { platform, killImpl, killTreeImpl })
  if (await waitGone(termWaitMs)) { dropFile(); return { state: 'stopped', pid } }
  return { state: 'failed', pid }
}

const WINDOW = {
  closed: '; window closed',
  busy: '; window left open — its tab is busy',
  shared: '; window left open — it has other tabs',
  error: "; window left open — Terminal didn't answer",
  absent: ''
}

async function runKill({
  log = (m) => process.stdout.write(`${m}\n`),
  stateFiles = { launcherFile: LAUNCHER_FILE, killedFile: KILLED_FILE },
  profileDir = PROFILE_DIR, serverLog = SERVER_LOG, replayDir = path.join(STATE_DIR, 'replay'),
  isUpImpl = () => require('../sidekick').isUp(), requestImpl = (...a) => require('../sidekick').request(...a),
  readLauncherImpl = readLauncher, findProfileOwnerPidsImpl = browser.findProfileOwnerPids,
  closeProfileOwnerImpl = browser.closeExistingProfileOwner, stopLauncherImpl = stopLauncher,
  stopDevServerImpl = stopDevServer, writeKilledImpl = writeKilled
} = {}) {
  const say = (m) => log(`[sidekick] ${m}`)
  let failed = false

  // 1–2. The launcher's record, then the browser (the launcher exits with it), then the launcher itself:
  //      one still waiting on a cold build or on auth has no browser yet and is stopped here.
  const record = readLauncherImpl({ file: stateFiles.launcherFile })
  const browserPids = await findProfileOwnerPidsImpl(profileDir)
  if (browserPids.length) {
    await closeProfileOwnerImpl({ profileDir })
    say(`browser: closed (pid ${browserPids.join(', ')})`)
  } else {
    say('browser: not running')
  }
  const launcher = await stopLauncherImpl({ record, file: stateFiles.launcherFile })
  if (launcher.state === 'exited') say(`launcher: exited (pid ${launcher.pid})`)
  else if (launcher.state === 'stopped') say(`launcher: stopped (pid ${launcher.pid})`)
  else if (launcher.state === 'failed') { failed = true; say(`launcher: still running (pid ${launcher.pid}) — kill it by hand`) }
  else if (launcher.state === 'not-launcher') say(`launcher: not running (launcher.json named pid ${launcher.pid}, which is not a Sidekick launcher now)`)
  else say('launcher: not running')

  // 3. The dev server, only if Claude started it.
  const server = await stopDevServerImpl({ serverLog })
  if (server.state === 'stopped') say(`dev server: stopped ${server.detail}${WINDOW[server.window] || ''}`)
  else if (server.state === 'failed') { failed = true; say(`dev server: still running — ${server.detail}`) }
  else if (server.state === 'no-record' || server.state === 'not-ours') say(`dev server: left running — ${server.detail}`)
  else say('dev server: not running')

  // 4. The tombstone first, so a poll started after this can't bring the bridge back; then the bridge,
  //    which tells a parked poll the session ended.
  writeKilledImpl({ file: stateFiles.killedFile })
  if (await isUpImpl()) {
    try {
      await requestImpl('/api/shutdown', { method: 'POST', body: { reason: 'kill' } })
    } catch {
      // The bridge closes its sockets as it goes; an aborted response is expected.
    }
    say('bridge: stopped; the poll was told the session ended')
  } else {
    say('bridge: not running')
  }

  // 5. The screen recording (replay spec §5.5): after the bridge, which writes into it until it stops.
  if (fs.existsSync(replayDir)) {
    fs.rmSync(replayDir, { recursive: true, force: true })
    say('replay: deleted')
  }

  say(failed ? 'something Sidekick started is still running — see above.' : 'everything Sidekick started is down.')
  return failed ? 1 : 0
}

module.exports = { runKill, stopLauncher, isLauncherCommand }
