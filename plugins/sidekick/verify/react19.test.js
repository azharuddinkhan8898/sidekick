'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { resolveReact19Dir, REACT19_FILES, REACT19_VERSIONS, bundleReact19 } = require('./react19')

const has = (...dirs) => ({ existsSync: (p) => dirs.some((d) => REACT19_FILES.some((f) => p === path.join(d, f))), mkdirSync: () => {}, writeFileSync: () => {} })

test('the first candidate with every CJS build wins', () => {
  assert.equal(resolveReact19Dir({ candidates: ['/a', '/b'], runtimeDir: '/rt', fsImpl: has('/b') }), '/b')
})

test('none found and install off → a how-to-fix error', () => {
  assert.throws(() => resolveReact19Dir({ candidates: [], runtimeDir: '/rt', fsImpl: has() }), /SIDEKICK_REACT19_DIR.*SIDEKICK_INSTALL_REACT=1/s)
})

test('install on → the pinned versions, into the runtime dir', () => {
  const calls = []
  let installed = false
  const fsImpl = { existsSync: (p) => installed && p.startsWith(path.join('/rt', 'node_modules')), mkdirSync: () => {}, writeFileSync: () => {} }
  resolveReact19Dir({ candidates: [], runtimeDir: '/rt', install: true, fsImpl, exec: (cmd, args) => { calls.push([cmd, ...args]); installed = true } })
  assert.deepEqual(calls, [['npm', 'install', '--no-audit', '--no-fund', `react@${REACT19_VERSIONS.react}`, `react-dom@${REACT19_VERSIONS['react-dom']}`, `scheduler@${REACT19_VERSIONS.scheduler}`]])
})

test('the bundle defines the four modules and exposes React and ReactDOMClient', () => {
  const fake = { readFileSync: (p) => `/* ${path.basename(p)} */ module.exports = {}` }
  const src = bundleReact19('/nm', { fsImpl: fake })
  for (const name of ['react', 'scheduler', 'react-dom', 'react-dom/client']) assert.match(src, new RegExp(`__defs\\["${name.replace('/', '\\/')}"\\]`))
  assert.match(src, /window\.React = __require\("react"\)/)
  assert.match(src, /window\.ReactDOMClient = __require\("react-dom\/client"\)/)
})
