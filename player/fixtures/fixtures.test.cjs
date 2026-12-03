// The fixture exports are built by bridge/bundle.js and bridge/folder-run-zip.js at test time (fixtures/make.cjs),
// so the player's tests always run on the current format. These check the fixtures still cover what the tests
// rely on.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readBundle } = require('../../plugins/sidekick/bridge/bundle')
const make = require('./make.cjs')

test('player fixtures: writeFixtures builds every zip the tests read, each a readable export', async () => {
  const fs = require('fs')
  const os = require('os')
  const path = require('path')
  const dir = await make.writeFixtures(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-fixtures-')))
  try {
    assert.deepEqual(fs.readdirSync(dir).sort(), ['folder-run.zip', 'no-replay.zip', 'recording.zip', 'run.zip', 'session.zip'])
    for (const name of ['no-replay.zip', 'recording.zip', 'run.zip', 'session.zip']) assert.ok(readBundle(fs.readFileSync(path.join(dir, name))).manifest, name)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('player fixtures: runExport has all five @sheet places and a failed checkpoint problem', () => {
  const { files, manifest } = readBundle(make.runExport().buffer)
  const events = JSON.parse(files.get('replay/events.json').toString())
  const isRef = (v) => typeof v === 'string' && /^@sheet:[0-9a-f]{32}$/.test(v)
  const inTree = (node) => Boolean(node && ((node.attributes && isRef(node.attributes._cssText)) || (node.childNodes || []).some(inTree)))
  const mutation = events.filter((e) => e.type === 3 && e.data.source === 0)
  assert.ok(events.some((e) => e.type === 2 && inTree(e.data.node)), 'full snapshot _cssText')
  assert.ok(mutation.some((e) => e.data.adds.some((a) => inTree(a.node))), 'added tree _cssText')
  assert.ok(mutation.some((e) => e.data.attributes.some((a) => isRef(a.attributes._cssText))), 'attribute change')
  assert.ok(mutation.some((e) => e.data.adds.some((a) => a.node.type === 3 && isRef(a.node.textContent)) && e.data.texts.some((t) => isRef(t.value))), 'text node and texts[]')
  assert.ok(events.some((e) => e.type === 3 && e.data.source === 15 && e.data.styles.some((s) => /^[0-9a-f]{32}$/.test(s._sheet))), 'adopted _sheet')
  assert.deepEqual([...new Set(manifest.problems.map((p) => p.kind))].sort(), ['call', 'checkpoint', 'exception'])
  assert.equal(manifest.replay.sheets, 3)
})
