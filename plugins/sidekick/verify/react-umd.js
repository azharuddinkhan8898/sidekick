// plugins/sidekick/verify/react-umd.js
// live-check's fixture is a React 17 page (React 17 still ships UMD builds; 19 does not). Use the
// project's copy if it has one, else install one into Sidekick's runtime dir, once.
'use strict'
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const REACT_VERSION = '17.0.2'
const FILES = ['react/umd/react.development.js', 'react-dom/umd/react-dom.development.js']

function resolveReactDir({ candidates = [], runtimeDir, install = false, exec = execFileSync, fsImpl = fs }) {
  const ok = (dir) => FILES.every((f) => fsImpl.existsSync(path.join(dir, f)))
  const found = candidates.filter(Boolean).find(ok)
  if (found) return found
  const installed = path.join(runtimeDir, 'node_modules')
  if (ok(installed)) return installed
  if (!install) {
    throw new Error(`[sidekick] live-check needs React ${REACT_VERSION} UMD builds — set SIDEKICK_REACT_DIR to a node_modules that has them, or run with SIDEKICK_INSTALL_REACT=1`)
  }
  fsImpl.mkdirSync(runtimeDir, { recursive: true })
  if (!fsImpl.existsSync(path.join(runtimeDir, 'package.json'))) fsImpl.writeFileSync(path.join(runtimeDir, 'package.json'), '{ "private": true }\n')
  exec('npm', ['install', '--no-audit', '--no-fund', `react@${REACT_VERSION}`, `react-dom@${REACT_VERSION}`], { cwd: runtimeDir, stdio: 'inherit' })
  if (!ok(installed)) throw new Error(`[sidekick] installed React into ${runtimeDir} but the UMD builds are missing`)
  return installed
}

module.exports = { resolveReactDir, REACT_VERSION, FILES }
