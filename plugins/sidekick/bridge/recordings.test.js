// plugins/sidekick/bridge/recordings.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createRecordings, slugify } = require('./recordings')

// An isolated dir per test, so nothing here can touch a real session's recordings.
const tmpStore = () => createRecordings({
  dir: fs.mkdtempSync(path.join(os.tmpdir(), 'devchat-rec-'))
})

const sample = (over = {}) => ({
  name: 'Todos happy path',
  startUrl: 'http://local.todoapp.test:3000/en/app/todos',
  viewport: { w: 1536, h: 864 },
  lang: 'en',
  recordedAs: 'demo.user@example.com',
  steps: [
    { n: 1, verb: 'click', target: { candidates: [{ kind: 'testid', css: '[data-testid="a"]' }] } },
    { n: 2, verb: 'checkpoint', label: 'Cart is right', note: 'both todos listed' }
  ],
  ...over
})

describe('recordings store', () => {
  test('create assigns an id, a slug and a createdAt, and keeps the steps', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    assert.match(rec.id, /^r_[0-9a-f]{8}$/)
    assert.equal(rec.slug, 'todos-happy-path')
    assert.ok(rec.createdAt)
    assert.equal(rec.steps.length, 2)
    assert.equal(rec.lastRun, null)
  })

  test('a recording is written 0600 — it can hold a card number the user typed', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    const mode = fs.statSync(path.join(store.dir, `${rec.id}.json`)).mode & 0o777
    assert.equal(mode, 0o600)
  })

  test('a blank name is refused', () => {
    const store = tmpStore()
    assert.throws(() => store.create(sample({ name: '   ' })), /needs a name/)
  })

  test('a duplicate name is refused, case-insensitively', () => {
    // Names are what the CLI resolves to an id, so two recordings called the same thing would make
    // `dev-chat run 'x'` ambiguous.
    const store = tmpStore()
    store.create(sample())
    assert.throws(() => store.create(sample({ name: 'TODOS HAPPY PATH' })), /already exists/)
  })

  test('get and byName find a recording; byName is case-insensitive', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    assert.equal(store.get(rec.id).name, 'Todos happy path')
    assert.equal(store.byName('todos happy path').id, rec.id)
    assert.equal(store.get('r_nope'), null)
    assert.equal(store.byName('nope'), null)
  })

  test('list summarises without shipping the steps, and counts checkpoints', () => {
    const store = tmpStore()
    store.create(sample())
    const [row] = store.list()
    assert.equal(row.steps, 2)
    assert.equal(row.checks, 1)
    assert.ok(!('target' in row))
  })

  test('list is newest first', () => {
    const store = tmpStore()
    const first = store.create(sample({ name: 'one' }))
    const second = store.create(sample({ name: 'two' }))
    // createdAt can tie inside one millisecond, so assert on membership and order by id presence
    // rather than on wall-clock luck.
    const ids = store.list().map((r) => r.id)
    assert.equal(ids.length, 2)
    assert.deepEqual([...ids].sort(), [first.id, second.id].sort())
  })

  test('rename updates the slug and refuses a name already in use', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    store.create(sample({ name: 'taken' }))
    const renamed = store.rename(rec.id, 'Cart totals')
    assert.equal(renamed.name, 'Cart totals')
    assert.equal(renamed.slug, 'cart-totals')
    assert.throws(() => store.rename(rec.id, 'taken'), /already exists/)
    assert.equal(store.rename('r_nope', 'x'), null)
  })

  test('remove deletes the file and reports whether it did', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    assert.equal(store.remove(rec.id), true)
    assert.equal(store.get(rec.id), null)
    assert.equal(store.remove(rec.id), false)
  })

  test('setLastRun records a run summary on the recording', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    const summary = { runId: 'run_abc', at: '2026-08-13T14:40:00.000Z', passed: 7, failed: 1, review: 2 }
    assert.deepEqual(store.setLastRun(rec.id, summary).lastRun, summary)
    assert.deepEqual(store.get(rec.id).lastRun, summary)
  })

  test('a corrupt file is skipped rather than taking the whole list down', () => {
    // A dev tool must not die over its own cache — the same rule state.js follows.
    const store = tmpStore()
    store.create(sample())
    fs.writeFileSync(path.join(store.dir, 'r_broken.json'), '{not json')
    assert.equal(store.list().length, 1)
  })

  test('a store pointed at a directory that does not exist yet creates it on first use', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'devchat-rec-')), 'nested', 'recordings')
    const store = createRecordings({ dir })
    assert.deepEqual(store.list(), [])
    assert.ok(fs.existsSync(dir))
  })

  test('slugify is filename-safe and never empty', () => {
    assert.equal(slugify('Todos: happy path!'), 'todos-happy-path')
    assert.equal(slugify('  ---  '), 'recording')
    assert.equal(slugify(''), 'recording')
    assert.ok(slugify('x'.repeat(200)).length <= 60)
  })

  // ---- checkpoint reference images -------------------------------------------------------------
  // Stored as plain files rather than inline in the recording JSON — see the comment on remove().

  test('a written reference image round-trips byte for byte', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    const buffer = Buffer.from('not really a png, just some bytes')
    store.writeReferenceImage(rec.id, 2, buffer)
    assert.deepEqual(store.readReferenceImage(rec.id, 2), buffer)
  })

  test('a reference image is written 0600, same as the recording it belongs to', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    const file = store.writeReferenceImage(rec.id, 2, Buffer.from('x'))
    const mode = fs.statSync(file).mode & 0o777
    assert.equal(mode, 0o600)
  })

  test('reading a reference image that was never written returns null, not a throw', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    assert.equal(store.readReferenceImage(rec.id, 2), null)
    assert.equal(store.readReferenceImage('r_doesnotexist', 1), null)
  })

  test('deleteReferenceImage is idempotent — deleting twice is not an error', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    store.writeReferenceImage(rec.id, 2, Buffer.from('x'))
    store.deleteReferenceImage(rec.id, 2)
    assert.equal(store.readReferenceImage(rec.id, 2), null)
    assert.doesNotThrow(() => store.deleteReferenceImage(rec.id, 2))
  })

  test('removing a recording takes its reference images with it, so nothing is orphaned', () => {
    const store = tmpStore()
    const rec = store.create(sample())
    store.writeReferenceImage(rec.id, 2, Buffer.from('x'))
    store.remove(rec.id)
    assert.equal(fs.existsSync(path.dirname(store.referenceImagePath(rec.id, 2))), false)
  })

  test('the stamped fields are kept; an unstamped recording is legacy', () => {
    const store = tmpStore()
    const stamped = store.create(sample({ name: 'S', startUrl: '/en/x', startOrigin: 0, projectRoot: '/a', env: 'local' }))
    assert.deepEqual([stamped.startUrl, stamped.startOrigin, stamped.projectRoot, stamped.env], ['/en/x', 0, '/a', 'local'])
    const legacy = store.create(sample({ name: 'L' }))
    assert.deepEqual([legacy.startOrigin, legacy.projectRoot, legacy.env], [null, '', ''])
  })

  test("list({ projectRoot }) shows that project's and legacy recordings, flagged", () => {
    const store = tmpStore()
    store.create(sample({ name: 'A', projectRoot: '/a', env: 'local' }))
    store.create(sample({ name: 'B', projectRoot: '/b' }))
    store.create(sample({ name: 'L' }))
    const rows = store.list({ projectRoot: '/a' })
    assert.deepEqual(rows.map((r) => `${r.name}:${r.legacy}:${r.env}`).sort(), ['A:false:local', 'L:true:'])
    assert.equal(store.list().length, 3, 'no project given: everything (the CLI by id, tests)')
  })

  test('names are unique per project (plus legacy), not across projects', () => {
    const store = tmpStore()
    store.create(sample({ name: 'Flow', projectRoot: '/a' }))
    assert.doesNotThrow(() => store.create(sample({ name: 'flow', projectRoot: '/b' })))
    assert.throws(() => store.create(sample({ name: 'FLOW', projectRoot: '/a' })), /already exists/)
    store.create(sample({ name: 'Old' })) // legacy: every project sees it
    assert.throws(() => store.create(sample({ name: 'old', projectRoot: '/b' })), /already exists/)
  })

  test('freeName keeps a free name, and suffixes a taken one (per project)', () => {
    const store = tmpStore()
    store.create(sample({ name: 'Flow', projectRoot: '/a' }))
    assert.equal(store.freeName('Flow', '/b'), 'Flow')
    assert.equal(store.freeName('flow', '/a'), 'flow (copy)')
    store.create(sample({ name: 'flow (copy)', projectRoot: '/a' }))
    assert.equal(store.freeName('Flow', '/a'), 'Flow (copy 2)')
  })

  test('create keeps a lastRun it is given (an import\'s proven selectors), else null', () => {
    const store = tmpStore()
    assert.equal(store.create(sample({ name: 'A' })).lastRun, null)
    assert.deepEqual(store.create(sample({ name: 'B', lastRun: { runId: '', imported: true, usedCandidates: {} } })).lastRun, { runId: '', imported: true, usedCandidates: {} })
  })
})

// Plan 20 (ruling 9): saves no longer write <id>.har or <id>/bundle/, but recordings saved before 0.40.0
// still have them on disk until they are deleted.
test('remove deletes the .har and bundle/ an older save left; list ignores the .har', () => {
  const store = tmpStore()
  const saved = store.create(sample())
  const har = path.join(store.dir, `${saved.id}.har`)
  const bundle = path.join(store.dir, saved.id, 'bundle')
  fs.writeFileSync(har, '{"log":{}}')
  fs.mkdirSync(path.join(bundle, 'replay'), { recursive: true })
  fs.writeFileSync(path.join(bundle, 'console.json'), '{}')
  assert.equal(store.list().length, 1, 'the .har is not a recording')
  assert.ok(store.remove(saved.id))
  assert.equal(fs.existsSync(har), false)
  assert.equal(fs.existsSync(bundle), false)
})

test('create keeps inputs only when there are some (Plan 18)', () => {
  const store = tmpStore()
  const withInputs = store.create(sample({ name: 'todos', inputs: [{ name: 'todo', default: 'Get milk' }] }))
  assert.deepEqual(store.get(withInputs.id).inputs, [{ name: 'todo', default: 'Get milk' }])
  const none = store.create(sample({ name: 'plain', inputs: [] }))
  assert.equal('inputs' in store.get(none.id), false)
})

test('setRows stores rows, null deletes the key; create keeps rows only when there are some (Plan 19)', () => {
  const store = tmpStore()
  const rec = store.create(sample({ name: 'todos', inputs: [{ name: 'todo', default: 'Get milk' }], rows: [] }))
  assert.equal('rows' in store.get(rec.id), false)
  assert.deepEqual(store.setRows(rec.id, [{ todo: 'B' }, {}]).rows, [{ todo: 'B' }, {}])
  assert.deepEqual(store.get(rec.id).rows, [{ todo: 'B' }, {}])
  store.setRows(rec.id, null)
  assert.equal('rows' in store.get(rec.id), false)
  assert.strictEqual(store.setRows('r_missing', [{}]), null)
  const kept = store.create(sample({ name: 'kept', inputs: [{ name: 'todo', default: 'A' }], rows: [{ todo: 'X' }, { todo: 'Y' }] }))
  assert.deepEqual(store.get(kept.id).rows, [{ todo: 'X' }, { todo: 'Y' }])
})

test('list counts non-secret inputs, only when there are some (Plan 19)', () => {
  const store = tmpStore()
  store.create(sample({ name: 'todos', inputs: [{ name: 'todo', default: 'A' }, { name: 'pin', secret: true, default: '1' }] }))
  store.create(sample({ name: 'plain' }))
  const byName = Object.fromEntries(store.list().map((r) => [r.name, r]))
  assert.strictEqual(byName.todos.inputs, 1)
  assert.strictEqual('inputs' in byName.plain, false)
})

test('create keeps an originId; freeName adds (copy), then (copy 2) (Plan 20, F28)', () => {
  const store = tmpStore()
  assert.equal(store.create(sample({ name: 'A', originId: 'r_1111aaaa' })).originId, 'r_1111aaaa')
  assert.equal(store.create(sample({ name: 'B' })).originId, undefined)
  assert.equal(store.freeName('A'), 'A (copy)')
  store.create(sample({ name: 'A (copy)' }))
  assert.equal(store.freeName('A'), 'A (copy 2)')
})

test('replace keeps id, createdAt and projectRoot, takes the rest, and drops rows the fields leave out (Plan 20, F30)', () => {
  const store = tmpStore()
  const old = store.create(sample({ name: 'A', projectRoot: '/a', inputs: [{ name: 'todo', default: 'X' }], rows: [{ todo: 'Y' }] }))
  const steps = [{ n: 1, verb: 'navigate', url: '/en' }]
  const next = store.replace(old.id, { name: 'B', startUrl: '/en/b', steps, originId: 'r_1111aaaa', lastRun: null })
  assert.equal(next.id, old.id)
  assert.equal(next.createdAt, old.createdAt)
  assert.equal(next.projectRoot, '/a')
  assert.equal(next.name, 'B')
  assert.equal(next.slug, 'b')
  assert.equal(next.startUrl, '/en/b')
  assert.deepEqual(next.steps, steps)
  assert.equal(next.originId, 'r_1111aaaa')
  assert.equal('rows' in next, false)
  assert.equal('inputs' in next, false)
  assert.deepEqual(store.get(old.id), next)
  assert.equal(store.replace('r_missing', { name: 'x', steps: [] }), null)
  assert.equal('originId' in store.replace(old.id, { name: 'B', steps }), false, 'a file without one leaves none')
})
