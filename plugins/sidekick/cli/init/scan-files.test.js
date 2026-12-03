'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { walk, reader, envEntries, stripJsonComments, MAX_FILE_BYTES } = require('./scan-files')

function materialize(tree) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-scan-')))
  for (const [rel, content] of Object.entries(tree)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), content)
  }
  return root
}

test('the walk skips build output, dependencies, tooling dot-folders and a nested repo', () => {
  const root = materialize({
    'a.js': '', 'node_modules/x/index.js': '', '.git/HEAD': '', '.next/x.js': '', 'dist/x.js': '', 'build/x.js': '',
    'coverage/x.js': '', 'out/x.js': '', '.vscode/s.json': '', '.superpowers/p.md': '', '.sidekick/config.js': '',
    'sub/b.js': '', 'vendor-repo/.git/HEAD': '', 'vendor-repo/c.js': ''
  })
  assert.deepEqual(walk(root).files, ['.sidekick/config.js', 'a.js', 'sub/b.js'])
})

test('the walk stops at maxFiles and says so', () => {
  const root = materialize({ 'a.js': '', 'b.js': '', 'c.js': '' })
  assert.deepEqual(walk(root, { maxFiles: 2 }), { files: ['a.js', 'b.js'], truncated: true })
})

test('a file over 1 MB reads as null; a missing one too', () => {
  const root = materialize({ 'big.js': 'x'.repeat(MAX_FILE_BYTES + 1), 'small.js': 'ok' })
  const read = reader(root)
  assert.equal(read('big.js'), null)
  assert.equal(read('small.js'), 'ok')
  assert.equal(read('gone.js'), null)
})

// Review Focus 3
test('.env values: origins (no credentials, path or query), ports and hostnames survive; nothing else does', () => {
  const entries = envEntries([
    'PORT=3005', 'HOST=local.shop.test', 'API_URL="https://u:s3cr3t@api.example.com/v1?key=abc"',
    'SESSION_SECRET=sk-test-not-a-secret', 'DATABASE_URL=postgres://user:pw@db:5432/x',
    'export NEXT_PUBLIC_SITE_URL=https://shop.example.com/en # the site', 'EMPTY=', '# PORT=1', 'TEMPLATED=https://${HOST}/x'
  ].join('\n'))
  assert.deepEqual(entries.map(({ key, kind, value }) => [key, kind, value]), [
    ['PORT', 'port', 3005], ['HOST', 'host', 'local.shop.test'],
    ['API_URL', 'origin', 'https://api.example.com'], ['NEXT_PUBLIC_SITE_URL', 'origin', 'https://shop.example.com']
  ])
  const text = JSON.stringify(entries)
  for (const secret of ['s3cr3t', 'key=abc', 'sk-test-not-a-secret', 'pw@db']) assert.ok(!text.includes(secret), secret)
})

test('stripJsonComments keeps // inside strings and drops comments and trailing commas', () => {
  const text = '{\n  // a comment\n  "$schema": "https://biomejs.dev/x.json", /* block */\n  "a": [1, 2,],\n}\n'
  assert.deepEqual(JSON.parse(stripJsonComments(text)), { $schema: 'https://biomejs.dev/x.json', a: [1, 2] })
})
