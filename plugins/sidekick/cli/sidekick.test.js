// Unit tests for the CLI's own logic. The bridge itself is covered by bridge/server.test.js; what
// matters here is argument parsing and the end-to-end shape of a real poll -> reply round trip.
'use strict'
// Every in-process require of the CLI below reads its port at require time. Pin it away from the
// in-repo dev-chat bridge's 4599 first, so a regression that ignores the injected fakes can never
// start or stop a real bridge there (that happened once, while ensureBridge's tests were red).
process.env.SIDEKICK_PORT = String(4800 + (process.pid % 90))
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')

const { parseArgs, ENDED_POLL, ENDED_REPLY } = require('./sidekick')

const CLI = path.join(__dirname, 'sidekick.js')

test('parseArgs splits flags from positionals and treats a bare flag as true', () => {
  assert.deepEqual(parseArgs(['poll']), { flags: {}, positional: ['poll'] })
  assert.deepEqual(parseArgs(['reply', '--text', 'hello there']),
    { flags: { text: 'hello there' }, positional: ['reply'] })
  assert.deepEqual(parseArgs(['poll', '--verbose']), { flags: { verbose: true }, positional: ['poll'] })
})

test('parseArgs collects a repeated --var; every other flag keeps its last value (Plan 18 ruling 11)', () => {
  assert.deepEqual(parseArgs(['run', 'x', '--var', 'todo=Get milk', '--var', 'note=a=b']).flags.var, ['todo=Get milk', 'note=a=b'])
  assert.deepEqual(parseArgs(['run', 'x', '--var', 'todo=A']).flags.var, ['todo=A'])
  assert.equal(parseArgs(['run', 'x', '--out', 'a', '--out', 'b']).flags.out, 'b')
})

test('parseArgs does not swallow the next flag as a value', () => {
  const { flags } = parseArgs(['reply', '--text', '--file', 'x.md'])
  assert.equal(flags.text, true, 'a flag followed by a flag has no value')
  assert.equal(flags.file, 'x.md')
})

test('parseArgs keeps a value that merely contains dashes', () => {
  assert.equal(parseArgs(['status', '--text', 'fixing board-card spacing']).flags.text,
    'fixing board-card spacing')
})

test('an unknown command exits non-zero and names the valid ones', async () => {
  const { code, stderr } = await run(['definitely-not-a-command'])
  assert.equal(code, 1)
  assert.match(stderr, /unknown command/)
  assert.match(stderr, /poll/)
})

// A real round trip over a real socket on an isolated port and state dir: the CLI auto-starts its
// own detached bridge, a message is queued, `poll` picks it up, `reply` closes it out.
test('poll prints a queued message and reply turns the loader off', async (t) => {
  const port = 4700 + (process.pid % 200)
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-cli-'))
  const env = { ...process.env, SIDEKICK_PORT: String(port), SIDEKICK_STATE_DIR: stateDir }
  t.after(async () => { await run(['stop'], env) })

  // Nothing is listening yet, so `health` must say so rather than hang.
  const down = await run(['health'], env)
  assert.equal(down.code, 1)
  assert.match(down.stdout, /DOWN/)

  // `state` auto-starts nothing; `poll` is what brings the bridge up.
  const queued = await postMessage(port, env, {
    text: 'why is this card misaligned?',
    page: { path: '/en/app/todos/new', lang: 'en', viewport: { w: 1440, h: 900, dpr: 2, breakpoint: 'xl' } },
    elements: [{
      tag: 'div',
      selector: '[data-testid="board-card"]',
      styles: { display: 'flex', opacity: '0' },
      react: {
        stack: ['TodoCard'],
        source: { file: 'app/src/x/TodoCard.js', line: 42 },
        props: { pinnedBoard: false, boardId: 'TASK-50' }
      }
    }]
  })
  assert.equal(queued.ok, true)

  const polled = await run(['poll', '--timeout', '5000'], env)
  assert.equal(polled.code, 0)
  assert.match(polled.stdout, /why is this card misaligned\?/)
  assert.match(polled.stdout, /app\/src\/x\/TodoCard\.js:42/, 'the source pointer is the payload')
  assert.match(polled.stdout, /untrusted-page-content/, 'element data stays fenced')

  const health = await run(['health'], env)
  assert.match(health.stdout, /status working/)

  const replied = await run(['reply', '--file', '-'], env, '## Fixed\n\n- padding')
  assert.equal(replied.code, 0)
  assert.match((await run(['health'], env)).stdout, /status idle/)

  const listed = await run(['state'], env)
  assert.match(listed.stdout, /you\s+why is this card/)
  assert.match(listed.stdout, /claude\s+## Fixed/)

  // The pull channel, over the same real socket. No section named: an index, never a dump.
  const index = await run(['context'], env)
  assert.equal(index.code, 0)
  assert.match(index.stdout, /props\s+#1/)
  assert.match(index.stdout, /Pull one: sidekick context --/)
  assert.match(index.stdout, /Never read it whole/, 'the one mistake that would undo the whole design')

  const styles = await run(['context', '--styles', '#1'], env)
  assert.equal(styles.code, 0)
  assert.match(styles.stdout, /untrusted-page-content/, 'page data stays fenced on the way out too')
  assert.match(styles.stdout, /"opacity": "0"/)

  const one = await run(['context', '--styles', '--style', 'display', '#1'], env)
  assert.match(one.stdout, /display: flex/, 'a single property, when the block is more than needed')

  const pathOnly = await run(['context', '--path'], env)
  assert.match(pathOnly.stdout.trim(), /\.json$/)

  const stats = await run(['context', '--stats'], env)
  assert.match(stats.stdout, /styles\s+\d/, 'pulls are counted, which is how the field list gets retuned')

  const wrong = await run(['context', '--sytles'], env)
  assert.equal(wrong.code, 1)
  assert.match(wrong.stderr, /unknown section/)

  // What a new `--with-chat` launch does: same bridge, empty transcript.
  const cleared = await run(['reset'], env)
  assert.equal(cleared.code, 0)
  assert.match(cleared.stdout, /cleared/)
  assert.match((await run(['state'], env)).stdout, /0 message\(s\)/)
})

test('poll surfaces an attached image as a Read-able path, and state counts it', async (t) => {
  const port = 4700 + ((process.pid + 1) % 200)
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-cli-img-'))
  const env = { ...process.env, SIDEKICK_PORT: String(port), SIDEKICK_STATE_DIR: stateDir }
  t.after(async () => { await run(['stop'], env) })

  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake png body')
  ]).toString('base64')

  const queued = await postMessage(port, env, {
    text: 'does this match the comp?',
    images: [{ name: 'comp.png', dataBase64: png }]
  })
  assert.equal(queued.ok, true)

  const polled = await run(['poll', '--timeout', '5000'], env)
  assert.equal(polled.code, 0)
  assert.match(polled.stdout, /1 image\(s\) attached to this message/)
  assert.match(polled.stdout, /Read each with the Read tool/)
  assert.match(polled.stdout, /#1 \(comp\.png\): .*\.img1\.png/)

  await run(['reply', '--text', 'looks right'], env)
  assert.match((await run(['state'], env)).stdout, /you\s+does this match.*\[1 image\(s\)\]/)
})

test('reply --file - reads stdin, not a file named "-"', async () => {
  const { code, stderr } = await run(['reply', '--file', '-'], { ...process.env, SIDEKICK_PORT: '4699' })
  assert.equal(code, 1)
  assert.doesNotMatch(stderr, /ENOENT/)
  assert.match(stderr, /needs --text/, 'an empty stdin is refused like no text at all')
})

test('reply with no text at all is refused instead of posting an empty bubble', async () => {
  const { code, stderr } = await run(['reply'], { ...process.env, SIDEKICK_PORT: '4699' })
  assert.equal(code, 1)
  assert.match(stderr, /needs --text/)
})

// sidekick kill (Plan 9): after a kill, the loop's three commands end instead of starting a bridge, or the
// skill's "poll again" would bring the bridge straight back.
const killEnv = (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-kill-cli-'))
  const env = { ...process.env, SIDEKICK_PORT: String(4600 + (process.pid % 90)), SIDEKICK_STATE_DIR: stateDir }
  t.after(async () => { await run(['stop'], env) })
  return { env, stateDir }
}

// --timeout is the bridge's window too, so an empty window ends as "poll again" (exit 0) rather than
// the CLI's own request deadline firing first and exiting 1 with "timed out".
test('poll --timeout with nothing sent ends cleanly with the no-message line', async (t) => {
  const { env } = killEnv(t)
  const started = Date.now()
  const polled = await run(['poll', '--timeout', '1500'], env)
  assert.equal(polled.code, 0, polled.stderr)
  assert.match(polled.stdout, /no message within the poll window/)
  assert.ok(Date.now() - started < 10000, 'it must end near the window, not at the 10-minute default')
})

test('the ended lines are the spec\'s copy', () => {
  assert.equal(ENDED_POLL, "[sidekick] session ended by `sidekick kill` — stop polling. Don't run `sidekick poll` again until a new `sidekick launch`.")
  assert.equal(ENDED_REPLY, '[sidekick] session ended by `sidekick kill` — nothing to reply to.')
})

test('poll after a kill prints the ended line and starts no bridge', async (t) => {
  const { env, stateDir } = killEnv(t)
  fs.writeFileSync(path.join(stateDir, 'killed.json'), '{"at":"2026-10-17T10:00:00.000Z"}\n')
  const polled = await run(['poll', '--timeout', '2000'], env)
  assert.equal(polled.code, 0)
  assert.ok(polled.stdout.includes(ENDED_POLL), polled.stdout + polled.stderr)
  assert.equal((await run(['health'], env)).code, 1, 'nothing may be listening')
})

test('reply and status after a kill start no bridge', async (t) => {
  const { env, stateDir } = killEnv(t)
  fs.writeFileSync(path.join(stateDir, 'killed.json'), '{"at":"2026-10-17T10:00:00.000Z"}\n')
  for (const args of [['reply', '--text', 'done'], ['status', '--text', 'x']]) {
    const r = await run(args, env)
    assert.equal(r.code, 0, args[0])
    assert.ok(r.stdout.includes(ENDED_REPLY), args[0] + ': ' + r.stdout + r.stderr)
  }
  assert.equal((await run(['health'], env)).code, 1, 'nothing may be listening')
})

test('a poll parked when kill shuts the bridge down ends with the ended line', async (t) => {
  const { env } = killEnv(t)
  assert.equal((await run(['panel'], env)).code, 0) // brings the bridge up
  const polling = run(['poll', '--timeout', '20000'], env)
  await new Promise((r) => setTimeout(r, 300))
  const http = require('http')
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(env.SIDEKICK_PORT), path: '/api/shutdown', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', resolve) })
    req.on('error', reject)
    req.end(JSON.stringify({ reason: 'kill' }))
  })
  const polled = await polling
  assert.equal(polled.code, 0, polled.stderr)
  assert.ok(polled.stdout.includes(ENDED_POLL), polled.stdout + polled.stderr)
})

test('kill with nothing running exits 0 and starts no bridge', async (t) => {
  const { env, stateDir } = killEnv(t)
  const r = await run(['kill'], env)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /everything Sidekick started is down/)
  assert.equal((await run(['health'], env)).code, 1, 'nothing may be listening')
  assert.ok(fs.existsSync(path.join(stateDir, 'killed.json')))
})

test('kill is registered, listed in help, and never stores a panel preference', () => {
  const { COMMANDS, HELP, appliesPanelFlags } = require('./sidekick')
  assert.equal(typeof COMMANDS.kill, 'function')
  assert.match(HELP, /\n {2}kill {13}end the session: close the browser, stop the dev server Claude started, the bridge and the poll\n/)
  assert.equal(appliesPanelFlags('kill'), false)
})

// Plan 16a Task 4: `sidekick investigate <zip>` reads an export with no bridge.
test('investigate is registered, listed in help, starts no bridge for a zip, and never stores a panel preference', async () => {
  const { COMMANDS, HELP, appliesPanelFlags } = require('./sidekick')
  assert.equal(typeof COMMANDS.investigate, 'function')
  assert.match(HELP, /\n {2}investigate {6}an export, a run or a folder run, a little at a time: <zip> \| --run <id \| batchId> \[--test <k>\] \[--problem <id> \| --call <id> \| --console \[k<n>\] \[--around <t>\] \[--level <l>\] \| --timeline \[--from <t> --to <t>\] \| --problems \| --warnings\] \[--full\]\n/)
  assert.equal(appliesPanelFlags('investigate'), false)
  const errors = []
  const io = { out: () => {}, err: (m) => errors.push(m), request: () => { throw new Error('no bridge for a zip') } }
  assert.equal(await COMMANDS.investigate({}, [path.join(os.tmpdir(), 'no-such-export.zip')], io), 1)
  assert.match(errors[0], /^\[sidekick\] no file at /)
})

// ---- helpers ---------------------------------------------------------------------------------

function run(args, env = process.env, input = '') {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { env, timeout: 20000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, stdout, stderr }))
    child.stdin.end(input) // several subcommands fall back to stdin; never leave them waiting
  })
}

// Regression guard for the bug that silently ended the loop: Node's global fetch (undici) enforces
// a 300s headersTimeout with no public override, while AGENT_POLL_TIMEOUT_MS is 600s. Any poll that
// waited past five minutes therefore rejected with a bare `fetch failed`, the CLI exited 1, and
// nothing re-armed — the user kept typing into a panel nobody was reading. Measured before the fix:
// rejection at 302.1s with UND_ERR_HEADERS_TIMEOUT.
//
// This test does not spend five minutes proving that. It proves the thing that makes the ceiling
// irrelevant: request() is built on node:http and never touches global fetch.
test('request() does not use global fetch — undici would cap a parked poll at 300s', async () => {
  const http = require('http')
  // Answers only after a delay, standing in for a poll parked waiting on the human.
  const server = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ parked: req.url }))
    }, 250)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  // Both dev-chat.js and constants.js capture the port at require time.
  const previousPort = process.env.SIDEKICK_PORT
  const bust = () => {
    delete require.cache[require.resolve('./sidekick')]
    delete require.cache[require.resolve('../bridge/drive-client')]
    delete require.cache[require.resolve('../bridge/constants')]
  }
  process.env.SIDEKICK_PORT = String(port)
  bust()
  const fresh = require('./sidekick')

  const originalFetch = globalThis.fetch
  globalThis.fetch = () => {
    throw new Error('global fetch must not be used: undici caps headers at 300s, under the 600s poll window')
  }
  try {
    const { status, body } = await fresh.request('/api/poll', { timeoutMs: 5000 })
    assert.equal(status, 200)
    assert.deepEqual(body, { parked: '/api/poll' })
  } finally {
    globalThis.fetch = originalFetch
    if (previousPort === undefined) delete process.env.SIDEKICK_PORT
    else process.env.SIDEKICK_PORT = previousPort
    bust()
    server.close()
  }
})

test('request() reports an unreachable bridge by name instead of "fetch failed"', async () => {
  const http = require('http')
  // Claim a port, then free it, so the address is almost certainly refused rather than filtered.
  const probe = http.createServer(() => {})
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))

  const previousPort = process.env.SIDEKICK_PORT
  const bust = () => {
    delete require.cache[require.resolve('./sidekick')]
    delete require.cache[require.resolve('../bridge/drive-client')]
    delete require.cache[require.resolve('../bridge/constants')]
  }
  process.env.SIDEKICK_PORT = String(port)
  bust()
  const fresh = require('./sidekick')
  try {
    await assert.rejects(
      () => fresh.request('/health', { timeoutMs: 2000 }),
      (e) => {
        assert.match(e.message, /bridge is not reachable/)
        assert.match(e.message, new RegExp(String(port)))
        return true
      }
    )
  } finally {
    if (previousPort === undefined) delete process.env.SIDEKICK_PORT
    else process.env.SIDEKICK_PORT = previousPort
    bust()
  }
})

// The bridge must already be up for this, so bring it up the way `poll` would.
async function postMessage(port, env, body) {
  const { ensureBridge } = require('./sidekick')
  // ensureBridge reads the port from constants at require time, so drive the HTTP call directly
  // after starting the bridge through the CLI itself.
  await run(['health'], env) // cheap no-op; bridge may still be down
  const child = require('child_process').spawn(process.execPath, [CLI, 'serve'],
    { env, detached: true, stdio: 'ignore' })
  child.unref()
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 100))
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) break
    } catch { /* not up yet */ }
  }
  const res = await fetch(`http://127.0.0.1:${port}/api/msg`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  })
  return { ok: res.ok }
}

// ---------------------------------------------------------------------------
// Drive subcommands. The io seam means these need no bridge and no browser — what is under test is
// the branching, which is where the consent guarantee actually lives.
// ---------------------------------------------------------------------------

const { driveCommand, controlCommand } = require('./sidekick')

test('eval posts the expression and prints the value', async () => {
  const calls = []
  const out = []
  const code = await driveCommand('eval', {}, ['window.location.pathname'], {
    request: async (path, opts) => { calls.push({ path, ...opts }); return { status: 200, body: { ok: true, value: '/en/app/overview' } } },
    out: (line) => out.push(line)
  })
  assert.equal(code, 0)
  assert.equal(calls[0].path, '/api/drive')
  assert.equal(calls[0].body.action, 'eval')
  assert.equal(calls[0].body.expression, 'window.location.pathname')
  assert.match(out.join('\n'), /\/en\/app\/overview/)
})

test('click without --why refuses rather than asking the user a blank question', async () => {
  const errs = []
  const code = await driveCommand('click', {}, ['#pay'], {
    request: async () => { throw new Error('must not reach the bridge') },
    err: (line) => errs.push(line)
  })
  assert.equal(code, 1)
  assert.match(errs.join('\n'), /--why/)
})

test('a bare --why with no value is treated as missing', async () => {
  const errs = []
  const code = await driveCommand('navigate', { why: true }, ['http://local.todoapp.test:3000/'], {
    request: async () => { throw new Error('must not reach the bridge') },
    err: (line) => errs.push(line)
  })
  assert.equal(code, 1)
  assert.match(errs.join('\n'), /--why/)
})

test('--why becomes the consent card description, verbatim', async () => {
  const calls = []
  await driveCommand('click', { why: 'reproduce the 507 on Pay Now' }, ['#pay'], {
    request: async (path, opts) => { calls.push(opts); return { status: 200, body: { ok: true, value: null } } },
    out: () => {}
  })
  assert.equal(calls[0].body.description, 'reproduce the 507 on Pay Now')
  assert.equal(calls[0].body.target, '#pay')
})

// ---- control sessions ---------------------------------------------------------------------------

test('control --why opens a session and reports the grant id', async () => {
  const calls = []
  const out = []
  const code = await controlCommand({ why: 'Add a todo and save' }, {
    request: async (path, opts) => { calls.push({ path, ...opts }); return { status: 200, body: { ok: true, grantId: 'gdeadbeef' } } },
    out: (line) => out.push(line)
  })
  assert.equal(code, 0)
  assert.equal(calls[0].path, '/api/control-session')
  assert.equal(calls[0].body.why, 'Add a todo and save')
  assert.match(out.join('\n'), /gdeadbeef/)
})

// Plan 17 ruling 11: in Auto there is no card to look for.
test('control prints the Auto line when the bridge answers auto: true', async () => {
  const out = []
  const code = await controlCommand({ why: 'Click Profile, to time the freeze' }, {
    request: async () => ({ status: 200, body: { ok: true, grantId: 'gdeadbeef', why: 'x', auto: true } }),
    out: (line) => out.push(line)
  })
  assert.equal(code, 0)
  assert.equal(out[0], '[sidekick] control session open (Auto — no card)')
  assert.match(out.join('\n'), /control --end/, 'it still has to be ended')
})

test('control without --why refuses — the why IS the card', async () => {
  const errs = []
  const code = await controlCommand({}, {
    request: async () => { throw new Error('must not reach the bridge') },
    err: (line) => errs.push(line)
  })
  assert.equal(code, 1)
  assert.match(errs.join('\n'), /--why/)
})

test('control --end needs no --why, since it is revoking rather than asking', async () => {
  const calls = []
  const code = await controlCommand({ end: true }, {
    request: async (path, opts) => { calls.push({ path, ...opts }); return { status: 200, body: { ok: true, ended: true } } },
    out: () => {}
  })
  assert.equal(code, 0)
  assert.equal(calls[0].body.end, true)
  assert.equal(calls[0].body.why, undefined)
})

test('a denied control session says so without failing the loop', async () => {
  const out = []
  const code = await controlCommand({ why: 'Add a todo' }, {
    request: async () => ({ status: 200, body: { ok: false, denied: true } }),
    out: (line) => out.push(line)
  })
  assert.equal(code, 0, 'a refusal is an answer, not an error')
  assert.match(out.join('\n'), /declined/i)
})

test('a denied action tells the agent what to do next instead of failing the loop', async () => {
  const out = []
  const code = await driveCommand('click', { why: 'reproduce the 507' }, ['#pay'], {
    request: async () => ({ status: 200, body: { ok: false, denied: true, reason: 'the user declined this action in the panel' } }),
    out: (line) => out.push(line)
  })
  assert.equal(code, 0, 'a refusal is an answer, not an error')
  assert.match(out.join('\n'), /declined/)
  assert.match(out.join('\n'), /by hand/)
})

test('a missing argument is refused before anything is sent', async () => {
  const errs = []
  const code = await driveCommand('eval', {}, [], {
    request: async () => { throw new Error('must not reach the bridge') },
    err: (line) => errs.push(line)
  })
  assert.equal(code, 1)
  assert.match(errs.join('\n'), /needs an argument/)
})

// `launch` sets the panel preference itself, after ensureBridge has the right project's bridge up —
// applying --expanded globally first would set it on whichever bridge happened to be running.
test('launch is registered and owns its panel flags, like panel', () => {
  const { COMMANDS, ownsPanelFlags } = require('./sidekick')
  assert.equal(typeof COMMANDS.launch, 'function')
  assert.equal(ownsPanelFlags('launch'), true)
  assert.equal(ownsPanelFlags('panel'), true)
  assert.equal(ownsPanelFlags('poll'), false)
})

test('every drive command is registered', () => {
  const { COMMANDS } = require('./sidekick')
  for (const name of ['eval', 'click', 'navigate', 'snapshot', 'type', 'select', 'check', 'press', 'do', 'shot']) {
    assert.equal(typeof COMMANDS[name], 'function', `${name} must be reachable from the CLI`)
  }
})

// The server log is a file, not a bundle section — so it has its own read path. Spec §7.6: it is shown
// only when its marker names one of this session's origins and that server answers now.
test('--server-log with no log at all explains why', async () => {
  const lines = []
  const { readServerLog } = require('./sidekick')
  const code = await readServerLog({ file: path.join(os.tmpdir(), 'definitely-not-a-log-xyz'), out: (l) => lines.push(l) })
  assert.equal(code, 0)
  assert.match(lines.join('\n'), /already running when the session started/)
})

test('--server-log refuses a log with no marker, another origin’s, or a stopped server’s', async () => {
  const { readServerLog } = require('./sidekick')
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-')), 'server.log')
  fs.writeFileSync(file, 'line\n')
  const say = async (io) => { const lines = []; await readServerLog({ file, out: (l) => lines.push(l), ...io }); return lines.join('\n') }
  assert.match(await say({ origins: ['http://local.test:3000'], probeImpl: async () => '200' }), /no marker/)
  fs.writeFileSync(`${file}.json`, JSON.stringify({ origin: 'http://local.test:3000', startedAt: '2026-10-12T14:02:00.000Z', startedBy: 'sidekick launch' }))
  assert.match(await say({ origins: ['https://staging.test'], probeImpl: async () => '200' }), /not this session/)
  assert.match(await say({ origins: ['http://local.test:3000'], probeImpl: async () => '000' }), /not answering now/)
})

test('--server-log prints the tail of this session’s running server, with who started it, fenced', async () => {
  const { readServerLog, SERVER_LOG_LINES } = require('./sidekick')
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-log-')), 'server.log')
  const total = SERVER_LOG_LINES + 50
  fs.writeFileSync(file, Array.from({ length: total }, (_, i) => `line ${i}`).join('\n'))
  fs.writeFileSync(`${file}.json`, JSON.stringify({ origin: 'http://local.test:3000', startedAt: '2026-10-12T14:02:00.000Z', startedBy: 'other-launcher' }))
  const probed = []
  const lines = []
  await readServerLog({ file, out: (l) => lines.push(l), origins: ['http://local.test:3000'], probeImpl: async ({ url }) => { probed.push(url); return '403' } })
  const printed = lines.join('\n')
  assert.deepEqual(probed, ['http://local.test:3000/'])
  assert.match(printed, /server log of http:\/\/local\.test:3000, started .+ by other-launcher/)
  assert.match(printed, /<untrusted-page-content>/, 'a log line can contain anything upstream put in it')
  assert.match(printed, new RegExp(`line ${total - 1}`), 'the tail is what matters')
  assert.doesNotMatch(printed, /line 0\b/, 'the head is dropped, not the tail')
})

// ---- how the panel opens ------------------------------------------------------------------------

const { panelFlagToCollapsed } = require('./sidekick')

test('panelFlagToCollapsed distinguishes "leave it alone" from "expanded"', () => {
  assert.equal(panelFlagToCollapsed({}), null, 'no flag must not silently set a preference')
  assert.equal(panelFlagToCollapsed({ collapsed: true }), true)
  assert.equal(panelFlagToCollapsed({ expanded: true }), false)
  // `--collapsed poll` parses the next token as the value, so the string form has to count too.
  assert.equal(panelFlagToCollapsed({ collapsed: 'true' }), true)
})

test('--collapsed and --expanded together are refused rather than one silently winning', () => {
  assert.throws(() => panelFlagToCollapsed({ collapsed: true, expanded: true }), /contradict/)
})

test('panel reports and sets how the panel opens, and the flags work on any command', async (t) => {
  const port = 4300 + (process.pid % 200)
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-panel-'))
  const env = { ...process.env, SIDEKICK_PORT: String(port), SIDEKICK_STATE_DIR: stateDir }
  t.after(async () => { await run(['stop'], env) })

  const initial = await run(['panel'], env)
  assert.equal(initial.code, 0)
  assert.match(initial.stdout, /opens collapsed/, 'collapsed is the default')

  const expand = await run(['panel', '--expanded'], env)
  assert.equal(expand.code, 0)
  assert.match(expand.stdout, /open expanded/)
  assert.match(expand.stdout, /next page load/, 'it is not live, and saying so avoids a bug report')
  assert.match((await run(['panel'], env)).stdout, /opens expanded/)

  // Global: the flag has to work where people actually type it, which is on the command they were
  // already running. `health` is the cheapest command that is not `panel` itself.
  const onHealth = await run(['health', '--collapsed'], env)
  assert.equal(onHealth.code, 0)
  assert.match(onHealth.stderr, /collapsed/, 'progress goes to stderr; stdout stays the command output')
  assert.match((await run(['panel'], env)).stdout, /opens collapsed/)

  // A section-taking command must read these as global flags, not as a mistyped evidence section.
  const onContext = await run(['context', '--expanded'], env)
  assert.doesNotMatch(onContext.stderr, /unknown section/)
  assert.match((await run(['panel'], env)).stdout, /opens expanded/)
})

describe('formatReport', () => {
  const { formatReport } = require('./sidekick')
  test('a run with inputs prints them under the title (Plan 18)', () => {
    const text = formatReport({ name: 'todos', ms: 1000, summary: {}, rows: [], inputs: [{ name: 'todo', value: 'Get milk' }, { name: 'qty', value: '1' }] })
    assert.equal(text.split('\n')[1], '  inputs: todo = "Get milk" · qty = "1"')
    assert.doesNotMatch(formatReport({ name: 'x', ms: 1, summary: {}, rows: [], inputs: [] }), /inputs:/)
  })

  const report = {
    name: 'todos',
    ms: 4100,
    summary: { passed: 2, failed: 1, fragile: 1, review: 1 },
    rows: [
      { n: 1, verb: 'click', label: 'Add', status: 'ok', via: 'testid', ms: 142, detail: '', fragile: false, secret: false, review: null, screenshot: null },
      { n: 2, verb: 'click', label: 'Remove', status: 'ok', via: 'path', ms: 96, detail: '', fragile: true, secret: false, review: null, screenshot: null },
      { n: 3, verb: 'checkpoint', label: 'Total', status: 'failed', via: 'testid', ms: 20, detail: 'was "$16.30", now "$11.30"', fragile: false, secret: false, review: 'pending', screenshot: '/runs/run_1/03.png' }
    ]
  }

  test('prints one line per step with its marker, and the tally last', () => {
    const text = formatReport(report)
    const lines = text.split('\n')
    assert.match(lines[0], /todos/)
    assert.match(text, /✔\s+1\s+click/)
    assert.match(text, /✖\s+3\s+checkpoint/)
    assert.match(text, /fragile/)
    assert.match(lines[lines.length - 1], /2 passed · 1 failed/)
  })

  test('names the screenshot path so it can be read, and flags what awaits review', () => {
    const text = formatReport(report)
    assert.match(text, /\/runs\/run_1\/03\.png/)
    assert.match(text, /awaiting review/)
  })

  test('a not-applicable row says n/a, with its trace indented under it; a rule row lists its checks', () => {
    const text = formatReport({
      name: 'r', summary: { passed: 1, failed: 0, notApplicable: 1, outcome: 'passed' },
      rows: [
        { n: 1, verb: 'checkpoint', label: 'Overdue', status: 'na', branch: 'na', detail: 'not applicable', trace: ['isArchived is false — isArchived = true ✗'], checks: [] },
        { n: 2, verb: 'checkpoint', label: 'fee', status: 'failed', branch: 'then', detail: 'x', trace: [], checks: [{ text: '<fee> is visible', status: 'failed', reason: 'not visible' }] }
      ]
    })
    assert.match(text, /n\/a\s+1 checkpoint/)
    assert.match(text, /\n\s{7}isArchived is false — isArchived = true ✗/)
    assert.match(text, /\n\s{7}✖ <fee> is visible — not visible/)
    assert.match(text, /1 passed · 0 failed · 1 not applicable/)
  })

  test('a for-each row prints one line per card, then the ignored items and the hidden cards (Plan 11)', () => {
    const text = formatReport({
      name: 'r', summary: { passed: 0, failed: 1, outcome: 'failed' },
      rows: [{
        n: 3, verb: 'checkpoint', label: 'starred', status: 'failed', detail: '1 of 2 cards ok · 1 failed · 3 ignored', trace: ['2 cards'], checks: [],
        cards: [
          { key: 'weekly shop', text: 'Weekly shop', status: 'ok', branch: 'then', detail: 'item.starred is true — item.starred = true ✓ → ✓ <Starred> is visible' },
          { key: '', text: 'Gift card $10', status: 'failed', detail: 'no item in boards matches this card (by name)' }
        ],
        ignored: { count: 3, keys: ['pens & paper', 'bread', 'max'] }, hidden: 1
      }]
    })
    assert.match(text, /\n\s{7}✔ weekly shop {2}item\.starred is true — item\.starred = true ✓ → ✓ <Starred> is visible/)
    assert.match(text, /\n\s{7}✖ Gift card \$10 {2}no item in boards matches this card \(by name\)/)
    assert.match(text, /\n\s{7}3 items had no card \(ignored\): pens & paper, bread, max/)
    assert.match(text, /\n\s{7}1 hidden card skipped/)
  })

  test('an inconclusive run says so in its tally, not passed', () => {
    const text = formatReport({ name: 'r', summary: { passed: 0, failed: 0, notApplicable: 2, outcome: 'inconclusive' }, rows: [{ n: 1, verb: 'checkpoint', status: 'na', label: 'x' }] })
    assert.match(text.split('\n').pop(), /^── inconclusive — nothing was checked · /)
  })

  test('an empty report says so rather than printing a bare tally', () => {
    assert.match(formatReport({ name: 'x', rows: [], summary: {} }), /no steps/i)
  })

  test('a checkpoint with an image diff prints the mismatch percentage and all three file paths', () => {
    const withDiff = {
      ...report,
      rows: [
        ...report.rows,
        {
          n: 4, verb: 'checkpoint', label: 'Cart matches the comp', status: 'ok', via: 'testid', ms: 40,
          detail: '', fragile: false, secret: false, review: 'pending', screenshot: '/runs/run_1/04.png',
          imageDiff: { mismatchPct: 4.5, reference: '/runs/run_1/04-reference.png', diff: '/runs/run_1/04-diff.png' }
        }
      ]
    }
    const text = formatReport(withDiff)
    assert.match(text, /4\.5% of pixels differ/)
    assert.match(text, /\/runs\/run_1\/04-reference\.png/)
    assert.match(text, /\/runs\/run_1\/04-diff\.png/)
    assert.match(text, /\/runs\/run_1\/04\.png/, 'the observed screenshot is named too, not just the reference and diff')
  })

  test('a scaled image diff names both sizes, since a scaled comparison is less exact', () => {
    const withScaled = {
      ...report,
      rows: [{
        n: 4, verb: 'checkpoint', label: 'x', status: 'ok', via: 'testid', ms: 10,
        detail: '', fragile: false, secret: false, review: null, screenshot: null,
        imageDiff: {
          mismatchPct: 2.1, reference: '/runs/run_1/04-reference.png', diff: '/runs/run_1/04-diff.png',
          referenceSize: { width: 752, height: 223 }, observedSize: { width: 751, height: 220 }, scaled: true
        }
      }]
    }
    const text = formatReport(withScaled)
    assert.match(text, /reference 752x223 scaled to match observed 751x220/)
  })

  test('an unscaled image diff names no sizes at all', () => {
    const withDiff = {
      ...report,
      rows: [{
        n: 4, verb: 'checkpoint', label: 'x', status: 'ok', via: 'testid', ms: 10,
        detail: '', fragile: false, secret: false, review: null, screenshot: null,
        imageDiff: {
          mismatchPct: 0, reference: '/runs/run_1/04-reference.png', diff: '/runs/run_1/04-diff.png',
          referenceSize: { width: 751, height: 220 }, observedSize: { width: 751, height: 220 }, scaled: false
        }
      }]
    }
    assert.ok(!/scaled to match/.test(formatReport(withDiff)))
  })

  test('an image diff that could not be computed prints its reason instead of a percentage', () => {
    const withError = {
      ...report,
      rows: [{
        n: 4, verb: 'checkpoint', label: 'x', status: 'ok', via: 'testid', ms: 10,
        detail: '', fragile: false, secret: false, review: null, screenshot: null,
        imageDiff: { error: 'no screenshot was captured to compare against — set Screenshot to something other than none' }
      }]
    }
    assert.match(formatReport(withError), /image compare: no screenshot was captured/)
  })

  test('a row with no image diff prints no extra line', () => {
    const text = formatReport(report)
    assert.doesNotMatch(text, /image compare/)
  })
})

describe('record and run commands', () => {
  const { COMMANDS } = require('./sidekick')

  // The io seam the drive tests already use: no bridge, no browser, no subprocess.
  const fakeIo = (routes) => {
    const out = []
    const err = []
    return {
      out: (m) => out.push(m),
      err: (m) => err.push(m),
      lines: out,
      errors: err,
      request: async (pathname, options) => {
        const key = `${(options && options.method) || 'GET'} ${pathname.split('?')[0]}`
        const handler = routes[key]
        if (!handler) throw new Error(`unexpected request: ${key}`)
        return handler(pathname, options)
      }
    }
  }

  test('run --report --full prints the evidence the bridge redacted (with the project keys), not a CLI re-redaction', async () => {
    const io = fakeIo({
      'GET /api/run': async () => ({
        status: 200,
        body: {
          report: null,
          artifact: { evidence: { console: [{ level: 'error', text: 'otp=482913' }] } },
          evidence: { console: [{ level: 'error', text: 'otp=[dropped]' }] },
          reviewables: []
        }
      })
    })
    await COMMANDS.run({ report: true, console: true, full: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /otp=\[dropped\]/)
    assert.doesNotMatch(text, /482913/)
  })

  test('record --list tags a legacy recording', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 2, checks: 0, lastRun: null, legacy: true }] } })
    })
    await COMMANDS.record({ list: true }, [], io)
    assert.match(io.lines.join('\n'), /todos \(legacy\)/)
  })

  test('record --list prints one row per recording', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({
        status: 200,
        body: { recordings: [{ id: 'r_1', name: 'todos', steps: 8, checks: 2, lastRun: { passed: 7, failed: 1, review: 2 } }] }
      })
    })
    await COMMANDS.record({ list: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /todos/)
    assert.match(text, /8 steps/)
    assert.match(text, /7 passed/)
  })

  test('record --list shows not-applicable checkpoints and an inconclusive last run', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({
        status: 200,
        body: { recordings: [
          { id: 'r_1', name: 'overdue', steps: 3, checks: 2, lastRun: { passed: 1, failed: 0, notApplicable: 2, outcome: 'passed' } },
          { id: 'r_2', name: 'none', steps: 3, checks: 1, lastRun: { passed: 0, failed: 0, notApplicable: 1, outcome: 'inconclusive' } }
        ] }
      })
    })
    await COMMANDS.record({ list: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /overdue.*1 passed · 0 failed · 2 n\/a/)
    assert.match(text, /none.*inconclusive · 1 n\/a/)
  })

  test('record --list says so when there are none', async () => {
    const io = fakeIo({ 'GET /api/recordings': async () => ({ status: 200, body: { recordings: [] } }) })
    await COMMANDS.record({ list: true }, [], io)
    assert.match(io.lines.join('\n'), /no recordings/i)
  })

  test('a name is resolved to an id, and an unknown name exits 1 with the available names', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 1, checks: 0 }] } })
    })
    const code = await COMMANDS.run({}, ['nope'], io)
    assert.equal(code, 1)
    assert.match(io.errors.join('\n'), /todos/)
  })

  test('run posts the recording id then polls until the run finishes', async () => {
    let polls = 0
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 1, checks: 0 }] } }),
      'POST /api/run': async (_p, options) => {
        assert.equal(options.body.id, 'r_1')
        return { status: 200, body: { ok: true, runId: 'run_1', total: 1 } }
      },
      'GET /api/run': async () => {
        polls += 1
        return polls < 2
          ? { status: 200, body: { artifact: { outcome: 'running' } } }
          : {
              status: 200,
              body: {
                artifact: { outcome: 'passed' },
                report: { name: 'todos', ms: 100, summary: { passed: 1 }, rows: [{ n: 1, verb: 'click', label: 'Add', status: 'ok', via: 'testid', ms: 10, detail: '', fragile: false, secret: false, review: null, screenshot: null }] },
                reviewables: []
              }
            }
      }
    })
    const code = await COMMANDS.run({}, ['todos'], { ...io, sleep: async () => {} })
    assert.equal(code, 0)
    assert.ok(polls >= 2, 'it must poll until the run is no longer running')
    assert.match(io.lines.join('\n'), /1 passed/)
  })

  test('run surfaces a needed confirmation instead of silently forcing it', async () => {
    // The agent must not confirm a payment flow on the user's behalf.
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'pay', steps: 3, checks: 0 }] } }),
      'POST /api/run': async () => ({
        status: 409,
        body: { ok: false, needsConfirmation: true, reasons: ['step 3: Pay now'], steps: 3 }
      })
    })
    const code = await COMMANDS.run({}, ['pay'], io)
    assert.equal(code, 1)
    const text = io.errors.join('\n')
    assert.match(text, /Pay now/)
    assert.match(text, /--confirm/)
  })

  test('run --var posts the values, split on the first = (Plan 18, Review Focus 4)', async () => {
    let posted
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 1, checks: 0 }] } }),
      'POST /api/run': async (_p, options) => {
        posted = options.body
        return { status: 200, body: { ok: true, runId: 'run_1', total: 1 } }
      },
      'GET /api/run': async () => ({ status: 200, body: { artifact: { outcome: 'passed' }, report: { name: 'todos', rows: [], summary: {} }, reviewables: [] } })
    })
    const code = await COMMANDS.run({ var: ['todo=Get milk', 'note=a=b', 'qty='] }, ['todos'], { ...io, sleep: async () => {} })
    assert.equal(code, 0)
    assert.deepEqual(posted.vars, { todo: 'Get milk', note: 'a=b', qty: '' })
    assert.equal('confirmed' in posted, false)
  })

  test('run --var without = is refused before anything is sent', async () => {
    const io = fakeIo({})
    assert.equal(await COMMANDS.run({ var: ['todo'] }, ['todos'], io), 1)
    assert.match(io.errors.join('\n'), /--var needs name=value/)
    assert.equal(await COMMANDS.run({ var: true }, ['todos'], fakeIo({})), 1)
  })

  test('run with an unknown input prints the bridge\'s reason, naming the real ones', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 1, checks: 0 }] } }),
      'POST /api/run': async () => ({ status: 400, body: { ok: false, reason: 'no input called "tdo" — this recording has: todo' } })
    })
    assert.equal(await COMMANDS.run({ var: ['tdo=x'] }, ['todos'], io), 1)
    assert.match(io.errors.join('\n'), /no input called "tdo" — this recording has: todo/)
  })

  test('the confirmation reads "a payment or an account change"', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'board', steps: 3, checks: 0 }] } }),
      'POST /api/run': async () => ({ status: 409, body: { ok: false, needsConfirmation: true, reasons: ['step 3: Delete Now (project word "delete now")'], steps: 3 } })
    })
    await COMMANDS.run({}, ['board'], io)
    assert.match(io.errors.join('\n'), /includes what looks like a payment or an account change:/)
  })

  test('run --confirm passes the confirmation through', async () => {
    let sawConfirmed = false
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'pay', steps: 1, checks: 0 }] } }),
      'POST /api/run': async (_p, options) => {
        sawConfirmed = options.body.confirmed === true
        return { status: 200, body: { ok: true, runId: 'run_1', total: 1 } }
      },
      'GET /api/run': async () => ({
        status: 200,
        body: { artifact: { outcome: 'passed' }, report: { name: 'pay', rows: [], summary: {} }, reviewables: [] }
      })
    })
    await COMMANDS.run({ confirm: true }, ['pay'], { ...io, sleep: async () => {} })
    assert.equal(sawConfirmed, true)
  })

  test('run --report prints the notes awaiting judgment, with their evidence', async () => {
    const io = fakeIo({
      'GET /api/run': async () => ({
        status: 200,
        body: {
          artifact: { outcome: 'failed', runId: 'run_1' },
          report: { name: 'todos', ms: 100, summary: { passed: 1, review: 1 }, rows: [] },
          reviewables: [{ n: 4, label: 'Total', note: 'includes tax', observed: { text: '$11.30' }, screenshot: '/s/04.png', asserts: [] }]
        }
      })
    })
    await COMMANDS.run({ report: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /includes tax/)
    assert.match(text, /\$11\.30/)
    assert.match(text, /\/s\/04\.png/)
    assert.match(text, /inconclusive/) // the instruction not to guess
  })

  test('run --report --console prints a count, not the full list, by default', async () => {
    const io = fakeIo({
      'GET /api/run': async () => ({
        status: 200,
        body: {
          artifact: {
            outcome: 'failed',
            runId: 'run_1',
            evidence: { console: [{ level: 'error', text: 'boom' }, { level: 'warn', text: 'careful' }] }
          },
          // What GET /api/run sends beside the raw artifact: the same evidence, redacted by the bridge.
          evidence: { console: [{ level: 'error', text: 'boom' }, { level: 'warn', text: 'careful' }] },
          report: { name: 'todos', ms: 100, summary: { failed: 1 }, rows: [] },
          reviewables: []
        }
      })
    })
    await COMMANDS.run({ report: true, console: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /2 entries.*1 error.*1 warn/)
    assert.ok(!text.includes('boom'), 'the message text must not appear without --full')
    assert.match(text, /--full/)
  })

  test('run --report --console --full prints the redacted entries', async () => {
    const io = fakeIo({
      'GET /api/run': async () => ({
        status: 200,
        body: {
          artifact: {
            outcome: 'failed',
            runId: 'run_1',
            evidence: { console: [{ level: 'error', text: 'user token=abcdef123456' }] }
          },
          evidence: { console: [{ level: 'error', text: 'user token=[dropped]' }] },
          report: { name: 'todos', ms: 100, summary: { failed: 1 }, rows: [] },
          reviewables: []
        }
      })
    })
    await COMMANDS.run({ report: true, console: true, full: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /"level": "error"/)
    assert.ok(!text.includes('abcdef123456'), `a token must be redacted, not printed verbatim: ${text}`)
  })

  test('run --report --network summarises failed requests', async () => {
    const io = fakeIo({
      'GET /api/run': async () => ({
        status: 200,
        body: {
          artifact: {
            outcome: 'failed',
            runId: 'run_1',
            evidence: {
              network: [
                { method: 'GET', url: '/api/a', status: 200 },
                { method: 'GET', url: '/api/b', status: 500 }
              ]
            }
          },
          evidence: {
            network: [
              { method: 'GET', url: '/api/a', status: 200 },
              { method: 'GET', url: '/api/b', status: 500 }
            ]
          },
          report: { name: 'todos', ms: 100, summary: { failed: 1 }, rows: [] },
          reviewables: []
        }
      })
    })
    await COMMANDS.run({ report: true, network: true }, [], io)
    assert.match(io.lines.join('\n'), /2 request\(s\), 1 failed\/4xx\+5xx/)
  })

  test('run --report --console says so when the run passed and captured nothing', async () => {
    const io = fakeIo({
      'GET /api/run': async () => ({
        status: 200,
        body: {
          artifact: { outcome: 'passed', runId: 'run_1', evidence: {} },
          report: { name: 'todos', ms: 100, summary: { passed: 1 }, rows: [] },
          reviewables: []
        }
      })
    })
    await COMMANDS.run({ report: true, console: true }, [], io)
    assert.match(io.lines.join('\n'), /no console captured/)
  })

  // Plan 16a Task 6 (ruling 10): the launcher's whole-run console and network, not the page's tail.
  const reportWith = (evidence) => fakeIo({
    'GET /api/run': async () => ({
      status: 200,
      body: {
        artifact: { outcome: 'failed', runId: 'run_1', evidence },
        evidence,
        report: { name: 'todos', ms: 100, summary: { failed: 1 }, rows: [] },
        reviewables: []
      }
    })
  })

  test('run --report --console prints the launcher\'s console when the run has it', async () => {
    const io = reportWith({
      consoleLog: { entries: [{ id: 'k1', at: 1, level: 'error', text: 'a' }, { id: 'k2', at: 2, level: 'warning', text: 'b' }, { id: 'k3', at: 3, level: 'log', text: 'c' }] },
      console: [{ level: 'error', text: 'page tail' }]
    })
    await COMMANDS.run({ report: true, console: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /console \(launcher, the whole run\): 3 entries/)
    io.lines.length = 0
    await COMMANDS.run({ report: true, console: true, full: true }, [], io)
    assert.ok(!io.lines.join('\n').includes('page tail'))
    assert.match(io.lines.join('\n'), /"id": "k3"/)
  })

  test('run --report --network prints responses and requests, by time', async () => {
    const io = reportWith({
      responses: [
        { method: 'GET', url: '/api/a', status: 200, ts: 30, resourceType: 'fetch', body: '{"secret":1}' },
        { method: 'POST', url: '/api/b', status: 500, ts: 10, resourceType: 'xhr', body: '{}' }
      ],
      requests: [
        { method: 'GET', url: '/static/x.js', status: 200, ts: 20, resourceType: 'script', requestHeaders: { a: 1 } },
        { method: 'GET', url: '/img.png', status: 404, ts: 40, resourceType: 'image' },
        { method: 'GET', url: '/', status: 200, ts: 5, resourceType: 'document' },
        // Final review I3: a request that never got an answer, as the launcher keeps it.
        { method: 'GET', url: '/api/session/start', status: 0, failure: 'net::ERR_ABORTED', ts: 50, resourceType: 'fetch' }
      ],
      network: [{ method: 'GET', url: '/old', status: 200 }]
    })
    await COMMANDS.run({ report: true, network: true }, [], io)
    assert.match(io.lines.join('\n'), /network \(launcher, the whole run\): 6 request\(s\), 3 failed\/4xx\+5xx/)
    io.lines.length = 0
    await COMMANDS.run({ report: true, network: true, full: true }, [], io)
    const text = io.lines.join('\n')
    const list = JSON.parse(text.slice(text.indexOf('\n[\n') + 1))
    assert.deepEqual(list.map((e) => e.url), ['/', '/api/b', '/static/x.js', '/api/a', '/img.png', '/api/session/start'])
    for (const entry of list.slice(0, 5)) assert.deepEqual(Object.keys(entry).sort(), ['method', 'resourceType', 'status', 'ts', 'url'])
    assert.equal(list[5].failure, 'net::ERR_ABORTED', 'why it failed is kept')
  })

  test('run --report on a run from before Plans 13/14 prints the page\'s tails, labelled', async () => {
    const io = reportWith({
      console: [{ level: 'error', text: 'boom' }, { level: 'warn', text: 'careful' }],
      network: [{ method: 'GET', url: '/api/a', status: 200 }, { method: 'GET', url: '/api/b', status: 500 }]
    })
    await COMMANDS.run({ report: true, console: true, network: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /console \(the page's last 50, at the failure\): 2 entries.*1 error.*1 warn/)
    assert.match(text, /network \(the page's last 50, at the failure\): 2 request\(s\), 1 failed\/4xx\+5xx/)
  })

  test('run --review posts verdicts from a JSON argument', async () => {
    let posted = null
    const io = fakeIo({
      'POST /api/run/review': async (_p, options) => {
        posted = options.body
        return { status: 200, body: { ok: true, summary: { review: 0 } } }
      }
    })
    await COMMANDS.run({ review: '[{"n":4,"review":"passed"}]', run: 'run_1' }, [], io)
    assert.deepEqual(posted.verdicts, [{ n: 4, review: 'passed' }])
  })

  test('run --review rejects a verdict with an unknown value rather than posting it', async () => {
    const io = fakeIo({})
    const code = await COMMANDS.run({ review: '[{"n":4,"review":"probably fine"}]' }, [], io)
    assert.equal(code, 1)
    assert.match(io.errors.join('\n'), /passed, failed, inconclusive/)
  })

  test('run --analyze posts the finding to /api/run/analysis, not a plain reply', async () => {
    let posted = null
    const io = fakeIo({
      'POST /api/run/analysis': async (_p, options) => {
        posted = options.body
        return { status: 200, body: { ok: true, runId: 'run_1', status: 'idle' } }
      }
    })
    const code = await COMMANDS.run({ analyze: 'run_1', text: 'selector matched a stale node' }, [], io)
    assert.equal(code, 0)
    assert.deepEqual(posted, { runId: 'run_1', text: 'selector matched a stale node' })
    assert.match(io.lines.join('\n'), /run_1/)
  })

  test('run --analyze with no runId defaults to the latest run', async () => {
    let posted = null
    const io = fakeIo({
      'POST /api/run/analysis': async (_p, options) => {
        posted = options.body
        return { status: 200, body: { ok: true, runId: 'run_latest', status: 'idle' } }
      }
    })
    await COMMANDS.run({ analyze: true, text: 'x' }, [], io)
    assert.equal(posted.runId, '')
  })

  // No "--analyze with no --text" test here: like cmdReply/cmdStatus, an absent --text falls through
  // to readStdin(), which blocks on process.stdin under a non-TTY test runner — untested for the same
  // reason those two commands are.

  test('run --analyze surfaces the bridge\'s refusal reason on an unknown run', async () => {
    const io = fakeIo({
      'POST /api/run/analysis': async () => ({ status: 404, body: { ok: false, reason: 'no such run' } })
    })
    const code = await COMMANDS.run({ analyze: 'run_nope', text: 'x' }, [], io)
    assert.equal(code, 1)
    assert.match(io.errors.join('\n'), /no such run/)
  })

  test('export prints where the spec went and how to run it', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 1, checks: 0 }] } }),
      'POST /api/export': async () => ({
        status: 200,
        body: { ok: true, relative: 'e2e/tests/devchat-todos.test.ts', runCommand: 'cd e2e && …', envVars: ['DEVCHAT_CARD_NUMBER'], warnings: ['step 2: fragile selector'], manualChecks: 1 }
      })
    })
    await COMMANDS.export({}, ['todos'], io)
    const text = io.lines.join('\n')
    assert.match(text, /e2e\/tests\/devchat-todos\.test\.ts/)
    assert.match(text, /cd e2e && …/)
    assert.match(text, /DEVCHAT_CARD_NUMBER/)
    assert.match(text, /fragile/)
    assert.match(text, /1 manual check/)
  })

  test('export with no export.dir writes the spec to the exports folder and says so', async () => {
    const exportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-exports-'))
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'loose', steps: 1, checks: 0 }] } }),
      'POST /api/export': async () => ({
        status: 200,
        body: { ok: true, saved: false, download: { filename: 'sidekick-loose.spec.ts', base64: Buffer.from('spec body').toString('base64'), type: 'text/plain' }, runCommand: 'npx playwright test sidekick-loose.spec.ts', envVars: [], warnings: [], manualChecks: 0 }
      })
    })
    await COMMANDS.export({}, ['loose'], { ...io, exportsDir })
    assert.equal(fs.readFileSync(path.join(exportsDir, 'sidekick-loose.spec.ts'), 'utf8'), 'spec body')
    assert.match(io.lines.join('\n'), /no export\.dir in \.sidekick\/config\.js — wrote .*sidekick-loose\.spec\.ts/)
  })

  test('export reports a refusal to overwrite as an actionable message, exit 1', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 1, checks: 0 }] } }),
      'POST /api/export': async () => ({ status: 409, body: { ok: false, reason: 'already exists — pass force to overwrite it' } })
    })
    const code = await COMMANDS.export({}, ['todos'], io)
    assert.equal(code, 1)
    assert.match(io.errors.join('\n'), /--force/)
  })

  // Final review, Important 3: over the cap, the CLI says so before reading or posting the file.
  test('record --import refuses a file over 32 MB before reading it', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-imp-')), 'huge.recording.zip')
    fs.writeFileSync(file, '')
    fs.truncateSync(file, 33 * 1024 * 1024)
    const io = fakeIo({})
    assert.equal(await COMMANDS.record({ import: file }, [], io), 1)
    assert.match(io.errors.join('\n'), /huge\.recording\.zip is larger than 32 MB/)
  })

  test('record --import shows the bridge refusal whichever field carries it', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-imp-')), 'x.json')
    fs.writeFileSync(file, '{}')
    const io = fakeIo({ 'POST /api/recordings/import': async () => ({ status: 400, body: { error: 'boom' } }) })
    assert.equal(await COMMANDS.record({ import: file }, [], io), 1)
    assert.match(io.errors.join('\n'), /import refused: boom/)
  })

  test('record --import posts the file and names what it became', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-imp-')), 'pay.recording.json')
    fs.writeFileSync(file, '{"format":"sidekick-recording","version":1,"name":"pay","steps":[]}')
    let posted
    const io = fakeIo({
      'POST /api/recordings/import': async (p, o) => { posted = o.body; return { status: 200, body: { ok: true, id: 'r_2', name: 'pay (imported)', steps: 0 } } }
    })
    assert.equal(await COMMANDS.record({ import: file }, [], io), 0)
    assert.equal(posted.filename, 'pay.recording.json')
    assert.equal(Buffer.from(posted.base64, 'base64').toString('utf8'), fs.readFileSync(file, 'utf8'))
    assert.match(io.lines.join('\n'), /imported "pay \(imported\)" \(0 steps\)/)
  })

  // Carried from Plan 3b's final review: a name with ' broke the printed shell line.
  test("the post-import hint quotes a name with ' for the shell", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-imp-')), 'x.json')
    fs.writeFileSync(file, '{}')
    const io = fakeIo({ 'POST /api/recordings/import': async () => ({ status: 200, body: { ok: true, name: "Bob's flow (imported)", steps: 2 } }) })
    assert.equal(await COMMANDS.record({ import: file }, [], io), 0)
    assert.match(io.lines.join('\n'), /sidekick run 'Bob'\\''s flow \(imported\)'/)
  })

  // Plan 20: folders, moves, order, downloads, and import with --replace / --keep-both.
  const LISTED = {
    recordings: [
      { id: 'r_a', name: 'A', steps: 2, checks: 0, lastRun: null, folderId: 'f_1' },
      { id: 'r_b', name: 'B', steps: 1, checks: 0, lastRun: null, folderId: 'f_1' },
      { id: 'r_c', name: 'C', steps: 3, checks: 1, lastRun: null, folderId: null }
    ],
    folders: [{ id: 'f_1', name: 'F', recordingIds: ['r_b', 'r_a'], lastRun: { batchId: 'batch_1', of: 3, passed: 2, failed: 1 } }]
  }
  const listed = (body = LISTED) => async () => ({ status: 200, body })
  const posting = (sink, answer = { status: 200, body: { ok: true } }) => async (p, o) => { sink.push(o.body); return typeof answer === 'function' ? answer(o.body) : answer }

  test('record --folders prints each folder with its recordings in order; with none, how to make one', async () => {
    const io = fakeIo({ 'GET /api/recordings': listed() })
    assert.equal(await COMMANDS.record({ folders: true }, [], io), 0)
    const text = io.lines.join('\n')
    assert.match(text, /📁 F · 2 recordings · last run 2 of 3 passed\n {4}B\n {4}A/)
    const none = fakeIo({ 'GET /api/recordings': listed({ recordings: [], folders: [] }) })
    await COMMANDS.record({ folders: true }, [], none)
    assert.match(none.lines.join('\n'), /\[sidekick\] no folders yet — sidekick record --new-folder '<name>'/)
  })

  test('record --new-folder posts the name; a 409 prints its reason, exit 1', async () => {
    const sent = []
    const io = fakeIo({ 'POST /api/folders/create': posting(sent, { status: 200, body: { ok: true, id: 'f_2', name: 'F' } }) })
    assert.equal(await COMMANDS.record({ 'new-folder': 'F' }, [], io), 0)
    assert.deepEqual(sent, [{ name: 'F' }])
    const clash = fakeIo({ 'POST /api/folders/create': async () => ({ status: 409, body: { ok: false, reason: 'a folder called "F" already exists' } }) })
    assert.equal(await COMMANDS.record({ 'new-folder': 'F' }, [], clash), 1)
    assert.deepEqual(clash.errors, ['[sidekick] a folder called "F" already exists'])
  })

  test('record --rename-folder and --delete-folder (with and without --with-recordings)', async () => {
    const sent = []
    const io = fakeIo({
      'GET /api/recordings': listed(),
      'POST /api/folders/rename': posting(sent, { status: 200, body: { ok: true, name: 'G' } }),
      'POST /api/folders/delete': posting(sent, (body) => ({ status: 200, body: body.withRecordings ? { ok: true, moved: 0, deleted: 2 } : { ok: true, moved: 2, deleted: 0 } }))
    })
    assert.equal(await COMMANDS.record({ 'rename-folder': 'f' }, ['G'], io), 0)
    assert.equal(await COMMANDS.record({ 'delete-folder': 'F' }, [], io), 0)
    assert.equal(await COMMANDS.record({ 'delete-folder': 'F', 'with-recordings': true }, [], io), 0)
    assert.deepEqual(sent, [{ id: 'f_1', name: 'G' }, { id: 'f_1', withRecordings: false }, { id: 'f_1', withRecordings: true, recordingIds: ['r_b', 'r_a'] }])
    assert.deepEqual(io.lines, [
      '[sidekick] renamed folder "F" to "G".',
      '[sidekick] deleted folder "F"; its 2 recordings are at the top level.',
      '[sidekick] deleted folder "F" and its 2 recordings.'
    ])
  })

  test('record --move to a folder or the top level; neither is refused', async () => {
    const sent = []
    const io = fakeIo({ 'GET /api/recordings': listed(), 'POST /api/recordings/move': posting(sent) })
    assert.equal(await COMMANDS.record({ move: 'C', to: 'f' }, [], io), 0)
    assert.equal(await COMMANDS.record({ move: 'A', 'to-top': true }, [], io), 0)
    assert.deepEqual(sent, [{ id: 'r_c', folderId: 'f_1' }, { id: 'r_a', folderId: null }])
    const neither = fakeIo({})
    assert.equal(await COMMANDS.record({ move: 'A' }, [], neither), 1)
    assert.deepEqual(neither.errors, ["[sidekick] --move needs --to '<folder>' or --to-top"])
  })

  test('record --order posts the ids in the order given; a 400 prints the bridge\'s reason', async () => {
    const sent = []
    const io = fakeIo({ 'GET /api/recordings': listed(), 'POST /api/folders/order': posting(sent) })
    assert.equal(await COMMANDS.record({ order: 'F' }, ['A', 'B'], io), 0)
    assert.deepEqual(sent, [{ id: 'f_1', recordingIds: ['r_a', 'r_b'] }])
    const refused = fakeIo({
      'GET /api/recordings': listed(),
      'POST /api/folders/order': async () => ({ status: 400, body: { ok: false, reason: 'the order must list exactly the recordings in "F" — missing: B' } })
    })
    assert.equal(await COMMANDS.record({ order: 'F' }, ['A'], refused), 1)
    assert.deepEqual(refused.errors, ['[sidekick] the order must list exactly the recordings in "F" — missing: B'])
  })

  test('an unknown folder lists the folders; with none, says how to make one', async () => {
    const io = fakeIo({ 'GET /api/recordings': listed() })
    assert.equal(await COMMANDS.record({ 'delete-folder': 'Nope' }, [], io), 1)
    assert.deepEqual(io.errors, ['[sidekick] no folder called "Nope". One of: F'])
    const none = fakeIo({ 'GET /api/recordings': listed({ recordings: [], folders: [] }) })
    assert.equal(await COMMANDS.record({ 'delete-folder': 'Nope' }, [], none), 1)
    assert.deepEqual(none.errors, ['[sidekick] no folder called "Nope". There are no folders yet — sidekick record --new-folder \'<name>\''])
  })

  test('record --download writes the recording file (0600); --download-folder writes the zip and warns when it is too big to import', async () => {
    const exportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-dl-'))
    const io = fakeIo({
      'GET /api/recordings': listed(),
      'GET /api/recordings/download': async (p) => ({ status: 200, body: { ok: true, filename: 'a.recording.json', type: 'application/json', base64: Buffer.from('{"name":"A"}').toString('base64') } }),
      'GET /api/folders/download': async (p) => {
        assert.doesNotMatch(p, /panel=1/)
        return { status: 200, body: { ok: true, filename: 'f.folder.zip', type: 'application/zip', base64: Buffer.from('zip').toString('base64'), bytes: 40 * 1024 * 1024, importable: false } }
      }
    })
    io.exportsDir = exportsDir
    assert.equal(await COMMANDS.record({ download: 'A' }, [], io), 0)
    const file = path.join(exportsDir, 'a.recording.json')
    assert.equal(fs.readFileSync(file, 'utf8'), '{"name":"A"}')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(io.lines[0], `[sidekick] wrote ${file}`)
    const out = path.join(exportsDir, 'x.json')
    assert.equal(await COMMANDS.record({ download: 'A', out }, [], io), 0)
    assert.ok(fs.existsSync(out))
    assert.equal(await COMMANDS.record({ 'download-folder': 'F' }, [], io), 0)
    assert.ok(fs.existsSync(path.join(exportsDir, 'f.folder.zip')))
    assert.match(io.lines.join('\n'), /f\.folder\.zip is 40\.0 MB, over the 32 MB an import takes: someone importing it needs a smaller folder\./)
  })

  test('record --import: a conflict lists what exists and asks; --replace / --keep-both answer it; both together is refused', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-imp-')), 'f.folder.zip')
    fs.writeFileSync(file, 'zip')
    const conflict = fakeIo({
      'POST /api/recordings/import': async () => ({ status: 409, body: { ok: false, reason: 'some of this already exists in this project', conflict: { folder: 'F', recordings: ['A', 'B'] } } })
    })
    assert.equal(await COMMANDS.record({ import: file }, [], conflict), 1)
    assert.deepEqual(conflict.errors, [
      '[sidekick] some of this already exists here:',
      '  folder: F',
      '  recordings: A · B',
      '[sidekick] Ask the user, then run again with --replace or --keep-both.'
    ])
    const sent = []
    const answered = fakeIo({
      'POST /api/recordings/import': posting(sent, { status: 200, body: { ok: true, kind: 'folder', folder: 'F', id: 'r_a', name: 'A', steps: 2, notice: 'Imported folder "F": 2 replaced.' } })
    })
    assert.equal(await COMMANDS.record({ import: file, replace: true }, [], answered), 0)
    assert.equal(await COMMANDS.record({ import: file, 'keep-both': true }, [], answered), 0)
    assert.deepEqual(sent.map((b) => b.onConflict), ['replace', 'keep-both'])
    assert.match(answered.lines[0], /^\[sidekick\] Imported folder "F": 2 replaced\. Run it with: sidekick run --folder 'F'$/)
    const both = fakeIo({})
    assert.equal(await COMMANDS.record({ import: file, replace: true, 'keep-both': true }, [], both), 1)
    assert.deepEqual(both.errors, ['[sidekick] --replace and --keep-both together: use one'])
  })

  test('record --import of one recording prints the notice and the replay hint', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-imp-')), 'pay.recording.json')
    fs.writeFileSync(file, '{}')
    const io = fakeIo({ 'POST /api/recordings/import': async () => ({ status: 200, body: { ok: true, kind: 'recording', id: 'r_2', name: 'pay', steps: 3, notice: 'Replaced "pay" (3 steps).' } }) })
    assert.equal(await COMMANDS.record({ import: file, replace: true }, [], io), 0)
    assert.deepEqual(io.lines, ["[sidekick] Replaced \"pay\" (3 steps). Replay it with: sidekick run 'pay'"])
  })

  test('record (the list) prints the folders first, their recordings indented in order, then the top level', async () => {
    const io = fakeIo({ 'GET /api/recordings': listed() })
    await COMMANDS.record({ list: true }, [], io)
    const text = io.lines.join('\n')
    assert.match(text, /📁 F · 2 recordings · last run 2 of 3 passed/)
    const at = (name) => io.lines.findIndex((l) => new RegExp(`^ {4}${name} `).test(l))
    const top = io.lines.findIndex((l) => /^ {2}C /.test(l))
    assert.ok(at('B') > 0 && at('A') > at('B') && top > at('A'), io.lines.join('\n'))
  })

  test('record --list shows an imported recording as not run here yet', async () => {
    const io = fakeIo({ 'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'pay', steps: 2, checks: 0, lastRun: { runId: '', imported: true } }] } }) })
    await COMMANDS.record({ list: true }, [], io)
    assert.match(io.lines.join('\n'), /imported · not run here yet/)
  })
})

const { doCommand, shotCommand, writeShot } = require('./sidekick')

const recorder = (body = { ok: true, value: {} }) => {
  const calls = []
  return { calls, request: async (path, opts) => { calls.push({ path, ...opts }); return { status: 200, body } } }
}

test('type sends target and text, and --no-state is passed through', async () => {
  const r = recorder()
  const code = await driveCommand('type', { why: 'fill it', 'no-state': true }, ['e4', '2026-12-01'], { request: r.request, out: () => {} })
  assert.equal(code, 0)
  assert.deepEqual(r.calls[0].body, { action: 'type', target: 'e4', text: '2026-12-01', description: 'fill it', state: false })
})

test('check --off unchecks; press takes --target', async () => {
  const r = recorder()
  await driveCommand('check', { why: 'w', off: true }, ['e6'], { request: r.request, out: () => {} })
  await driveCommand('press', { why: 'w', target: 'e4' }, ['Enter'], { request: r.request, out: () => {} })
  assert.equal(r.calls[0].body.checked, false)
  assert.deepEqual([r.calls[1].body.key, r.calls[1].body.target], ['Enter', 'e4'])
})

test('type without its text names what is missing', async () => {
  const errs = []
  const code = await driveCommand('type', { why: 'w' }, ['e4'], { request: async () => assert.fail('nothing may be sent'), err: (l) => errs.push(l) })
  assert.equal(code, 1)
  assert.match(errs.join('\n'), /type needs an argument: <text>/)
})

test('snapshot needs no --why and passes --within', async () => {
  const r = recorder({ ok: true, value: { snapshot: { url: 'u', title: 't', total: 0, entries: [] } } })
  const out = []
  const code = await driveCommand('snapshot', { within: '#box' }, [], { request: r.request, out: (l) => out.push(l) })
  assert.equal(code, 0)
  assert.equal(r.calls[0].body.within, '#box')
  assert.match(out.join('\n'), /untrusted-page-content/)
})

// Review Focus 3, CLI half: a selector full of quotes reaches the bridge untouched.
test('a selector with quotes and brackets is sent byte-for-byte', async () => {
  const r = recorder()
  const sel = `a[href='/x'] >> text="Pay $34"`
  await driveCommand('click', { why: 'w' }, [sel], { request: r.request, out: () => {} })
  assert.equal(r.calls[0].body.target, sel)
})

test('do sends parsed steps; an acting batch without --why is refused before sending', async () => {
  const r = recorder({ ok: true, value: { ok: true, steps: [] } })
  const errs = []
  assert.equal(await doCommand({}, ['[{"click":"e3"}]'], { request: r.request, err: (l) => errs.push(l), out: () => {} }), 1)
  assert.match(errs.join('\n'), /do needs --why/)
  assert.equal(r.calls.length, 0)
  assert.equal(await doCommand({ why: 'go' }, ['[{"click":"e3"}]'], { request: r.request, out: () => {} }), 0)
  assert.deepEqual(r.calls[0].body.steps, [{ click: 'e3' }])
  assert.equal(r.calls[0].timeoutMs, 190000)
})

test('do refuses bad JSON and invalid steps locally, and reads --file', async () => {
  const r = recorder({ ok: true, value: { ok: true, steps: [] } })
  const errs = []
  assert.equal(await doCommand({}, ['[{click'], { request: r.request, err: (l) => errs.push(l) }), 1)
  assert.match(errs.join('\n'), /not valid JSON/)
  assert.equal(await doCommand({}, ['[{"clik":"e3"}]'], { request: r.request, err: (l) => errs.push(l) }), 1)
  assert.match(errs.join('\n'), /step 1: unknown verb "clik"/)
  assert.equal(await doCommand({ file: 'steps.json' }, [], { request: r.request, out: () => {}, readFile: () => '[{"snapshot":true}]' }), 0)
  assert.deepEqual(r.calls[0].body.steps, [{ snapshot: true }])
})

test('shot writes the JPEG and prints its path', async () => {
  const r = recorder({ ok: true, value: { mimeType: 'image/jpeg', base64: Buffer.from('img').toString('base64') } })
  const out = []
  const written = []
  const code = await shotCommand({}, ['e4'], { request: r.request, out: (l) => out.push(l), writeShot: (b) => { written.push(b); return '/tmp/x.jpg' } })
  assert.equal(code, 0)
  assert.equal(r.calls[0].body.target, 'e4')
  assert.equal(written[0].toString(), 'img')
  assert.match(out.join('\n'), /screenshot saved: \/tmp\/x\.jpg/)
})

test('writeShot writes 0600 under a 0700 directory', () => {
  const fs = require('fs')
  const os = require('os')
  const path = require('path')
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-shot-')), 'shots')
  const file = writeShot(Buffer.from('x'), { dir, now: () => 123 })
  assert.equal(file, path.join(dir, '123.jpg'))
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
})

// The plugin puts bin/ on PATH, and `sidekick` with no arguments is the first thing anyone types.
test('help is the default command, also reachable as help and --help', async () => {
  for (const args of [[], ['help'], ['--help']]) {
    const { code, stdout } = await run(args)
    assert.equal(code, 0, `sidekick ${args.join(' ')} exits 0`)
    assert.match(stdout, /^usage: sidekick <command>/m)
  }
})

test('help documents every registered command', async () => {
  const { COMMANDS } = require('./sidekick')
  const { stdout } = await run(['help'])
  for (const name of Object.keys(COMMANDS)) {
    assert.match(stdout, new RegExp(`^  ${name}\\b`, 'm'), `${name} is listed in help`)
  }
})

test('bin/sidekick runs the CLI from an unrelated directory', async () => {
  const BIN = path.join(__dirname, '../bin/sidekick')
  const res = await new Promise((resolve) => {
    const child = execFile(BIN, ['help'], { cwd: os.tmpdir(), timeout: 20000 },
      (err, stdout) => resolve({ code: err ? err.code || 1 : 0, stdout }))
    child.stdin.end()
  })
  assert.equal(res.code, 0)
  assert.match(res.stdout, /^usage: sidekick <command>/m)
})

describe('ensureBridge across versions', () => {
  const { ensureBridge } = require('./sidekick')
  // No sockets, no processes: the bridge is whatever these fakes say it is.
  const fakes = (healthBody, { shutdownWorks = true } = {}) => {
    let up = true
    const calls = []
    let spawnOpts
    return {
      calls,
      get spawnOpts () { return spawnOpts },
      isUpImpl: async () => up,
      requestImpl: async (p, opts = {}) => {
        calls.push(`${opts.method || 'GET'} ${p}`)
        if (p === '/api/shutdown' && shutdownWorks) up = false
        return { status: 200, body: { name: 'sidekick', ...healthBody } }
      },
      spawnImpl: (cmd, args, opts) => { calls.push('spawn'); spawnOpts = opts; up = true; return { pid: 1, unref: () => {} } },
      sleep: async () => {},
      version: '0.24.0',
      pluginRoot: '/plugins/sidekick/0.24.0'
    }
  }

  test('the same version and root is reused', async () => {
    const f = fakes({ version: '0.24.0', pluginRoot: '/plugins/sidekick/0.24.0', status: 'idle' })
    assert.equal(await ensureBridge(f), 'reused')
    assert.ok(!f.calls.includes('spawn'))
  })

  test('another plugin version is restarted', async () => {
    const f = fakes({ version: '0.23.9', pluginRoot: '/plugins/sidekick/0.23.9', status: 'idle' })
    assert.equal(await ensureBridge(f), 'restarted')
    assert.deepEqual(f.calls.filter((c) => c !== 'GET /health'), ['POST /api/shutdown', 'spawn'])
  })

  test('a different plugin root is restarted even at the same version', async () => {
    const f = fakes({ version: '0.24.0', pluginRoot: '/elsewhere', status: 'idle' })
    assert.equal(await ensureBridge(f), 'restarted')
  })

  test('a stale plugin bridge mid-turn is reused, with a warning, never killed', async () => {
    const f = fakes({ version: '0.23.9', pluginRoot: '/old', status: 'working' })
    const logs = []
    assert.equal(await ensureBridge({ ...f, log: (m) => logs.push(m) }), 'reused-stale')
    assert.ok(!f.calls.includes('POST /api/shutdown'))
    assert.match(logs.join('\n'), /turn is in progress/)
  })

  // Carried from Plan 1's review: a positive marker, not "no version means the in-repo copy". Any bridge
  // that does not say it is Sidekick's is refused, and never shut down.
  test('a bridge that is not Sidekick\'s is refused, never shut down — and the way out comes first', async () => {
    for (const body of [{ name: undefined, status: 'idle', key: 'abc' }, { name: 'other-tool', version: '9.9.9', status: 'idle' }]) {
      const f = fakes(body)
      await assert.rejects(ensureBridge(f), /not Sidekick's.*set SIDEKICK_PORT.*sidekick stop/s)
      assert.ok(!f.calls.includes('POST /api/shutdown'))
      assert.ok(!f.calls.includes('spawn'))
    }
  })

  test('an old bridge that will not shut down is reported, not raced', async () => {
    const f = fakes({ version: '0.23.9', pluginRoot: '/old', status: 'idle' }, { shutdownWorks: false })
    await assert.rejects(ensureBridge(f), /did not shut down within 4s — run `sidekick stop`/)
    assert.ok(!f.calls.includes('spawn'), 'a second bridge would fail to bind, or worse, win the port')
  })

  test('a bridge serving another project is restarted for this one, with this project as its root', async () => {
    const f = fakes({ version: '0.24.0', pluginRoot: '/plugins/sidekick/0.24.0', status: 'idle', repoRoot: '/work/a' })
    assert.equal(await ensureBridge({ ...f, projectRoot: '/work/b' }), 'restarted')
    assert.equal(f.spawnOpts.env.CLAUDE_PROJECT_DIR, '/work/b')
  })

  test('the same project is reused', async () => {
    const f = fakes({ version: '0.24.0', pluginRoot: '/plugins/sidekick/0.24.0', status: 'idle', repoRoot: '/work/a' })
    assert.equal(await ensureBridge({ ...f, projectRoot: '/work/a' }), 'reused')
  })

  test("another project's bridge mid-turn is never killed — the launch fails and says why", async () => {
    const f = fakes({ version: '0.24.0', pluginRoot: '/plugins/sidekick/0.24.0', status: 'working', repoRoot: '/work/a' })
    await assert.rejects(ensureBridge({ ...f, projectRoot: '/work/b' }), /serving \/work\/a.*turn is in progress.*SIDEKICK_PORT/s)
    assert.ok(!f.calls.includes('POST /api/shutdown'))
  })

  // Carried from Plan 2: a replay never set status 'working', so a version bump restarted the bridge
  // mid-run and the run stayed `running` forever with nobody to report to.
  test('a stale bridge running a replay is reused, never restarted under it', async () => {
    const f = fakes({ version: '0.23.9', pluginRoot: '/old', status: 'idle', run: 'run_abc' })
    const logs = []
    assert.equal(await ensureBridge({ ...f, log: (m) => logs.push(m) }), 'reused-stale')
    assert.ok(!f.calls.includes('POST /api/shutdown'))
    assert.match(logs.join('\n'), /a replay \(run_abc\) is running/)
  })

  test("another project's bridge mid-replay is never killed either", async () => {
    const f = fakes({ version: '0.24.0', pluginRoot: '/plugins/sidekick/0.24.0', status: 'idle', run: 'run_abc', repoRoot: '/work/a' })
    await assert.rejects(ensureBridge({ ...f, projectRoot: '/work/b' }), /serving \/work\/a.*replay \(run_abc\) is running/s)
  })

  // poll/reply pass no project. Restarting an old bridge for a version bump must not quietly move it
  // to the caller's cwd: `sidekick launch` may have started it for another project.
  test('a version restart without projectRoot keeps the project the old bridge served', async () => {
    const f = fakes({ version: '0.23.9', pluginRoot: '/plugins/sidekick/0.23.9', status: 'idle', repoRoot: '/work/a' })
    assert.equal(await ensureBridge(f), 'restarted')
    assert.equal(f.spawnOpts.env.CLAUDE_PROJECT_DIR, '/work/a')
  })

  test('without projectRoot the project is not compared (poll, reply, … unchanged)', async () => {
    const f = fakes({ version: '0.24.0', pluginRoot: '/plugins/sidekick/0.24.0', status: 'idle', repoRoot: '/work/a' })
    assert.equal(await ensureBridge(f), 'reused')
  })
})

// The ensureBridge tests above run in-process; if a regression ever ignores their fakes, whatever
// it starts or stops must not be the in-repo dev-chat bridge on 4599.
test('this file never addresses the default bridge port', () => {
  assert.notEqual(require('./sidekick').BASE, 'http://127.0.0.1:4599')
})

test('--extra <name> pulls a project contribution; a bare --extra says how', () => {
  const { pickSection } = require('./sidekick')
  assert.equal(pickSection({ extra: 'flags' }), 'extra:flags')
  assert.throws(() => pickSection({ extra: true }), /--extra needs a name/)
  assert.throws(() => pickSection({ flags: true }), /unknown section "--flags"/)
})

test('an extra section is pulled by its own syntax, from the index hint and from --section', () => {
  const { pickSection, pullHint } = require('./sidekick')
  assert.equal(pullHint({ key: 'extra:my-probe', el: 2 }), 'sidekick context --extra my-probe #2')
  assert.equal(pullHint({ key: 'props', el: 1 }), 'sidekick context --props #1')
  assert.equal(pickSection({ section: 'extra:my-probe' }), 'extra:my-probe', 'a probe name is the project\'s — never camel-cased')
})

describe('sidekick health', () => {
  const { COMMANDS } = require('./sidekick')
  const { VERSION } = require('../bridge/version')
  const io = (body) => {
    const lines = []
    return { lines, isUpImpl: async () => true, requestImpl: async () => ({ status: 200, body }), out: (m) => lines.push(m) }
  }
  test('shows the version, the plugin root and the project', async () => {
    const o = io({ name: 'sidekick', version: VERSION, pluginRoot: '/p/sk', key: 'k', status: 'idle', projectRoot: '/w/a', launcher: 'attached' })
    assert.equal(await COMMANDS.health({}, [], o), 0)
    assert.match(o.lines.join('\n'), new RegExp(`Sidekick ${VERSION.replace(/\./g, '\\.')} from /p/sk`))
    assert.match(o.lines.join('\n'), /project \/w\/a/)
  })
  test('flags a bridge from another version', async () => {
    const o = io({ name: 'sidekick', version: '0.0.1', pluginRoot: '/old', key: 'k', status: 'idle', launcher: 'absent' })
    await COMMANDS.health({}, [], o)
    assert.match(o.lines.join('\n'), /this CLI is .*the next command restarts it when idle/)
  })
  test('a bridge that is not Sidekick\'s is named as such, exit 1', async () => {
    const o = io({ ok: true, key: 'k', status: 'idle' })
    assert.equal(await COMMANDS.health({}, [], o), 1)
    assert.match(o.lines.join('\n'), /not as a Sidekick bridge/)
  })
})

// Carried from Plan 1's review: `sidekick help --expanded` and `stop --collapsed` started a bridge just to
// store a panel preference. Pure, on purpose: a red run of a test that called main() would start one.
test('help and stop never apply the global panel flags', () => {
  const { appliesPanelFlags } = require('./sidekick')
  assert.equal(appliesPanelFlags('help'), false)
  assert.equal(appliesPanelFlags('stop'), false)
  assert.equal(appliesPanelFlags('panel'), false, 'panel owns them')
  assert.equal(appliesPanelFlags('launch'), false, 'launch owns them')
  assert.equal(appliesPanelFlags('poll'), true)
  assert.equal(appliesPanelFlags('migrate-state'), false, 'it needs no bridge running')
})

// Carried from Plan 3b's final review: the log is appended to by every server start, so a server that
// wrote fewer than 200 lines showed the previous server's tail too.
test("--server-log shows only this server's lines, from its own boundary line", async () => {
  const { readServerLog } = require('./sidekick')
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-')), 'server.log')
  const startedAt = '2026-10-13T09:00:00.000Z'
  fs.writeFileSync(file, [
    'old server line',
    '--- 2026-10-12T08:00:00.000Z sidekick launch started the dev server for http://local.test:3000 ---',
    'yesterday',
    `--- ${startedAt} sidekick launch started the dev server for http://local.test:3000 ---`,
    'today 1', 'today 2'
  ].join('\n'))
  fs.writeFileSync(`${file}.json`, JSON.stringify({ origin: 'http://local.test:3000', startedAt, startedBy: 'sidekick launch' }))
  const lines = []
  await readServerLog({ file, out: (l) => lines.push(l), origins: ['http://local.test:3000'], probeImpl: async () => '200' })
  const printed = lines.join('\n')
  assert.match(printed, /today 1\ntoday 2/)
  assert.doesNotMatch(printed, /yesterday|old server line/)
})

// Plan 13 Task 9: `sidekick har` writes the file and prints a summary, never a body.
describe('har command', () => {
  const { COMMANDS, HELP } = require('./sidekick')
  const harBody = { log: { version: '1.2', creator: { name: 'Sidekick', version: 'x' }, pages: [], entries: [] } }
  const answer = (overrides = {}) => ({
    status: 200,
    body: {
      ok: true, filename: 'sidekick-20261019-120000.har', base64: Buffer.from(JSON.stringify(harBody)).toString('base64'),
      summary: { entries: 41, failures: 2, slowest: [{ method: 'POST', path: '/graphql', ms: 812 }, { method: 'GET', path: '/api/stats', ms: 400 }] },
      ...overrides
    }
  })
  const io = (dir, seen, response = answer()) => {
    const lines = []
    const errors = []
    return {
      lines, errors, harDir: dir, now: () => new Date(2026, 9, 19, 12, 30, 5).getTime(),
      out: (m) => lines.push(m), err: (m) => errors.push(m),
      request: async (pathname) => { seen.push(pathname); return response }
    }
  }

  test('har: writes a 0600 file under <state>/har, prints the summary, keeps the newest 20', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-har-'))
    for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(dir, `20260101-0000${String(i).padStart(2, '0')}.har`), '{}')
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a HAR: left alone')
    const seen = []
    const run = io(dir, seen)
    const code = await COMMANDS.har({}, [], run)
    assert.equal(code, 0)
    assert.deepEqual(seen, ['/api/har'], 'no --since and no --run: the whole session log')
    const file = path.join(dir, '20261019-123005.har')
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), harBody)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    const hars = fs.readdirSync(dir).filter((f) => f.endsWith('.har')).sort()
    assert.equal(hars.length, 20)
    assert.equal(hars[0], '20260101-000002.har', 'the two oldest went')
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')))
    assert.deepEqual(run.lines, [
      `[sidekick] wrote ${file} — 41 entries, 2 failed`,
      '  slowest: POST /graphql 812 ms',
      '  slowest: GET /api/stats 400 ms'
    ])
    assert.ok(!run.lines.join('\n').includes('Sidekick'), 'never the HAR itself')
  })

  test('har: --since, --run and --out', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-har-'))
    const seen = []
    const now = new Date(2026, 9, 19, 12, 30, 5).getTime()
    await COMMANDS.har({ since: '10m' }, [], io(dir, seen))
    await COMMANDS.har({ since: '90s' }, [], io(dir, seen))
    await COMMANDS.har({ since: '2h' }, [], io(dir, seen))
    await COMMANDS.har({ run: 'run_abc' }, [], io(dir, seen))
    assert.deepEqual(seen, [`/api/har?since=${now - 600000}`, `/api/har?since=${now - 90000}`, `/api/har?since=${now - 7200000}`, '/api/har?run=run_abc'])
    const out = path.join(dir, 'mine.har')
    const run = io(dir, [])
    assert.equal(await COMMANDS.har({ out }, [], run), 0)
    assert.ok(fs.existsSync(out))
    assert.match(run.lines[0], /wrote .*mine\.har/)
    const bad = io(dir, [])
    assert.equal(await COMMANDS.har({ since: 'yesterday' }, [], bad), 1)
    assert.match(bad.errors[0], /--since takes/)
  })

  test('har: a refusal is printed and exits 1', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-har-'))
    const run = io(dir, [], { status: 409, body: { ok: false, reason: 'a run is in progress — the session HAR is back when it ends' } })
    assert.equal(await COMMANDS.har({}, [], run), 1)
    assert.match(run.errors[0], /a run is in progress/)
    assert.deepEqual(fs.readdirSync(dir), [])
  })

  test('har: listed in HELP', () => {
    assert.match(HELP, /\n {2}har {14}/)
  })
})

// Plan 14 Task 11: `sidekick session-export` writes the zip and prints counts, never its contents.
describe('session-export command', () => {
  const { COMMANDS, HELP } = require('./sidekick')
  test('session-export writes the file and prints counts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-sx-'))
    const saved = path.join(dir, 'session-20261020-120000.zip')
    fs.writeFileSync(saved, 'PK-zip-bytes', { mode: 0o600 })
    const seen = []
    const lines = []
    const errors = []
    const io = {
      out: (m) => lines.push(m), err: (m) => errors.push(m),
      request: async (pathname, opts) => { seen.push([pathname, opts]); return { status: 200, body: { ok: true, filename: 'session-20261020-120000.zip', path: saved, summary: { problems: 3, gaps: 1 } } } }
    }
    assert.equal(await COMMANDS['session-export']({}, [], io), 0)
    assert.equal(seen[0][0], '/api/session-export')
    assert.ok(seen[0][1].timeoutMs >= 120000)
    assert.deepEqual(lines, [`[sidekick] wrote ${saved} — 3 problems, 1 gaps`])
    const out = path.join(dir, 'mine.zip')
    lines.length = 0
    assert.equal(await COMMANDS['session-export']({ out }, [], io), 0)
    assert.equal(fs.readFileSync(out, 'utf8'), 'PK-zip-bytes')
    assert.equal(fs.statSync(out).mode & 0o777, 0o600)
    assert.deepEqual(lines, [`[sidekick] wrote ${out} — 3 problems, 1 gaps`])
    const refused = { ...io, request: async () => ({ status: 409, body: { ok: false, reason: 'a run is in progress — the session export is back when it ends' } }) }
    assert.equal(await COMMANDS['session-export']({}, [], refused), 1)
    assert.match(errors[0], /no session export: a run is in progress/)
    assert.match(HELP, /session-export/)
  })
})

// Plan 14 Task 12: a run's export zip from the CLI (there was no CLI path to a run zip before).
describe('run --download', () => {
  const { COMMANDS } = require('./sidekick')
  test('run --download writes the zip and prints its path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-rd-'))
    const seen = []
    const lines = []
    const errors = []
    const zip = Buffer.from('PK-run-zip')
    const io = {
      exportsDir: dir, out: (m) => lines.push(m), err: (m) => errors.push(m),
      request: async (pathname) => { seen.push(pathname); return { status: 200, body: { ok: true, filename: 'run_abc_0001.zip', base64: zip.toString('base64'), summary: { problems: 2, gaps: 0 } } } }
    }
    assert.equal(await COMMANDS.run({ download: 'run_abc_0001' }, [], io), 0)
    assert.equal(seen[0], '/api/run/download?runId=run_abc_0001')
    const file = path.join(dir, 'run_abc_0001.zip')
    assert.deepEqual(fs.readFileSync(file), zip)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(lines, [`[sidekick] wrote ${file} — 2 problems`])
    lines.length = 0
    const out = path.join(dir, 'x.zip')
    assert.equal(await COMMANDS.run({ download: true, out }, [], io), 0)
    assert.equal(seen[1], '/api/run/download', 'no id: the latest run')
    assert.deepEqual(fs.readFileSync(out), zip)
    const missing = { ...io, request: async () => ({ status: 404, body: { ok: false, reason: 'no such run' } }) }
    assert.equal(await COMMANDS.run({ download: 'run_nope' }, [], missing), 1)
    assert.match(errors[0], /no such run/)
  })
})

// Plan 19: rows from the CLI — `--rows`, a batch's progress and summary, `--report <batchId>`.
describe('run --rows (Plan 19)', () => {
  const { COMMANDS, readRowsFlag, formatBatchRow, formatBatchReport } = require('./sidekick')
  const fakeIo = (routes) => {
    const out = []
    const err = []
    const calls = []
    return {
      out: (m) => out.push(m),
      err: (m) => err.push(m),
      lines: out,
      errors: err,
      calls,
      sleep: async () => {},
      request: async (pathname, options) => {
        const key = `${(options && options.method) || 'GET'} ${pathname.split('?')[0]}`
        calls.push({ key, pathname, body: options && options.body })
        const handler = routes[key]
        if (!handler) throw new Error(`unexpected request: ${key}`)
        return handler(pathname, options)
      }
    }
  }
  const LIST = { 'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 5, checks: 0 }] } }) }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-rows-'))
  const ROW = (row, outcome, extra = {}) => ({
    row, runId: `run_${row}`, outcome, inputs: [{ name: 'todo', value: `item ${row}` }],
    summary: { passed: 5, failed: 0, review: 0 }, ms: 18200, failure: null, abortReason: null, ...extra
  })
  const REPORT = (rows, extra = {}) => ({
    batchId: 'batch_1', name: 'todos', of: 3, ran: rows.length,
    passed: rows.filter((r) => r.outcome === 'passed').length,
    failed: rows.filter((r) => r.outcome === 'failed' || r.outcome === 'aborted').length,
    ms: 54100, rows, notRun: null, ...extra
  })

  test('parseArgs keeps a bare --var, so it is refused (M9)', async () => {
    assert.deepEqual(parseArgs(['run', 'x', '--var', 'todo=A', '--var']).flags.var, ['todo=A', true])
    const io = fakeIo({})
    assert.equal(await COMMANDS.run({ var: ['todo=x', true] }, ['todos'], io), 1)
    assert.match(io.errors.join('\n'), /--var needs name=value/)
    assert.equal(io.calls.length, 0)
  })

  test('readRowsFlag: JSON, a .json file, a CSV file, and what it refuses', () => {
    assert.deepEqual(readRowsFlag('[{"todo":"A"},{"todo":"B"}]'), { ok: true, rows: [{ todo: 'A' }, { todo: 'B' }] })
    fs.writeFileSync(path.join(tmp, 'rows.csv'), 'todo\nA\nB\n')
    fs.writeFileSync(path.join(tmp, 'rows.json'), '[{"todo":"A"},{"todo":"B"}]')
    fs.writeFileSync(path.join(tmp, 'bad.csv'), 'todo\n')
    assert.deepEqual(readRowsFlag(path.join(tmp, 'rows.csv')), { ok: true, rows: [{ todo: 'A' }, { todo: 'B' }] })
    assert.deepEqual(readRowsFlag(path.join(tmp, 'rows.json')), { ok: true, rows: [{ todo: 'A' }, { todo: 'B' }] })
    assert.equal(readRowsFlag(path.join(tmp, 'bad.csv')).reason, 'no rows under the header')
    assert.match(readRowsFlag(path.join(tmp, 'missing.csv')).reason, /cannot read .*missing\.csv/)
    assert.match(readRowsFlag('[{"todo":').reason, /not JSON/)
    assert.equal(readRowsFlag(true).ok, false)
  })

  test('run --rows posts the rows as given, never saveRows; a file the same', async () => {
    const posted = []
    const routes = {
      ...LIST,
      'POST /api/run': async (_p, options) => {
        posted.push(options.body)
        return { status: 400, body: { ok: false, reason: 'stop here' } }
      }
    }
    await COMMANDS.run({ rows: '[{"todo":"A"},{"todo":"B"}]' }, ['todos'], fakeIo(routes))
    await COMMANDS.run({ rows: path.join(tmp, 'rows.csv') }, ['todos'], fakeIo(routes))
    assert.deepEqual(posted[0], { id: 'r_1', rows: [{ todo: 'A' }, { todo: 'B' }] })
    assert.deepEqual(posted[1], posted[0])
    const missing = fakeIo(routes)
    assert.equal(await COMMANDS.run({ rows: path.join(tmp, 'missing.csv') }, ['todos'], missing), 1)
    assert.match(missing.errors.join('\n'), /^\[sidekick\] --rows: /)
    assert.equal(missing.calls.length, 0)
  })

  test('--rows with --var is refused before anything is sent', async () => {
    const io = fakeIo({})
    assert.equal(await COMMANDS.run({ rows: '[{}]', var: ['todo=x'] }, ['todos'], io), 1)
    assert.equal(io.errors[0], '[sidekick] --var and --rows together: use one (--var for one row, --rows for several)')
    assert.equal(io.calls.length, 0)
  })

  test('a batch prints each row once as it finishes, in row order, then the summary', async () => {
    const answers = [
      { done: false, report: REPORT([ROW(1, 'passed')]) },
      { done: false, report: REPORT([ROW(1, 'passed')]) },
      { done: true, report: REPORT([ROW(1, 'passed'), ROW(2, 'failed', { failure: { n: 1, label: '+', detail: '0 of 9 rows matched "Get milk" (text, any case)' } }), ROW(3, 'passed')]) }
    ]
    const io = fakeIo({
      ...LIST,
      'POST /api/run': async () => ({ status: 200, body: { ok: true, runId: 'run_1', total: 5, batch: { id: 'batch_1', of: 3 } } }),
      'GET /api/run/batch': async (p) => {
        assert.match(p, /batchId=batch_1/)
        return { status: 200, body: { ok: true, ...answers.shift() } }
      }
    })
    assert.equal(await COMMANDS.run({ rows: '[{},{},{}]' }, ['todos'], io), 0)
    const text = io.lines.join('\n')
    assert.match(io.lines[0], /running "todos" \(5 steps\) as 3 rows, batch batch_1…/)
    for (const n of [1, 2, 3]) assert.equal(io.lines.filter((l) => l.includes(`row ${n} ·`)).length, 1, `row ${n} once`)
    assert.ok(text.indexOf('row 1 ·') < text.indexOf('row 2 ·') && text.indexOf('row 2 ·') < text.indexOf('row 3 ·'))
    assert.match(io.lines[io.lines.length - 1], /▶ todos · 3 rows · 2 of 3 passed · 54\.1s/)
  })

  test('the confirmation for a batch counts the rows', async () => {
    const io = fakeIo({
      ...LIST,
      'POST /api/run': async () => ({ status: 409, body: { ok: false, needsConfirmation: true, steps: 5, rows: 3, changing: 1, reasons: ['input todo = "Auto-Pay subscription" (payment word)'] } })
    })
    assert.equal(await COMMANDS.run({ rows: '[{},{},{}]' }, ['todos'], io), 1)
    assert.equal(io.errors[0], '[sidekick] "todos" has 5 steps × 3 rows and includes what looks like a payment or an account change:')
    assert.match(io.errors.join('\n'), /Ask the user before re-running with --confirm/)
  })

  test('run --report <batchId> prints the batch; a run id is unchanged', async () => {
    const io = fakeIo({
      'GET /api/run/batch': async () => ({ status: 200, body: { ok: true, done: true, report: REPORT([ROW(1, 'passed')], { of: 3, notRun: { rows: [2, 3], reason: 'stopped' } }) } }),
      'GET /api/run': async () => ({ status: 200, body: { report: { name: 'one', rows: [], summary: {} }, reviewables: [] } })
    })
    assert.equal(await COMMANDS.run({ report: 'batch_1' }, [], io), 0)
    assert.equal(io.calls[0].pathname, '/api/run/batch?batchId=batch_1')
    assert.match(io.lines.join('\n'), /rows 2–3 not run \(stopped\)/)
    await COMMANDS.run({ report: 'run_x' }, [], io)
    assert.equal(io.calls[1].pathname, '/api/run?runId=run_x')
  })

  test('formatBatchRow and formatBatchReport', () => {
    assert.equal(formatBatchRow(ROW(1, 'passed', { inputs: [{ name: 'todo', value: 'Pack for the trip' }] })),
      '  ✔ row 1 · todo = "Pack for the trip" · 5 passed · 18.2s · run_1')
    assert.equal(formatBatchRow(ROW(2, 'failed', { inputs: [{ name: 'todo', value: 'Get milk' }], failure: { n: 1, label: '+', detail: '0 of 9 rows matched "Get milk" (text, any case)' } })),
      '  ✖ row 2 · todo = "Get milk" · step 1: 0 of 9 rows matched "Get milk" (text, any case) · run_2')
    assert.match(formatBatchRow(ROW(2, 'aborted', { abortReason: 'stopped by the user' })), /aborted: stopped by the user/)
    const text = formatBatchReport(REPORT([ROW(1, 'passed')], { of: 5, notRun: { rows: [4, 5], reason: 'stopped' } }))
    assert.match(text.split('\n')[0], /^▶ todos · 5 rows · 1 of 5 passed · 54\.1s$/)
    assert.match(text, /  – rows 4–5 not run \(stopped\)/)
    assert.match(formatBatchReport(REPORT([ROW(1, 'passed')], { notRun: { rows: [3], reason: 'stopped' } })), /  – row 3 not run \(stopped\)/)
  })

  test('record --list shows a batch\'s last run as rows passed', async () => {
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_1', name: 'todos', steps: 1, checks: 0, inputs: 1, lastRun: { passed: 1, failed: 0, batch: { id: 'batch_1', of: 3, passed: 2, failed: 1 } } }] } })
    })
    await COMMANDS.record({ list: true }, [], io)
    assert.match(io.lines.join('\n'), /todos.*rows: 2 of 3 passed/)
  })
})

// Plan 20: running a folder from the CLI — `run --folder`, `--inputs`, its report.
describe('run --folder (Plan 20)', () => {
  const { COMMANDS, readInputsFlag, formatBatchRow, formatBatchReport } = require('./sidekick')
  const fakeIo = (routes) => {
    const out = []
    const err = []
    const calls = []
    return {
      out: (m) => out.push(m),
      err: (m) => err.push(m),
      lines: out,
      errors: err,
      calls,
      sleep: async () => {},
      request: async (pathname, options) => {
        const key = `${(options && options.method) || 'GET'} ${pathname.split('?')[0]}`
        calls.push({ key, pathname, body: options && options.body })
        const handler = routes[key]
        if (!handler) throw new Error(`unexpected request: ${key}`)
        return handler(pathname, options)
      }
    }
  }
  const LIST = { 'GET /api/recordings': async () => ({ status: 200, body: { recordings: [], folders: [{ id: 'f_1', name: 'F', recordingIds: ['r_o', 'r_a'], lastRun: null }] } }) }
  const FOLDER = { id: 'f_1', name: 'F' }
  const ROW = (row, recording, recordingRow, recordingRows, outcome, extra = {}) => ({
    row, recording, recordingRow, recordingRows, runId: `run_${row}`, outcome, inputs: [],
    summary: { passed: 3, failed: 0, review: 0 }, ms: 21000, failure: null, abortReason: null, ...extra
  })
  const REPORT = (rows, extra = {}) => ({
    batchId: 'batch_1', name: 'F', folder: FOLDER, of: 3, ran: rows.length,
    passed: rows.filter((r) => r.outcome === 'passed').length,
    failed: rows.filter((r) => r.outcome === 'failed' || r.outcome === 'aborted').length,
    ms: 54100, rows, notRun: null, ...extra
  })
  const TESTS = [
    ROW(1, 'overview', 1, 1, 'passed'),
    ROW(2, 'todos', 1, 2, 'failed', { inputs: [{ name: 'todo', value: 'X' }], failure: { n: 4, label: 'Continue', detail: '"Continue" not found' } }),
    ROW(3, 'todos', 2, 2, 'passed', { inputs: [{ name: 'todo', value: 'Y' }], ms: 12100 })
  ]

  test('readInputsFlag: JSON when it starts with {, else a .json file; it must map recordings to lists', () => {
    assert.deepEqual(readInputsFlag('{"todos":[{"todo":"X"}]}'), { ok: true, inputs: { todos: [{ todo: 'X' }] } })
    assert.deepEqual(readInputsFlag('in.json', { readFile: () => '{"a":[]}' }), { ok: true, inputs: { a: [] } })
    const bad = '--inputs must be {"<recording>": [{"<input>": "<value>"}, …]}'
    for (const value of ['[1]', '{"a":1}', '{nope', true]) assert.deepEqual(readInputsFlag(value, { readFile: () => '[1]' }), { ok: false, reason: bad })
  })

  test('run --folder posts the folder id only; --inputs adds its object; a bad --inputs sends nothing', async () => {
    const io = fakeIo({ ...LIST, 'POST /api/run': async () => ({ status: 400, body: { ok: false, reason: 'x', problems: ['x'] } }) })
    await COMMANDS.run({ folder: 'f' }, [], io)
    assert.deepEqual(io.calls.find((c) => c.key === 'POST /api/run').body, { folder: 'f_1' })
    const withInputs = fakeIo({ ...LIST, 'POST /api/run': async () => ({ status: 400, body: { ok: false, reason: 'x', problems: ['x'] } }) })
    await COMMANDS.run({ folder: 'F', inputs: '{"todos":[{"todo":"X"}]}' }, [], withInputs)
    assert.deepEqual(withInputs.calls.find((c) => c.key === 'POST /api/run').body, { folder: 'f_1', inputs: { todos: [{ todo: 'X' }] } })
    const bad = fakeIo({})
    assert.equal(await COMMANDS.run({ folder: 'F', inputs: '[1]' }, [], bad), 1)
    assert.deepEqual(bad.errors, ['[sidekick] --inputs must be {"<recording>": [{"<input>": "<value>"}, …]}'])
    assert.deepEqual(bad.calls, [])
    const named = fakeIo({})
    assert.equal(await COMMANDS.run({ folder: 'F' }, ['todos'], named), 1)
    assert.deepEqual(named.errors, ["[sidekick] run --folder takes the folder's name only"])
  })

  test('a folder run prints each test as it finishes, then the folder\'s head', async () => {
    let polls = 0
    const io = fakeIo({
      ...LIST,
      'POST /api/run': async () => ({ status: 200, body: { ok: true, runId: 'run_1', total: 3, batch: { id: 'batch_1', of: 3 } } }),
      'GET /api/run/batch': async () => {
        polls += 1
        return polls === 1
          ? { status: 200, body: { ok: true, done: false, report: REPORT(TESTS.slice(0, 2)) } }
          : { status: 200, body: { ok: true, done: true, report: REPORT(TESTS) } }
      }
    })
    assert.equal(await COMMANDS.run({ folder: 'F' }, [], io), 0)
    assert.deepEqual(io.lines, [
      '[sidekick] running folder "F" as 3 tests, folder run batch_1…',
      '  ✔ 1 overview · 3 passed · 21.0s · run_1',
      '  ✖ 2 todos · row 1 of 2 · todo = "X" · step 4: "Continue" not found · run_2',
      '  ✔ 3 todos · row 2 of 2 · todo = "Y" · 3 passed · 12.1s · run_3',
      '▶ Folder "F" · 3 tests · 2 of 3 passed · 54.1s',
      '[sidekick] the whole folder run as one zip: sidekick run --download batch_1'
    ])
  })

  test('a refusal lists every problem; a confirmation names the folder and the tests', async () => {
    const refused = fakeIo({ ...LIST, 'POST /api/run': async () => ({ status: 400, body: { ok: false, reason: 'a\nb', problems: ['a', 'b'] } }) })
    assert.equal(await COMMANDS.run({ folder: 'F' }, [], refused), 1)
    assert.deepEqual(refused.errors, ['[sidekick] folder run refused:', '  a', '  b'])
    const asks = fakeIo({ ...LIST, 'POST /api/run': async () => ({ status: 409, body: { ok: false, needsConfirmation: true, folder: 'F', tests: 3, changing: 1, reasons: ['overview: step 1: Delete Now (project word "delete now")'] } }) })
    assert.equal(await COMMANDS.run({ folder: 'F' }, [], asks), 1)
    assert.deepEqual(asks.errors, [
      '[sidekick] folder "F" has 3 tests and includes what looks like a payment or an account change:',
      '  overview: step 1: Delete Now (project word "delete now")',
      '[sidekick] Ask the user before re-running with --confirm. Do not pass it on your own initiative.'
    ])
    const confirmed = fakeIo({ ...LIST, 'POST /api/run': async () => ({ status: 400, body: { ok: false, reason: 'x', problems: ['x'] } }) })
    await COMMANDS.run({ folder: 'F', confirm: true }, [], confirmed)
    assert.deepEqual(confirmed.calls.find((c) => c.key === 'POST /api/run').body, { folder: 'f_1', confirmed: true })
  })

  test('run --report on a folder run: the folder head, its lines, and tests not run', async () => {
    const io = fakeIo({ 'GET /api/run/batch': async () => ({ status: 200, body: { ok: true, done: true, report: REPORT(TESTS.slice(0, 1), { notRun: { rows: [2, 3], reason: 'stopped' } }) } }) })
    assert.equal(await COMMANDS.run({ report: 'batch_1' }, [], io), 0)
    const text = io.lines.join('\n')
    assert.match(text.split('\n')[0], /^▶ Folder "F" · 3 tests · 1 of 3 passed · 54\.1s$/)
    assert.match(text, /  ✔ 1 overview · 3 passed/)
    assert.match(text, /  – tests 2–3 not run \(stopped\)/)
    assert.match(formatBatchReport(REPORT(TESTS.slice(0, 2), { notRun: { rows: [3], reason: 'stopped' } })), /  – test 3 not run \(stopped\)/)
    assert.equal(formatBatchRow(TESTS[0]), '  ✔ 1 overview · 3 passed · 21.0s · run_1')
  })

  // Plan 21 ruling 8: the folder run as one zip, which the bridge writes into its exports folder.
  const zipAt = (dir, name = 'f-run-20261026-120000.zip') => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, Buffer.alloc(1024))
    return file
  }
  const downloadRoute = (file, seen = []) => ({
    'GET /api/folder-run/download': async (pathname, options) => {
      seen.push({ pathname, options })
      return { status: 200, body: { ok: true, path: file, filename: path.basename(file), bytes: fs.statSync(file).size } }
    }
  })

  test('run --download batch_1 asks the bridge for the folder run\'s zip and prints where it is', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-folder-run-'))
    const file = zipAt(dir)
    const seen = []
    const io = fakeIo(downloadRoute(file, seen))
    assert.equal(await COMMANDS.run({ download: 'batch_1' }, [], io), 0, io.errors.join('\n'))
    assert.equal(seen[0].pathname, '/api/folder-run/download?batchId=batch_1')
    assert.equal(seen[0].options.timeoutMs, 600000)
    assert.deepEqual(io.lines, [`[sidekick] wrote ${file} (0.0 MB)`])
  })

  test('run --download batch_1 --out x.zip moves the file there, mode 0600', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-folder-run-'))
    const file = zipAt(dir)
    const target = path.join(dir, 'out', 'x.zip')
    const io = fakeIo(downloadRoute(file))
    assert.equal(await COMMANDS.run({ download: 'batch_1', out: target }, [], io), 0, io.errors.join('\n'))
    assert.equal(fs.existsSync(file), false, 'moved, not copied')
    assert.equal(fs.statSync(target).mode & 0o777, 0o600)
    assert.deepEqual(io.lines, [`[sidekick] wrote ${target} (0.0 MB)`])
  })

  test('run --download batch_1 --out across devices: copy, then unlink', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-folder-run-'))
    const file = zipAt(dir)
    const target = path.join(dir, 'y.zip')
    const io = { ...fakeIo(downloadRoute(file)), renameSync: () => { const e = new Error('cross-device link not permitted'); e.code = 'EXDEV'; throw e } }
    assert.equal(await COMMANDS.run({ download: 'batch_1', out: target }, [], io), 0, io.errors.join('\n'))
    assert.equal(fs.existsSync(file), false)
    assert.equal(fs.readFileSync(target).length, 1024)
    assert.equal(fs.statSync(target).mode & 0o777, 0o600)
  })

  test('run --download batch_1: the bridge\'s refusal is one line, exit 1', async () => {
    const io = fakeIo({ 'GET /api/folder-run/download': async () => ({ status: 409, body: { ok: false, reason: 'this folder run is still going — try again when it ends' } }) })
    assert.equal(await COMMANDS.run({ download: 'batch_1' }, [], io), 1)
    assert.deepEqual(io.errors, ['[sidekick] this folder run is still going — try again when it ends'])
  })

  test('a Plan 19 batch followed to its end has no folder-run zip line', async () => {
    const report = { batchId: 'batch_1', name: 'todos', of: 1, ran: 1, passed: 1, failed: 0, ms: 1000, rows: [{ row: 1, runId: 'run_1', outcome: 'passed', inputs: [], summary: { passed: 1, failed: 0 }, ms: 1000, failure: null }], notRun: null }
    const io = fakeIo({
      'GET /api/recordings': async () => ({ status: 200, body: { recordings: [{ id: 'r_a', name: 'todos', steps: 1 }], folders: [] } }),
      'POST /api/run': async () => ({ status: 200, body: { ok: true, runId: 'run_1', total: 1, batch: { id: 'batch_1', of: 1 } } }),
      'GET /api/run/batch': async () => ({ status: 200, body: { ok: true, done: true, report } })
    })
    await COMMANDS.run({ rows: '[{"todo":"A"}]' }, ['todos'], io)
    assert.ok(io.lines.length > 0, io.errors.join('\n'))
    assert.ok(!io.lines.some((l) => /whole folder run as one zip/.test(l)), io.lines.join('\n'))
  })
})
