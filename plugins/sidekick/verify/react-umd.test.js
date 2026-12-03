'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { resolveReactDir, REACT_VERSION } = require('./react-umd')

const has = (...dirs) => ({ existsSync: (p) => dirs.some((d) => p === path.join(d, 'react/umd/react.development.js') || p === path.join(d, 'react-dom/umd/react-dom.development.js')), mkdirSync: () => {}, writeFileSync: () => {} })

test('the first candidate with both UMD builds wins', () => {
  assert.equal(resolveReactDir({ candidates: ['/a', '/b'], runtimeDir: '/rt', fsImpl: has('/b') }), '/b')
})

test('none found and install off → a how-to-fix error', () => {
  assert.throws(() => resolveReactDir({ candidates: ['/a'], runtimeDir: '/rt', fsImpl: has() }), /SIDEKICK_REACT_DIR/)
})

test('install on → React 17 UMD installed into the runtime dir, then used', () => {
  const calls = []
  let installed = false
  const fsImpl = { existsSync: (p) => installed && p.startsWith(path.join('/rt', 'node_modules')), mkdirSync: () => {}, writeFileSync: () => {} }
  const dir = resolveReactDir({ candidates: [], runtimeDir: '/rt', install: true, fsImpl, exec: (cmd, args, opts) => { calls.push([cmd, ...args, opts.cwd]); installed = true } })
  assert.equal(dir, path.join('/rt', 'node_modules'))
  assert.deepEqual(calls, [['npm', 'install', '--no-audit', '--no-fund', `react@${REACT_VERSION}`, `react-dom@${REACT_VERSION}`, '/rt']])
})
