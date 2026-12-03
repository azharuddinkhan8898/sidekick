'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { walk, reader } = require('./scan-files')
const { detectApp } = require('./scan-app')
const TREES = require('./fixtures/scan-trees')

function materialize(tree) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-scan-')))
  for (const [rel, content] of Object.entries(tree)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), content)
  }
  return root
}
function detect(tree, wantedApp) {
  const projectRoot = typeof tree === 'string' ? tree : materialize(tree)
  return detectApp({ projectRoot, files: walk(projectRoot).files, read: reader(projectRoot), wantedApp })
}
const finding = (r, field) => r.findings.find((f) => f.field === field)
const value = (r, field) => (finding(r, field) || {}).value

test('razzle-like: one app, its framework, the dev command, a custom host, the asset origin, a long timeout', () => {
  const r = detect(TREES.razzle)
  assert.equal(value(r, 'app'), 'web', 'node_modules and the nested clone are not apps')
  assert.deepEqual(value(r, 'framework'), { name: 'razzle', version: '4.2.18', react: '17.0.2' })
  assert.equal(finding(r, 'framework').confidence, 'found')
  assert.equal(value(r, 'name'), 'Todo Web App')
  assert.equal(value(r, 'envs.local.devServer.command'), 'cd web && npm run dev')
  assert.equal(finding(r, 'envs.local.devServer.command').confidence, 'found')
  assert.equal(value(r, 'envs.local.url'), 'http://local.todo.test:3000/')
  assert.match(finding(r, 'envs.local.url').evidence, /web\/src\/config\/development\.js:1/)
  assert.equal(value(r, 'envs.local.hostsCheck'), true)
  assert.deepEqual(value(r, 'envs.local.assetOrigins'), ['http://localhost:3001'])
  assert.equal(value(r, 'envs.local.devServer.timeoutMs'), 180000)
  assert.equal(r.ctx.appOrigin, 'http://local.todo.test:3000')
})

test('next app router: bun, nvm, the port flag, the locale segment, Turbopack, a staging env, the IdP as a candidate', () => {
  const r = detect(TREES.nextApp)
  assert.equal(value(r, 'envs.local.devServer.command'), 'nvm use && bun run dev')
  assert.equal(value(r, 'envs.local.url'), 'http://localhost:3001/en')
  assert.deepEqual(value(r, 'framework'), { name: 'next', version: '16.2.12', react: '19.2.8', turbopack: true, router: 'app' })
  assert.equal(finding(r, 'framework').confidence, 'guess', 'no node_modules: versions come from package.json')
  assert.equal(value(r, 'envs.local.devServer.timeoutMs'), 60000)
  assert.equal(finding(r, 'envs.local.hostsCheck'), undefined)
  assert.equal(value(r, 'envs.staging.url'), 'https://staging.example.com/')
  assert.deepEqual(value(r, 'envs.local.extraOrigins'), [{ origin: 'https://auth-staging2.example.com', identityProvider: true, evidence: '.env.local:1' }])
})

test('vite: port and https from vite.config, pnpm', () => {
  const r = detect(TREES.vite)
  assert.equal(value(r, 'envs.local.url'), 'https://localhost:5280/')
  assert.equal(value(r, 'envs.local.devServer.command'), 'pnpm run dev')
  assert.equal(value(r, 'envs.local.devServer.timeoutMs'), 60000)
})

// Review Focus 2
test('two apps: the scan asks which, recommends the one with a dev server, and wantedApp answers it', () => {
  const root = materialize(TREES.monorepo)
  const r = detect(root)
  const app = finding(r, 'app')
  assert.equal(app.needsAnswer, 'Which app should Sidekick open?')
  assert.deepEqual(app.options, ['apps/web', 'apps/admin'])
  assert.equal(r.findings.filter((f) => f.needsAnswer).length, 1, 'only "which app"')
  assert.equal(value(detect(root, 'apps/web'), 'envs.local.devServer.command'), 'cd apps/web && npm run dev')
  assert.equal(finding(detect(root, 'apps/web'), 'app').needsAnswer, undefined)
  assert.equal(value(detect(root, './apps/admin/'), 'envs.local.devServer.command'), 'cd apps/admin && npm run start')
  assert.equal(detect(root, 'apps/web').ctx.frameworkValue.router, 'pages')
  assert.throws(() => detect(root, 'apps/api'), /--app apps\/api: no React app there — React apps: apps\/web, apps\/admin/)
})

test('no React: a note, and the root dev script still proposed', () => {
  const r = detect(TREES.noReact)
  assert.ok(r.notes.some((n) => /no React here/.test(n.text)))
  assert.equal(value(r, 'envs.local.devServer.command'), 'npm run dev')
  assert.equal(value(r, 'envs.local.url'), 'http://localhost:3000/')
})

// Review Focus 3, spec §7.2: a fake secret never reaches the findings.
test('no .env value other than an origin, a port or a host reaches the findings', () => {
  for (const name of ['razzle', 'nextApp']) {
    const r = detect(TREES[name])
    assert.ok(!JSON.stringify(r.findings).includes('sk-test-not-a-secret'), name)
  }
})
