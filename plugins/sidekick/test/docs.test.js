// What the docs tell people to do, checked against what is true after Plan 1. An agent follows
// SKILL.md literally and a teammate follows the README literally, so a wrong path or a premature
// install instruction is a behaviour bug, not a typo.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const section = (md, heading) => {
  const start = md.indexOf(`\n## ${heading}\n`)
  assert.ok(start >= 0, `## ${heading} exists`)
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start, next < 0 ? undefined : next)
}

// ~/.claude-devchat is the in-repo dev-chat copy's live state until the cutover; an agent reading
// it from the plugin would be reading someone else's transcript and evidence.
test("SKILL.md points at the plugin's state dir, never the in-repo copy's", () => {
  const lines = read('skills/sidekick/SKILL.md').split('\n')
  const stale = lines.map((l, i) => [i + 1, l]).filter(([, l]) => l.includes('~/.claude-devchat'))
  assert.deepEqual(stale, [])
})

// Spec §4.5: since Plan 4 the hooks send their cwd and the bridge ignores another project's, so the
// plugin can be enabled everywhere. The README says how, and says how much each tool call pays.
test('README lets people enable the plugin everywhere, and gives the hook cost', () => {
  const install = section(read('README.md'), 'Install')
  assert.match(install, /"sidekick@sidekick":\s*true/)
  assert.match(install, /claude plugin marketplace add/)
  assert.match(install, /\d+(\.\d+)? ms/, 'the measured stop-hook cost')
})

test('SKILL.md documents the flags the CLI has had all along', () => {
  const md = read('skills/sidekick/SKILL.md')
  for (const flag of ['poll --timeout', 'run --analyze', 'run --review-file', 'run --run']) assert.ok(md.includes(flag), flag)
})

test('SKILL.md says a launch clears the transcript unless --keep-chat, and that hooks load at session start', () => {
  const md = read('skills/sidekick/SKILL.md')
  assert.match(md, /`sidekick launch` calls for you before the browser opens, unless you pass `--keep-chat`/)
  assert.match(md, /Plugin hooks load at session start/)
})

// Spec §17.2 item 7: a teammate pastes the README's Next.js config as written, so it must load as written.
test("README's Next.js .sidekick/config.js is valid as written", () => {
  const md = section(read('README.md'), 'Next.js projects')
  const code = (md.match(/```js\n([\s\S]*?)```/) || [])[1]
  assert.ok(code, 'the section has a js block')
  const mod = { exports: {} }
  new Function('module', code)(mod)
  const session = require('../cli/launch/config').resolveSession({ projectRoot: '/tmp/next-app', config: mod.exports })
  assert.equal(session.url, 'http://localhost:3000/')
  assert.equal(session.devServer.command, 'npm run dev')
  assert.equal(session.devServer.readyUrl, 'http://localhost:3000/')
  assert.deepEqual(session.page.serverGlobals, ['__NEXT_DATA__'])
})

// Plan 7: a teammate's first launch downloads a browser, and a maintainer bumps the pin. Both are in the README.
test('README says the first launch installs Sidekick\'s own browser, and how to bump the pin', () => {
  const install = section(read('README.md'), 'Install')
  assert.match(install, /sidekick setup-browser/)
  assert.match(install, /HTTPS_PROXY/)
  assert.match(install, /never uses the project's Playwright/)
  const develop = section(read('README.md'), 'Develop')
  assert.match(develop, /playwrightCoreVersion/)
  assert.match(develop, /verify\/capture-act-errors\.js/)
})

// Spec §6.8, D10, D11: quick by default, at most three questions, and the first message names --review.
test('the init skill is quick by default and always names /sidekick:init --review', () => {
  const md = read('skills/init/SKILL.md')
  assert.match(md, /Want to go through every setting yourself\? Run `\/sidekick:init --review`\./)
  assert.match(md, /0–3 questions/)
  for (const flag of ['--scan --json', '--write', '--update', '--suggest', '--skeleton', '--fields', '--app']) assert.ok(md.includes(flag), flag)
  for (const rule of ['Never run git', "Never edit the app's code", 'never in the repo']) assert.ok(md.includes(rule), rule)
})

// Launch refuses a probe path with no file behind it (`probe not found`), so every way init adds a repo
// probe writes the file first: a first run, a re-run on a file init wrote, a hand-written file, review mode.
test('the init skill writes a repo probe before any config names it, on a first run and on re-runs', () => {
  const md = read('skills/init/SKILL.md')
  const probes = section(md, '8. Writing a probe the user asked for')
  assert.ok(probes.includes('sidekick init --skeleton <kebab-name> --keys <a,b,c>'))
  assert.match(probes, /before any config names it/)
  assert.match(probes, /probe not found/)
  for (const heading of ['3. On `ok`: write', '5. Re-run, a file init wrote (one reply)', '6. A hand-written file (one reply)', '7. Review mode (`/sidekick:init --review`, "walk me through it")']) {
    assert.match(section(md, heading), /§8/, heading)
  }
  const handWritten = section(md, '6. A hand-written file (one reply)')
  assert.ok(handWritten.indexOf('§8') < handWritten.indexOf('without `--dry-run`'), 'the probe is written before --suggest runs for real')
})

test('README says how to set a repo up, and SKILL.md points a repo with no config at /sidekick:init', () => {
  const setup = section(read('README.md'), 'Set up a repo')
  for (const s of ['/sidekick:init', '--review', "'sidekick:<name>'", '--eject', 'config.suggested.js']) assert.ok(setup.includes(s), s)
  assert.match(read('skills/sidekick/SKILL.md'), /No `\.sidekick\/config\.js` in this repo yet\? `\/sidekick:init` sets it up/)
})

test('plugin.json is 0.41.0, the extension 0.34.0', () => {
  assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).version, '0.41.0')
  assert.equal(JSON.parse(read('extension/manifest.json')).version, '0.34.0')
})

// Plan 21: a folder run as one zip, investigated failed first, one finding per failed test.
test('the skills document a folder run\'s zip, investigate on it, and one --analyze per failed test', () => {
  const md = read('skills/sidekick/SKILL.md')
  for (const s of ['run --download <batchId>', 'investigate --run <batchId>', '--test', 'Why did these fail?', '⤓ All']) assert.ok(md.includes(s), s)
  assert.match(md, /one `run --analyze <runId> --text` per failed test/)
  const inv = read('skills/investigate/SKILL.md')
  for (const s of ['folder-run zip', '--test', 'failed first', '--run batch_', '*-run-*.zip']) assert.ok(inv.includes(s), s)
})

// Plan 20: folders, sharing and the folder run. Deleting recordings, replacing them and confirming a
// change stay the user's: the agent asks in chat first.
test('the skill documents folders, sharing and the folder run, and what the agent asks first', () => {
  const md = read('skills/sidekick/SKILL.md')
  const part = section(md, 'Folders: recordings together, shared, run as one')
  for (const s of ['--new-folder', '--rename-folder', '--delete-folder', '--with-recordings', '--move', '--to-top', '--order', '--download-folder',
    '--download', '--replace', '--keep-both', 'run --folder', '--inputs', '--report <batchId>', 'legacy', 'recording and its reference images']) {
    assert.ok(part.includes(s), s)
  }
  assert.match(part, /Never add `--with-recordings` without the user's yes in chat/)
  assert.match(part, /ask the user in chat:\s+Replace [\s\S]*? or\s+Keep both/)
  assert.match(part, /never pass `--confirm`/)
  // Both command tables (the one under Commands, and Recording and replay's) carry the new flags.
  const commands = section(md, 'Commands')
  assert.equal((commands.match(/`record --list`[^\n]*--new-folder/g) || []).length, 2)
  assert.equal((commands.match(/`run '<name>'`[^\n]*--folder/g) || []).length, 2)
})

// Plan 19: rows. The agent runs several with --rows after replying with the exact rows, and the
// confirmation stays the user's.
test('the skill documents rows: --rows, --report <batchId>, the exact rows first, never --confirm', () => {
  const md = read('skills/sidekick/SKILL.md')
  const part = section(md, 'Inputs: which board or todo a run acts on')
  for (const s of ['--rows', '--report <batchId>', 'Run table', 'exact rows', '--var and --rows', 'Stop stops the batch', 'one signed-in browser']) {
    assert.ok(part.includes(s), s)
  }
  assert.match(part, /never pass `--confirm`|`--confirm` is the user's, never yours/)
  assert.match(section(md, 'Commands'), /--rows/)
  assert.match(read('README.md'), /--rows/)
})

// Plan 13: the agent reads calls through `sidekick run`, never a HAR file (HAR spec §4), so the skill says so.
test('the skill documents sidekick har, and that the agent never reads a HAR file', () => {
  const md = read('skills/sidekick/SKILL.md')
  assert.ok(section(md, 'Commands').includes('| `har [--since <n>s'), 'har is in the command table')
  const part = section(md, 'HAR: the network as a file')
  for (const s of ['sidekick har', 'Download HAR', 'network.har', 'never read', 'run --report', '--responses', '[dropped]', 'action-0']) {
    assert.ok(part.includes(s), s)
  }
  const arch = section(md, 'Architecture, briefly')
  for (const s of ['bridge/har.js', 'bridge/har-redact.js', 'bridge/route-timing.js', 'extension/session-actions.js']) assert.ok(arch.includes(s), s)
  assert.match(read('README.md'), /sidekick har/)
})

// Variables and conditional checkpoints (Plan 10): the agent reads their reports, so the skill has to
// say what n/a, inconclusive and a trace mean, and that a note on an n/a checkpoint is not for review.
test('the skill explains variables, rule checkpoints and how to read their reports', () => {
  const part = section(read('skills/sidekick/SKILL.md'), 'Variables and conditional checkpoints')
  for (const s of ['{x} Variable', '✓ Checkpoint', 'when / then / otherwise', 'any item', 'n/a', 'inconclusive',
    'not applicable', 'trace', 'not for review', "couldn't read"]) assert.ok(part.includes(s), s)
  assert.match(read('README.md'), /variables/i)
})

// sidekick kill (Plan 9): the skill must end its loop on the ended line, or it would poll again.
test('the skill says how to end a session and what the ended line means', () => {
  const skill = read('skills/sidekick/SKILL.md')
  const ending = section(skill, 'Ending a session')
  assert.ok(ending.includes('sidekick kill'))
  assert.ok(ending.includes('session ended by `sidekick kill` — stop polling'))
  assert.match(ending, /don't (re-run|run) .*poll/i)
  assert.ok(ending.includes('sidekick stop'))
  assert.match(skill, /\n\| `kill` \|/)
  assert.ok(section(read('README.md'), 'Install').includes('sidekick kill'))
})

// Plan 11: the agent reads card rows and "ignored" in a for-each report, and must know the exported spec
// stops at the first failing card while replay reports every card (ruling 11).
test('SKILL.md explains for-each checks, their report rows and the export difference', () => {
  const skill = read('skills/sidekick/SKILL.md')
  assert.match(skill, /## "For each" list checks/)
  assert.match(skill, /no card \(ignored\)/)
  assert.match(skill, /hidden card/)
  assert.match(skill, /stops at the first failing card/)
})

// Plan 14: session replay is always on; the skill says how to turn it off, what an export holds, and that
// the agent reads an export's summary.md but never its replay/ (rrweb events are for the player).
test('the skill documents session replay, session-export and run --download', () => {
  const md = read('skills/sidekick/SKILL.md')
  const commands = section(md, 'Commands')
  assert.ok(commands.includes('| `session-export'), 'session-export is in the command table')
  assert.ok(commands.includes('run --download'), 'run --download is in the command table')
  const part = section(md, 'Session replay')
  for (const s of ['always on', 'replay.enabled: false', 'replay.mask', 'replay.block', 'Export session', 'sidekick session-export',
    'summary.md', 'replay/', 'never read', 'gap']) {
    assert.ok(part.includes(s), s)
  }
  const arch = section(md, 'Architecture, briefly')
  for (const s of ['extension/replay-record.js', 'extension/replay-link.js', 'bridge/replay-store.js', 'bridge/console-log.js', 'bridge/bundle.js']) {
    assert.ok(arch.includes(s), s)
  }
  assert.match(read('README.md'), /sidekick session-export/)
})

// Plan 15: people open an export in the player. The README says where it is and how it's rebuilt,
// and the skill can point a person at it.
test('README and the skill say where the replay player is and how it is built', () => {
  const player = section(read('README.md'), 'Player')
  for (const s of ['vendor/player.html', 'npm run build', 'player/README.md', 'Nothing is uploaded']) assert.ok(player.includes(s), s)
  assert.ok(section(read('skills/sidekick/SKILL.md'), 'Session replay').includes('vendor/player.html'), 'the skill names the player')
})

// Plan 15b: the player resizes, inspects, and shows the app's fonts from the zip.
test('the Player section names Inspect, resizing and the fonts; the player README says fonts come from the zip', (t) => {
  const player = section(read('README.md'), 'Player')
  for (const s of ['Inspect', 'Elements', 'drag', 'fonts']) assert.ok(player.includes(s), s)
  const file = path.join(ROOT, '..', '..', 'player', 'README.md')
  if (!fs.existsSync(file)) { t.skip('no player/ folder beside the plugin'); return }
  const md = fs.readFileSync(file, 'utf8')
  assert.ok(section(md, 'Nothing leaves the tab').includes('replay/fonts'), 'fonts come from the zip')
  assert.ok(section(md, 'Inspect').includes('pointer-events: none'), 'why DevTools only finds the iframe')
})

// Plan 16a: an export is read a little at a time with `sidekick investigate`, never by opening replay/ or the
// HAR; a live problem starts from `sidekick context` and falls back to a session export.
test('the investigate skill: starts with the index, pulls details, checks the commit, and never reads replay/ or network.har', () => {
  const md = read('skills/investigate/SKILL.md')
  const front = md.slice(0, md.indexOf('\n---', 4))
  assert.match(front, /\nname: investigate\n/)
  assert.match(front, /\nargument-hint: .*zip/)
  for (const s of ['sidekick investigate', '--problem', '--call', '--console --around', 'manifest.app.commit', 'git rev-parse HEAD',
    '~/Downloads', 'replay/', 'network.har', 'sidekick record --import', 'superpowers:systematic-debugging']) {
    assert.ok(md.includes(s), s)
  }
})

test('the sidekick skill sends live problems to context first, then session-export + investigate', () => {
  const md = read('skills/sidekick/SKILL.md')
  for (const s of ['sidekick session-export', 'sidekick investigate', 'full page load', 'last 50', '/sidekick:investigate']) assert.ok(md.includes(s), s)
  assert.ok(section(md, 'Commands').includes('| `investigate'), 'investigate is in the command table')
  assert.ok(!section(md, 'Session replay').includes('read its `summary.md`'), 'an export goes to /sidekick:investigate now')
  const readme = section(read('README.md'), 'Investigating an export')
  for (const s of ['sidekick investigate', '📎', '/sidekick:investigate', '--run']) assert.ok(readme.includes(s), s)
})
