// plugins/sidekick/probes/fixtures.js — for the catalogue's tests only. It is outside catalogue/, so it can
// never be named as a probe. Builds a stand-in value from a shape verify/capture-probe-fixtures.js recorded
// from the real library: the same own keys, methods on a prototype (as a class has them), the same
// primitive values. `impl` replaces what a probe calls, nested like the value:
//   fromShape(shape, { store: { getState: () => state } })
'use strict'
const fs = require('fs')
const path = require('path')

const DIR = path.join(__dirname, 'catalogue', 'fixtures')
const isPlain = (v) => Boolean(v) && Object.getPrototypeOf(v) === Object.prototype

function fixtures(library) {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')))
    .filter((x) => x.library === library)
}

function fromShape(shape, impl = {}) {
  if (!shape) return undefined
  switch (shape.type) {
    case 'null': return null
    case 'undefined': case 'cycle': case 'throws': return undefined
    case 'function': return function stand () {}
    case 'array': return (shape.items || []).map((s) => fromShape(s))
    case 'object': break
    default: return shape.value
  }
  const proto = {}
  for (const m of shape.methods || []) proto[m] = typeof impl[m] === 'function' ? impl[m] : function stand () {}
  const obj = Object.create(proto)
  const keys = Array.isArray(shape.keys) ? Object.fromEntries(shape.keys.map((k) => [k, { type: 'undefined' }])) : (shape.keys || {})
  for (const [k, s] of Object.entries(keys)) {
    const given = impl[k]
    obj[k] = given !== undefined && !(isPlain(given) && s.type === 'object') ? given : fromShape(s, isPlain(given) ? given : {})
  }
  return obj
}

module.exports = { fixtures, fromShape }
