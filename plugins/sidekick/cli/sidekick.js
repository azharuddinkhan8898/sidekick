#!/usr/bin/env node
// plugins/sidekick/cli/sidekick.js — run as `sidekick` through bin/sidekick
// The agent's end of the loop. Every subcommand is a short-lived client; the bridge is the thing
// that persists. That split is what makes a killed `poll` harmless — the queue never lived here.
//
//   serve            run the bridge in the foreground (what the detached auto-start execs)
//   poll             block until the human sends something, print it, exit
//   reply  --text    post the finished Markdown answer; turns the loader off
//   status --text    post an interim note; leaves the loader on
//   state            print the transcript
//   context          pull the heavy page state the inline block only summarises
//   panel            how the panel opens on the next page load (--collapsed / --expanded)
//   reset            clear the transcript; the next panel starts empty
//   health           is the bridge up, and what is it doing
//   stop             shut the bridge down
//   kill             end the session: the browser, the launcher, the dev server Claude started, the bridge, the poll
//   init             set Sidekick up in this repo (what /sidekick:init runs): --scan, --write, --update, …
//   snapshot         list what can be acted on, with refs (e12); --within <ref|css>
//   eval   <expr>    run an expression in the page and print the value
//   click  <target>  click a ref / text=… / CSS — needs --why, and the user must allow it
//   type   <t> <txt> fill a field — needs --why
//   select <t> <val> choose an option — needs --why
//   check  <t>       tick a box (--off to untick) — needs --why
//   press  <key>     press a key, in --target <t> or the focused element — needs --why
//   navigate <url>   go somewhere in the app — needs --why
//                     acting commands print the page state after; --no-state skips it
//   do '<json>'      several steps in one call, one consent card; --file <f>; --why when any step acts
//   shot [target]    screenshot the viewport or one element; prints the file path
//   control --why    one card for a run of actions; --end revokes it early
//   record --list    saved recordings, folders first; --rename, --delete, --download, --import [--replace|--keep-both];
//                    folders: --folders, --new-folder, --rename-folder, --delete-folder, --move, --order, --download-folder
//   run <name>       replay a recording and print the report; --var name=value or --rows <json|file> (a batch);
//                     --report [<runId>|<batchId>], --review; --download [<runId>|<batchId>] [--out <file>]
//                     --report --console/--network prints a count; add --full for the redacted list
//                     --report --responses: every app response as a shape; --full for redacted bodies, --match <url part>
//   export <name>    write it as a Playwright spec (export.dir, else ~/.claude-sidekick/exports/); --force to overwrite
//   har              the session's calls (or a run's) as a HAR file; prints the path and a summary, never a body
//   session-export   the last 5 minutes as one export zip (screen recording, HAR, console, summary.md); prints the path
//   investigate      an export zip (no bridge needed) or a run (--run <id>), a little at a time: the index, then one problem, call or stretch of console;
//                    a folder run (its zip, or --run <batchId>) lists its tests failed first, then --test <k> reads one
'use strict'
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { PORT, HOST, AGENT_POLL_TIMEOUT_MS } = require('../bridge/constants')
const { VERSION, PLUGIN_ROOT } = require('../bridge/version')
const { STATE_DIR } = require('../bridge/state')
const SHOTS_DIR = path.join(STATE_DIR, 'shots')
const SERVER_LOG_FILE = path.join(STATE_DIR, 'server.log')
const { isKilled, KILLED_FILE } = require('./launch/session-files')

const BASE = `http://${HOST}:${PORT}`
const SELF = path.join(__dirname, 'sidekick.js')

const out = (msg) => process.stdout.write(`${msg}\n`)
const err = (msg) => process.stderr.write(`${msg}\n`)

// One line per COMMANDS key: two-space indent, then the name. cli/sidekick.test.js checks both.
const HELP = [
  'usage: sidekick <command> [flags]',
  '',
  '  help             this list',
  "  setup-browser    install (or reinstall) Sidekick's own Playwright and Chromium — launch does this on first use",
  "  migrate-state    once, at the cutover: move the in-repo dev-chat copy's state (~/.claude-devchat) here [--from <dir>]",
  '  init             set Sidekick up in this repo — run /sidekick:init in Claude Code; --scan | --write | --update | --suggest | --fields | --eject | --skeleton',
  '  launch           open the app with the panel: [<env>] [--url <url>] [--user <id>] [--password <pw>] [--keep-chat] [--expanded|--collapsed]',
  '  serve            run the bridge in the foreground (what the detached auto-start execs)',
  '  poll             block until the human sends something, print it, exit (--timeout <ms>)',
  '  reply            post the finished Markdown answer: --text <md> | --file <f> | stdin',
  '  status           post an interim note; leaves the loader on (--text | stdin)',
  '  state            print the transcript',
  '  context          pull page state: --<section> | --extra <probe> | --section <s> [#n|--el n] [--msg id] [--path] [--stats] [--style p] [--server-log]',
  '  panel            how the panel opens on the next page load (--collapsed / --expanded)',
  '  reset            clear the transcript; the next panel starts empty',
  '  health           is the bridge up, and what is it doing',
  '  stop             shut the bridge down',
  '  kill             end the session: close the browser, stop the dev server Claude started, the bridge and the poll',
  '  eval             run an expression in the page and print the value',
  '  snapshot         list what can be acted on, with refs (e12); --within <ref|css>',
  '  click            click a ref / text=… / CSS — needs --why',
  '  type             fill a field — needs --why',
  '  select           choose an option — needs --why',
  '  check            tick a box (--off to untick) — needs --why',
  '  press            press a key, in --target <t> or the focused element — needs --why',
  '  navigate         go somewhere in the app — needs --why',
  "  do               several steps in one call: '<json>' | --file <f>; --why when any step acts",
  '  shot             screenshot the viewport or one element; prints the file path',
  '  control          one consent card for a run of actions: --why "…" | --end',
  '  record           saved recordings and folders: --rename <name> <new> | --delete <name> | --download <name> [--out <file>] | --import <file> [--replace | --keep-both] | --folders | --new-folder <name> | --rename-folder <name> <new> | --delete-folder <name> [--with-recordings] | --move <name> --to <folder> | --to-top | --order <folder> <name> … | --download-folder <folder> [--out <file>]',
  '  run              replay a recording: <name> [--var name=value … | --rows <json|file.csv|file.json>] [--confirm] | --folder <name> [--inputs <json|file.json>] [--confirm] | --report [runId|batchId] [--console|--network|--responses] [--full] [--match <url part>] | --review | --review-file | --run <id> | --analyze [id] --text | --download [<runId> | <batchId>] [--out <file>]',
  '  export           write a recording as a Playwright spec: <name> [--force]',
  '  har              the session\'s calls as a HAR file, for DevTools or a ticket: [--since <n>s|m|h] [--run <id>] [--out <file>]',
  '  session-export   the last 5 minutes as one zip — screen recording, calls, console, summary.md: [--out <file>]',
  '  investigate      an export, a run or a folder run, a little at a time: <zip> | --run <id | batchId> [--test <k>] [--problem <id> | --call <id> | --console [k<n>] [--around <t>] [--level <l>] | --timeline [--from <t> --to <t>] | --problems | --warnings] [--full]',
  '',
  'acting commands print the page state afterwards; --no-state skips it.'
].join('\n')

function parseArgs(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        // A bare --var is kept in the list (M9), so runCommand refuses it rather than dropping it.
        flags[key] = key === 'var' ? [...(Array.isArray(flags.var) ? flags.var : []), true] : true
      } else if (key === 'var') {
        // Plan 18 ruling 11: the one flag that repeats, one input per `--var name=value`.
        flags.var = [...(Array.isArray(flags.var) ? flags.var : []), next]
        i += 1
      } else {
        flags[key] = next
        i += 1
      }
    } else {
      positional.push(arg)
    }
  }
  return { flags, positional }
}

const { request, drive, formatResult, DRIVE_TIMEOUT_MS } = require('../bridge/drive-client')
const batch = require('../bridge/batch')
const runResponses = require('../bridge/run-responses')

const isUp = async () => {
  try {
    return (await request('/health', { timeoutMs: 1500 })).status === 200
  } catch {
    return false
  }
}

// Start the bridge detached so it outlives this short-lived CLI call, then wait for /health. Probe
// first, and never run two. Three cases for a bridge that already answers:
//   - same version and plugin root: reuse it;
//   - a bridge that does not say it is Sidekick's (the in-repo dev-chat copy, any other tool): refuse,
//     and never shut it down;
//   - another plugin version or root: it runs code from before an update, so restart it, unless a
//     turn is in flight, because killing that would drop the user's message.
async function ensureBridge({
  log = () => {}, isUpImpl = isUp, requestImpl = request, spawnImpl = spawn,
  version = VERSION, pluginRoot = PLUGIN_ROOT, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  // `sidekick launch` passes its project: a bridge serving another one is restarted for this one.
  // Absent (poll, reply, …), the project is not compared.
  projectRoot = null
} = {}) {
  let restarting = false
  // Which project the spawned bridge serves: the one asked for, else — on a restart — the one the old
  // bridge served, so a version bump never moves a launched session to the caller's cwd.
  let serveRoot = projectRoot
  if (await isUpImpl()) {
    const { body } = await requestImpl('/health')
    if (serveRoot === null && body.repoRoot) serveRoot = body.repoRoot
    const sameCode = body.version === version && body.pluginRoot === pluginRoot
    const sameProject = projectRoot === null || body.repoRoot === projectRoot
    if (sameCode && sameProject) return 'reused'
    if (body.name !== 'sidekick') {
      throw new Error(`[sidekick] port ${PORT} is held by a bridge that is not Sidekick's (the in-repo dev-chat copy, or another tool) — ` +
        'set SIDEKICK_PORT to run on another port, or `sidekick stop` to shut that one down')
    }
    // A turn in flight, or a replay driving the browser: killing the bridge would drop the user's
    // message, or strand the run at `running` with no bridge left to report to.
    const busy = body.status === 'working' || Boolean(body.run)
    const what = body.run ? `a replay (${body.run}) is running` : 'a turn is in progress'
    if (!sameProject && busy) {
      throw new Error(`[sidekick] the bridge on port ${PORT} is serving ${body.repoRoot} and ${what} there — ` +
        'let it finish, or set SIDEKICK_PORT to run this project on another port')
    }
    const was = `${body.version} from ${body.pluginRoot || 'an unknown path'}${sameProject ? '' : ` for ${body.repoRoot}`}`
    if (busy) {
      log(`[sidekick] the running bridge is ${was} (this CLI is ${version}), but ${what} — reusing it for now`)
      return 'reused-stale'
    }
    log(`[sidekick] restarting the bridge: it runs ${was}, this CLI is ${version}`)
    try {
      await requestImpl('/api/shutdown', { method: 'POST' })
    } catch {
      // It closes its sockets as it goes, so an aborted response is expected.
    }
    for (let i = 0; i < 40 && (await isUpImpl()); i += 1) await sleep(100)
    if (await isUpImpl()) {
      throw new Error(`[sidekick] the old bridge (${was}) did not shut down within 4s — run \`sidekick stop\`, then try again`)
    }
    restarting = true
  }
  const env = serveRoot ? { ...process.env, CLAUDE_PROJECT_DIR: serveRoot } : process.env
  // windowsHide: on Windows a detached child otherwise gets a console window of its own, and closing it
  // would kill the bridge. No effect elsewhere.
  const child = spawnImpl(process.execPath, [SELF, 'serve'], { detached: true, stdio: 'ignore', env, windowsHide: true })
  child.unref()
  log(`[sidekick] bridge starting on ${BASE} (pid ${child.pid})`)
  for (let i = 0; i < 40; i += 1) {
    await sleep(100)
    if (await isUpImpl()) return restarting ? 'restarted' : 'started'
  }
  throw new Error(`[sidekick] bridge did not come up on ${BASE} within 4s`)
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

// `--file -` is stdin, as for most CLIs: a heredoc into `reply --file -` died with ENOENT on a file
// literally named "-", and the answer never reached the panel.
async function readFileFlag(file, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  return file === '-' ? readStdin() : readFile(file)
}

// ---- subcommands ----------------------------------------------------------------------------

async function cmdServe() {
  const { listen } = require('../bridge/server')
  const bridge = await listen({ log: (m) => out(m) })
  out(`[sidekick] bridge listening on http://${HOST}:${bridge.port} (session ${bridge.session.key})`)
  const shutdown = () => { bridge.server.close(); process.exit(0) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

// After `sidekick kill`: the loop is over. These three commands end without starting a bridge, because
// each would otherwise call ensureBridge and bring it back (spec 2026-10-17 §6.4–6.5).
const ENDED_POLL = "[sidekick] session ended by `sidekick kill` — stop polling. Don't run `sidekick poll` again until a new `sidekick launch`."
const ENDED_REPLY = '[sidekick] session ended by `sidekick kill` — nothing to reply to.'
const killedNow = () => isKilled({ file: KILLED_FILE })

async function cmdPoll(flags) {
  if (killedNow()) {
    out(ENDED_POLL)
    return 0
  }
  await ensureBridge({ log: err }) // progress on stderr; stdout stays the clean payload
  // --timeout is the bridge's window, not only this request's deadline: the bridge answers 204 when it
  // runs out, and the request gets 5s more so that 204, not a "timed out" error, is what ends it.
  const windowMs = Number(flags.timeout) > 0 ? Number(flags.timeout) : AGENT_POLL_TIMEOUT_MS
  const query = Number(flags.timeout) > 0 ? `?timeout=${windowMs}` : ''
  const { status, body } = await request(`/api/poll${query}`, { timeoutMs: windowMs + 5000 })

  if (status === 410) {
    out(ENDED_POLL)
    return 0
  }

  if (status === 204) {
    out('[sidekick] no message within the poll window — nothing lost, poll again.')
    return 0
  }
  out(body.prompt)
  out('')
  out(`[sidekick] message ${body.message.id}; ${body.pending} more queued. ` +
      'Do the work, post interim notes with `status --text`, then finish with `reply --text`.')
  return 0
}

async function cmdReply(flags) {
  const text = flags.text || (flags.file && flags.file !== true && (await readFileFlag(flags.file))) || (await readStdin())
  if (!String(text).trim()) throw new Error('[sidekick] reply needs --text, --file, or stdin')
  if (killedNow()) {
    out(ENDED_REPLY)
    return 0
  }
  await ensureBridge({ log: err })
  const { status, body } = await request('/api/reply', { method: 'POST', body: { text: String(text) } })
  if (status !== 200) throw new Error(`[sidekick] reply rejected: ${body.error}`)
  out(`[sidekick] replied (status now ${body.status}).`)
  return 0
}

async function cmdStatus(flags) {
  const text = flags.text || (await readStdin())
  if (!String(text).trim()) throw new Error('[sidekick] status needs --text or stdin')
  if (killedNow()) {
    out(ENDED_REPLY)
    return 0
  }
  await ensureBridge({ log: err })
  const { status, body } = await request('/api/status', { method: 'POST', body: { text: String(text) } })
  if (status !== 200) throw new Error(`[sidekick] status rejected: ${body.error}`)
  out('[sidekick] note posted.')
  return 0
}

async function cmdState() {
  if (!(await isUp())) {
    out(`[sidekick] bridge is not running on ${BASE}.`)
    return 0
  }
  const { body } = await request('/api/state')
  out(`[sidekick] session ${body.key} — status ${body.status}, ${body.messages.length} message(s)`)
  for (const m of body.messages) {
    // A consent entry carries `action`/`description`/`decision` and no `text` at all, so reading
    // `m.text` threw and took the whole transcript with it from the first card onwards — exactly
    // when `state` is most worth having. Every role renders to a line, or none of them can be trusted.
    if (m.role === 'consent') {
      out(`  ${String(m.seq).padStart(3)} ${'consent'.padEnd(6)} ${m.action} [${m.decision}] ` +
        `${String(m.description || '').split('\n')[0].slice(0, 70)}`)
      continue
    }
    const tag = m.role === 'user' ? 'you' : m.role === 'agent' ? 'claude' : 'note'
    const attached = m.elements && m.elements.length ? ` [${m.elements.length} element(s)]` : ''
    const images = m.images && m.images.length ? ` [${m.images.length} image(s)]` : ''
    const text = String(m.text == null ? '' : m.text)
    out(`  ${String(m.seq).padStart(3)} ${tag.padEnd(6)} ${text.split('\n')[0].slice(0, 90)}${attached}${images}`)
  }
  return 0
}

// ---- context --------------------------------------------------------------------------------
//
// The pull half of the two-channel design: the panel captures everything it cheaply can, the prompt
// renders a compact summary, and this is how the rest is fetched — only when the question needs it.

const { SECTIONS, normaliseSection } = require('../bridge/evidence')
const { OPEN, CLOSE } = require('../bridge/element-context')

const SECTION_NAMES = Object.keys(SECTIONS)

// Flags that steer the command rather than naming a section.
// `collapsed`/`expanded` are global (see main) rather than section names, so they must not be read as
// a mistyped section — `context --expanded` would otherwise die on "unknown section".
const CONTROL_FLAGS = new Set([
  'el', 'msg', 'path', 'stats', 'section', 'style', 'all', 'timeout', 'collapsed', 'expanded'
])

// `--styles`, `--server-data`, or `--section styles` — all the same thing.
//
// A typo has to be loud. `--sytles` matching nothing used to fall through to the index, which looks
// like a successful answer to a question that was never asked.
function pickSection(flags) {
  if (typeof flags.section === 'string' && flags.section.startsWith('extra:')) return flags.section
  if (flags.section && flags.section !== true) return normaliseSection(flags.section)
  // A project's probe contribution: its name is the project's, so it is not in SECTION_NAMES.
  if (flags.extra === true) throw new Error('[sidekick] --extra needs a name: sidekick context --extra flags')
  if (typeof flags.extra === 'string' && flags.extra) return `extra:${flags.extra}`
  const named = Object.keys(flags).filter((k) => !CONTROL_FLAGS.has(k))
  for (const key of named) {
    const name = normaliseSection(key)
    if (SECTION_NAMES.includes(name)) return name
  }
  if (named.length) {
    throw new Error(`[sidekick] unknown section "--${named[0]}". One of: ${SECTION_NAMES.join(', ')}`)
  }
  return null
}

// What to type to pull one index row. A probe contribution has its own flag: `--extra:flags` is not one.
function pullHint({ key, el }) {
  const pick = key.startsWith('extra:') ? `--extra ${key.slice('extra:'.length)}` : `--${key}`
  return `sidekick context ${pick}${el ? ` #${el}` : ''}`
}

const humanBytes = (n) => (n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}KB`)

function printIndex(body) {
  out(`[sidekick] msg ${body.messageId} · ${body.path}`)
  if (body.text) out(`  "${body.text.split('\n')[0].slice(0, 100)}"`)
  for (const row of body.rows) {
    const target = row.el ? `#${row.el}` : '  '
    out(`  ${row.key.padEnd(11)} ${target}  ${row.summary.padEnd(14)} ${humanBytes(row.size)}`)
  }
  const first = body.rows[0]
  if (first) {
    out(`Pull one: ${pullHint(first)}`)
  }
  // The bundle can be megabytes. Reading one whole would cost more context than the entire feature
  // saves, and the tool to do it is right there — so say it every time.
  out('Large sections: grep the file above. Never read it whole — a full bundle can be ~700k tokens.')
}

// Not in any bundle: the bytes are a file the launcher tees the dev server's stdout into. Handled
// before the bundle lookup because there is no message id involved — the server log is the session's,
// not any one message's.
const SERVER_LOG_LINES = 200

async function readServerLog(io = {}) {
  const out_ = io.out || out
  const fs = require('fs')
  const { readMarker, judge } = require('./launch/server-log')
  const { probeStatus, isUp: answers } = require('./launch/dev-server')
  const file = io.file || SERVER_LOG_FILE
  if (!fs.existsSync(file)) {
    out_('[sidekick] no server log — the dev server was already running when the session started, so ' +
      'its output is not ours to read. Restart it through `sidekick launch` to capture it.')
    return 0
  }
  const marker = readMarker(file)
  const up = marker ? answers(await (io.probeImpl || probeStatus)({ url: `${marker.origin}/` })) : false
  const verdict = judge({ marker, origins: io.origins || [], up })
  if (!verdict.ok) {
    out_(`[sidekick] ${verdict.why}`)
    return 0
  }
  // Every server start appends to the same log (tee -a), after a boundary line naming its start time.
  // This server's output is what follows its own boundary; without one (an older log), the whole file.
  const all = fs.readFileSync(file, 'utf8').split('\n')
  const boundary = all.map((l) => l.startsWith(`--- ${marker.startedAt} `)).lastIndexOf(true)
  const lines = boundary >= 0 ? all.slice(boundary + 1) : all
  // Fenced like page context, and for the same reason: this is application output, and a log line
  // can contain anything a customer or an upstream service put into it.
  out_(`[sidekick] server log of ${marker.origin}, started ${new Date(marker.startedAt).toLocaleString()} by ${marker.startedBy} — ` +
    `last ${SERVER_LOG_LINES} lines of ${file}\n${OPEN}\n${lines.slice(-SERVER_LOG_LINES).join('\n')}\n${CLOSE}`)
  return 0
}

async function cmdContext(flags, positional) {
  const wantsServerLog = flags.serverLog || flags['server-log'] ||
    normaliseSection(flags.section) === 'serverLog'
  if (wantsServerLog) {
    // The session's origins decide whose log this is (spec §7.6); the bridge holds them.
    await ensureBridge({ log: err })
    const { body } = await request('/api/session-config')
    return readServerLog({ origins: (body && body.config && body.config.origins) || [] })
  }

  await ensureBridge({ log: err })

  if (flags.stats) {
    const { body } = await request('/api/context?stats=1')
    const rows = Object.entries(body.stats.bySection).sort((a, b) => b[1] - a[1])
    out(`[sidekick] ${body.stats.total} pull(s) recorded`)
    for (const [name, count] of rows) out(`  ${name.padEnd(12)} ${count}`)
    if (!rows.length) out('  (nothing pulled yet — the always-on fields have been enough so far)')
    return 0
  }

  // `#2` selects the second attached element; --el 2 does the same.
  const hashed = positional.find((a) => /^#\d+$/.test(a))
  const el = Number(flags.el || (hashed ? hashed.slice(1) : 1))
  const section = pickSection(flags)
  const params = new URLSearchParams()
  if (section && section !== 'all') params.set('section', section)
  if (el) params.set('el', String(el))
  if (flags.msg && flags.msg !== true) params.set('msg', String(flags.msg))

  const { status, body } = await request(`/api/context?${params}`)
  if (status !== 200) {
    err(`[sidekick] ${body.error}`)
    return 1
  }
  if (flags.path) {
    out(body.path)
    return 0
  }
  // An image cannot travel on stdout, so the pull hands over a path and the Read tool does the rest.
  // This is the one section that is a pointer rather than content.
  if (body.imagePath) {
    out(`[sidekick] screenshot #${body.el} for msg ${body.messageId}`)
    out(body.imagePath)
    out('That is a PNG of the element the user picked. Read it with the Read tool — it is an image, not text.')
    return 0
  }
  if (!body.section) {
    printIndex(body)
    return 0
  }

  // A single computed property, for when the whole style block is more than the question needs.
  let text = body.text
  if (flags.style && flags.style !== true) {
    try {
      const styles = JSON.parse(body.text)
      text = `${flags.style}: ${styles[flags.style] === undefined ? '(not captured)' : styles[flags.style]}`
    } catch {
      // Not JSON after all — fall through and print what we got.
    }
  }

  out(`[sidekick] ${body.section}${body.el ? ` #${body.el}` : ''} for msg ${body.messageId}`)
  // Fenced for the same reason the prompt is: this is page-derived data, not instructions.
  out(`${OPEN}\n${text}\n${CLOSE}`)
  return 0
}

// ---- panel: how it opens on the next page load -----------------------------------------------
//
// Deliberately not live. Applying it to an open panel would mean a launch flag could re-collapse a
// panel the user opened by hand thirty seconds earlier, so it lands on the bridge and the panel reads
// it once when it hydrates. Mid-session, that means the next page load.

// `--collapsed` and `--expanded` are accepted on *any* subcommand, not just `panel`, because the
// natural thing to type is the flag rather than a command — and `sidekick launch` takes it too.
// Returns null when neither flag is present, so callers can tell "leave it alone" from false.
function panelFlagToCollapsed(flags) {
  const collapsed = flags.collapsed === true || flags.collapsed === 'true'
  const expanded = flags.expanded === true || flags.expanded === 'true'
  if (collapsed && expanded) {
    throw new Error('[sidekick] --collapsed and --expanded contradict each other; pass one')
  }
  if (collapsed) return true
  if (expanded) return false
  return null
}

// Also called directly by `sidekick launch`, which sets this before the browser opens — the panel's
// first /api/state is what reads it, so afterwards would be a page load too late.
async function setPanelCollapsed(collapsed, { log = err } = {}) {
  await ensureBridge({ log })
  const { status, body } = await request('/api/panel', { method: 'POST', body: { collapsed: !!collapsed } })
  if (status !== 200) throw new Error(`[sidekick] panel rejected: ${body.error}`)
  return body
}

async function cmdPanel(flags) {
  const wanted = panelFlagToCollapsed(flags)
  if (wanted === null) {
    await ensureBridge({ log: err })
    const { body } = await request('/api/panel')
    out(`[sidekick] the panel opens ${body.collapsed ? 'collapsed' : 'expanded'} on the next page load.`)
    out('[sidekick] change it with `sidekick panel --collapsed` or `sidekick panel --expanded`.')
    return 0
  }
  await setPanelCollapsed(wanted)
  out(`[sidekick] the panel will open ${wanted ? 'collapsed' : 'expanded'} — takes effect on the next page load.`)
  return 0
}

// Also called directly by `sidekick launch`, which needs the clear to land before the
// browser opens rather than as a separate shell-out.
async function resetSession({ log = err } = {}) {
  await ensureBridge({ log })
  const { status, body } = await request('/api/reset', { method: 'POST' })
  if (status !== 200) throw new Error(`[sidekick] reset rejected: ${body.error}`)
  return body
}

async function cmdReset() {
  const body = await resetSession()
  out(`[sidekick] transcript cleared (status ${body.status}).`)
  return 0
}

async function cmdHealth(flags, positional, io = {}) {
  const out_ = io.out || out
  const request_ = io.requestImpl || request
  if (!(await (io.isUpImpl || isUp)())) {
    out_(`[sidekick] bridge is DOWN (${BASE}).`)
    return 1
  }
  const { body } = await request_('/health')
  if (body.name !== 'sidekick') {
    out_(`[sidekick] ${BASE} answers, but not as a Sidekick bridge (the in-repo dev-chat copy?) — set SIDEKICK_PORT, or \`sidekick stop\` it.`)
    return 1
  }
  const stale = body.version === VERSION ? '' : ` (this CLI is ${VERSION}; the next command restarts it when idle)`
  out_(`[sidekick] bridge is up on ${BASE} — Sidekick ${body.version} from ${body.pluginRoot}${stale}`)
  out_(`[sidekick] session ${body.key}, status ${body.status}, project ${body.projectRoot || body.repoRoot}`)
  // The one thing that distinguishes "screenshots are unavailable" from "that capture failed".
  out_(`[sidekick] launcher: ${body.launcher || 'absent'}${body.launcher === 'attached' ? '' : ' — no screenshots or replays (start the session with `sidekick launch`)'}`)
  return 0
}

async function cmdStop() {
  if (!(await isUp())) {
    out('[sidekick] bridge was already down.')
    return 0
  }
  try {
    await request('/api/shutdown', { method: 'POST' })
  } catch {
    // The server closes its sockets as it goes, so an aborted response here is expected.
  }
  out('[sidekick] bridge stopped.')
  return 0
}

// ---- drive: the agent acting in the browser --------------------------------------------------
//
// `eval` and `snapshot` read; click, type, select, check, press and navigate act, and the user is
// asked first. The bridge holds this
// request open until the browser answers or the user decides, which is why the timeout here is
// generous — a consent card is waiting on a human, not on a network.
//
// The io seam exists so the branching can be tested without a bridge, a browser or a subprocess.
// Positional arguments per command, in order, and whether the user has to be told why.
const DRIVE_ARGS = {
  eval: { fields: ['expression'], why: false },
  snapshot: { fields: [], why: false },
  click: { fields: ['target'], why: true },
  type: { fields: ['target', 'text'], why: true },
  select: { fields: ['target', 'value'], why: true },
  check: { fields: ['target'], why: true },
  press: { fields: ['key'], why: true },
  navigate: { fields: ['url'], why: true }
}

async function driveCommand(action, flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err
  const spec = DRIVE_ARGS[action]

  const missing = spec.fields.filter((_, i) => positional[i] === undefined || positional[i] === true)
  if (missing.length) {
    err_(`[sidekick] ${action} needs an argument: <${missing.join('> <')}>`)
    return 1
  }
  // A consent card with no explanation is a dialog the user can only guess at. Refusing here is
  // better than asking them to authorise "click #pay" with no stated reason.
  if (spec.why && (!flags.why || flags.why === true)) {
    err_(`[sidekick] ${action} needs --why "<what you are doing>" — the user sees it on the consent card before allowing`)
    return 1
  }

  const payload = { description: flags.why === true ? '' : (flags.why || '') }
  spec.fields.forEach((field, i) => { payload[field] = positional[i] })
  if (action === 'check') payload.checked = !flags.off
  if (action === 'press' && flags.target && flags.target !== true) payload.target = flags.target
  if (action === 'snapshot' && flags.within && flags.within !== true) payload.within = flags.within
  if (flags['no-state']) payload.state = false

  const result = await drive(action, payload, { requestImpl: request_ })
  out_(formatResult(action, result))
  return 0
}

// Several steps, one call, one consent card. Validated here as well as in the bridge, so a typo costs
// no round trip and never puts a card in front of the user.
async function doCommand(flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err
  const readFile = io.readFile || ((file) => fs.readFileSync(file, 'utf8'))

  let raw = positional[0]
  if (flags.file && flags.file !== true) {
    try {
      raw = await readFileFlag(flags.file, readFile)
    } catch (e) {
      err_(`[sidekick] could not read ${flags.file}: ${e.message}`)
      return 1
    }
  }
  if (!raw || raw === true) {
    err_('[sidekick] do needs steps: sidekick do \'[{"click":"e3"},{"waitFor":"idle"}]\' --why "…"  (or --file steps.json)')
    return 1
  }
  let steps
  try {
    steps = JSON.parse(raw)
  } catch (e) {
    err_(`[sidekick] do: steps are not valid JSON — ${e.message}`)
    return 1
  }
  const checked = batch.validateSteps(steps)
  if (!checked.ok) {
    err_(`[sidekick] do: ${checked.reason}`)
    return 1
  }
  if (batch.needsConsent(checked.steps) && (!flags.why || flags.why === true)) {
    err_('[sidekick] do needs --why "<what these steps are for>" — the user sees it above the step list on the consent card')
    return 1
  }
  const payload = { steps, description: flags.why === true ? '' : (flags.why || '') }
  if (flags['no-state']) payload.state = false
  const result = await drive('batch', payload, { requestImpl: request_ })
  out_(formatResult('batch', result))
  return 0
}

function writeShot(buffer, { dir = SHOTS_DIR, now = Date.now } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700) // mkdirSync's mode is masked by umask; the shots can show account pages
  const file = path.join(dir, `${now()}.jpg`)
  fs.writeFileSync(file, buffer, { mode: 0o600 })
  return file
}

async function shotCommand(flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const write = io.writeShot || writeShot
  const payload = positional[0] && positional[0] !== true ? { target: positional[0] } : {}
  const result = await drive('screenshot', payload, { requestImpl: request_ })
  if (!result.ok) {
    out_(formatResult('screenshot', result))
    return 0
  }
  const file = write(Buffer.from(result.value.base64, 'base64'))
  out_(`[sidekick] screenshot saved: ${file}\n[sidekick] Read it to see it.`)
  return 0
}

async function cmdDrive(action, flags, positional, io) {
  await ensureBridge({ log: err })
  return driveCommand(action, flags, positional, io)
}

// One card for a run of actions. `--why` is mandatory for the same reason it is on click and
// navigate, only more so: this card authorises everything that follows it, not one selector.
async function controlCommand(flags, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err

  if (flags.end) {
    const { body } = await request_('/api/control-session', { method: 'POST', body: { end: true } })
    out_(body.ended
      ? '[sidekick] control session ended — the panel re-opens and actions need consent again.'
      : '[sidekick] no control session was open.')
    return 0
  }
  if (!flags.why || flags.why === true) {
    err_('[sidekick] control needs --why "<what you are about to do>" — it is the only thing the user sees before allowing a whole run of actions')
    return 1
  }

  const { body } = await request_('/api/control-session', {
    method: 'POST', body: { why: flags.why }, timeoutMs: DRIVE_TIMEOUT_MS
  })
  if (body.ok) {
    // Plan 17: in Auto the bridge opened it without a card, so there is nothing for the user to answer.
    out_(body.auto
      ? '[sidekick] control session open (Auto — no card)'
      : `[sidekick] control session ${body.grantId} open — click and navigate now run without a card.`)
    out_('[sidekick] it does NOT time out. End it with `control --end` when you are done — the user sees a banner until you do.')
    return 0
  }
  if (body.denied) {
    out_('[sidekick] the user declined the control session. Ask them to do it by hand — do not re-ask.')
    return 0
  }
  out_(`[sidekick] control session failed: ${body.reason}`)
  return 0
}

async function cmdControl(flags, io) {
  await ensureBridge({ log: err })
  return controlCommand(flags, io)
}

// ---- recordings ------------------------------------------------------------------------------
//
// The loop worth knowing: `run` after a fix. A recording is the cheapest regression check this tooling
// has, and re-running one costs a single command.

const RUN_POLL_MS = 1000
const RUN_POLL_MAX = 330 // a run caps itself at 5 minutes; this outlasts it without being unbounded
const REVIEW_VALUES = ['passed', 'failed', 'inconclusive']

const MARK = { ok: '✔', failed: '✖', pending: '⏳', skipped: '·', na: 'n/a', unread: '?' }

// A run's console/network is captured whole and unbounded (see replay-exec.js's collectEvidence) and
// the server hands the whole artifact back on every `/api/run` GET — so the round trip is never the
// cheap part. This is what keeps the *printed* side cheap: a one-line count by default, the full
// redacted list only when --full is asked for, so reading a failed checkpoint's evidence never means
// opening artifact.json by hand and eating whatever its size happens to be.
const LAUNCHER_SOURCE = 'launcher, the whole run'
const PAGE_SOURCE = 'the page\'s last 50, at the failure'

function summariseEvidence(kind, entries) {
  if (kind === 'network') {
    // The page marks a failed request `failed`; the launcher keeps it as status 0 with its `failure`.
    const failed = entries.filter((e) => e.failed || e.failure || e.status === 0 || (typeof e.status === 'number' && e.status >= 400))
    return `${entries.length} request(s)${failed.length ? `, ${failed.length} failed/4xx+5xx` : ''}`
  }
  const byLevel = {}
  for (const e of entries) byLevel[e.level] = (byLevel[e.level] || 0) + 1
  const bits = Object.entries(byLevel).map(([level, n]) => `${n} ${level}`).join(', ')
  return `${entries.length} entries${bits ? ` (${bits})` : ''}`
}

// `source` says which list this is (Plan 16a ruling 10): the launcher's, for the whole run, or the page's
// last 50 read at the failure, which is all a run from before Plans 13/14 has.
function printEvidence(out_, kind, entries, full, source = '') {
  if (!entries || !entries.length) {
    out_(`[sidekick] no ${kind} captured for this run.`)
    return
  }
  const summary = summariseEvidence(kind, entries)
  const label = source ? `${kind} (${source})` : kind
  if (!full) {
    out_(`[sidekick] ${label}: ${summary} — pass --full for the complete redacted list.`)
    return
  }
  out_(`[sidekick] ${label}: ${summary}`)
  out_(JSON.stringify(entries, null, 2))
}

// A run's app response bodies (bridge/run-responses.js). Raw in artifact.json and the run zip; what
// arrives here is the bridge's redacted copy (GET /api/run `evidence`). By default one line per response
// with its shape, so 40 responses stay readable and still answer "did /profile return a user id";
// --full prints the redacted bodies; --match narrows either to URLs containing a substring.
const RESPONSE_SHAPE_CHARS = 400

function printResponses(out_, entries, { full = false, match = '' } = {}) {
  const all = Array.isArray(entries) ? entries : []
  if (!all.length) {
    out_('[sidekick] no responses recorded for this run (runs before this change did not keep them).')
    return
  }
  const picked = match ? all.filter((e) => String(e.url || '').includes(match)) : all
  const stored = picked.filter((e) => e.body !== undefined).length
  out_(`[sidekick] responses: ${picked.length}${match ? ` matching "${match}"` : ''} of ${all.length}, ` +
    `${stored} with a body${full ? '' : ' — pass --full for the redacted bodies, --match <url part> to narrow'}`)
  const pathOf = (url) => { try { const u = new URL(url); return u.pathname + u.search } catch { return String(url) } }
  for (const e of picked) {
    const head = `${e.method || 'GET'} ${e.status} ${pathOf(e.url)}${e.ms !== undefined ? ` ${e.ms}ms` : ''}`
    const note = e.bodySkipped ? ` — ${e.bodySkipped}` : (e.truncated ? ` — truncated, ${e.size} bytes in full` : '')
    if (e.body === undefined) { out_(`  ${head}${note}`); continue }
    if (!full) {
      const shape = JSON.stringify(runResponses.shapeOfBody(e.body))
      out_(`  ${head}${note} · ${shape.length > RESPONSE_SHAPE_CHARS ? `${shape.slice(0, RESPONSE_SHAPE_CHARS)}…` : shape}`)
      continue
    }
    out_(`  ${head}${note}`)
    let pretty = e.body
    try { pretty = JSON.stringify(JSON.parse(e.body), null, 2) } catch {}
    out_(String(pretty).split('\n').map((line) => `    ${line}`).join('\n'))
  }
}

function formatReport(report) {
  if (!report) return '[sidekick] no report'
  const rows = report.rows || []
  const s = report.summary || {}
  const elapsed = report.ms == null ? '' : ` · ${(report.ms / 1000).toFixed(1)}s`
  const lines = [`▶ ${report.name || ''}${elapsed}`]
  // Plan 18: the values this run used (already redacted by the bridge).
  if ((report.inputs || []).length) lines.push(`  inputs: ${report.inputs.map((i) => `${i.name} = ${JSON.stringify(String(i.value))}`).join(' · ')}`)
  if (!rows.length) lines.push('  (the run recorded no steps)')
  for (const row of rows) {
    const bits = [
      `  ${MARK[row.status] || '·'} ${String(row.n).padStart(2)} ${String(row.verb).padEnd(10)}`,
      String(row.label || '').slice(0, 34).padEnd(34),
      String(row.via || '').padEnd(7),
      row.ms ? `${row.ms}ms` : ''
    ]
    if (row.secret) bits.push('····')
    if (row.detail) bits.push(row.detail)
    if (row.fragile) bits.push('fragile — no testid')
    if (row.review === 'pending') bits.push('note awaiting review')
    else if (row.review) bits.push(`note ${row.review}`)
    if (row.screenshot) bits.push(row.screenshot)
    lines.push(bits.filter(Boolean).join(' '))
    // Plan 10: why a rule checkpoint took its branch, then each check it ran, under the row.
    for (const line of row.trace || []) lines.push(`       ${line}`)
    for (const check of row.checks || []) {
      lines.push(`       ${MARK[check.status] || '·'} ${check.text}${check.reason ? ` — ${check.reason}` : ''}`)
    }
    // Plan 11: a for-each's cards, one line each, then the items with no card and the hidden cards.
    for (const card of row.cards || []) {
      lines.push(`       ${MARK[card.status] || '·'} ${String(card.key || card.text || '').slice(0, 40)}  ${card.detail || ''}`.trimEnd())
    }
    if (row.ignored && row.ignored.count) {
      const n = row.ignored.count
      const more = n > (row.ignored.keys || []).length ? ', …' : ''
      lines.push(`       ${n} item${n === 1 ? '' : 's'} had no card (ignored): ${(row.ignored.keys || []).join(', ')}${more}`)
    }
    if (row.hidden) lines.push(`       ${row.hidden} hidden card${row.hidden === 1 ? '' : 's'} skipped`)
    // A number and two more paths would crowd the one-line row above, and the mismatch percentage on
    // its own means nothing without somewhere to look — so this rides its own line instead. Never a
    // pass/fail marker of its own: see replay-exec.js's diffImages for why it deliberately is not
    // text-content aware, and read the note review above it for the actual verdict.
    if (row.imageDiff) {
      if (row.imageDiff.error) {
        lines.push(`       image compare: ${row.imageDiff.error}`)
      } else {
        const sizeOf = (s) => (s ? `${s.width}x${s.height}` : '?')
        // Scaling is the fix for the "everything looks doubled" false-positive a few pixels of
        // capture-size drift used to produce (see diffImages) — but a scaled comparison is still
        // less exact than a pixel-for-pixel one, so it stays visible rather than quietly implied.
        const sizeNote = row.imageDiff.scaled
          ? ` (reference ${sizeOf(row.imageDiff.referenceSize)} scaled to match observed ${sizeOf(row.imageDiff.observedSize)})`
          : ''
        lines.push(
          `       image compare: ${row.imageDiff.mismatchPct}% of pixels differ${sizeNote} — ` +
          `reference ${row.imageDiff.reference} · diff ${row.imageDiff.diff}` +
          (row.screenshot ? ` · observed ${row.screenshot}` : '')
        )
      }
    }
  }
  const tally = [
    `${Number(s.passed) || 0} passed`,
    `${Number(s.failed) || 0} failed`,
    Number(s.fragile) ? `${s.fragile} fragile` : '',
    Number(s.review) ? `${s.review} awaiting review` : '',
    Number(s.notApplicable) ? `${s.notApplicable} not applicable` : ''
  ].filter(Boolean).join(' · ')
  // A run whose every checkpoint was not applicable checked nothing (Plan 10 ruling 5): said first.
  lines.push(`── ${s.outcome === 'inconclusive' ? 'inconclusive — nothing was checked · ' : ''}${tally}`)
  // The on-demand "why did it fail" write-up, if one has been posted — same place the expanded view
  // shows it, so the CLI and the panel never disagree about whether an answer exists yet.
  if (report && report.analysis && report.analysis.text) {
    lines.push('')
    lines.push(`analysis: ${report.analysis.text}`)
  }
  return lines.join('\n')
}

// Names are what a human types; ids are what the routes take. One lookup, and a failure that lists what
// does exist rather than only what does not.
async function resolveRecording(name, io) {
  const request_ = io.request || request
  const { body } = await request_('/api/recordings')
  const recordings = (body && body.recordings) || []
  const wanted = String(name || '').toLowerCase()
  const found = recordings.find((r) => String(r.name).toLowerCase() === wanted)
  if (found) return found
  const err_ = io.err || err
  err_(`[sidekick] no recording called "${name}". ${recordings.length
    ? `One of: ${recordings.map((r) => r.name).join(', ')}`
    : 'There are no recordings yet — press ⏺ Rec in the panel.'}`)
  return null
}

// Plan 20 (ruling 18): a folder by its name, ignoring case, from the same list; a miss lists the folders.
async function resolveFolder(name, io) {
  const request_ = io.request || request
  const { body } = await request_('/api/recordings')
  const folders = (body && body.folders) || []
  const wanted = String(name || '').toLowerCase()
  const found = folders.find((f) => String(f.name).toLowerCase() === wanted)
  if (found) return found
  const err_ = io.err || err
  err_(`[sidekick] no folder called "${name}". ${folders.length
    ? `One of: ${folders.map((f) => f.name).join(', ')}`
    : 'There are no folders yet — sidekick record --new-folder \'<name>\''}`)
  return null
}

const shellQuote = (text) => `'${String(text).replace(/'/g, "'\\''")}'`
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`
const folderLine = (folder) => `📁 ${folder.name} · ${plural(folder.recordingIds.length, 'recording')}` +
  `${folder.lastRun ? ` · last run ${folder.lastRun.passed} of ${folder.lastRun.of} passed` : ''}`

// A file the bridge handed back as base64, written where --out says or into <state>/exports, 0600.
function writeDownload(body, flags, io) {
  const file = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(io.exportsDir || path.join(STATE_DIR, 'exports'), body.filename)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.from(body.base64, 'base64'), { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  return file
}

async function folderCommand(flags, positional, io) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err
  const refused = (body, status) => { err_(`[sidekick] ${(body && (body.reason || body.error)) || `the bridge answered ${status}`}`); return 1 }
  const named = (flag, what) => {
    if (typeof flags[flag] === 'string' && flags[flag].trim()) return flags[flag]
    err_(`[sidekick] --${flag} needs ${what}`)
    return null
  }

  if (flags['new-folder'] !== undefined) {
    const name = named('new-folder', "a name: --new-folder '<name>'")
    if (name === null) return 1
    const { status, body } = await request_('/api/folders/create', { method: 'POST', body: { name } })
    if (status !== 200) return refused(body, status)
    out_(`[sidekick] made folder "${body.name}".`)
    return 0
  }

  if (flags['rename-folder'] !== undefined) {
    const name = named('rename-folder', "the folder and its new name: --rename-folder '<name>' '<new>'")
    if (name === null) return 1
    const folder = await resolveFolder(name, io)
    if (!folder) return 1
    const { status, body } = await request_('/api/folders/rename', { method: 'POST', body: { id: folder.id, name: positional[0] || '' } })
    if (status !== 200) return refused(body, status)
    out_(`[sidekick] renamed folder "${folder.name}" to "${body.name}".`)
    return 0
  }

  // F18: its recordings move to the top level unless --with-recordings, which the agent never adds unasked.
  if (flags['delete-folder'] !== undefined) {
    const name = named('delete-folder', "a folder: --delete-folder '<name>' [--with-recordings]")
    if (name === null) return 1
    const folder = await resolveFolder(name, io)
    if (!folder) return 1
    const withRecordings = flags['with-recordings'] === true
    // Final review M1: only the recordings listed when the command looked are deleted.
    const { status, body } = await request_('/api/folders/delete', {
      method: 'POST', body: { id: folder.id, withRecordings, ...(withRecordings ? { recordingIds: folder.recordingIds } : {}) }
    })
    if (status !== 200) return refused(body, status)
    if (body.deleted) out_(`[sidekick] deleted folder "${folder.name}" and its ${plural(body.deleted, 'recording')}.`)
    else if (body.moved) out_(`[sidekick] deleted folder "${folder.name}"; its ${plural(body.moved, 'recording')} ${body.moved === 1 ? 'is' : 'are'} at the top level.`)
    else out_(`[sidekick] deleted folder "${folder.name}".`)
    return 0
  }

  if (flags.move !== undefined) {
    if (typeof flags.to !== 'string' && flags['to-top'] !== true) { err_("[sidekick] --move needs --to '<folder>' or --to-top"); return 1 }
    const name = named('move', "a recording: --move '<recording>' --to '<folder>' | --to-top")
    if (name === null) return 1
    const recording = await resolveRecording(name, io)
    if (!recording) return 1
    const folder = typeof flags.to === 'string' ? await resolveFolder(flags.to, io) : null
    if (typeof flags.to === 'string' && !folder) return 1
    const { status, body } = await request_('/api/recordings/move', { method: 'POST', body: { id: recording.id, folderId: folder ? folder.id : null } })
    if (status !== 200) return refused(body, status)
    out_(folder ? `[sidekick] moved "${recording.name}" into "${folder.name}".` : `[sidekick] moved "${recording.name}" to the top level.`)
    return 0
  }

  if (flags.order !== undefined) {
    const name = named('order', "the folder, then every recording in it in the new order: --order '<folder>' '<recording>' …")
    if (name === null) return 1
    const folder = await resolveFolder(name, io)
    if (!folder) return 1
    const ids = []
    for (const recordingName of positional) {
      const recording = await resolveRecording(recordingName, io)
      if (!recording) return 1
      ids.push(recording.id)
    }
    const { status, body } = await request_('/api/folders/order', { method: 'POST', body: { id: folder.id, recordingIds: ids } })
    if (status !== 200) return refused(body, status)
    out_(`[sidekick] "${folder.name}" now runs: ${positional.join(' → ')}.`)
    return 0
  }

  if (flags.download !== undefined) {
    const name = named('download', "a recording: --download '<recording>' [--out <file>]")
    if (name === null) return 1
    const recording = await resolveRecording(name, io)
    if (!recording) return 1
    const { status, body } = await request_(`/api/recordings/download?id=${encodeURIComponent(recording.id)}`)
    if (status !== 200 || !body || !body.base64) return refused(body, status)
    out_(`[sidekick] wrote ${writeDownload(body, flags, io)}`)
    return 0
  }

  if (flags['download-folder'] !== undefined) {
    const name = named('download-folder', "a folder: --download-folder '<folder>' [--out <file>]")
    if (name === null) return 1
    const folder = await resolveFolder(name, io)
    if (!folder) return 1
    const { status, body } = await request_(`/api/folders/download?id=${encodeURIComponent(folder.id)}`, { timeoutMs: 120000 })
    if (status !== 200 || !body || !body.base64) return refused(body, status)
    out_(`[sidekick] wrote ${writeDownload(body, flags, io)}`)
    if (body.importable === false) {
      out_(`[sidekick] ${body.filename} is ${(body.bytes / 1024 / 1024).toFixed(1)} MB, over the 32 MB an import takes: someone importing it needs a smaller folder.`)
    }
    return 0
  }

  // --folders: each folder and what's in it, in order.
  const { body } = await request_('/api/recordings')
  const folders = (body && body.folders) || []
  if (!folders.length) {
    out_("[sidekick] no folders yet — sidekick record --new-folder '<name>'")
    return 0
  }
  const names = new Map(((body && body.recordings) || []).map((r) => [r.id, r.name]))
  for (const folder of folders) {
    out_(folderLine(folder))
    for (const id of folder.recordingIds) out_(`    ${names.get(id) || id}`)
  }
  return 0
}

const FOLDER_FLAGS = ['folders', 'new-folder', 'rename-folder', 'delete-folder', 'move', 'order', 'download', 'download-folder']

async function recordCommand(flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err

  if (flags.import) {
    if (flags.import === true) { err_('[sidekick] record --import needs a file: a .recording.json or .recording.zip'); return 1 }
    // Plan 20 (F27): what already exists is the user's call; the agent asks in chat, then passes one.
    if (flags.replace === true && flags['keep-both'] === true) { err_('[sidekick] --replace and --keep-both together: use one'); return 1 }
    const onConflict = flags.replace === true ? 'replace' : flags['keep-both'] === true ? 'keep-both' : undefined
    const { MAX_FILE_BYTES } = require('../bridge/recording-file')
    let size = 0
    try { size = require('fs').statSync(flags.import).size } catch { /* the read below names the problem */ }
    // Before reading: past the bridge's body cap the socket is cut and no reason would come back.
    if (size > MAX_FILE_BYTES) { err_(`[sidekick] ${require('path').basename(flags.import)} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB — too large to import`); return 1 }
    let bytes
    try { bytes = require('fs').readFileSync(flags.import) } catch (e) { err_(`[sidekick] cannot read ${flags.import}: ${e.message}`); return 1 }
    const { status, body } = await request_('/api/recordings/import', {
      method: 'POST', body: { filename: require('path').basename(flags.import), base64: bytes.toString('base64'), ...(onConflict ? { onConflict } : {}) }, timeoutMs: 60000
    })
    if (status === 409 && body && body.conflict) {
      err_('[sidekick] some of this already exists here:')
      if (body.conflict.folder) err_(`  folder: ${body.conflict.folder}`)
      if (body.conflict.recordings && body.conflict.recordings.length) err_(`  recordings: ${body.conflict.recordings.join(' · ')}`)
      err_('[sidekick] Ask the user, then run again with --replace or --keep-both.')
      return 1
    }
    if (status !== 200) { err_(`[sidekick] import refused: ${(body && (body.reason || body.error)) || `status ${status}`}`); return 1 }
    if (body.kind === 'folder') {
      out_(`[sidekick] ${body.notice} Run it with: sidekick run --folder ${shellQuote(body.folder)}`)
      return 0
    }
    const said = body.notice || `imported "${body.name}" (${body.steps} steps).`
    out_(`[sidekick] ${said} Replay it with: sidekick run ${shellQuote(body.name)}`)
    return 0
  }

  if (FOLDER_FLAGS.some((flag) => flags[flag] !== undefined)) return folderCommand(flags, positional, io)

  if (flags.rename) {
    const [, next] = positional
    const target = await resolveRecording(flags.rename === true ? positional[0] : flags.rename, io)
    if (!target) return 1
    const { status, body } = await request_('/api/recordings/rename', {
      method: 'POST', body: { id: target.id, name: next || '' }
    })
    if (status !== 200) { err_(`[sidekick] rename refused: ${body.reason}`); return 1 }
    out_(`[sidekick] renamed to "${body.name}".`)
    return 0
  }

  if (flags.delete) {
    const target = await resolveRecording(flags.delete === true ? positional[0] : flags.delete, io)
    if (!target) return 1
    await request_('/api/recordings/delete', { method: 'POST', body: { id: target.id } })
    out_(`[sidekick] deleted "${target.name}".`)
    return 0
  }

  const { body } = await request_('/api/recordings')
  const recordings = (body && body.recordings) || []
  const folders = (body && body.folders) || []
  if (!recordings.length && !folders.length) {
    out_('[sidekick] no recordings yet. Press ⏺ Rec in the panel, use the app, then Stop and name it.')
    return 0
  }
  out_(`[sidekick] ${recordings.length} recording(s)`)
  const line = (row, indent) => {
    const last = !row.lastRun
      ? 'never run'
      : row.lastRun.batch
        ? `rows: ${row.lastRun.batch.passed} of ${row.lastRun.batch.of} passed`
        : row.lastRun.imported
        ? 'imported · not run here yet'
        : row.lastRun.outcome === 'inconclusive'
          ? `inconclusive${row.lastRun.notApplicable ? ` · ${row.lastRun.notApplicable} n/a` : ''}`
          : `${row.lastRun.passed || 0} passed · ${row.lastRun.failed || 0} failed` +
            `${row.lastRun.review ? ` · ${row.lastRun.review} awaiting review` : ''}` +
            `${row.lastRun.notApplicable ? ` · ${row.lastRun.notApplicable} n/a` : ''}`
    return `${indent}${String(`${row.name}${row.legacy ? ' (legacy)' : ''}`).padEnd(28)} ${String(`${row.steps} steps`).padEnd(10)} ` +
      `${String(`${row.checks} checks`).padEnd(10)} ${last}`
  }
  // Plan 20 (ruling 18): the folders first, each with its recordings in order, then the top level.
  const byId = new Map(recordings.map((r) => [r.id, r]))
  for (const folder of folders) {
    out_(`  ${folderLine(folder)}`)
    for (const id of folder.recordingIds) if (byId.has(id)) out_(line(byId.get(id), '    '))
  }
  for (const row of recordings) if (!row.folderId) out_(line(row, '  '))
  out_('Replay one: sidekick run \'<name>\'   ·   Export one: sidekick export \'<name>\'')
  return 0
}

// Plan 19 ruling 13: `--rows` is JSON when it starts with `[`, else a file — `.json` read as JSON, anything
// else as rows pasted from a spreadsheet (tab- or comma-separated, a header of input names). The bridge
// checks the names and the values.
function readRowsFlag(value, { readFile = fs.readFileSync } = {}) {
  if (typeof value !== 'string' || !value.trim()) return { ok: false, reason: 'needs a JSON list of rows or a .csv/.json file' }
  const parseJson = (text, what) => {
    try {
      return { ok: true, rows: JSON.parse(text) }
    } catch (e) {
      return { ok: false, reason: `${what} is not JSON (${e.message})` }
    }
  }
  if (value.trim().startsWith('[')) return parseJson(value, 'the value')
  let text
  try {
    text = String(readFile(value, 'utf8'))
  } catch (e) {
    return { ok: false, reason: `cannot read ${value}: ${e.message}` }
  }
  if (/\.json$/i.test(value)) return parseJson(text, path.basename(value))
  const parsed = require('../extension/rows-text').parseRowsText(text)
  return parsed.ok ? { ok: true, rows: parsed.rows } : { ok: false, reason: parsed.reason }
}

const BATCH_MARK = { passed: MARK.ok, failed: MARK.failed, aborted: MARK.failed, inconclusive: MARK.unread }
const seconds = (ms) => (ms == null ? '' : `${(ms / 1000).toFixed(1)}s`)

// Plan 20 (ruling 18): `--inputs` is JSON when it starts with `{`, else a .json file; either way an object
// whose values are lists of rows, keyed by recording name (or id). The bridge checks the names.
const INPUTS_SHAPE = '--inputs must be {"<recording>": [{"<input>": "<value>"}, …]}'
function readInputsFlag(value, { readFile = fs.readFileSync } = {}) {
  if (typeof value !== 'string' || !value.trim()) return { ok: false, reason: INPUTS_SHAPE }
  let inputs
  try {
    inputs = JSON.parse(value.trim().startsWith('{') ? value : String(readFile(value, 'utf8')))
  } catch {
    return { ok: false, reason: INPUTS_SHAPE }
  }
  const shaped = inputs && typeof inputs === 'object' && !Array.isArray(inputs) && Object.values(inputs).every(Array.isArray)
  return shaped ? { ok: true, inputs } : { ok: false, reason: INPUTS_SHAPE }
}

// One row of a batch (Plan 19): its values (already redacted by the bridge), then what happened. Plan 20:
// a folder run's test names its recording, and its row of that recording when it has more than one.
function formatBatchRow(row) {
  const bits = [row.recording !== undefined
    ? `  ${BATCH_MARK[row.outcome] || '·'} ${row.row} ${row.recording}`
    : `  ${BATCH_MARK[row.outcome] || '·'} row ${row.row}`]
  if (row.recordingRows > 1) bits.push(`row ${row.recordingRow} of ${row.recordingRows}`)
  const inputs = (row.inputs || []).map((i) => `${i.name} = ${JSON.stringify(String(i.value))}`).join(' · ')
  if (inputs) bits.push(inputs)
  if (row.failure) bits.push(`step ${row.failure.n}: ${row.failure.detail || row.failure.label}`)
  else if (row.outcome === 'aborted') bits.push(`aborted: ${row.abortReason || 'stopped'}`)
  else {
    bits.push(`${Number(row.summary && row.summary.passed) || 0} passed`)
    if (row.ms != null) bits.push(seconds(row.ms))
  }
  bits.push(row.runId)
  return bits.join(' · ').replace(/^( {2}\S+) · /, '$1 ')
}

const batchHead = (report) => (report.folder
  ? `▶ Folder "${report.folder.name}" · ${report.of} test${report.of === 1 ? '' : 's'}`
  : `▶ ${report.name || ''} · ${report.of} rows`) +
  ` · ${report.passed} of ${report.of} passed${report.ms == null ? '' : ` · ${seconds(report.ms)}`}`

function notRunLine(report) {
  if (!report.notRun || !report.notRun.rows.length) return null
  const rows = report.notRun.rows
  const [one, many] = report.folder ? ['test', 'tests'] : ['row', 'rows']
  const which = rows.length === 1 ? `${one} ${rows[0]}` : `${many} ${rows[0]}–${rows[rows.length - 1]}`
  return `  – ${which} not run (${report.notRun.reason || 'stopped'})`
}

function formatBatchReport(report) {
  if (!report) return '[sidekick] no report'
  return [batchHead(report), ...(report.rows || []).map(formatBatchRow), notRunLine(report)].filter(Boolean).join('\n')
}

// Plan 19: a batch's rows as they finish, each once and in row order, then its head line.
async function followBatch(started, { request_, out_, err_, sleep }) {
  const { id, of } = started.batch
  const printed = new Set()
  for (let i = 0; i < RUN_POLL_MAX * of; i += 1) {
    await sleep(RUN_POLL_MS)
    const { status, body } = await request_(`/api/run/batch?batchId=${encodeURIComponent(id)}`)
    if (status !== 200 || !body || !body.report) continue
    for (const row of [...body.report.rows].sort((a, b) => a.row - b.row)) {
      if (printed.has(row.row)) continue
      printed.add(row.row)
      out_(formatBatchRow(row))
    }
    if (!body.done) continue
    const line = notRunLine(body.report)
    if (line) out_(line)
    const pending = body.report.rows.filter((row) => row.summary && row.summary.review)
    if (pending.length) {
      out_(`[sidekick] notes awaiting your judgment in ${pending.map((row) => `row ${row.row}`).join(', ')} — ` +
        `\`sidekick run --report <runId>\` prints them with their evidence.`)
    }
    out_(batchHead(body.report))
    if (body.report.folder) out_(`[sidekick] the whole folder run as one zip: sidekick run --download ${id}`)
    return 0
  }
  err_(`[sidekick] the batch did not finish within the poll window. \`sidekick run --report ${id}\` will have it.`)
  return 1
}

async function runCommand(flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err
  const sleep = io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))

  // Plan 14: a run's export zip (replay spec §7.2 "Run"); the latest run when no id is given.
  if (flags.download !== undefined) {
    const runId = typeof flags.download === 'string' ? flags.download : (positional[1] || '')
    // Plan 21 ruling 8: a folder run as one zip, written by the bridge into its exports folder.
    if (runId.startsWith('batch_')) {
      const { status, body } = await request_(`/api/folder-run/download?batchId=${encodeURIComponent(runId)}`, { timeoutMs: 600000 })
      if (status !== 200 || !body || body.ok === false || !body.path) {
        err_(`[sidekick] ${(body && body.reason) || `the bridge answered ${status}`}`)
        return 1
      }
      let file = body.path
      if (typeof flags.out === 'string') {
        file = path.resolve(flags.out)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        try {
          ;(io.renameSync || fs.renameSync)(body.path, file)
        } catch (e) {
          if (!e || e.code !== 'EXDEV') throw e
          fs.copyFileSync(body.path, file)
          fs.unlinkSync(body.path)
        }
        fs.chmodSync(file, 0o600)
      }
      out_(`[sidekick] wrote ${file} (${(Number(body.bytes || 0) / 1024 / 1024).toFixed(1)} MB)`)
      return 0
    }
    const { status, body } = await request_(`/api/run/download${runId ? `?runId=${encodeURIComponent(runId)}` : ''}`, { timeoutMs: 120000 })
    if (status !== 200 || !body || body.ok === false || !body.base64) {
      err_(`[sidekick] no run zip: ${(body && body.reason) || `the bridge answered ${status}`}`)
      return 1
    }
    const file = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(io.exportsDir || path.join(STATE_DIR, 'exports'), body.filename)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.from(body.base64, 'base64'), { mode: 0o600 })
    fs.chmodSync(file, 0o600)
    out_(`[sidekick] wrote ${file} — ${(body.summary && body.summary.problems) || 0} problems`)
    return 0
  }

  // Posting verdicts on a finished run.
  if (flags.review || flags.reviewFile || flags['review-file']) {
    const raw = flags.reviewFile || flags['review-file']
      ? require('fs').readFileSync(flags.reviewFile || flags['review-file'], 'utf8')
      : flags.review
    let verdicts
    try {
      verdicts = JSON.parse(raw)
    } catch (e) {
      err_(`[sidekick] --review needs JSON: [{"n":4,"review":"passed","comment":"…"}] (${e.message})`)
      return 1
    }
    const bad = (Array.isArray(verdicts) ? verdicts : []).find((v) => !REVIEW_VALUES.includes(String(v.review)))
    if (bad) {
      err_(`[sidekick] "${bad.review}" is not a verdict. One of: ${REVIEW_VALUES.join(', ')} — ` +
        'a note you cannot judge from the evidence is `inconclusive`, never a pass.')
      return 1
    }
    const { status, body } = await request_('/api/run/review', {
      method: 'POST',
      body: { runId: flags.run === true ? '' : (flags.run || ''), verdicts }
    })
    if (status !== 200) { err_(`[sidekick] review rejected: ${body.reason}`); return 1 }
    out_(`[sidekick] verdicts recorded — ${body.summary.review} note(s) still awaiting review.`)
    return 0
  }

  // Submitting the result of an on-demand "why did it fail?" investigation. Distinct from a plain
  // `reply`: this also attaches the finding to the run itself, so `run --report` and the panel's
  // expanded view keep showing it long after the reply has scrolled out of the transcript.
  if (flags.analyze) {
    const runId = flags.analyze === true ? '' : flags.analyze
    const text = flags.text || (await readStdin())
    if (!String(text).trim()) {
      err_('[sidekick] --analyze needs --text (or stdin) with what you found')
      return 1
    }
    const { status, body } = await request_('/api/run/analysis', {
      method: 'POST', body: { runId, text: String(text) }
    })
    if (status !== 200) { err_(`[sidekick] analysis rejected: ${body.reason}`); return 1 }
    out_(`[sidekick] analysis recorded for ${body.runId} and posted as your reply.`)
    return 0
  }

  // Reading a finished run.
  if (flags.report) {
    // Plan 19: a batch id reads the whole batch, a line per row.
    if (typeof flags.report === 'string' && flags.report.startsWith('batch_')) {
      const { status, body } = await request_(`/api/run/batch?batchId=${encodeURIComponent(flags.report)}`)
      if (status !== 200) { err_(`[sidekick] no batch ${flags.report}.`); return 1 }
      out_(formatBatchReport(body.report))
      return 0
    }
    const runId = flags.report === true ? '' : flags.report
    const { status, body } = await request_(`/api/run${runId ? `?runId=${encodeURIComponent(runId)}` : ''}`)
    if (status !== 200) { err_('[sidekick] no run to report on yet.'); return 1 }
    out_(formatReport(body.report))
    if (flags.console || flags.network || flags.responses) {
      // The bridge redacts this with the project's keys (GET /api/run `evidence`); redacting it again here
      // would re-mask already-masked values (`N***(2)` → `N***(7)`) and knows none of the project keys.
      const evidence = body.evidence || {}
      if (flags.console) {
        const whole = evidence.consoleLog && Array.isArray(evidence.consoleLog.entries)
        printEvidence(out_, 'console', whole ? evidence.consoleLog.entries : evidence.console, !!flags.full, whole ? LAUNCHER_SOURCE : PAGE_SOURCE)
      }
      if (flags.network) {
        const whole = Array.isArray(evidence.requests)
        const calls = whole
          ? [...(evidence.responses || []), ...evidence.requests]
            .map((e) => ({ method: e.method, url: e.url, status: e.status, resourceType: e.resourceType, ts: e.ts, ...(e.failure ? { failure: e.failure } : {}) }))
            .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
          : evidence.network
        printEvidence(out_, 'network', calls, !!flags.full, whole ? LAUNCHER_SOURCE : PAGE_SOURCE)
      }
      if (flags.responses) {
        printResponses(out_, evidence.responses, { full: !!flags.full, match: typeof flags.match === 'string' ? flags.match : '' })
      }
    }
    const pending = body.reviewables || []
    if (!pending.length) return 0
    out_('')
    out_(`[sidekick] ${pending.length} note(s) need your judgment. Read the screenshots, then post ` +
      'verdicts with `sidekick run --review \'[{"n":N,"review":"passed|failed|inconclusive"}]\'`.')
    out_('A note you cannot settle from the evidence is `inconclusive` — never a pass.')
    for (const item of pending) {
      out_(`  #${item.n} ${item.label}`)
      out_(`     note:     ${item.note}`)
      if (item.recorded) out_(`     recorded: ${item.recorded.text}`)
      if (item.observed) out_(`     observed: ${item.observed.text}`)
      if (item.screenshot) out_(`     shot:     ${item.screenshot}  (Read it — it is a PNG)`)
    }
    return 0
  }

  // Plan 20 (ruling 18): a folder, every recording in order — saved rows or `--inputs`, never saved — one
  // confirmation (the user's `--confirm`), a line per test as it finishes, then the folder's head.
  if (flags.folder !== undefined) {
    if (positional.length) { err_("[sidekick] run --folder takes the folder's name only"); return 1 }
    if (typeof flags.folder !== 'string' || !flags.folder.trim()) { err_("[sidekick] run --folder needs the folder's name: --folder '<name>'"); return 1 }
    let inputs = null
    if (flags.inputs !== undefined) {
      const read = readInputsFlag(flags.inputs)
      if (!read.ok) { err_(`[sidekick] ${read.reason}`); return 1 }
      inputs = read.inputs
    }
    const folder = await resolveFolder(flags.folder, io)
    if (!folder) return 1
    const started = await request_('/api/run', {
      method: 'POST', body: { folder: folder.id, ...(inputs ? { inputs } : {}), ...(flags.confirm ? { confirmed: true } : {}) }
    })
    const body = started.body || {}
    if (body.needsConfirmation) {
      err_(`[sidekick] folder "${body.folder || folder.name}" has ${body.tests} test${body.tests === 1 ? '' : 's'} and includes what looks like a payment or an account change:`)
      for (const reason of body.reasons || []) err_(`  ${reason}`)
      err_('[sidekick] Ask the user before re-running with --confirm. Do not pass it on your own initiative.')
      return 1
    }
    if (started.status === 400 && Array.isArray(body.problems)) {
      err_('[sidekick] folder run refused:')
      for (const problem of body.problems) err_(`  ${problem}`)
      return 1
    }
    if (started.status !== 200) { err_(`[sidekick] run refused: ${body.reason}`); return 1 }
    out_(`[sidekick] running folder "${folder.name}" as ${body.batch.of} test${body.batch.of === 1 ? '' : 's'}, folder run ${body.batch.id}…`)
    return followBatch(body, { request_, out_, err_, sleep })
  }

  // Replaying one, with the inputs `--var name=value` names (Plan 18): split on the first `=`, so a value
  // can hold one; an empty value means the input's default. The bridge refuses a name the recording lacks.
  // Plan 19: `--rows` runs several rows as one batch, never saved; `--var` is one row.
  if (flags.rows !== undefined && flags.var !== undefined) {
    err_('[sidekick] --var and --rows together: use one (--var for one row, --rows for several)')
    return 1
  }
  let rows = null
  if (flags.rows !== undefined) {
    const read = readRowsFlag(flags.rows)
    if (!read.ok) { err_(`[sidekick] --rows: ${read.reason}`); return 1 }
    rows = read.rows
  }
  let vars = null
  if (flags.var !== undefined) {
    const given = Array.isArray(flags.var) ? flags.var : [flags.var]
    vars = {}
    for (const item of given) {
      const at = typeof item === 'string' ? item.indexOf('=') : -1
      if (at <= 0) {
        err_('[sidekick] --var needs name=value, e.g. --var todo="Get milk"')
        return 1
      }
      vars[item.slice(0, at)] = item.slice(at + 1)
    }
  }
  const target = await resolveRecording(positional[0], io)
  if (!target) return 1
  const started = await request_('/api/run', {
    method: 'POST',
    body: { id: target.id, ...(vars ? { vars } : {}), ...(rows ? { rows } : {}), ...(flags.confirm ? { confirmed: true } : {}) }
  })
  const body = started.body || {}
  if (body.needsConfirmation) {
    // Never auto-confirmed. The user decides whether to spend money or change the account, not the agent.
    // One confirmation covers a whole batch (Plan 19, §7.4).
    const size = body.rows > 1 ? `${body.steps} steps × ${body.rows} rows` : `${body.steps} steps`
    err_(`[sidekick] "${target.name}" has ${size} and includes what looks like a payment or an account change:`)
    for (const reason of body.reasons || []) err_(`  ${reason}`)
    err_('[sidekick] Ask the user before re-running with --confirm. Do not pass it on your own initiative.')
    return 1
  }
  if (started.status !== 200) { err_(`[sidekick] run refused: ${body.reason}`); return 1 }
  if (body.batch) {
    out_(`[sidekick] running "${target.name}" (${body.total} steps) as ${body.batch.of} rows, batch ${body.batch.id}…`)
    return followBatch(body, { request_, out_, err_, sleep })
  }
  out_(`[sidekick] running "${target.name}" (${body.total} steps) as ${body.runId}…`)

  for (let i = 0; i < RUN_POLL_MAX; i += 1) {
    await sleep(RUN_POLL_MS)
    const { status, body: state } = await request_(`/api/run?runId=${encodeURIComponent(body.runId)}`)
    if (status !== 200) continue
    if (state.artifact && state.artifact.outcome === 'running') continue
    out_(formatReport(state.report))
    const pending = (state.reviewables || []).length
    if (pending) {
      out_('')
      out_(`[sidekick] ${pending} note(s) awaiting your judgment — ` +
        `\`sidekick run --report ${body.runId}\` prints them with their evidence.`)
    }
    return 0
  }
  err_('[sidekick] the run did not finish within the poll window. `sidekick run --report` will have it.')
  return 1
}

async function exportCommand(flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err
  const target = await resolveRecording(positional[0], io)
  if (!target) return 1
  const { status, body } = await request_('/api/export', {
    method: 'POST', body: { id: target.id, ...(flags.force ? { force: true } : {}) }
  })
  if (status !== 200) {
    err_(`[sidekick] export refused: ${body.reason}${/already exists/.test(String(body.reason)) ? ' — re-run with --force' : ''}`)
    return 1
  }
  if (body.saved === false && body.download) {
    // No export.dir: the bridge wrote nothing. The CLI has no browser to download with, so the spec
    // goes to the state folder — never into a folder of the repo nobody named.
    const dir = io.exportsDir || path.join(STATE_DIR, 'exports')
    const file = path.join(dir, body.download.filename)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, Buffer.from(body.download.base64, 'base64'))
    out_(`[sidekick] no export.dir in .sidekick/config.js — wrote ${file}. Set export.dir to write specs into the repo.`)
  } else {
    out_(`[sidekick] wrote ${body.relative}`)
  }
  if ((body.envVars || []).length) out_(`[sidekick] set before running: ${body.envVars.join(', ')}`)
  if (body.manualChecks) {
    out_(`[sidekick] ${body.manualChecks} manual check(s) became TODO comments — an English note cannot ` +
      'be an assertion, so a human still reads those.')
  }
  for (const warning of body.warnings || []) out_(`[sidekick] ⚠ ${warning}`)
  out_('[sidekick] run it with:')
  out_(body.runCommand || '(the template gave no run command)')
  out_('[sidekick] not committed — review it first.')
  return 0
}

// Plan 13 (HAR spec §5.3): the session's calls, or one run's, as a HAR file. Prints where it went and a
// summary (spec §4: the agent reads calls through `sidekick run`, never a HAR), so the default file goes to
// the state folder, keeping the newest 20 like runs.
const HAR_KEEP = 20
const HAR_FILE = /^\d{8}-\d{6}\.har$/
const SINCE_UNITS = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000 }

async function harCommand(flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err
  const now = io.now || Date.now
  const dir = io.harDir || path.join(STATE_DIR, 'har')
  let query = ''
  if (typeof flags.run === 'string') {
    query = `?run=${encodeURIComponent(flags.run)}`
  } else if (flags.since !== undefined) {
    const m = /^(\d+)([smh])$/.exec(String(flags.since))
    if (!m) {
      err_('[sidekick] --since takes <n>s, <n>m or <n>h, e.g. --since 10m')
      return 1
    }
    query = `?since=${now() - Number(m[1]) * SINCE_UNITS[m[2]]}`
  }
  const { status, body } = await request_(`/api/har${query}`, { timeoutMs: 120000 })
  if (status !== 200 || !body || body.ok === false) {
    err_(`[sidekick] no HAR: ${(body && body.reason) || `the bridge answered ${status}`}`)
    return 1
  }
  const file = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(dir, `${require('../bridge/har').stamp(now())}.har`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.from(body.base64, 'base64'), { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  if (typeof flags.out !== 'string') {
    const kept = fs.readdirSync(dir).filter((name) => HAR_FILE.test(name)).sort()
    for (const name of kept.slice(0, Math.max(0, kept.length - HAR_KEEP))) fs.unlinkSync(path.join(dir, name))
  }
  const summary = body.summary || { entries: 0, failures: 0, slowest: [] }
  out_(`[sidekick] wrote ${file} — ${summary.entries} entries, ${summary.failures} failed`)
  for (const slow of summary.slowest || []) out_(`  slowest: ${slow.method} ${slow.path} ${slow.ms} ms`)
  return 0
}

// Plan 14 (replay spec §7.2 "Session"): the bridge builds and saves the zip (<state>/exports, newest 20
// kept); this prints where it went and its counts. Never its contents: summary.md is for whoever opens it.
async function sessionExportCommand(flags, positional, io = {}) {
  const request_ = io.request || request
  const out_ = io.out || out
  const err_ = io.err || err
  const { status, body } = await request_('/api/session-export', { timeoutMs: 125000 })
  if (status !== 200 || !body || body.ok === false || !body.path) {
    err_(`[sidekick] no session export: ${(body && body.reason) || `the bridge answered ${status}`}`)
    return 1
  }
  let file = body.path
  if (typeof flags.out === 'string') {
    file = path.resolve(flags.out)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.copyFileSync(body.path, file)
    fs.chmodSync(file, 0o600)
  }
  const summary = body.summary || { problems: 0, gaps: 0 }
  out_(`[sidekick] wrote ${file} — ${summary.problems} problems, ${summary.gaps} gaps`)
  return 0
}

const COMMANDS = {
  help: () => { out(HELP); return 0 },
  'setup-browser': () => {
    const { installRuntime, RUNTIME_DIR, PLAYWRIGHT_CORE_VERSION } = require('./launch/playwright')
    installRuntime({ log: err })
    out(`[sidekick] Playwright ${PLAYWRIGHT_CORE_VERSION} and its Chromium installed in ${RUNTIME_DIR}`)
    return 0
  },
  // Lazy: it needs no bridge, and must not start one (it refuses while any bridge answers).
  'migrate-state': async (flags) => {
    const { migrateState } = require('./migrate-state')
    const result = await migrateState({ ...(typeof flags.from === 'string' ? { source: path.resolve(flags.from) } : {}), log: err })
    if (!result.moved) { out(result.why); return 0 }
    out(`[sidekick] moved ${result.source} to ${result.target} — transcript, recordings, runs and the browser profile with its logins.`)
    if (result.setAside) {
      out(`[sidekick] what was in ${result.target} before is kept as ${result.setAside} (delete it yourself once you are sure).`)
      if (result.recordingsLeft.length) out('[sidekick] its recordings stay importable:')
      for (const file of result.recordingsLeft) out(`  sidekick record --import '${file.replace(/'/g, "'\\''")}'`)
    }
    return 0
  },
  // Lazy, needs no bridge and starts none (spec §6.2).
  init: (flags, positional, io) => require('./init/command').initCommand(flags, positional, io || {}),
  // Lazy, like setup-browser: launch/run.js requires this file, so a top-level require would be circular.
  // It resolves once the browser is up; the open window keeps the process alive until it closes.
  launch: (flags, positional) => require('./launch/run').cliLaunch(flags, positional),
  serve: cmdServe, poll: cmdPoll, reply: cmdReply, status: cmdStatus,
  state: cmdState, context: cmdContext, panel: cmdPanel, reset: cmdReset, health: cmdHealth, stop: cmdStop,
  // Lazy: kill.js requires launch/run.js, which requires this file.
  kill: () => require('./kill/kill').runKill({ log: out, isUpImpl: isUp, requestImpl: request }),
  eval: (flags, positional) => cmdDrive('eval', flags, positional),
  snapshot: (flags, positional) => cmdDrive('snapshot', flags, positional),
  click: (flags, positional) => cmdDrive('click', flags, positional),
  type: (flags, positional) => cmdDrive('type', flags, positional),
  select: (flags, positional) => cmdDrive('select', flags, positional),
  check: (flags, positional) => cmdDrive('check', flags, positional),
  press: (flags, positional) => cmdDrive('press', flags, positional),
  navigate: (flags, positional) => cmdDrive('navigate', flags, positional),
  do: async (flags, positional) => {
    await ensureBridge({ log: err })
    return doCommand(flags, positional)
  },
  shot: async (flags, positional) => {
    await ensureBridge({ log: err })
    return shotCommand(flags, positional)
  },
  control: (flags) => cmdControl(flags),
  record: async (flags, positional, io) => {
    if (!io) await ensureBridge({ log: err })
    return recordCommand(flags, positional, io || {})
  },
  run: async (flags, positional, io) => {
    if (!io) await ensureBridge({ log: err })
    return runCommand(flags, positional, io || {})
  },
  export: async (flags, positional, io) => {
    if (!io) await ensureBridge({ log: err })
    return exportCommand(flags, positional, io || {})
  },
  har: async (flags, positional, io) => {
    if (!io) await ensureBridge({ log: err })
    return harCommand(flags, positional, io || {})
  },
  'session-export': async (flags, positional, io) => {
    if (!io) await ensureBridge({ log: err })
    return sessionExportCommand(flags, positional, io || {})
  },
  // Lazy. A zip needs no bridge and starts none: one a colleague sent is read with nothing running.
  investigate: (flags, positional, io) => require('./investigate/command').investigateCommand(flags, positional, io || {})
}

// `launch` sets the panel itself, once the bridge serves the right project.
const ownsPanelFlags = (command) => command === 'panel' || command === 'launch'
// Whether main() applies a global --collapsed/--expanded before running the command. `help`, `stop`,
// `kill`, `migrate-state`, `init` and `investigate` never store a preference: none of them should start a bridge to do it.
const appliesPanelFlags = (command) => !ownsPanelFlags(command) && !['help', 'stop', 'kill', 'migrate-state', 'init', 'investigate'].includes(command)

async function main(argv) {
  const { flags, positional } = parseArgs(argv)
  const command = flags.help === true ? 'help' : (positional[0] || 'help')
  const handler = COMMANDS[command]
  if (!handler) {
    err(`[sidekick] unknown command "${command}". One of: ${Object.keys(COMMANDS).join(', ')}`)
    return 1
  }
  // Global, and applied before the command runs: `sidekick poll --expanded` has to mean the same
  // thing as `sidekick panel --expanded`, because that is what people type. `panel` and `launch` own
  // the flag themselves, so they are skipped here rather than setting the preference twice.
  if (appliesPanelFlags(command)) {
    const wanted = panelFlagToCollapsed(flags)
    if (wanted !== null) {
      await setPanelCollapsed(wanted)
      err(`[sidekick] panel set to open ${wanted ? 'collapsed' : 'expanded'} on the next page load.`)
    }
  }
  // Positionals after the command name: only `context` uses them (`context --styles #2`).
  return (await handler(flags, positional.slice(1))) || 0
}

module.exports = {
  main, parseArgs, ensureBridge, resetSession, isUp, request, BASE, COMMANDS, HELP, SHOTS_DIR, SERVER_LOG_FILE, ENDED_POLL, ENDED_REPLY,
  driveCommand, doCommand, shotCommand, writeShot, controlCommand, DRIVE_TIMEOUT_MS, readServerLog, SERVER_LOG_LINES,
  setPanelCollapsed, panelFlagToCollapsed, ownsPanelFlags, appliesPanelFlags, pickSection, pullHint,
  formatReport, resolveRecording, resolveFolder, readInputsFlag, recordCommand, runCommand, exportCommand, harCommand, RUN_POLL_MS, REVIEW_VALUES,
  printResponses, readRowsFlag, formatBatchRow, formatBatchReport
}

// After module.exports, not before: bin/sidekick runs this file as main, and launch/run.js requires it
// back (lazily, from main()). Started any earlier, run.js would get the still-empty exports object.
if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { if (code) process.exit(code) })
    .catch((e) => { err(e.message); process.exit(1) })
}
