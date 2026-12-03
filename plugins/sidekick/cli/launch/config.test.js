'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadConfig, resolveSession, CONFIG_REL } = require('./config')

const ROOT = '/work/app'
const FILE = path.join(ROOT, CONFIG_REL)
const APP_CONFIG = {
  name: 'Todo App',
  defaultEnv: 'local',
  envs: {
    local: {
      url: 'http://local.todoapp.test:3000/en/app/overview',
      assetOrigins: ['http://localhost:3001'],
      devServer: { command: 'npm run dev', readyUrl: 'http://local.todoapp.test:3000/en/app' },
      auth: './auth.js',
      hostsCheck: true
    },
    staging: { url: 'https://staging.todoapp.test/' }
  },
  probes: ['./probes/flags.js'], // resolved against .sidekick/
  export: { dir: 'e2e/tests' }
}
const resolve = (over = {}) => resolveSession({ projectRoot: ROOT, config: APP_CONFIG, configFile: FILE, ...over })

test('loadConfig: no file is an empty config, not an error', () => {
  assert.deepEqual(loadConfig(ROOT, { exists: () => false }), { file: null, config: {} })
})

test('loadConfig: a file that throws is reported with its path', () => {
  assert.throws(() => loadConfig(ROOT, { exists: () => true, requireImpl: () => { throw new Error('boom') } }),
    /\.sidekick\/config\.js failed to load: boom/)
})

test('the default env, fully resolved', () => {
  const s = resolve()
  assert.equal(s.envName, 'local')
  assert.equal(s.name, 'Todo App')
  assert.equal(s.url, 'http://local.todoapp.test:3000/en/app/overview')
  assert.deepEqual(s.origins, ['http://local.todoapp.test:3000'])
  assert.deepEqual(s.assetOrigins, ['http://localhost:3001'])
  assert.deepEqual(s.authOrigins, ['http://local.todoapp.test:3000'], 'auth goes to the app origin only by default')
  assert.deepEqual(s.devServer, { command: 'npm run dev', readyUrl: 'http://local.todoapp.test:3000/en/app', timeoutMs: 180000 })
  assert.equal(s.auth, path.join(ROOT, '.sidekick', 'auth.js'))
  assert.equal(s.hostsCheck, true)
  assert.deepEqual(s.export, { dir: 'e2e/tests', quote: 'single' })
})

test('a named env with only a url gets every default', () => {
  const s = resolve({ envName: 'staging' })
  assert.deepEqual(s.origins, ['https://staging.todoapp.test'])
  assert.deepEqual(s.assetOrigins, [])
  assert.equal(s.devServer, null)
  assert.equal(s.auth, null)
  assert.equal(s.hostsCheck, false)
})

test('--url ignores envs entirely: no auth, no dev server, no hosts check', () => {
  const s = resolve({ url: 'https://staging.example.com:443/path?x=1' })
  assert.equal(s.envName, '--url')
  assert.equal(s.url, 'https://staging.example.com:443/path?x=1')
  assert.deepEqual(s.origins, ['https://staging.example.com'])
  assert.deepEqual(s.authOrigins, [])
  assert.equal(s.devServer, null)
  assert.equal(s.auth, null)
})

test('no config and no --url names --url, before anything else happens', () => {
  assert.throws(() => resolveSession({ projectRoot: ROOT, config: {}, configFile: null }), /--url/)
})

test('an unknown env lists the ones that exist', () => {
  assert.throws(() => resolve({ envName: 'prod' }), /no env "prod".*local, staging/)
})

test('extra origins join the session; authOrigins can be set explicitly', () => {
  const config = { envs: { a: { url: 'https://app.test/', extraOrigins: ['https://sso.test'], authOrigins: ['https://api.test'] } }, defaultEnv: 'a' }
  const s = resolveSession({ projectRoot: ROOT, config, configFile: FILE })
  assert.deepEqual(s.origins, ['https://app.test', 'https://sso.test'])
  assert.deepEqual(s.authOrigins, ['https://api.test'])
  assert.equal(s.name, 'app', 'name defaults to the project folder')
})

test('each malformed field is named', () => {
  const bad = (env) => () => resolveSession({ projectRoot: ROOT, config: { defaultEnv: 'x', envs: { x: env } }, configFile: FILE })
  assert.throws(bad({}), /envs\.x\.url is required/)
  assert.throws(bad({ url: 'ftp://x' }), /envs\.x\.url must be an http\(s\) URL/)
  assert.throws(bad({ url: 'https://a.test', extraOrigins: 'https://b.test' }), /envs\.x\.extraOrigins must be an array/)
  assert.throws(bad({ url: 'https://a.test', devServer: {} }), /envs\.x\.devServer\.command is required/)
  assert.throws(bad({ url: 'https://a.test', auth: 42 }), /envs\.x\.auth must be a path/)
  assert.throws(bad({ url: 'https://a.test', hostsCheck: 'yes' }), /envs\.x\.hostsCheck must be true or false/)
})

test('page config defaults, and probes resolve against .sidekick/', () => {
  const s = resolve()
  assert.deepEqual(s.probes, [path.join(ROOT, '.sidekick', 'probes', 'flags.js')])
  assert.deepEqual(s.page, { dataLayers: ['dataLayer'], serverGlobals: [], testIdAttribute: 'data-testid' })
})

test('page config is project-level: it applies under --url too', () => {
  const config = { ...APP_CONFIG, dataLayers: ['appDataLayer'], serverGlobals: ['__APP_DATA__'], testIdAttribute: 'data-qa' }
  const s = resolveSession({ projectRoot: ROOT, config, configFile: FILE, url: 'https://x.test/' })
  assert.deepEqual(s.page, { dataLayers: ['appDataLayer'], serverGlobals: ['__APP_DATA__'], testIdAttribute: 'data-qa' })
  assert.equal(s.probes.length, 1)
})

test('malformed page config is named', () => {
  const bad = (over) => () => resolveSession({ projectRoot: ROOT, config: { ...APP_CONFIG, ...over }, configFile: FILE })
  assert.throws(bad({ dataLayers: 'appDataLayer' }), /dataLayers must be an array of window global names/)
  assert.throws(bad({ serverGlobals: ['__SERVER DATA'] }), /serverGlobals must be an array of window global names/)
  assert.throws(bad({ testIdAttribute: '"] body [x' }), /testIdAttribute must be an attribute name/)
  assert.throws(bad({ probes: ['', './x.js'] }), /probes must be an array of paths/)
})

test('redact: additive key lists, validated, empty by default', () => {
  const s = (redact) => resolveSession({ projectRoot: ROOT, config: redact === undefined ? {} : { redact }, url: 'http://x.test/' })
  assert.deepEqual(s(undefined).redact, { dropKeys: [], maskKeys: [] })
  assert.deepEqual(s({ dropKeys: ['otp'], maskKeys: ['nickname'] }).redact, { dropKeys: ['otp'], maskKeys: ['nickname'] })
  assert.throws(() => s({ dropKeys: 'otp' }), /redact\.dropKeys must be an array of key names/)
  assert.throws(() => s({ maskKeys: [''] }), /redact\.maskKeys must be an array of key names/)
  assert.throws(() => s({ allowKeys: ['email'] }), /redact only takes dropKeys and maskKeys/)
})

test('export.template resolves against .sidekick/; quote is validated; a test id attribute must be CSS-safe', () => {
  const s = (config) => resolveSession({ projectRoot: ROOT, config, configFile: FILE, url: 'http://x.test/' })
  assert.deepEqual(s({ export: { template: './export-template.js', quote: 'double' } }).export,
    { dir: null, template: path.join(ROOT, '.sidekick', 'export-template.js'), quote: 'double' })
  // No export.dir: no default folder in the repo — the spec is downloaded instead.
  assert.deepEqual(s({}).export, { dir: null, quote: 'single' })
  assert.throws(() => s({ export: { quote: 'backtick' } }), /export\.quote must be 'single' or 'double'/)
  assert.throws(() => s({ export: { template: '' } }), /export\.template must be a path/)
  // Plan 3a minor: `.` and `:` are not valid unescaped inside `[attr="…"]`.
  assert.equal(s({ testIdAttribute: 'data-qa' }).page.testIdAttribute, 'data-qa')
  assert.throws(() => s({ testIdAttribute: 'data-test.id' }), /testIdAttribute/)
  assert.throws(() => s({ testIdAttribute: 'data:test' }), /testIdAttribute/)
})

test('export.dir outside the project is refused at launch, naming the field', () => {
  for (const dir of ['../x', '/tmp/x']) {
    assert.throws(() => resolve({ config: { ...APP_CONFIG, export: { dir } } }), /\.sidekick\/config\.js: export\.dir must be a relative path inside the project/, dir)
  }
  assert.equal(resolve().export.dir, 'e2e/tests')
})

// Spec §6.9 (D6): a key the schema does not list is a mistake, never a silent no-op.
test('an unknown key fails, naming its path and the near miss', () => {
  const base = { defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/' } } }
  const at = (config, extra = {}) => () => resolveSession({ projectRoot: '/p', config, ...extra })
  assert.throws(at({ ...base, dataLayer: ['x'] }), /unknown field dataLayer — did you mean dataLayers\?/)
  assert.throws(at({ defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/', assetOrigin: [] } } }),
    /unknown field envs\.local\.assetOrigin — did you mean envs\.local\.assetOrigins\?/)
  assert.throws(at({ defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/', devServer: { command: 'x', timeout: 5 } } } }),
    /unknown field envs\.local\.devServer\.timeout — did you mean envs\.local\.devServer\.timeoutMs\?/)
  assert.throws(at({ ...base, export: { folder: 'e2e' } }), /unknown field export\.folder$/)
  // Another env's typo fails too: the file is wrong whichever env is launched.
  assert.throws(at({ ...base, envs: { ...base.envs, staging: { url: 'https://s.example/', hostCheck: true } } }, { envName: 'local' }),
    /envs\.staging\.hostCheck — did you mean envs\.staging\.hostsCheck\?/)
  // --url still reads the file's page fields, so the file is checked the same way.
  assert.throws(at({ probe: [] }, { url: 'http://localhost:3000/' }), /unknown field probe — did you mean probes\?/)
})

// Spec §6.3: a field the loader reads without a schema entry fails here, not in someone's launch.
test('every field the loader reads is in the schema', () => {
  const { childKeys } = require('../init/schema')
  const src = fs.readFileSync(path.join(__dirname, 'config.js'), 'utf8')
  // Not after a path separator or a quote: `.sidekick/config.js` in a comment or a string is a file name.
  const owners = { config: '', env: 'envs.*', d: 'envs.*.devServer', exp: 'export' }
  for (const [, owner, key] of src.matchAll(/(?<![\w/'".-])(config|env|d|exp)\.([A-Za-z]\w*)\b/g)) {
    assert.ok(childKeys(owners[owner]).includes(key), `config.js reads ${owner}.${key}, which schema.js does not list`)
  }
})

test('a sidekick: probe resolves into the catalogue; an unknown one lists the valid names', () => {
  const { catalogueNames } = require('./config')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-cat-'))
  for (const f of ['redux.js', 'redux.test.js', 'react-router.js', 'README.md']) fs.writeFileSync(path.join(dir, f), '')
  fs.mkdirSync(path.join(dir, 'fixtures'))
  const config = { defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/' } }, probes: ['sidekick:redux', './probes/mine.js'] }
  const s = resolveSession({ projectRoot: '/p', config, configFile: '/p/.sidekick/config.js', catalogueDir: dir })
  assert.deepEqual(s.probes, [path.join(dir, 'redux.js'), '/p/.sidekick/probes/mine.js'])
  assert.throws(() => resolveSession({ projectRoot: '/p', config: { ...config, probes: ['sidekick:reduxx'] }, catalogueDir: dir }),
    /probes: no catalogue probe "sidekick:reduxx" — one of: sidekick:react-router, sidekick:redux$/)
  assert.deepEqual(catalogueNames(dir), ['react-router', 'redux'])
  assert.deepEqual(catalogueNames(path.join(dir, 'missing')), [])
  fs.rmSync(dir, { recursive: true, force: true })
})

test("the default catalogue is the plugin's probes/catalogue", () => {
  const { CATALOGUE_DIR } = require('./config')
  const { PLUGIN_ROOT } = require('../../bridge/version')
  assert.equal(CATALOGUE_DIR, path.join(PLUGIN_ROOT, 'probes', 'catalogue'))
})

test('no config and no --url points at /sidekick:init', () => {
  assert.throws(() => resolveSession({ projectRoot: '/p', config: {} }),
    /no \.sidekick\/config\.js — pass --url <url> to open a page, or run \/sidekick:init in Claude Code to set this repo up/)
})

test('validateConfig resolves every env and checks that defaultEnv names one', () => {
  const { validateConfig } = require('./config')
  const config = { defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/' }, staging: { url: 'https://s.example/' } } }
  assert.deepEqual(validateConfig(config, { projectRoot: '/p' }).map((s) => s.envName), ['local', 'staging'])
  assert.throws(() => validateConfig({ ...config, defaultEnv: 'prod' }, { projectRoot: '/p' }), /defaultEnv "prod" is not one of envs: local, staging/)
  assert.throws(() => validateConfig({ envs: {} }, { projectRoot: '/p' }), /envs needs at least one env/)
  assert.throws(() => validateConfig({ ...config, envs: { ...config.envs, staging: { url: 'ftp://x' } } }, { projectRoot: '/p' }), /envs\.staging\.url must be an http\(s\) URL/)
})

test('confirmWords: plain words, checked and passed on (Plan 18 ruling 12)', () => {
  assert.deepEqual(resolve().confirmWords, [])
  assert.deepEqual(resolveSession({ projectRoot: ROOT, config: { ...APP_CONFIG, confirmWords: ['delete now', 'Unsubscribe'] }, configFile: FILE }).confirmWords, ['delete now', 'Unsubscribe'])
  const bad = (confirmWords) => () => resolveSession({ projectRoot: ROOT, config: { ...APP_CONFIG, confirmWords }, configFile: FILE })
  assert.throws(bad(''), /confirmWords must be a list of words/)
  assert.throws(bad(['']), /confirmWords: each word is 1 to 60 characters/)
  assert.throws(bad(['x'.repeat(61)]), /confirmWords: each word is 1 to 60 characters/)
  assert.throws(bad(Array.from({ length: 51 }, (_, i) => `w${i}`)), /confirmWords: at most 50 words/)
  assert.throws(bad(['Delete Now', 'delete  now']), /confirmWords: "delete  now" repeats "Delete Now"/)
  assert.throws(bad([3]), /confirmWords must be a list of words/)
})

test('replay defaults to enabled with no mask or block', () => {
  assert.deepEqual(resolve().replay, { enabled: true, mask: [], block: [] })
  const s = resolveSession({ projectRoot: ROOT, config: { ...APP_CONFIG, replay: { enabled: false, mask: ['input[name="otp"]'], block: ['iframe[id^="card_"]'] } }, configFile: FILE })
  assert.deepEqual(s.replay, { enabled: false, mask: ['input[name="otp"]'], block: ['iframe[id^="card_"]'] })
})

test('replay: an unknown key, a non-array or a selector with { is refused', () => {
  const s = (replay) => resolveSession({ projectRoot: ROOT, config: { replay }, url: 'http://x.test/' })
  assert.throws(() => s({ enabled: true, record: false }), /replay must be \{ enabled, mask, block \}/)
  assert.throws(() => s([]), /replay must be \{ enabled, mask, block \}/)
  assert.throws(() => s({ enabled: 'yes' }), /replay\.enabled must be true or false/)
  assert.throws(() => s({ mask: 'input' }), /replay\.mask must be an array of CSS selectors/)
  assert.throws(() => s({ block: [''] }), /replay\.block must be an array of CSS selectors/)
  assert.throws(() => s({ block: ['iframe { display: none }'] }), /replay\.block must be an array of CSS selectors/)
  assert.throws(() => s({ mask: [7] }), /replay\.mask must be an array of CSS selectors/)
})

test('--url launches carry replay too', () => {
  const s = resolveSession({ projectRoot: ROOT, config: {}, url: 'http://x.test/' })
  assert.deepEqual(s.replay, { enabled: true, mask: [], block: [] })
})
