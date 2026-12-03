'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { resolveProjectRoot } = require('./project-root')

// A fake filesystem: the set of paths that exist.
const fsWith = (...paths) => (p) => paths.includes(p)

test('$CLAUDE_PROJECT_DIR wins', () => {
  assert.equal(resolveProjectRoot({ env: { CLAUDE_PROJECT_DIR: '/work/app' }, cwd: '/tmp', exists: fsWith() }), '/work/app')
})

test('a relative $CLAUDE_PROJECT_DIR is resolved against cwd', () => {
  assert.equal(resolveProjectRoot({ env: { CLAUDE_PROJECT_DIR: 'app' }, cwd: '/work', exists: fsWith() }), path.resolve('/work', 'app'))
})

test('otherwise the nearest ancestor with .sidekick/', () => {
  const exists = fsWith('/work/repo/.sidekick', '/work/repo/.git')
  assert.equal(resolveProjectRoot({ env: {}, cwd: '/work/repo/app/src', exists }), '/work/repo')
})

test('.sidekick/ beats a nearer .git (a nested checkout inside the project)', () => {
  const exists = fsWith('/work/repo/.sidekick', '/work/repo/vendor/lib/.git')
  assert.equal(resolveProjectRoot({ env: {}, cwd: '/work/repo/vendor/lib', exists }), '/work/repo')
})

test('with no .sidekick/ anywhere, the nearest .git ancestor — same root from a subdirectory', () => {
  const exists = fsWith('/work/repo/.git')
  assert.equal(resolveProjectRoot({ env: {}, cwd: '/work/repo/app', exists }), '/work/repo')
  assert.equal(resolveProjectRoot({ env: {}, cwd: '/work/repo', exists }), '/work/repo')
})

test('with neither, cwd itself', () => {
  assert.equal(resolveProjectRoot({ env: {}, cwd: '/tmp/scratch', exists: fsWith() }), '/tmp/scratch')
})

test('a path with spaces survives', () => {
  const root = '/Users/x/projects/todo-app'
  assert.equal(resolveProjectRoot({ env: {}, cwd: `${root}/app`, exists: fsWith(`${root}/.git`) }), root)
})

test('the root is the real path, so /tmp and /private/tmp are one project', () => {
  const real = (p) => p.replace(/^\/tmp/, '/private/tmp')
  assert.equal(resolveProjectRoot({ env: { CLAUDE_PROJECT_DIR: '/tmp/app' }, cwd: '/', exists: () => false, realpath: real }), '/private/tmp/app')
  assert.equal(resolveProjectRoot({ env: {}, cwd: '/tmp/app/src', exists: (p) => p === '/tmp/app/.git', realpath: real }), '/private/tmp/app')
  assert.equal(resolveProjectRoot({ env: { CLAUDE_PROJECT_DIR: '/gone' }, cwd: '/', exists: () => false, realpath: () => { throw new Error('ENOENT') } }), '/gone', 'a missing path is kept as given')
})

const fs = require('fs')
const os = require('os')
const { isInside } = require('./project-root')

test('isInside: the root itself and anything under it, never a sibling that shares a prefix', () => {
  assert.equal(isInside('/work/app', '/work/app'), true)
  assert.equal(isInside('/work/app/e2e/tests', '/work/app'), true)
  assert.equal(isInside('/work/app/e2e/../e2e', '/work/app'), true)
  assert.equal(isInside('/work/app2', '/work/app'), false, 'a shared prefix is not nesting')
  assert.equal(isInside('/work', '/work/app'), false)
  assert.equal(isInside('/work/app/../other', '/work/app'), false)
  assert.equal(isInside('/work/app/..foo', '/work/app'), true, 'a folder whose name starts with two dots is inside')
})

test('isInside real: a symlinked spelling of the project is the project (macOS /tmp is /private/tmp)', (t) => {
  const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-inside-')))
  const link = path.join(fs.realpathSync(os.tmpdir()), `sk-inside-link-${process.pid}`)
  fs.mkdirSync(path.join(real, 'sub'))
  fs.symlinkSync(real, link)
  t.after(() => { fs.rmSync(link, { force: true }); fs.rmSync(real, { recursive: true, force: true }) })
  assert.equal(isInside(path.join(link, 'sub'), real), false, 'lexically it is elsewhere')
  assert.equal(isInside(path.join(link, 'sub'), real, { real: true }), true)
  assert.equal(isInside('/definitely/not/there', real, { real: true }), false)
})
