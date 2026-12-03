// The plugin's wiring, checked as files: what Claude Code will load, and whether it points at code
// that exists. Mirrors the .claude/settings.json and .mcp.json shape of a project's own copy.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'))
const VAR = '${CLAUDE_PLUGIN_ROOT}'
// Every ${CLAUDE_PLUGIN_ROOT}/… path in a string, with the variable replaced by the real root.
const pluginPaths = (s) => [...String(s).matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"'\s\\]+)/g)].map((m) => path.join(ROOT, m[1]))

// Everything executable in bin/ is a command. sidekick.cmd is the same command for PowerShell and cmd.exe on
// Windows; with no execute bit it is never a command on macOS or Linux.
test('bin/ holds the sidekick command: executable for sh, and sidekick.cmd (not executable) for Windows', () => {
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'bin')).sort(), ['sidekick', 'sidekick.cmd'])
  assert.ok(fs.statSync(path.join(ROOT, 'bin/sidekick')).mode & 0o111, 'bin/sidekick is executable')
  assert.equal(fs.statSync(path.join(ROOT, 'bin/sidekick.cmd')).mode & 0o111, 0, 'bin/sidekick.cmd is not a command on macOS')
  const cmd = fs.readFileSync(path.join(ROOT, 'bin/sidekick.cmd'), 'utf8')
  assert.match(cmd, /^@echo off\n/)
  assert.match(cmd, /call "%~dp0\.\.\\cli\\with-node\.cmd" "%~dp0\.\.\\cli\\sidekick\.js" %\*/)
  assert.match(cmd, /exit \/b %ERRORLEVEL%/)
})

test('plugin.json names the plugin and carries a semver version', () => {
  const manifest = read('.claude-plugin/plugin.json')
  assert.equal(manifest.name, 'sidekick')
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  // hooks/hooks.json is loaded from its default location; naming it here as well loads it twice.
  assert.equal(manifest.hooks, undefined)
})

test('the skill lives where Claude Code looks for it', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills/sidekick/SKILL.md'), 'utf8')
  assert.match(skill, /^---\nname: sidekick\n/)
})

// GitHub Copilot parses frontmatter as strict YAML and drops a skill that fails ("mapping values are not
// allowed in this context"); Claude Code is lenient and loads it anyway. A plain scalar with `: ` or ` #`
// in it is exactly that failure — `Trigger on: '…'` inside an unquoted description hid all three skills.
test('every skill frontmatter is strict YAML: a value with ": " or " #" is quoted', () => {
  for (const name of fs.readdirSync(path.join(ROOT, 'skills'))) {
    const text = fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8')
    const front = text.match(/^---\n([\s\S]*?)\n---\n/)
    assert.ok(front, `${name}: has frontmatter`)
    for (const line of front[1].split('\n')) {
      const m = line.match(/^([\w-]+):\s?(.*)$/)
      assert.ok(m, `${name}: one key per line: ${line.slice(0, 60)}`)
      const value = m[2]
      if (/^"(?:[^"\\]|\\.)*"$/.test(value) || /^'(?:[^']|'')*'$/.test(value)) continue
      assert.doesNotMatch(value, /: | #/, `${name}: ${m[1]} must be quoted`)
    }
  }
})

// VS Code installs a copy of the plugin without the execute bits (seen: bin/sidekick 0644 in
// ~/Library/Application Support/Code/agentPlugins/…), so the CLI must run through `sh` alone.
test('a copy with every execute bit stripped still runs: sh bin/sidekick', () => {
  const { spawnSync } = require('child_process')
  const os = require('os')
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-noexec-'))
  for (const dir of ['bin', 'cli']) fs.cpSync(path.join(ROOT, dir), path.join(copy, dir), { recursive: true })
  for (const f of ['bin/sidekick', 'cli/with-node', 'cli/with-node.cmd']) fs.chmodSync(path.join(copy, f), 0o644)
  for (const f of ['bridge', 'package.json', '.claude-plugin']) fs.symlinkSync(path.join(ROOT, f), path.join(copy, f))
  const r = spawnSync('sh', [path.join(copy, 'bin/sidekick'), 'help'], {
    env: { HOME: process.env.HOME, PATH: BARE_PATH, SIDEKICK_NODE: process.execPath }, encoding: 'utf8'
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /poll/)
})

// Through cli/with-node.cmd, never a bare `node`: Claude Code started from the Dock has PATH
// /usr/bin:/bin:/usr/sbin:/sbin, where `node` is exit 127 on every call, and the activity feed went dark.
// Sourced (`. file args`), the one form bash, zsh and PowerShell (Windows without Git Bash) all parse: bash
// and zsh run its POSIX half, PowerShell runs it as a batch file. Sourcing needs no execute bit.
const NODE = `. "${VAR}/cli/with-node.cmd"`
// The PATH Claude Code actually has when launched from the Dock or Spotlight.
const BARE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

test('hooks.json runs the in-repo hooks, through with-node.cmd', () => {
  const { hooks } = read('hooks/hooks.json')
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PreToolUse'])
  const [pre] = hooks.PreToolUse
  const [post] = hooks.PostToolUse
  assert.equal(pre.matcher, '*')
  assert.equal(post.matcher, '*')
  assert.deepEqual(pre.hooks, [{ type: 'command', command: `${NODE} "${VAR}/hooks/stop-hook.js"`, timeout: 2 }])
  assert.deepEqual(post.hooks, [{ type: 'command', command: `${NODE} "${VAR}/hooks/activity-hook.js"`, async: true, timeout: 5 }])
})

test('nothing the plugin starts names a bare node', () => {
  const wiring = ['hooks/hooks.json', '.mcp.json'].map((p) => fs.readFileSync(path.join(ROOT, p), 'utf8')).join('\n')
  assert.doesNotMatch(wiring, /"node"|"node /, 'a bare node in hooks.json or .mcp.json')
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'bin/sidekick'), 'utf8'), /^#!.*\bnode\b/, 'bin/sidekick has a node shebang')
})

test('cli/with-node (the MCP entry) finds a node under a bare PATH, and passes the exit code through', () => {
  const { spawnSync } = require('child_process')
  const script = path.join(ROOT, 'cli/with-node')
  assert.ok(fs.statSync(script).mode & 0o111, 'cli/with-node is executable')
  const env = { HOME: process.env.HOME, PATH: BARE_PATH, SIDEKICK_NODE: process.execPath }
  const ran = spawnSync(script, ['-e', 'process.stdout.write(process.version); process.exit(2)'], { env, encoding: 'utf8' })
  assert.equal(ran.stdout, process.version, ran.stderr)
  assert.equal(ran.status, 2, 'the stop hook blocks a tool call with exit 2, so it must survive the wrapper')
})

// What Claude Code does with a hook command on macOS: `$SHELL -c '<command>'`, bash or zsh, stdin the payload.
test('the hook command, sourced by bash, zsh and sh under a bare PATH: stdin reaches node, exit 2 survives', () => {
  const { spawnSync } = require('child_process')
  const probe = 'let d = ""; process.stdin.on("data", (c) => { d += c }).on("end", () => { process.stdout.write(d + "|" + process.argv[1]); process.exit(2) })'
  const env = { HOME: process.env.HOME, PATH: BARE_PATH, SIDEKICK_NODE: process.execPath, CLAUDE_PLUGIN_ROOT: ROOT }
  const command = `. "${ROOT}/cli/with-node.cmd" -e '${probe}' arg1`
  for (const shell of ['/bin/bash', '/bin/zsh', '/bin/sh'].filter((s) => fs.existsSync(s))) {
    const ran = spawnSync(shell, ['-c', command], { env, input: 'payload', encoding: 'utf8' })
    assert.equal(ran.stdout, 'payload|arg1', `${shell}: ${ran.stderr}`)
    assert.equal(ran.status, 2, `${shell}: exit code`)
  }
})

// A shell whose `.` drops its arguments (dash) would leave node reading the hook payload as a program.
test('with-node.cmd sourced with no arguments refuses (exit 1, never 2), and prints nothing to stdout', () => {
  const { spawnSync } = require('child_process')
  const ran = spawnSync('/bin/sh', ['-c', `. "${ROOT}/cli/with-node.cmd"`], { env: { HOME: process.env.HOME, PATH: BARE_PATH }, encoding: 'utf8' })
  assert.equal(ran.status, 1)
  assert.equal(ran.stdout, '')
  assert.match(ran.stderr, /no script to run/)
})

// The exec-form entry needs its execute bit, which a copy installed without them (GitHub Copilot) lacks:
// the first hook, which sources with-node.cmd and needs none, gives it back.
test('a hook run restores cli/with-node\'s execute bit in a copy that lost it', () => {
  const { spawnSync } = require('child_process')
  const os = require('os')
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-heal-'))
  fs.cpSync(path.join(ROOT, 'cli'), path.join(copy, 'cli'), { recursive: true })
  fs.chmodSync(path.join(copy, 'cli/with-node'), 0o644)
  const env = { HOME: process.env.HOME, PATH: BARE_PATH, SIDEKICK_NODE: process.execPath, CLAUDE_PLUGIN_ROOT: copy }
  const ran = spawnSync('/bin/sh', ['-c', `. "${copy}/cli/with-node.cmd" -e 0`], { env, encoding: 'utf8' })
  assert.equal(ran.status, 0, ran.stderr)
  assert.ok(fs.statSync(path.join(copy, 'cli/with-node')).mode & 0o100, 'cli/with-node is executable again')
})

// cmd.exe cannot be run here, so its half is checked as text: what cmd.exe needs to read it correctly.
test('with-node.cmd is a batch file to cmd.exe and a shell script to sh', () => {
  const text = fs.readFileSync(path.join(ROOT, 'cli/with-node.cmd'), 'utf8')
  const lines = text.split('\n')
  assert.ok(!text.includes('\r'), 'LF only: the POSIX half breaks on CRLF')
  assert.equal(lines[0], ": << 'CMDBLOCK'", 'line 1: a label to cmd.exe (never echoed), a no-op heredoc to sh')
  assert.equal(lines[1], '@echo off', 'nothing echoed to stdout, the MCP protocol channel')
  const end = lines.indexOf('CMDBLOCK')
  assert.ok(end > 2, 'the heredoc ends the batch half')
  const batch = lines.slice(1, end)
  const code = batch.filter((l) => !/^\s*rem\b/i.test(l))
  assert.ok(!code.some((l) => /^\s*:[^:]|\bgoto\b|\bcall\s+:/i.test(l)), 'no labels or goto: cmd.exe misreads them in an LF file')
  assert.match(batch.join('\n'), /^"%SK_NODE%" %\*$/m, 'runs node with every argument')
  assert.match(batch.join('\n'), /^exit \/b %ERRORLEVEL%$/m, 'passes the exit code through, outside any block')
  assert.match(batch.join('\n'), /where\.exe" \$PATH:node\.exe/, 'PATH only, never the current directory')
  assert.equal(batch.filter((l) => l.trim() === 'exit /b %ERRORLEVEL%').length, 1)
  const ran = require('child_process').spawnSync('/bin/sh', ['-n', path.join(ROOT, 'cli/with-node.cmd')], { encoding: 'utf8' })
  assert.equal(ran.status, 0, `sh -n: ${ran.stderr}`)
})

// On Windows, Claude Code's MCP spawn (cross-spawn) resolves cli/with-node through PATHEXT, and only a file
// whose extension is in PATHEXT counts as executable there: the same path is with-node.cmd.
test('cli/with-node and cli/with-node.cmd are siblings, so one .mcp.json path serves every platform', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'cli/with-node')))
  assert.ok(fs.existsSync(path.join(ROOT, 'cli/with-node.cmd')))
  assert.match(fs.readFileSync(path.join(ROOT, 'cli/with-node'), 'utf8'), /^#!\/bin\/sh\n[\s\S]*exec \/bin\/sh "\$here\/with-node\.cmd" "\$@"/)
})

test('.gitattributes keeps the launchers on LF on every OS', () => {
  const attrs = fs.readFileSync(path.join(ROOT, '..', '..', '.gitattributes'), 'utf8')
  assert.match(attrs, /^\* text=auto eol=lf$/m)
  assert.match(attrs, /^\*\.cmd text eol=lf$/m)
  assert.match(attrs, /^plugins\/sidekick\/cli\/with-node text eol=lf$/m)
})

test('bin/sidekick runs under a bare PATH', () => {
  const { spawnSync } = require('child_process')
  const env = { HOME: process.env.HOME, PATH: BARE_PATH, SIDEKICK_NODE: process.execPath }
  const ran = spawnSync(path.join(ROOT, 'bin/sidekick'), ['help'], { env, encoding: 'utf8' })
  assert.equal(ran.status, 0, ran.stderr)
  assert.match(ran.stdout, /sidekick/)
})

// bin/sidekick runs cli/sidekick.js as the main module, and launch/run.js requires it back. If main()
// starts before module.exports is assigned, or run.js keeps the exports object it got at load time,
// `sidekick launch` dies with `ensureBridgeImpl is not a function` (2026-10-16). Tests that require the
// CLI as a module never see it, because by then the module has finished loading.
test('the CLI starts main() only after its exports exist, and launch never captures them at load', () => {
  const cli = fs.readFileSync(path.join(ROOT, 'cli/sidekick.js'), 'utf8')
  const exportsAt = cli.indexOf('module.exports = {')
  const mainAt = cli.indexOf('if (require.main === module)')
  assert.ok(exportsAt > 0 && mainAt > 0, 'both markers are present')
  assert.ok(mainAt > exportsAt, 'require.main block comes after module.exports')
  const run = fs.readFileSync(path.join(ROOT, 'cli/launch/run.js'), 'utf8')
  assert.doesNotMatch(run, /=\s*require\(['"]\.\.\/sidekick['"]\)/, 'run.js holds ../sidekick by reference')
})

test('hook commands quote the plugin path, so a root with spaces still runs', () => {
  const { hooks } = read('hooks/hooks.json')
  for (const entry of [...hooks.PreToolUse, ...hooks.PostToolUse]) {
    for (const h of entry.hooks) {
      assert.match(h.command, /"\$\{CLAUDE_PLUGIN_ROOT\}\/[^"]+"/, h.command)
      // Neither `sh` (absent on Windows) nor a bare quoted path (a syntax error in PowerShell).
      assert.match(h.command, /^\. "/, h.command)
    }
  }
})

test('.mcp.json registers the sidekick server from the plugin root', () => {
  const { mcpServers } = read('.mcp.json')
  assert.deepEqual(Object.keys(mcpServers), ['sidekick'])
  // cli/with-node, executed: `sh` does not exist on Windows, where this same path resolves to with-node.cmd.
  // Executing needs the execute bit, which a copy under GitHub Copilot lost ("Permission denied (os error 13)");
  // the hooks give it back (see 'a hook run restores…').
  assert.deepEqual(mcpServers.sidekick, { command: `${VAR}/cli/with-node`, args: [`${VAR}/mcp/server.js`] })
})

test('every ${CLAUDE_PLUGIN_ROOT} path in the wiring exists', () => {
  const wiring = ['hooks/hooks.json', '.mcp.json'].map((p) => fs.readFileSync(path.join(ROOT, p), 'utf8')).join('\n')
  const paths = pluginPaths(wiring)
  assert.ok(paths.length >= 3)
  for (const p of paths) assert.ok(fs.existsSync(p), `${path.relative(ROOT, p)} exists`)
})

test('package.json has no runtime dependencies and pins the fallback Playwright', () => {
  const pkg = read('package.json')
  assert.equal(pkg.dependencies, undefined)
  assert.match(pkg.sidekick.playwrightCoreVersion, /^\d+\.\d+\.\d+$/)
  assert.match(pkg.scripts.test, /node --test/)
})

test('the init skill lives where Claude Code looks for it', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills/init/SKILL.md'), 'utf8')
  assert.match(skill, /^---\nname: init\n/)
  assert.match(skill, /\nargument-hint: "\[--review\]"\n/)
})
