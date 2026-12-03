// plugins/sidekick/cli/kill/dev-server-stop.js
// `sidekick kill`'s dev-server step (spec 2026-10-17 §6.3, Plan 9 rulings 1–4). Stops the server Claude
// started, and only that one: the server-log marker names its Terminal tab or process group, and every
// check below fails safe — when it isn't clear the job is Claude's, it is left running and the reason given.
'use strict'
const path = require('path')
const { execFile } = require('child_process')
const { readMarker, markStopped } = require('../launch/server-log')
const { probeStatus } = require('../launch/dev-server')
const winProcs = require('../win-procs')

const DEFAULT_TIMINGS = {
  intMs: 10000, termMs: 5000, killMs: 2000, pollMs: 250, // how long each signal gets before the next
  // The job's leader must start within [startedAt - slack, startedAt + window]: the real gap is the login
  // shell plus `nvm use`, seconds, and a wider window could take in a server the user restarted in that tab.
  windowSlackMs: 5000, windowMs: 30000,
  settleMs: 15000, settlePollMs: 500, // a tab younger than this still at its prompt may be about to start the job
  busyRetries: 4, busyWaitMs: 500 // a tab can stay busy for a moment after its job ends
}
const TTY_RE = /^\/dev\/tty[A-Za-z0-9]+$/
const SHELLS = /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh|login)$/
const LEAVE_IT = 'Ctrl-C it in its own window'

// Resolves on any exit status: pgrep and lsof exit 1 for "no match", which is an answer, not a failure.
// The C locale: ps formats lstart with the locale's %c, and en_GB ("Sat 17 Oct …") or fr_FR
// ("sam. 17 oct. …") would make every start time unreadable.
function run(cmd, args, { timeout = 10000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }, (err, stdout) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout || '', ...(err ? { error: err } : {}) })
    })
  })
}

function portOf(origin) {
  const u = new URL(origin)
  return Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
}

// `ps -o pid=,pgid=[,tpgid=],lstart=,comm=`: lstart is five tokens ("Fri Oct 17 10:00:02 2026", local
// time, the day space-padded); comm is the rest of the line and may contain spaces.
function parsePs(stdout, { tpgid }) {
  const re = tpgid
    ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*?)\s*$/
    : /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*?)\s*$/
  const rows = []
  for (const line of String(stdout).split('\n')) {
    const m = line.match(re)
    if (!m) continue
    const [pid, pgid] = [Number(m[1]), Number(m[2])]
    const [tp, lst, comm] = tpgid ? [Number(m[3]), m[4], m[5]] : [null, m[3], m[4]]
    rows.push({ pid, pgid, tpgid: tp, startedAt: Date.parse(lst.replace(/\s+/g, ' ')), comm })
  }
  return rows
}

const isShell = (comm) => SHELLS.test(path.basename(String(comm).split(' ')[0]))

// One AppleScript: close the window holding this tty only when it has that one tab and the tab is idle.
function closeTerminalWindowArgs(tty) {
  return ['-e', [
    'tell application "Terminal"',
    '  repeat with w in windows',
    '    repeat with t in tabs of w',
    `      if tty of t is "${tty}" then`,
    '        if (count of tabs of w) is not 1 then return "shared"',
    '        if busy of t then return "busy"',
    '        close w',
    '        return "closed"',
    '      end if',
    '    end repeat',
    '  end repeat',
    '  return "absent"',
    'end tell'
  ].join('\n')]
}

// Windows (the marker's owner is { kind: 'process-tree', pid }): no process groups, ttys or signals, so the
// same rules over the process table. The root must still be the process launch started (its start time in
// the window: a pid Windows has reused is someone else's), whoever listens on the port must be in its tree,
// and taskkill /T /F ends the tree (a console dev server ignores the polite form). Fails safe throughout.
async function stopProcessTree({
  serverLog, marker, probeImpl, sleep, now, T,
  listProcessesImpl = winProcs.listProcesses, listenersImpl = winProcs.listeners, killTreeImpl = winProcs.killTree,
  killImpl = process.kill
}) {
  const { origin, owner } = marker
  const notOurs = (why) => ({ state: 'not-ours', detail: `${origin} — ${why}; ${LEAVE_IT}` })
  const where = `process tree ${owner.pid}`
  const startedAt = Date.parse(marker.startedAt)
  const rows = await listProcessesImpl()
  const root = rows.find((r) => r.pid === owner.pid)
  if (root && !(root.startedAt >= startedAt - T.windowSlackMs && root.startedAt <= startedAt + T.windowMs)) {
    return notOurs(`pid ${owner.pid} started at ${new Date(root.startedAt).toLocaleString()}, not with Claude's server (${new Date(startedAt).toLocaleString()})`)
  }
  const tree = root ? winProcs.treeOf(rows, root.pid) : new Set()
  const stranger = (await listenersImpl(portOf(origin))).find((pid) => !tree.has(pid))
  if (stranger) return notOurs(`it is served by pid ${stranger}, not by the job Claude started`)
  if (!root) {
    if ((await probeImpl({ url: origin })) !== '000') return notOurs("Sidekick can't see what serves it")
    return { state: 'already-stopped', detail: '' }
  }
  await killTreeImpl(root.pid, { force: true })
  const anyAlive = () => [...tree].some((pid) => winProcs.isAlive(pid, killImpl))
  for (let i = 0; i < Math.max(1, Math.ceil(T.killMs / T.pollMs)) && anyAlive(); i += 1) await sleep(T.pollMs)
  if (anyAlive()) return { state: 'failed', detail: `${origin} — ${where} is still running after taskkill /F`, pid: root.pid }
  if ((await probeImpl({ url: origin })) !== '000') return { state: 'failed', detail: `${origin} — ${where} is gone, but the origin still answers`, pid: root.pid }
  markStopped({ serverLog, now })
  return { state: 'stopped', detail: `${origin} (taskkill to ${where})`, pid: root.pid }
}

async function stopDevServer({
  serverLog, execFileImpl = run, killImpl = process.kill, probeImpl = probeStatus,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => new Date(), timings = {}, selfPgid,
  listProcessesImpl, listenersImpl, killTreeImpl
} = {}) {
  const T = { ...DEFAULT_TIMINGS, ...timings }
  const marker = readMarker(serverLog)
  if (!marker) return { state: 'already-stopped', detail: '' }
  const { origin, owner } = marker
  if (owner && owner.kind === 'process-tree' && Number.isInteger(owner.pid) && owner.pid > 0) {
    return stopProcessTree({ serverLog, marker, probeImpl, sleep, now, T, listProcessesImpl, listenersImpl, killTreeImpl, killImpl })
  }
  const terminal = Boolean(owner && owner.kind === 'terminal' && TTY_RE.test(String(owner.tty)))
  const group = Boolean(owner && owner.kind === 'process-group' && Number.isInteger(owner.pgid) && owner.pgid > 0)
  if (!terminal && !group) {
    const up = (await probeImpl({ url: origin })) !== '000'
    return up ? { state: 'no-record', detail: `${origin} — Sidekick has no record of starting it; ${LEAVE_IT}` } : { state: 'already-stopped', detail: '' }
  }
  const where = terminal ? `the Terminal tab ${owner.tty}` : `process group ${owner.pgid}`
  const notOurs = (why) => ({ state: 'not-ours', detail: `${origin} — ${why}; ${LEAVE_IT}` })
  const groupAlive = async (pgid) => {
    const r = await execFileImpl('pgrep', ['-g', String(pgid)])
    return r.code === 0 && r.stdout.trim() !== ''
  }

  // 1. The job Claude started: the tab's foreground group (ruling 1), or the recorded group's leader.
  let target = null
  const startedAt = Date.parse(marker.startedAt)
  if (terminal) {
    // A young tab at its prompt is still running its login shell and `nvm use` (the shell itself); the
    // server comes next. Re-read it until the job appears or the tab is older than settleMs.
    const age = now().getTime() - startedAt
    const tries = age < T.settleMs ? Math.ceil((T.settleMs - age) / T.settlePollMs) : 0
    for (let attempt = 0; ; attempt += 1) {
      const rows = parsePs((await execFileImpl('ps', ['-t', path.basename(owner.tty), '-o', 'pid=,pgid=,tpgid=,lstart=,comm='])).stdout, { tpgid: true })
      let idle = false
      if (rows.length) {
        const fg = rows[0].tpgid
        const leader = rows.find((r) => r.pid === fg)
        if (!leader && rows.some((r) => r.pgid === fg)) return notOurs(`something runs in ${where}, but its group leader is gone, so Sidekick can't tell it's the server Claude started`)
        if (leader && !isShell(leader.comm)) target = leader
        else if (leader) idle = true // a shell leading the foreground: the tab is at its prompt
      }
      if (target || !idle || attempt >= tries) break
      await sleep(T.settlePollMs)
    }
  } else {
    const rows = parsePs((await execFileImpl('ps', ['-o', 'pid=,pgid=,lstart=,comm=', '-p', String(owner.pgid)])).stdout, { tpgid: false })
    const leader = rows.find((r) => r.pid === owner.pgid)
    if (leader && leader.pgid !== leader.pid) return notOurs(`pid ${leader.pid} no longer leads process group ${owner.pgid}`)
    if (leader) target = leader
    else if (await groupAlive(owner.pgid)) return notOurs(`${where} still runs without its leader, so Sidekick can't tell it's the server Claude started`)
  }
  if (target) {
    if (selfPgid === undefined) {
      const self = await execFileImpl('ps', ['-o', 'pgid=', '-p', String(process.pid)])
      selfPgid = Number(self.stdout.trim()) || null
    }
    if (target.pgid <= 1 || target.pgid === selfPgid) return notOurs(`process group ${target.pgid} is not one Sidekick will signal`)
    if (!(target.startedAt >= startedAt - T.windowSlackMs && target.startedAt <= startedAt + T.windowMs)) {
      return notOurs(`the job in ${where} started at ${new Date(target.startedAt).toLocaleString()}, after Claude's server (${new Date(startedAt).toLocaleString()})`)
    }
  }

  // 2. Whoever listens on the port must be that job's group; anyone else's server is left alone.
  const lsof = await execFileImpl('lsof', ['-nP', `-iTCP:${portOf(origin)}`, '-sTCP:LISTEN', '-t'])
  const pids = [...new Set(lsof.stdout.split('\n').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))]
  if (pids.length) {
    const rows = (await execFileImpl('ps', ['-o', 'pid=,pgid=,tty=', '-p', pids.join(',')])).stdout
      .split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2 && /^\d+$/.test(p[0]))
      .map(([pid, pgid, tty]) => ({ pid: Number(pid), pgid: Number(pgid), tty: tty || '?' }))
    const stranger = rows.find((r) => !target || r.pgid !== target.pgid)
    if (stranger) return notOurs(`it is served by pid ${stranger.pid} on ${stranger.tty}, not by the job Claude started`)
  }
  if (!target) {
    // Nothing of Claude's runs and no listener is visible; an answering origin means something lsof can't
    // see serves it (another user, a forwarded port) — never "not running" then (spec anti-goal 4).
    if ((await probeImpl({ url: origin })) !== '000') return notOurs("Sidekick can't see what serves it")
    return { state: 'already-stopped', detail: '' }
  }

  // 3. Ctrl-C first (what a dev server expects from a terminal), then SIGTERM, then SIGKILL.
  const pgid = target.pgid
  let sent = null
  for (const [sig, waitMs] of [['SIGINT', T.intMs], ['SIGTERM', T.termMs], ['SIGKILL', T.killMs]]) {
    if (!(await groupAlive(pgid))) break
    try { killImpl(-pgid, sig) } catch (e) { if (e.code === 'ESRCH') break; throw e }
    sent = sig
    for (let i = 0; i < Math.max(1, Math.ceil(waitMs / T.pollMs)); i += 1) {
      if (!(await groupAlive(pgid))) break
      await sleep(T.pollMs)
    }
  }
  if (await groupAlive(pgid)) return { state: 'failed', detail: `${origin} — group ${pgid} is still running after SIGKILL`, pgid }
  if ((await probeImpl({ url: origin })) !== '000') return { state: 'failed', detail: `${origin} — group ${pgid} is gone, but the origin still answers`, pgid }
  markStopped({ serverLog, now })
  const how = sent === 'SIGINT' && terminal ? `Ctrl-C to ${where}` : `${sent || 'nothing needed'} to ${where}`
  const result = { state: 'stopped', detail: `${origin} (${how})`, pgid }
  if (!terminal) return result

  // 4. The window launch opened (ruling 8): closed only with one idle tab.
  for (let attempt = 0; ; attempt += 1) {
    const r = await execFileImpl('osascript', closeTerminalWindowArgs(owner.tty), { timeout: 5000 })
    const said = r.code === 0 ? r.stdout.trim() : 'error'
    if (said === 'busy' && attempt < T.busyRetries) { await sleep(T.busyWaitMs); continue }
    result.window = ['closed', 'busy', 'shared', 'absent'].includes(said) ? said : 'error'
    return result
  }
}

module.exports = { stopDevServer, run, portOf, parsePs, isShell, closeTerminalWindowArgs, DEFAULT_TIMINGS }
