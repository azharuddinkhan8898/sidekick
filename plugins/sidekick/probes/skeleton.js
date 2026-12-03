// plugins/sidekick/probes/skeleton.js
// The template for one of the app's own contexts as a probe (spec §6.7): `sidekick init --skeleton <name>
// --keys a,b` writes .sidekick/probes/<name>.js and its test from it. MATCH_KEYS are keys the provider's
// value always has; a displayName exists only if the app sets one, so a probe never matches on it.
'use strict'

const SKELETON_NAME = /^[a-z][a-z0-9-]*$/
const KEY = /^[A-Za-z_$][\w$]*$/

function renderSkeleton({ name, matchKeys }) {
  if (!SKELETON_NAME.test(name)) throw new Error(`[sidekick] a probe name is lowercase letters, digits and - (got "${name}")`)
  if (!Array.isArray(matchKeys) || !matchKeys.length || !matchKeys.every((k) => KEY.test(k))) {
    throw new Error('[sidekick] --keys takes the context value\'s key names, comma-separated: --keys sessionId,messages')
  }
  const keys = matchKeys.map((k) => `'${k}'`).join(', ')
  const probe = `// The ${name} context's value on a pick, as a Sidekick probe: \`sidekick context --extra ${name}\`.
// Written by \`sidekick init --skeleton\`. A context value counts as this one when it has every key in MATCH_KEYS.
;(function () {
  'use strict'
  const MATCH_KEYS = [${keys}]

  function matches (value) {
    try {
      return Boolean(value) && typeof value === 'object' && MATCH_KEYS.every((k) => k in value)
    } catch {
      return false
    }
  }

  function collect ({ contextValues = [] } = {}) {
    const value = contextValues.find(matches)
    if (!value) return undefined
    // TODO: a field the app computes from the value goes here, computed the way the app does it.
    return value
  }

  const api = { MATCH_KEYS, matches, collect }
  if (typeof module !== 'undefined' && module && module.exports) module.exports = api
  if (typeof window !== 'undefined' && window.DEV_CHAT_PROBE && typeof window.DEV_CHAT_PROBE.contribute === 'function') {
    window.DEV_CHAT_PROBE.contribute('${name}', { scope: 'element', collect })
  }
})()
`
  const test = `// Run: node --test .sidekick/probes/${name}.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { collect, matches } = require('./${name}')

// One value with the provider's real keys. Replace these values with ones the app really holds.
const VALUE = { ${matchKeys.map((k) => `${k}: '${k}'`).join(', ')} }

test('the context value is recognised by its keys and returned', () => {
  assert.equal(matches(VALUE), true)
  assert.deepEqual(collect({ contextValues: [{ other: 1 }, VALUE] }), VALUE)
})

test('nothing comes back when the context is absent', () => {
  assert.equal(collect({ contextValues: [{ other: 1 }] }), undefined)
  assert.equal(collect({}), undefined)
})
`
  return { probe, test }
}

module.exports = { renderSkeleton, SKELETON_NAME, KEY }
