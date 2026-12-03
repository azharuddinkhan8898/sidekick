// plugins/sidekick/bridge/console-log.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { createConsoleLog, dropTokens, mapStacks } = require('./console-log')

// Playwright's page and ConsoleMessage, as far as the log reads them.
const fakePage = () => {
  const page = new EventEmitter()
  page.off = page.removeListener.bind(page)
  return page
}
const msg = (type, text, args = [], location = { url: 'http://a/app.js', lineNumber: 3, columnNumber: 9 }) => ({
  type: () => type,
  text: () => text,
  location: () => location,
  args: () => args.map((v) => ({ jsonValue: async () => (typeof v === 'function' ? v() : v) }))
})
const settle = () => new Promise((r) => setTimeout(r, 10))
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl'

test('records console messages and page errors with level, text, args and location', async () => {
  let t = 1000
  const page = fakePage()
  const log = createConsoleLog({ now: () => t })
  log.attach(page)
  page.emit('console', msg('warning', 'slow call', [{ ms: 900 }, 'x']))
  t = 1500
  const err = new Error('boom')
  err.stack = 'Error: boom\n    at f (http://a/app.js:10:5)'
  page.emit('pageerror', err)
  await settle()
  assert.deepEqual(log.since(0), [
    { id: 'k1', at: 1000, level: 'warning', text: 'slow call', args: [{ ms: 900 }, 'x'], location: { url: 'http://a/app.js', line: 3, column: 9 } },
    { id: 'k2', at: 1500, level: 'exception', text: 'boom', stack: 'Error: boom\n    at f (http://a/app.js:10:5)' }
  ])
  assert.deepEqual(log.since(1200).map((e) => e.id), ['k2'])
  log.detach()
  page.emit('console', msg('log', 'after'))
  assert.equal(log.since(0).length, 2, 'detached')
})

test('args are bounded like plain(), and a slow or throwing jsonValue never stalls or breaks the log', async () => {
  const page = fakePage()
  const log = createConsoleLog({ now: () => 1, argTimeoutMs: 20 })
  log.attach(page)
  page.emit('console', {
    type: () => 'log', text: () => 'a', location: () => ({}),
    args: () => [
      { jsonValue: async () => 'y'.repeat(400) },
      { jsonValue: () => new Promise(() => {}) },
      { jsonValue: async () => { throw new Error('cyclic') } }
    ]
  })
  await new Promise((r) => setTimeout(r, 60))
  const [entry] = log.since(0)
  assert.equal(entry.args[0], `${'y'.repeat(300)}…`)
  assert.equal(entry.args[1], '<unreadable>')
  assert.equal(entry.args[2], '<unreadable>')
  assert.doesNotThrow(() => page.emit('console', null), 'a listener throw never reaches the emitter')
})

test('a JWT and a Bearer token in text or args read [dropped]', async () => {
  assert.equal(dropTokens(`token ${JWT} here`), 'token [dropped] here')
  assert.equal(dropTokens('Authorization: Bearer abc.def-123'), 'Authorization: [dropped]')
  assert.deepEqual(dropTokens({ a: [JWT, { h: 'bearer XYZ' }], n: 3 }), { a: ['[dropped]', { h: '[dropped]' }], n: 3 })
  assert.equal(dropTokens('eyJust a word'), 'eyJust a word')
  const page = fakePage()
  const log = createConsoleLog({ now: () => 1 })
  log.attach(page)
  page.emit('console', msg('log', `id_token=${JWT}`, [{ auth: `Bearer ${JWT}` }]))
  const e = new Error(`bad ${JWT}`)
  e.stack = `Error: bad ${JWT}`
  page.emit('pageerror', e)
  await settle()
  const text = JSON.stringify(log.since(0))
  assert.doesNotMatch(text, /eyJhbGci/)
  assert.match(text, /id_token=\[dropped\]/)
})

test('the ring keeps 10 minutes or 5000, whichever is smaller', async () => {
  let t = 0
  const page = fakePage()
  const log = createConsoleLog({ now: () => t })
  log.attach(page)
  for (let i = 0; i < 5200; i++) page.emit('console', msg('log', `n${i}`))
  let all = log.since(0)
  assert.equal(all.length, 5000)
  assert.equal(all[0].text, 'n200')
  t = 10 * 60000 + 1
  page.emit('console', msg('log', 'late'))
  all = log.since(0)
  assert.deepEqual(all.map((e) => e.text), ['late'], 'older than 10 minutes is gone')
})

test('collect() keeps the run\'s first 5000 and counts the rest', async () => {
  const page = fakePage()
  const log = createConsoleLog({ now: () => 1 })
  log.attach(page)
  page.emit('console', msg('log', 'before'))
  const run = log.collect()
  for (let i = 0; i < 5003; i++) page.emit('console', msg('error', `e${i}`))
  const got = run.stop()
  assert.equal(got.entries.length, 5000)
  assert.equal(got.entries[0].text, 'e0')
  assert.equal(got.dropped, 3)
  page.emit('console', msg('log', 'after stop'))
  assert.equal(run.stop().entries.length, 5000, 'a stopped collector takes nothing more')
})

test('mapStacks stops at its budget and keeps unmapped frames', async () => {
  const entries = [
    { id: 'k1', level: 'exception', text: 'a', stack: 'Error: a\n    at f (http://localhost:3001/app.js:1:1)' },
    { id: 'k2', level: 'log', text: 'no stack' },
    { id: 'k3', level: 'exception', text: 'b', stack: 'Error: b\n    at g (http://localhost:3001/app.js:2:2)' },
    { id: 'k4', level: 'exception', text: 'c', stack: 'Error: c\n    at h (http://localhost:3001/app.js:3:3)' }
  ]
  const seen = []
  const mapStackImpl = async (stack, opts) => {
    seen.push(opts)
    if (stack.includes('Error: a')) return stack.replace('http://localhost:3001/app.js:1:1', 'src/App.js:12')
    if (stack.includes('Error: b')) throw new Error('no map')
    await new Promise((r) => setTimeout(r, 200))
    return 'late'
  }
  const out = await mapStacks(entries, { mapStackImpl, origins: ['http://localhost:3001'], projectRoot: '/p', budgetMs: 50 })
  assert.equal(out[0].stack, 'Error: a\n    at f (src/App.js:12)')
  assert.equal(out[1].stack, undefined)
  assert.equal(out[2].stack, entries[2].stack, 'a frame that fails keeps its URL')
  assert.equal(out[3].stack, entries[3].stack, 'past the budget: unmapped')
  assert.deepEqual(seen[0], { origins: ['http://localhost:3001'], projectRoot: '/p' })
  assert.equal(entries[0].stack.includes('localhost'), true, 'the input is not changed')
})

test('a console line\'s text is clipped to 4000 characters (final review M5)', async () => {
  const page = fakePage()
  const log = createConsoleLog({ now: () => 1 })
  log.attach(page)
  page.emit('console', msg('log', 'x'.repeat(10000)))
  const e = new Error('y'.repeat(10000))
  e.stack = 'z'.repeat(20000)
  page.emit('pageerror', e)
  const [line, exception] = log.since(0)
  assert.equal(line.text.length, 4001)
  assert.ok(line.text.endsWith('…'))
  assert.equal(exception.text.length, 4001)
  assert.equal(exception.stack.length, 8001)
})

// Plan 16a ruling 9: a run from before Plan 14 has only the page's console tail.
test('consoleFromPage: launcher-shaped entries from the page\'s tail', () => {
  const { consoleFromPage } = require('./console-log')
  assert.deepEqual(consoleFromPage([
    { level: 'warn', text: 'careful', ts: 10 },
    { level: 'error', text: 'boom', ts: 20, stack: 'at f (a.js:1:1)' },
    { level: 'log', text: 'hi', ts: 30 },
    null
  ]), [
    { id: 'k1', at: 10, level: 'warning', text: 'careful' },
    { id: 'k2', at: 20, level: 'error', text: 'boom', stack: 'at f (a.js:1:1)' },
    { id: 'k3', at: 30, level: 'log', text: 'hi' }
  ])
  assert.deepEqual(consoleFromPage(undefined), [])
})
