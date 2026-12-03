'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { readVersion, VERSION, PLUGIN_ROOT } = require('./version')

test('the version comes from the plugin manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin/plugin.json'), 'utf8'))
  assert.equal(VERSION, manifest.version)
})

test('a missing or broken manifest reads as 0.0.0, never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ver-'))
  assert.equal(readVersion(dir), '0.0.0')
  fs.mkdirSync(path.join(dir, '.claude-plugin'))
  fs.writeFileSync(path.join(dir, '.claude-plugin/plugin.json'), '{ nope')
  assert.equal(readVersion(dir), '0.0.0')
})
