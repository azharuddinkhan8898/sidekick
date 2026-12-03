// plugins/sidekick/verify/react19.js
// live-check's React 19 dev page (spec §15). React 19 ships CommonJS only — no UMD, no ESM — so the
// development builds are concatenated behind a twenty-line require shim and served as one script.
// Resolved like react-umd.js: a project's copy, SIDEKICK_REACT19_DIR, or installed once into the runtime
// dir (Plan 4 ruling 6). Pinned: 19.2.7 is the version whose owner-stack reset spec §16.1 was read from.
'use strict'
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const REACT19_VERSIONS = { react: '19.2.7', 'react-dom': '19.2.7', scheduler: '0.27.0' }
const MODULES = [
  ['react', 'react/cjs/react.development.js'],
  ['scheduler', 'scheduler/cjs/scheduler.development.js'],
  ['react-dom', 'react-dom/cjs/react-dom.development.js'],
  ['react-dom/client', 'react-dom/cjs/react-dom-client.development.js']
]
const REACT19_FILES = MODULES.map(([, file]) => file)

function resolveReact19Dir({ candidates = [], runtimeDir, install = false, exec = execFileSync, fsImpl = fs }) {
  const ok = (dir) => REACT19_FILES.every((f) => fsImpl.existsSync(path.join(dir, f)))
  const found = candidates.filter(Boolean).find(ok)
  if (found) return found
  const installed = path.join(runtimeDir, 'node_modules')
  if (ok(installed)) return installed
  if (!install) {
    throw new Error('[sidekick] live-check needs React 19 development builds — set SIDEKICK_REACT19_DIR to a node_modules that has ' +
      `react@${REACT19_VERSIONS.react}, or run with SIDEKICK_INSTALL_REACT=1`)
  }
  fsImpl.mkdirSync(runtimeDir, { recursive: true })
  if (!fsImpl.existsSync(path.join(runtimeDir, 'package.json'))) fsImpl.writeFileSync(path.join(runtimeDir, 'package.json'), '{ "private": true }\n')
  exec('npm', ['install', '--no-audit', '--no-fund', ...Object.entries(REACT19_VERSIONS).map(([n, v]) => `${n}@${v}`)], { cwd: runtimeDir, stdio: 'inherit' })
  if (!ok(installed)) throw new Error(`[sidekick] installed React 19 into ${runtimeDir} but the development builds are missing`)
  return installed
}

// One script: each CJS file becomes a function in a registry, required on first use.
function bundleReact19(dir, { fsImpl = fs } = {}) {
  const def = ([name, file]) => `__defs[${JSON.stringify(name)}] = function (module, exports, require, process) {\n${fsImpl.readFileSync(path.join(dir, file), 'utf8')}\n};`
  return [
    '/* React 19 development builds for live-check — see verify/react19.js */',
    'var __defs = {}, __cache = {}, process = { env: { NODE_ENV: "development" } };',
    'function __require(name) { if (__cache[name]) return __cache[name].exports; var m = { exports: {} }; __cache[name] = m; __defs[name](m, m.exports, __require, process); return m.exports }',
    ...MODULES.map(def),
    'window.React = __require("react"); window.ReactDOMClient = __require("react-dom/client");'
  ].join('\n')
}

module.exports = { resolveReact19Dir, bundleReact19, REACT19_VERSIONS, REACT19_FILES }
