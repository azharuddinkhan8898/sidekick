'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { scan, formatScan } = require('./scan')
const { render } = require('./render')
const { checkKeys, resolveSession } = require('../launch/config')
const TREES = require('./fixtures/scan-trees')

function materialize(tree) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-scan-')))
  for (const [rel, content] of Object.entries(tree)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), content)
  }
  return root
}
const run = (tree, app) => scan({ projectRoot: materialize(tree), app })
const finding = (r, field) => r.findings.find((f) => f.field === field)
const value = (r, field) => (finding(r, field) || {}).value

// GTM's `l` parameter renames its layer, so a renamed GTM is
// that layer, not dataLayer.
test('GTM loaded under another layer name proposes that layer, not dataLayer', () => {
  const r = run(TREES.gtmRenamed)
  assert.deepEqual(value(r, 'dataLayers'), ['appDataLayer'])
})

// A common shape: `.prettierrc.js` is
// `module.exports = require('@acme/prettier-config')`, so Prettier's defaults were the wrong answer.
test("a shared Prettier config is read from node_modules, by require or by package.json's string", () => {
  const want = { quote: 'single', indent: 2, semi: false, trailingComma: 'none' }
  const r = run(TREES.sharedPrettier)
  assert.deepEqual(r.style, want)
  assert.equal(value(r, 'export.quote'), 'single')
  assert.match(finding(r, 'style').evidence, /quote: \.prettierrc\.js → @acme\/prettier-config/)
  const byString = { ...TREES.sharedPrettier, 'package.json': JSON.stringify({ ...JSON.parse(TREES.sharedPrettier['package.json']), prettier: '@acme/prettier-config' }) }
  delete byString['.prettierrc.js']
  assert.deepEqual(run(byString).style, want)
})

// Final review (Plan 8): Biome's defaults apply when biome.json sets no formatter keys.
test("a biome.json with no formatter settings proposes Biome's defaults", () => {
  const r = run(TREES.bareBiome)
  assert.deepEqual(r.style, { quote: 'double', indent: 'tab', semi: true, trailingComma: 'all' })
  assert.equal(value(r, 'export.quote'), 'double')
})

test('razzle-like: page data, the router probe, a ranked context, export.dir through an import, style, header auth', () => {
  const r = run(TREES.razzle)
  assert.deepEqual(value(r, 'dataLayers'), ['adobeDataLayer'])
  assert.deepEqual(value(r, 'serverGlobals'), ['__APP_DATA__'], 'never a global only a test sets')
  assert.deepEqual(value(r, 'probes'), ['sidekick:react-router'])
  assert.deepEqual(r.alsoFound.contexts[0], { name: 'TodosContext', evidence: 'web/src/contexts/TodosContext.js:2', files: 2 })
  assert.equal(value(r, 'export.dir'), 'e2e/tests')
  assert.equal(finding(r, 'export.dir').evidence, 'e2e/config/base.config.ts:1')
  assert.deepEqual(r.style, { quote: 'single', indent: 2, semi: false, trailingComma: 'none' })
  assert.equal(finding(r, 'envs.local.auth').needsAnswer, 'How does someone log in to this app locally?')
  assert.equal(value(r, 'testIdAttribute'), undefined)
  assert.deepEqual(r.existing, { state: 'none', files: [] })
})

test('next app: testIdAttribute from Playwright, export.dir, Biome style, two catalogue probes, single sign-on', () => {
  const r = run(TREES.nextApp)
  assert.equal(value(r, 'testIdAttribute'), 'data-test')
  assert.equal(finding(r, 'testIdAttribute').confidence, 'found')
  assert.equal(value(r, 'export.dir'), 'e2e/tests')
  assert.deepEqual(r.style, { quote: 'double', indent: 2, semi: true, trailingComma: 'all' })
  assert.deepEqual(value(r, 'probes'), ['sidekick:next-router', 'sidekick:next-intl'])
  assert.equal(r.alsoFound.contexts[0].name, 'SessionContext')
  const auth = finding(r, 'envs.local.auth')
  assert.equal(auth.needsAnswer, undefined)
  assert.match(auth.note, /single sign-on/)
  assert.equal(r.proposal.config.envs.local.extraOrigins, undefined, 'candidates are never proposed')
  assert.deepEqual(r.proposal.config.export, { dir: 'e2e/tests', quote: 'double' })
})

test('vite: GTM, a providerless store, a counted testIdAttribute, a root testDir, tabs and no semicolons', () => {
  const r = run(TREES.vite)
  assert.deepEqual(value(r, 'dataLayers'), ['dataLayer'])
  assert.deepEqual(r.alsoFound.providerlessStores, ['zustand'])
  assert.deepEqual(value(r, 'probes'), ['sidekick:tanstack-query'])
  assert.equal(value(r, 'testIdAttribute'), 'data-test')
  assert.equal(finding(r, 'testIdAttribute').confidence, 'guess')
  assert.equal(value(r, 'export.dir'), 'tests/e2e')
  assert.deepEqual(r.style, { quote: 'single', indent: 'tab', semi: false, trailingComma: 'all' })
})

test('a Pages Router app gets __NEXT_DATA__ and the next-router probe', () => {
  const r = run(TREES.monorepo, 'apps/web')
  assert.deepEqual(value(r, 'serverGlobals'), ['__NEXT_DATA__'])
  assert.deepEqual(value(r, 'probes'), ['sidekick:next-router'])
})

test('an existing .sidekick/ is reported, and its own probes and adapter go into the proposal', () => {
  const minimal = { defaultEnv: 'local', envs: { local: { url: 'http://localhost:3000/' } } }
  const marked = run({ ...TREES.noReact, '.sidekick/config.js': render(minimal, { version: '0.28.0' }) })
  assert.deepEqual(marked.existing, { state: 'marked', markerVersion: 1, sidekickVersion: '0.28.0', files: ['.sidekick/config.js'] })
  const hand = run({
    ...TREES.noReact, '.sidekick/config.js': 'module.exports = {}\n', '.sidekick/probes/flags.js': '',
    '.sidekick/probes/flags.test.js': '', '.sidekick/auth.js': '', '.sidekick/export-template.js': ''
  })
  assert.equal(hand.existing.state, 'hand-written')
  assert.deepEqual(hand.proposal.config.probes, ['./probes/flags.js'])
  assert.equal(hand.proposal.config.envs.local.auth, './auth.js')
  assert.equal(hand.proposal.config.export.template, './export-template.js')
})

test('every tree\'s proposal is a config the loader accepts', () => {
  const catalogueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-cat-'))
  for (const n of ['redux', 'tanstack-query', 'react-router', 'next-router', 'next-intl']) fs.writeFileSync(path.join(catalogueDir, `${n}.js`), '')
  for (const name of Object.keys(TREES)) {
    const { config } = run(TREES[name]).proposal
    checkKeys(config)
    for (const envName of Object.keys(config.envs)) resolveSession({ projectRoot: '/p', config, configFile: '/p/.sidekick/config.js', envName, catalogueDir })
  }
})

test('the human output marks questions and ends with the proposal', () => {
  const text = formatScan(run(TREES.monorepo))
  assert.match(text, /^\? app: apps\/web/m)
  assert.match(text, /\[recommended\] apps\/web \| apps\/admin/)
  assert.match(text, /^proposal \(sidekick init --write takes it as answers\):$/m)
})

test('no secret from a .env file reaches the scan output', () => {
  for (const name of ['razzle', 'nextApp']) assert.ok(!JSON.stringify(run(TREES[name])).includes('sk-test-not-a-secret'), name)
})
