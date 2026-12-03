// plugins/sidekick/bridge/react-errors.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { expandMinified, expandEntries } = require('./react-errors')

const TAIL = 'for the full message or use the non-minified dev environment for full errors and additional helpful warnings.'

test('React 19 form, with args substituted in order', () => {
  const out = expandMinified(`Uncaught Error: Minified React error #31; visit https://react.dev/errors/31?args[]=object%20with%20keys%20%7Ba%7D ${TAIL}`)
  assert.match(out, /^Uncaught Error: React error #31 \(expanded from the minified build\): Objects are not valid as a React child \(found: object with keys \{a\}\)/)
})

test('React 18 form (error-decoder?invariant=)', () => {
  const out = expandMinified(`Minified React error #418; visit https://reactjs.org/docs/error-decoder.html?invariant=418 ${TAIL}`)
  assert.match(out, /^React error #418 \(expanded from the minified build\): Hydration failed/)
})

test('an unknown code stays verbatim; missing args leave %s; two errors in one line both expand', () => {
  const unknown = `Minified React error #99999; visit https://react.dev/errors/99999 ${TAIL}`
  assert.equal(expandMinified(unknown), unknown)
  assert.match(expandMinified(`Minified React error #31; visit https://react.dev/errors/31 ${TAIL}`), /\(found: %s\)/)
  const two = `a Minified React error #418; visit https://react.dev/errors/418 ${TAIL} b Minified React error #423; visit https://react.dev/errors/423 ${TAIL}`
  assert.equal((expandMinified(two).match(/expanded from the minified build/g) || []).length, 2)
})

test('expandEntries rewrites text, message and stack, and leaves the rest', () => {
  const [e] = expandEntries([{ level: 'error', text: `Minified React error #418; visit https://react.dev/errors/418 ${TAIL}`, n: 1 }])
  assert.match(e.text, /Hydration failed/)
  assert.equal(e.n, 1)
  assert.equal(expandMinified(undefined), '')
})

test('a line clipped by the recorder (300 chars + …) still expands — tail or URL cut short', () => {
  const tailCut = 'Error: Minified React error #31; visit https://react.dev/errors/31?args[]=object%20with%20keys%20%7Bfoo%7D for the full mess…'
  const out = expandMinified(tailCut)
  assert.match(out, /React error #31 \(expanded from the minified build\): Objects are not valid as a React child \(found: object with keys \{foo\}\)/)
  assert.match(out, /…$/, 'the clip mark stays: the line was cut')
  const urlCut = 'Minified React error #418; visit https://react.dev/errors/418?args[]=ab…'
  assert.match(expandMinified(urlCut), /React error #418 \(expanded from the minified build\): Hydration failed/)
})
