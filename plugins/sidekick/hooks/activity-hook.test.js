// Unit tests for the PostToolUse hook.
//
// Two things matter here and they are both about restraint rather than behaviour: the summary must
// be short enough to read in a 420px panel, and it must never carry tool payloads. The hook runs on
// every tool call the agent makes, so a leak here would be a leak everywhere.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { execFile } = require('child_process')

const { describe: summarise } = require('./activity-hook')
const HOOK = path.join(__dirname, 'activity-hook.js')

test('file operations report the basename, not the whole path', () => {
  assert.equal(
    summarise('Edit', { file_path: '/Users/x/repo/app/src/features/TodoCard.js' }),
    'TodoCard.js',
    'the leaf is the informative part; a full path just truncates the panel'
  )
  assert.equal(summarise('Read', { file_path: 'a/b/c/styles.js' }), 'styles.js')
  assert.equal(summarise('NotebookEdit', { notebook_path: '/x/y/analysis.ipynb' }), 'analysis.ipynb')
})

test('a bash command reports its head, capped', () => {
  assert.equal(summarise('Bash', { command: 'npm test' }), 'npm test')
  assert.equal(summarise('Bash', { command: '  git   status  ' }), 'git status',
    'whitespace is collapsed so the panel line stays tidy')
  const long = summarise('Bash', { command: 'x'.repeat(200) })
  assert.ok(long.length <= 61, `expected a capped string, got ${long.length} chars`)
  assert.match(long, /…$/)
})

test('a search reports the pattern and where it looked', () => {
  assert.equal(summarise('Grep', { pattern: 'padding', path: '/x/app/src/components' }),
    '"padding" in components')
  assert.equal(summarise('Grep', { pattern: 'padding' }), '"padding"')
})

test('a fetch reports only the host — never the path or query string', () => {
  assert.equal(
    summarise('WebFetch', { url: 'https://api.example.com/v1/users?token=SECRET&id=42' }),
    'api.example.com',
    'query strings routinely carry tokens; the host is all the panel needs'
  )
  assert.equal(summarise('WebFetch', { url: 'not a url' }), '',
    'an unparseable url yields nothing rather than the raw string')
})

test('file contents are never included, even though they are in tool_input', () => {
  const summary = summarise('Write', {
    file_path: '/x/secrets.js',
    content: 'const API_KEY = "sk-live-abcdef123456"'
  })
  assert.equal(summary, 'secrets.js')
  assert.ok(!summary.includes('sk-live'), 'tool payloads must not reach the bridge')
})

test('an unrecognised tool yields an empty target rather than guessing', () => {
  assert.equal(summarise('SomeFutureTool', { unexpected: 'shape' }), '')
  assert.equal(summarise('Whatever', undefined), '')
  assert.equal(summarise('Whatever', null), '')
})

// The hook's contract with the harness: exit 0, always. Anything else surfaces as a hook failure on
// an unrelated tool call.
const run = (stdin) => new Promise((resolve) => {
  const child = execFile(process.execPath, [HOOK],
    { env: { ...process.env, SIDEKICK_PORT: '4999' }, timeout: 10000 }, // 4999: nothing listening
    (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, stdout, stderr }))
  child.stdin.end(stdin)
})

test('exits 0 when no bridge is listening', async () => {
  const { code, stderr } = await run('{"tool_name":"Edit","tool_input":{"file_path":"/x/a.js"}}')
  assert.equal(code, 0)
  assert.equal(stderr, '', 'a missing bridge is the normal case, not an error to report')
})

test('exits 0 on malformed JSON', async () => {
  assert.equal((await run('this is not json')).code, 0)
})

test('exits 0 on empty input', async () => {
  assert.equal((await run('')).code, 0)
})

test('exits 0 when the payload has no tool name', async () => {
  assert.equal((await run('{"tool_input":{"file_path":"/x/a.js"}}')).code, 0)
})

test('prints nothing to stdout — hook stdout can be interpreted as JSON control output', async () => {
  const { stdout } = await run('{"tool_name":"Read","tool_input":{"file_path":"/x/a.js"}}')
  assert.equal(stdout, '')
})

// ---- the feed had to say more than a tool name ---------------------------------------------------

const { detailOf, summariseResult, stripLeadingCd, clamp, DETAIL_LIMIT, RESULT_LIMIT } = require('./activity-hook')

const REPO_CD = "cd '/Users/me/projects/todo-app' && "

// The defect that made the whole feed useless: `target` is the first 60 characters of the command,
// and the `cd` prefix alone is longer than that, so every Bash row in this repo rendered as the same
// string. Nobody could tell a test run from a git log.
test('the cd prefix is stripped, so Bash rows are distinguishable', () => {
  assert.equal(stripLeadingCd(`${REPO_CD}npm test`), 'npm test')
  assert.equal(stripLeadingCd('cd /tmp && ls -la'), 'ls -la')
  assert.equal(stripLeadingCd('cd "a b" ; echo hi'), 'echo hi')
  assert.equal(summarise('Bash', { command: `${REPO_CD}git status` }), 'git status')
  assert.notEqual(
    summarise('Bash', { command: `${REPO_CD}npm test` }),
    summarise('Bash', { command: `${REPO_CD}git log` }),
    'two different commands must not render as the same row'
  )
})

test('a command that does not start with cd is untouched', () => {
  assert.equal(stripLeadingCd('npm test'), 'npm test')
  assert.equal(stripLeadingCd('cdk deploy'), 'cdk deploy', 'cdk is not cd')
  assert.equal(stripLeadingCd('echo cd /tmp'), 'echo cd /tmp', 'only a leading cd counts')
})

test('detailOf carries the full command, not a 60-char head', () => {
  const long = `${REPO_CD}node --test bridge/*.test.js bin/*.test.js extension/*.test.js | tail -20`
  const detail = detailOf('Bash', { command: long })
  assert.match(detail, /extension\/\*\.test\.js/, 'the informative end of the command survives')
  assert.ok(!detail.startsWith('cd '), 'still no cd prefix')
})

test('detailOf reports edits as a diff stat, never as content', () => {
  const detail = detailOf('Edit', {
    file_path: 'app/src/TodoCard.js',
    old_string: 'const a = 1\nconst b = 2',
    new_string: 'const a = 1\nconst b = 3\nconst c = 4'
  })
  assert.equal(detail, 'app/src/TodoCard.js  −2 +3')
  assert.doesNotMatch(detail, /const/, 'the replacement text itself must not travel')
})

test('detailOf reports a write as a line count, never as the file body', () => {
  const detail = detailOf('Write', { file_path: 'secrets.js', content: 'a\nb\nc\nd' })
  assert.equal(detail, 'secrets.js (4 lines)')
  assert.doesNotMatch(detail, /\ba\b/, 'file content must not travel')
})

test('every detail is bounded, however large the input', () => {
  const huge = detailOf('Bash', { command: 'x'.repeat(50000) })
  assert.ok(huge.length <= DETAIL_LIMIT + 1, `detail was ${huge.length}`)
})

test('summariseResult reaches for the human-readable part of any response shape', () => {
  assert.equal(summariseResult('plain string'), 'plain string')
  assert.equal(summariseResult({ stdout: '80 pass\n', stderr: '' }), '80 pass')
  assert.equal(summariseResult({ stdout: '', stderr: 'boom' }), 'boom')
  assert.equal(summariseResult({ content: ' text ' }), 'text')
  assert.equal(summariseResult([1, 2, 3]), '3 result(s)')
  assert.equal(summariseResult(null), '')
})

// A command that prints nothing has succeeded. An empty row would read as "no result recorded",
// which is the same thing the panel says when the recorder genuinely lost something.
test('a silent command says so rather than rendering blank', () => {
  assert.equal(summariseResult({ stdout: '', stderr: '' }), '(no output)')
})

test('an interrupted command is labelled', () => {
  assert.match(summariseResult({ stdout: 'partial', interrupted: true }), /^\[interrupted]/)
})

test('a structured result is flattened to scalars, dropping nested payloads', () => {
  const out = summariseResult({
    filePath: '/a/b.js',
    additions: 3,
    structuredPatch: [{ lines: ['a hundred lines of diff'] }]
  })
  assert.match(out, /filePath: \/a\/b\.js/)
  assert.match(out, /additions: 3/)
  assert.doesNotMatch(out, /hundred/, 'nested objects are skipped, not serialised')
})

test('results are bounded too', () => {
  const out = clamp(summariseResult({ stdout: 'y'.repeat(50000) }), RESULT_LIMIT)
  assert.ok(out.length <= RESULT_LIMIT + 1, `result was ${out.length}`)
})

// The hook stays a dumb forwarder — redaction is the bridge's job, on arrival. This asserts the
// division of labour rather than the redaction itself, so nobody "helpfully" adds a require here and
// slows down every tool call in the session.
test('the hook requires nothing from the rest of the skill', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'activity-hook.js'), 'utf8')
  const requires = [...src.matchAll(/require\((['"])(.+?)\1\)/g)].map((m) => m[2])
  assert.deepEqual(requires.filter((r) => r.startsWith('.')), [],
    'a relative require here would load bridge code on every tool call in the session')
})

const { shortTool } = require('./activity-hook')

test('dev-chat MCP tools get a short name and a readable target', () => {
  assert.equal(shortTool('mcp__dev-chat__devchat_click'), 'sidekick_click')
  assert.equal(shortTool('Bash'), 'Bash')
  assert.equal(summarise('mcp__dev-chat__devchat_click', { target: 'e12', why: 'Open the board details for the 507 repro' }),
    'e12 · Open the board details for the 507 repro')
  assert.equal(summarise('mcp__dev-chat__devchat_navigate', { url: 'http://local.todoapp.test:3000/en/app', why: 'go' }),
    'http://local.todoapp.test:3000/en/app · go', 'the whole app URL, not just the host')
  assert.equal(summarise('mcp__dev-chat__devchat_do', { steps: [{}, {}, {}], why: 'pay' }), '3 steps · pay')
  assert.equal(summarise('mcp__dev-chat__devchat_eval', { expression: 'document.title' }), 'document.title')
  assert.equal(summarise('mcp__dev-chat__devchat_press', { key: 'Enter', target: 'e4', why: 'submit' }), 'Enter in e4 · submit')
  assert.equal(summarise('mcp__dev-chat__devchat_snapshot', {}), 'page')
})

test('the expanded row for a dev-chat tool is its arguments, bounded', () => {
  const detail = detailOf('mcp__dev-chat__devchat_type', { target: 'e4', text: '2026', why: 'fill' })
  assert.equal(detail, '{"target":"e4","text":"2026","why":"fill"}')
  assert.ok(detailOf('mcp__dev-chat__devchat_eval', { expression: 'x'.repeat(5000) }).length <= 700)
})

// From the plugin, Claude Code names the tools mcp__plugin_sidekick_sidekick__sidekick_<verb>. The
// in-repo copy named them mcp__dev-chat__devchat_<verb>. Both must read the same in the panel, keyed
// on the verb, so the feed doesn't change shape across the cutover.
test('old and new Sidekick tool names summarise identically', () => {
  const { isSidekickTool } = require('./activity-hook')
  const cases = [
    ['click', { target: 'e12', why: 'Open the board details for the 507 repro' }],
    ['navigate', { url: 'http://local.todoapp.test:3000/en/app', why: 'go' }],
    ['do', { steps: [{}, {}, {}], why: 'pay' }],
    ['eval', { expression: 'document.title' }],
    ['press', { key: 'Enter', target: 'e4', why: 'submit' }],
    ['snapshot', {}]
  ]
  for (const [verb, input] of cases) {
    const old = `mcp__dev-chat__devchat_${verb}`
    const plugin = `mcp__plugin_sidekick_sidekick__sidekick_${verb}`
    assert.equal(shortTool(old), `sidekick_${verb}`)
    assert.equal(shortTool(plugin), `sidekick_${verb}`)
    assert.equal(summarise(plugin, input), summarise(old, input), verb)
    assert.equal(detailOf(plugin, input), detailOf(old, input), verb)
    assert.equal(isSidekickTool(plugin), true)
    assert.equal(isSidekickTool(old), true)
  }
  assert.equal(summarise('mcp__plugin_sidekick_sidekick__sidekick_navigate', { url: 'http://x.test/a', why: 'go' }),
    'http://x.test/a · go', 'navigate keeps the whole URL')
  assert.equal(isSidekickTool('mcp__plugin_other_sidekick__sidekick_click'), false, 'another plugin is not ours')
  assert.equal(shortTool('Bash'), 'Bash')
})

test('the activity post carries the payload cwd', async (t) => {
  const http = require('http')
  let body = null
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => { body = JSON.parse(raw); res.end() })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  await new Promise((resolve) => {
    const child = execFile(process.execPath, [HOOK], { env: { ...process.env, SIDEKICK_PORT: String(server.address().port) }, timeout: 10000 }, resolve)
    child.stdin.end(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/w/a.js' }, cwd: '/work/a' }))
  })
  assert.equal(body.cwd, '/work/a')
  assert.equal(body.tool, 'Read')
})
