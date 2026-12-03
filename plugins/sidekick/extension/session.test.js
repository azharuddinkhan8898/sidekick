'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createSessionLoader } = require('./session')

const fakeFetch = (bodies) => {
  let n = 0
  const fetchImpl = async () => {
    const body = bodies[Math.min(n, bodies.length - 1)]
    n += 1
    if (body instanceof Error) throw body
    return { json: async () => body }
  }
  return { fetchImpl, calls: () => n }
}

test('the port comes from session.json, and it is read once', async () => {
  const f = fakeFetch([{ port: 4698, name: 'App' }])
  const s = createSessionLoader({ fetchImpl: f.fetchImpl, url: 'chrome-extension://x/session.json' })
  assert.deepEqual(await s.load(), { port: 4698, name: 'App', base: 'http://127.0.0.1:4698' })
  await s.load()
  assert.equal(f.calls(), 1)
})

test('a failed read is retried on the next call, not cached', async () => {
  const f = fakeFetch([new Error('not yet'), { port: 4599 }])
  const s = createSessionLoader({ fetchImpl: f.fetchImpl, url: 'u' })
  await assert.rejects(s.load(), /not yet/)
  assert.equal((await s.load()).port, 4599)
})

test('a session.json without a port is an error, never a guessed port', async () => {
  const s = createSessionLoader({ fetchImpl: fakeFetch([{ name: 'x' }]).fetchImpl, url: 'u' })
  await assert.rejects(s.load(), /no port/)
})
