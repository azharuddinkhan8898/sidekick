// plugins/sidekick/bridge/batch.js
// A batch: several steps in one agent turn, one consent card for all of them.
//
// Pure, because three processes need the same answer to "is this batch valid, and does it act": the
// bridge (which decides on consent before anything runs), the CLI (which refuses early, without a round
// trip) and the MCP server. The launcher runs what this module has already normalised.
'use strict'
const { looksSecret } = require('./redact')
const { ACTING_VERBS } = require('./constants')

const BATCH_MAX_STEPS = 25
const READ_VERBS = ['waitFor', 'eval', 'snapshot']
const VERBS = [...ACTING_VERBS, ...READ_VERBS]

const isText = (v) => typeof v === 'string' && v.trim() !== ''
const isPair = (arg, second) => Array.isArray(arg) && arg.length === 2 && isText(arg[0]) && second(arg[1])

function normalizeStep(raw, n) {
  const fail = (why) => ({ ok: false, reason: `step ${n}: ${why}` })
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('must be an object like {"click":"e12"}')
  const keys = Object.keys(raw)
  if (keys.length !== 1) return fail(`must have exactly one verb, got ${keys.length ? keys.join(', ') : 'none'}`)
  const verb = keys[0]
  const arg = raw[verb]
  if (!VERBS.includes(verb)) return fail(`unknown verb "${verb}" — one of ${VERBS.join(', ')}`)
  const ok = (step) => ({ ok: true, step: { verb, ...step } })

  if (verb === 'click') return isText(arg) ? ok({ target: arg }) : fail('click takes a target string')
  if (verb === 'type') {
    return isPair(arg, (v) => typeof v === 'string') ? ok({ target: arg[0], text: arg[1] }) : fail('type takes [target, text]')
  }
  if (verb === 'select') {
    return isPair(arg, (v) => typeof v === 'string') ? ok({ target: arg[0], value: arg[1] }) : fail('select takes [target, value]')
  }
  if (verb === 'check') {
    return isPair(arg, (v) => typeof v === 'boolean') ? ok({ target: arg[0], checked: arg[1] }) : fail('check takes [target, true|false]')
  }
  if (verb === 'press') {
    if (isText(arg)) return ok({ key: arg })
    return isPair(arg, isText) ? ok({ target: arg[0], key: arg[1] }) : fail('press takes a key, or [target, key]')
  }
  if (verb === 'navigate') return isText(arg) ? ok({ url: arg }) : fail('navigate takes a URL or path')
  if (verb === 'waitFor') {
    if (arg === 'idle') return ok({ idle: true })
    return isText(arg) ? ok({ target: arg }) : fail('waitFor takes a target or "idle"')
  }
  if (verb === 'eval') return isText(arg) ? ok({ expression: arg }) : fail('eval takes an expression string')
  return arg === true ? ok({}) : fail('snapshot takes true')
}

function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) return { ok: false, reason: 'steps must be a non-empty array' }
  if (steps.length > BATCH_MAX_STEPS) return { ok: false, reason: `at most ${BATCH_MAX_STEPS} steps per batch, got ${steps.length}` }
  const out = []
  for (let i = 0; i < steps.length; i += 1) {
    const result = normalizeStep(steps[i], i + 1)
    if (!result.ok) return result
    out.push(result.step)
  }
  return { ok: true, steps: out }
}

const needsConsent = (steps) => (steps || []).some((step) => ACTING_VERBS.includes(step.verb))

// The card is the only thing the user decides on, so it says each step in words — and never shows a
// value that looks like a card number or a token, even though the launcher will type the real one.
function describeStep(step) {
  if (step.verb === 'type') return `type ${step.target} ${JSON.stringify(looksSecret(step.target, step.text) ? '••••••' : step.text)}`
  if (step.verb === 'select') return `select ${step.target} ${JSON.stringify(step.value)}`
  if (step.verb === 'check') return `${step.checked ? 'check' : 'uncheck'} ${step.target}`
  if (step.verb === 'press') return `press ${step.key}${step.target ? ` in ${step.target}` : ''}`
  if (step.verb === 'navigate') return `navigate ${step.url}`
  if (step.verb === 'waitFor') return step.idle ? 'wait for the page to settle' : `wait for ${step.target}`
  if (step.verb === 'eval') return `read ${step.expression.length > 60 ? `${step.expression.slice(0, 60)}…` : step.expression}`
  if (step.verb === 'snapshot') return 'snapshot the page'
  return `${step.verb} ${step.target}`
}

function describeSteps(steps, why) {
  const list = steps.map((step, i) => `${i + 1}. ${describeStep(step)}`).join('\n')
  const head = String(why || '').trim()
  return head ? `${head}\n\n${list}` : list
}

module.exports = { validateSteps, needsConsent, describeSteps, describeStep, BATCH_MAX_STEPS, VERBS, READ_VERBS }
