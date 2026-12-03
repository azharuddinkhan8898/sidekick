'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { writeMarker, readMarker, markStopped, judge } = require('./server-log')

test('the marker says whose log it is, and a boundary line marks where this server starts', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-')), 'server.log')
  fs.writeFileSync(file, 'an earlier server\n')
  const marker = writeMarker({ serverLog: file, origin: 'http://local.test:3000', startedBy: 'sidekick launch', now: () => new Date('2026-10-12T14:02:00.000Z') })
  assert.deepEqual(marker, { origin: 'http://local.test:3000', startedAt: '2026-10-12T14:02:00.000Z', startedBy: 'sidekick launch' })
  assert.deepEqual(readMarker(file), marker)
  assert.match(fs.readFileSync(file, 'utf8'), /an earlier server\n\n--- 2026-10-12T14:02:00\.000Z sidekick launch started the dev server for http:\/\/local\.test:3000 ---\n$/)
})

test('no marker, or an unreadable one, is null', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-')), 'server.log')
  assert.equal(readMarker(file), null)
  fs.writeFileSync(`${file}.json`, '{not json')
  assert.equal(readMarker(file), null)
})

test('judge: only this session’s origin, answering now', () => {
  const m = { origin: 'http://local.test:3000', startedAt: 'x', startedBy: 'sidekick launch' }
  assert.match(judge({ marker: null, origins: ['http://local.test:3000'], up: true }).why, /no marker/)
  assert.match(judge({ marker: m, origins: ['https://staging.test'], up: true }).why, /belongs to http:\/\/local\.test:3000, not this session \(https:\/\/staging\.test\)/)
  assert.match(judge({ marker: m, origins: [], up: true }).why, /no session — start one with `sidekick launch`/)
  assert.match(judge({ marker: m, origins: ['http://local.test:3000'], up: false }).why, /not answering now/)
  assert.deepEqual(judge({ marker: m, origins: ['http://local.test:3000'], up: true }), { ok: true })
})

// sidekick kill (Plan 9): the marker says which Terminal tab or process group runs the server, so kill can
// stop exactly that one and never a server the user started.
test('writeMarker records the owner when given, and omits it otherwise', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-'))
  const owned = path.join(dir, 'a.log')
  writeMarker({ serverLog: owned, origin: 'http://local.test:3000', startedBy: 'sidekick launch', owner: { kind: 'terminal', tty: '/dev/ttys012' } })
  assert.deepEqual(JSON.parse(fs.readFileSync(`${owned}.json`, 'utf8')).owner, { kind: 'terminal', tty: '/dev/ttys012' })
  const plain = path.join(dir, 'b.log')
  writeMarker({ serverLog: plain, origin: 'http://local.test:3000', startedBy: 'sidekick launch' })
  assert.equal('owner' in JSON.parse(fs.readFileSync(`${plain}.json`, 'utf8')), false)
})

test('markStopped drops the owner and stamps stoppedAt; no marker, no write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-'))
  const file = path.join(dir, 'server.log')
  writeMarker({ serverLog: file, origin: 'http://local.test:3000', startedBy: 'sidekick launch', owner: { kind: 'process-group', pgid: 42 }, now: () => new Date('2026-10-17T09:00:00.000Z') })
  markStopped({ serverLog: file, now: () => new Date('2026-10-17T10:00:00Z') })
  assert.deepEqual(readMarker(file), { origin: 'http://local.test:3000', startedAt: '2026-10-17T09:00:00.000Z', startedBy: 'sidekick launch', stoppedAt: '2026-10-17T10:00:00.000Z' })
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-'))
  assert.equal(markStopped({ serverLog: path.join(empty, 'server.log') }), null)
  assert.deepEqual(fs.readdirSync(empty), [])
})
