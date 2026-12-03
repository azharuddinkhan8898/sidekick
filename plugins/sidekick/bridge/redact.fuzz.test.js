// Differential fuzz harness for the redaction policy.
//
// WHY THIS EXISTS: every round of this work shipped a green curated suite, and two credential-
// emitting defects survived all of them — a MASK_KEY whose value was a *container* (the walk
// short-circuited, emitting the subtree verbatim) and a credential-shaped *object key* (the walk
// wrote `out[k]` without ever looking at `k`). Neither shape was in the curated corpus, and an
// earlier round's claim of "20,000 fuzzed bodies" left nothing behind that anyone could re-run.
// So the corpus is committed here, seeded and deterministic, and the generators are built around
// exactly the shapes that were missed.
//
// THE PROPERTY, stated so it needs no copy of the old module: redaction is monotone. For every
// generated input,
//   1. no substring of the output may match a VALUE_RULES pattern, and
//   2. no value placed under a DROP_KEY key may appear anywhere in the output.
// Both were true of the pre-change behaviour for the inputs it handled, so anything the old code
// redacted is still redacted; a fix that quietly weakened either one fails here.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const { redact, VALUE_RULES } = require('./redact')

const SEED = 0x5eed1234
const CASES = 3000

// Deterministic PRNG (mulberry32). A failure prints its case index, and re-running the file
// reproduces it exactly — a fuzz failure nobody can reproduce is just a rumour.
function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'

// Values a VALUE_RULES pattern claims by shape. These must never reach the output in any position.
const CREDENTIALS = [
  JWT,
  'Bearer faketoken_0123456789abcdefghij',
  'A'.repeat(200),
  'Q'.repeat(180) + '==',
  'data:application/octet-stream;base64,' + 'A'.repeat(200) + '=='
]

const BENIGN_VALUES = ['TASK-50', 'Choose board', 'high', 'hello world', 42, 3400, true, false, null, '']

const DROP_KEYS = ['token', 'password', 'cvv', 'apiKey', 'api_key', 'authorization', 'jwt', 'secret', 'cardNumber']
const MASK_KEYS = ['email', 'phoneNumber', 'postalCode', 'dob', 'address', 'billingAddress', 'nationalId', 'streetName']
const BENIGN_KEYS = ['boardId', 'amount', 'data', 'value', 'x', 'shipping', 'items', 'note', 'meta', 'line1']
const BODY_KEYS = ['body', 'reqBody']
// A credential sitting in KEY position — the H2 shape. `{"eyJhbGci…":1}` is a real captured shape
// (a token used as a map key), and nothing in the object walk used to look at it.
const CREDENTIAL_KEYS = [JWT, 'Bearer faketoken_0123456789abcdefghij', 'A'.repeat(200)]

function makeCase(rnd, caseIndex) {
  let counter = 0
  const mustVanish = []

  // A distinctive alphanumeric marker: no shape any VALUE_RULES pattern recognises, and nothing
  // percent-encoding or plus-decoding can disguise, so "did it survive?" has one honest answer.
  const sentinel = (underDrop) => {
    const value = `SEKRET${caseIndex}x${counter++}zz`
    if (underDrop) mustVanish.push(value)
    return value
  }

  const pick = (list) => list[Math.floor(rnd() * list.length)]

  function leaf(underDrop) {
    const r = rnd()
    if (r < 0.35) return sentinel(underDrop)
    if (r < 0.6) return pick(CREDENTIALS)
    return pick(BENIGN_VALUES)
  }

  // Bodies are strings that contain fields. Only shapes the policy claims to cover are generated —
  // a key and value separated by nothing but whitespace is a documented, deliberate gap.
  function bodyString(depth, underDrop) {
    switch (Math.floor(rnd() * 6)) {
      case 0:
        return JSON.stringify(container(Math.min(depth, 2), underDrop, true))
      case 1:
        return `amount=3400&password=${sentinel(underDrop)}&note=hello world`
      case 2:
        return `password: ${sentinel(underDrop)}`
      case 3:
        return `sessionid=abc; token=${sentinel(underDrop)}`
      case 4:
        return pick(CREDENTIALS)
      default:
        return `{"amount":3400,"token":"${sentinel(underDrop)}"` // truncated: JSON.parse must fail
    }
  }

  function keyFor() {
    const r = rnd()
    if (r < 0.22) return { key: pick(DROP_KEYS), kind: 'drop' }
    if (r < 0.5) return { key: pick(MASK_KEYS), kind: 'mask' }
    if (r < 0.6) return { key: pick(CREDENTIAL_KEYS), kind: 'credkey' }
    if (r < 0.68) return { key: pick(BODY_KEYS), kind: 'body' }
    return { key: pick(BENIGN_KEYS), kind: 'benign' }
  }

  function value(depth, underDrop, kind) {
    if (kind === 'body' && rnd() < 0.85) return bodyString(depth, underDrop)
    // Deliberately biased: a MASK_KEY holding a container is the H1 shape, and it has to be common
    // enough in the corpus that a regression cannot slip past on a lucky seed.
    const containerChance = kind === 'mask' ? 0.6 : 0.35
    if (depth > 0 && rnd() < containerChance) return container(depth - 1, underDrop, false)
    return leaf(underDrop)
  }

  function container(depth, underDrop, forceObject) {
    if (!forceObject && rnd() < 0.35) {
      const length = 1 + Math.floor(rnd() * 3)
      const arr = []
      for (let i = 0; i < length; i += 1) {
        // Arrays of objects, not just arrays of scalars — an element's keys still carry the rules.
        if (depth > 0 && rnd() < 0.6) arr.push(container(depth - 1, underDrop, true))
        else arr.push(leaf(underDrop))
      }
      return arr
    }
    const obj = {}
    const fields = 1 + Math.floor(rnd() * 4)
    for (let i = 0; i < fields; i += 1) {
      const { key, kind } = keyFor()
      obj[key] = value(depth, underDrop || kind === 'drop', kind)
    }
    return obj
  }

  return { input: container(1 + Math.floor(rnd() * 4), false, true), mustVanish }
}

function valueRuleHit(text) {
  for (const [pattern, replacement] of VALUE_RULES) {
    const match = text.match(pattern)
    if (match) return `${replacement} pattern survived: ${JSON.stringify(match[0].slice(0, 80))}`
  }
  return null
}

test('fuzz: no generated input ever emits a value-rule-shaped credential', () => {
  const rnd = mulberry32(SEED)
  for (let i = 0; i < CASES; i += 1) {
    const { input } = makeCase(rnd, i)
    const output = JSON.stringify(redact(input))
    const hit = valueRuleHit(output)
    assert.equal(hit, null,
      `case ${i} (seed ${SEED}): ${hit}\ninput:  ${JSON.stringify(input).slice(0, 900)}\noutput: ${output.slice(0, 900)}`)
  }
})

test('fuzz: no value under a DROP_KEY key ever reaches the output', () => {
  const rnd = mulberry32(SEED + 1)
  let covered = 0
  for (let i = 0; i < CASES; i += 1) {
    const { input, mustVanish } = makeCase(rnd, i)
    const output = JSON.stringify(redact(input))
    covered += mustVanish.length
    for (const secret of mustVanish) {
      assert.equal(output.includes(secret), false,
        `case ${i} (seed ${SEED + 1}): ${secret} survived\ninput:  ${JSON.stringify(input).slice(0, 900)}\noutput: ${output.slice(0, 900)}`)
    }
  }
  assert.ok(covered > CASES / 2,
    `the corpus must actually place secrets under DROP_KEY keys; it placed ${covered}`)
})

// A generator that never emits the shapes the curated suite missed proves nothing, so the corpus
// is checked for them rather than assumed to contain them.
test('fuzz: the corpus really does contain the shapes the curated suite missed', () => {
  const rnd = mulberry32(SEED)
  let maskContainer = 0
  let credentialKey = 0
  let dropUnderMask = 0
  let arrayOfObjects = 0
  let deep = 0

  const walk = (node, depth, underMask) => {
    if (Array.isArray(node)) {
      if (node.some((item) => item && typeof item === 'object' && !Array.isArray(item))) arrayOfObjects += 1
      if (depth >= 3) deep += 1
      node.forEach((item) => walk(item, depth + 1, underMask))
      return
    }
    if (!node || typeof node !== 'object') return
    if (depth >= 3) deep += 1
    for (const [key, child] of Object.entries(node)) {
      const isMask = /email|phone|postal|dob|birth|address|street|nationalid/i.test(key)
      if (/eyJ|Bearer|^A{120,}/.test(key)) credentialKey += 1
      if (isMask && child && typeof child === 'object') maskContainer += 1
      if (underMask && /token|password|cvv|api|secret|jwt|authorization|cardNumber/i.test(key)) dropUnderMask += 1
      walk(child, depth + 1, underMask || isMask)
    }
  }

  for (let i = 0; i < CASES; i += 1) walk(makeCase(rnd, i).input, 0, false)

  assert.ok(maskContainer > 100, `MASK_KEY holding a container: ${maskContainer}`)
  assert.ok(credentialKey > 100, `credential-shaped object key: ${credentialKey}`)
  assert.ok(dropUnderMask > 50, `DROP_KEY nested under a MASK_KEY container: ${dropUnderMask}`)
  assert.ok(arrayOfObjects > 100, `array of objects: ${arrayOfObjects}`)
  assert.ok(deep > 100, `containers three or more levels deep: ${deep}`)
})
