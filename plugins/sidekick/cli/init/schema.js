// plugins/sidekick/cli/init/schema.js
// Every field .sidekick/config.js accepts, once, in the order `sidekick init` writes them (spec §6.3, D5).
// The loader's unknown-key check, `sidekick init --fields` and the comments in a rendered config all read
// this list, so a field exists in all three places or in none.
'use strict'

const SECTIONS = ['project', 'envs', 'page', 'probes', 'redaction', 'replay', 'export']

// path: dotted, `*` for an env name. type and default: what --fields prints (default is text describing the
// value when the field is left out). comment: the first entry follows the anchor's dash; the rest are lines
// of their own. example: what a commented-out field shows — an alternative to the default where there is
// one — and valid as written (render.test.js switches every one on).
const FIELDS = [
  { path: 'name', section: 'project', type: 'string', default: 'the folder name',
    comment: ['the name the panel and the launcher show. Defaults to the folder name.'], example: 'My App' },
  { path: 'defaultEnv', section: 'project', type: 'env name', default: 'none: name the env each time',
    comment: ['the env `sidekick launch` opens when you name none.'], example: 'local' },
  { path: 'confirmWords', section: 'project', type: 'list of words', default: 'none: only the built-in payment words',
    comment: ['words that make a recording ask before it runs, besides the payment words (an account change, say).'],
    example: ['delete now', 'unsubscribe'] },
  { path: 'envs', section: 'envs', type: 'object', default: 'none: launch needs --url',
    comment: ['where the app runs, one entry per place you open it with `sidekick launch <env>`.'],
    example: { local: { url: 'http://localhost:3000/' } } },
  { path: 'envs.*.url', section: 'envs', type: 'url', default: 'required',
    comment: ['the page the browser opens. Required.', "The panel appears on its origin, and an auth adapter's headers go only there."],
    example: 'http://localhost:3000/' },
  { path: 'envs.*.extraOrigins', section: 'envs', type: 'origins', default: 'none',
    comment: ['more origins of the app the panel should appear on.', 'Leave identity providers out: the panel has no business on a login page.'],
    example: ['http://localhost:4000'] },
  { path: 'envs.*.assetOrigins', section: 'envs', type: 'origins', default: 'none',
    comment: ["origins serving the app's scripts in dev, such as a separate webpack dev server on :3001.",
      'Watched for network settle and read for source maps; no panel there, and no auth headers.'],
    example: ['http://localhost:3001'] },
  { path: 'envs.*.authOrigins', section: 'envs', type: 'origins', default: "the url's origin",
    comment: ["origins that get the auth adapter's headers. Defaults to the url's origin.", 'Add another only if the browser itself must send those headers there.'],
    example: ['http://localhost:3000', 'http://localhost:8080'] },
  { path: 'envs.*.hostsCheck', section: 'envs', type: 'boolean', default: 'false',
    comment: ["check /etc/hosts for the url's host before launching, and print the line to add.", 'For a custom local host such as local.example.com.'],
    example: true },
  { path: 'envs.*.devServer', section: 'envs', type: 'object', default: 'none: start the app yourself',
    comment: ['how to start the app when nothing answers at readyUrl. A running server is reused.'], example: { command: 'npm run dev' } },
  { path: 'envs.*.devServer.command', section: 'envs', type: 'shell command', default: 'required in a devServer',
    comment: ['the shell command, run from the project root (in a new Terminal window on macOS).'], example: 'npm run dev' },
  { path: 'envs.*.devServer.readyUrl', section: 'envs', type: 'url', default: 'the env url',
    comment: ['polled until it answers, then the browser opens. Defaults to the env url.'], example: 'http://localhost:3000/' },
  { path: 'envs.*.devServer.timeoutMs', section: 'envs', type: 'integer (ms)', default: '180000',
    comment: ['how long to wait for readyUrl, in ms. Defaults to 180000; Vite and Next need about 60000.'], example: 60000 },
  { path: 'envs.*.auth', section: 'envs', type: 'path', default: 'none: log in by hand',
    comment: ['an auth adapter: a module that turns --user and --password into request headers.',
      'Leave it out to log in by hand in the window; the browser profile keeps the cookies.'],
    example: './auth.js' },
  { path: 'dataLayers', section: 'page', type: 'window globals', default: "['dataLayer']",
    comment: ['window arrays of analytics events, read by `sidekick context --analytics`. Defaults to dataLayer.'], example: ['dataLayer', 'digitalData'] },
  { path: 'serverGlobals', section: 'page', type: 'window globals', default: 'none',
    comment: ['window globals holding server-rendered data, read by `sidekick context --server-data`.'], example: ['__NEXT_DATA__'] },
  { path: 'testIdAttribute', section: 'page', type: 'attribute name', default: 'data-testid',
    comment: ['the attribute recordings and exported specs prefer for selectors. Defaults to data-testid.'], example: 'data-test' },
  { path: 'probes', section: 'probes', type: 'paths', default: 'none',
    comment: ['scripts that read app state on a pick, pulled with `sidekick context --extra <name>`.',
      "'sidekick:<name>' is one of Sidekick's own (`sidekick init --fields` lists them); a path is this repo's."],
    example: ['./probes/app-state.js'] },
  { path: 'redact', section: 'redaction', type: 'object', default: 'none',
    comment: ['keys to remove or mask in everything Sidekick captures, on top of the built-in rules.'], example: { maskKeys: ['accountNumber'] } },
  { path: 'redact.dropKeys', section: 'redaction', type: 'key names', default: 'none',
    comment: ['keys removed entirely, value and all.'], example: ['sessionId'] },
  { path: 'redact.maskKeys', section: 'redaction', type: 'key names', default: 'none',
    comment: ['keys kept, with the value masked.'], example: ['accountNumber'] },
  { path: 'replay', section: 'replay', type: 'object', default: 'on, with the built-in mask and block rules',
    comment: ["the screen recording of Sidekick's own page, kept for exports. Passwords and card fields are always masked."],
    example: { block: ['iframe[id^="card_"]'] } },
  { path: 'replay.enabled', section: 'replay', type: 'boolean', default: 'true',
    comment: ['false turns the screen recording off for every env.'], example: false },
  { path: 'replay.mask', section: 'replay', type: 'CSS selectors', default: 'none',
    comment: ['more inputs whose typed value is masked in the recording.'], example: ['input[name="otp"]'] },
  { path: 'replay.block', section: 'replay', type: 'CSS selectors', default: 'none',
    comment: ['elements recorded as an empty box, such as payment iframes. Sidekick\'s panel always is.'], example: ['iframe[id^="card_"]'] },
  { path: 'export', section: 'export', type: 'object', default: 'downloads, with the default template',
    comment: ['how `sidekick export` writes a recording as a Playwright spec.'], example: { dir: 'e2e/tests' } },
  { path: 'export.dir', section: 'export', type: 'path (from the project root)', default: 'none: download',
    comment: ['the folder specs are written to, relative to the project root.',
      'Leave it out and the panel downloads the spec; the CLI writes it to ~/.claude-sidekick/exports/.'],
    example: 'e2e/tests' },
  { path: 'export.template', section: 'export', type: 'path', default: 'the default template',
    comment: ["a module that shapes the spec for this repo's test harness. Relative to .sidekick/."], example: './export-template.js' },
  { path: 'export.quote', section: 'export', type: "'single' | 'double'", default: 'single',
    comment: ["the default template's string quotes, 'single' or 'double'. Defaults to single."], example: 'double' }
]

const parentOf = (p) => (p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '')
const keyOf = (p) => p.slice(p.lastIndexOf('.') + 1)
// The entries directly under `parent`: '' for the top level, 'envs.*' for an env, 'envs.*.devServer'…
const childrenOf = (parent) => FIELDS.filter((f) => parentOf(f.path) === parent)
const childKeys = (parent) => childrenOf(parent).map((f) => keyOf(f.path))
const field = (p) => FIELDS.find((f) => f.path === p)

// Every leaf set to its example, under one env named `local`: the schema ↔ loader test's input.
function exampleConfig() {
  const config = {}
  for (const f of FIELDS) {
    if (f.path === 'envs' || childrenOf(f.path).length) continue // built from its children
    const keys = f.path.replace('envs.*', 'envs.local').split('.')
    let at = config
    for (const k of keys.slice(0, -1)) at = at[k] || (at[k] = {})
    at[keys[keys.length - 1]] = structuredClone(f.example)
  }
  return config
}

// Levenshtein, case-insensitive. Small inputs only (key names).
function distance(a, b) {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  const row = Array.from({ length: y.length + 1 }, (_, i) => i)
  for (let i = 1; i <= x.length; i += 1) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= y.length; j += 1) {
      const kept = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1))
      prev = kept
    }
  }
  return row[y.length]
}

// The nearest candidate within two edits, or null (spec §6.9).
function didYouMean(word, candidates) {
  let best = null
  let bestDistance = 3
  for (const c of candidates) {
    const d = distance(word, c)
    if (d < bestDistance) { best = c; bestDistance = d }
  }
  return best
}

module.exports = { SECTIONS, FIELDS, parentOf, keyOf, childrenOf, childKeys, field, exampleConfig, didYouMean }
