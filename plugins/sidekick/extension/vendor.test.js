// plugins/sidekick/extension/vendor.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const RRWEB = path.join(__dirname, 'vendor', 'rrweb-record.min.js')

test('rrweb vendored: loading it defines rrwebRecord.record, even with an AMD define and a module global on the page', () => {
  const ctx = vm.createContext({ define: Object.assign(() => {}, { amd: true }), module: {}, exports: {} })
  vm.runInContext(fs.readFileSync(RRWEB, 'utf8'), ctx)
  assert.equal(typeof ctx.rrwebRecord, 'object')
  assert.equal(typeof ctx.rrwebRecord.record, 'function')
  assert.deepEqual(ctx.module, {}, "the page's module global is left alone")
})

test('rrweb vendored: no sourceMappingURL, and the header names 2.1.7', () => {
  const text = fs.readFileSync(RRWEB, 'utf8')
  const lines = text.trimEnd().split('\n')
  assert.doesNotMatch(lines[lines.length - 1], /sourceMappingURL/)
  // The one left is inside the embedded image-bitmap worker's source string, not a comment of this file.
  assert.equal(text.match(/sourceMappingURL=/g).length, 1)
  assert.match(text.match(/sourceMappingURL=\S+/)[0], /image-bitmap-data-url-worker/)
  assert.match(lines.slice(0, 6).join('\n'), /@rrweb\/record 2\.1\.7/)
})
