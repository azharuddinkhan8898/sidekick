// plugins/sidekick/bridge/route-timing.test.js
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const routeTiming = require('./route-timing')

test('route-timing: note, then read; an unknown request is null', () => {
  const request = {}
  assert.equal(routeTiming.of(request), null)
  routeTiming.noteStart(request, 100)
  assert.equal(routeTiming.of(request), null, 'a fetch that never resolved has no interval')
  routeTiming.noteEnd(request, 130)
  assert.deepEqual(routeTiming.of(request), { start: 100, end: 130 })
  assert.equal(routeTiming.of({}), null)
  assert.equal(routeTiming.of(null), null)
})
