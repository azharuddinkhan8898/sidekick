// plugins/sidekick/bridge/app-git.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { appGit } = require('./app-git')

// Answers git the way it answers in a real repo; records each call's arguments and options.
function fakeGit(answers) {
  const calls = []
  const execFileSync = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    const key = args.slice(2).join(' ')
    if (answers instanceof Error) throw answers
    if (!(key in answers)) throw new Error(`unexpected git ${key}`)
    return answers[key]
  }
  return { execFileSync, calls }
}

test('appGit: clean, dirty, and not a repo (null)', () => {
  const clean = fakeGit({ 'rev-parse --abbrev-ref HEAD': 'feature/x\n', 'rev-parse HEAD': 'abc123\n', 'status --porcelain': '' })
  assert.deepEqual(appGit('/repo', { execFileSync: clean.execFileSync }), { branch: 'feature/x', commit: 'abc123', dirty: false })
  for (const c of clean.calls) {
    assert.equal(c.cmd, 'git')
    assert.deepEqual(c.args.slice(0, 2), ['-C', '/repo'])
    assert.equal(c.opts.timeout, 2000)
  }
  const dirty = fakeGit({ 'rev-parse --abbrev-ref HEAD': 'main\n', 'rev-parse HEAD': 'def\n', 'status --porcelain': ' M a.js\n' })
  assert.deepEqual(appGit('/repo', { execFileSync: dirty.execFileSync }), { branch: 'main', commit: 'def', dirty: true })
  assert.equal(appGit('/tmp/x', { execFileSync: fakeGit(new Error('not a git repository')).execFileSync }), null)
  assert.equal(appGit('', { execFileSync: clean.execFileSync }), null)
})
