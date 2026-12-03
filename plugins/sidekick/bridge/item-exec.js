// plugins/sidekick/bridge/item-exec.js
// Replay of an item-targeted step (run-inputs spec §6, Plan 18 ruling 9): find the list's visible rows as
// a "for each" check does, work out the value from an input or a variable, pick the one row it matches
// (row-match.js, I3), then act on the recorded control inside that row. Exactly one row or the step fails
// saying how many matched: never a guess, and never the recorded `target` instead (spec §9).
'use strict'
const listExec = require('./list-exec')
const exec = require('./replay-exec')
const conditions = require('./conditions')
const rank = require('./selector-rank')
const { readPath } = require('./values')
const { skMatchRow, skDescribeMatch } = require('./row-match')

// The value a match names: an input or a scalar variable as it is, or a field of the first item of an
// array variable that passes `where`.
function resolveMatch(match, vars) {
  const m = match || {}
  const name = m.input || m.var
  const v = vars.get(name)
  if (!v) return { failure: m.input ? `${name} has no value` : `${name} was not read: it was never captured` }
  if (v.status !== 'ok') return { failure: `${name} was not read: ${v.reason || 'unknown reason'}` }
  if (!m.field) {
    if (v.missing || v.value === undefined || v.value === null) return { failure: `${name} has no value` }
    return { value: v.value }
  }
  if (!Array.isArray(v.value)) return { failure: `${name} is not a list` }
  const picked = conditions.firstWhere(v.value, m.where || [], vars)
  if (picked.failure) return { failure: picked.failure }
  if (picked.index === null) {
    return { failure: m.where && m.where.length ? `${name}: no item where ${conditions.describeWhere(m.where)}` : `${name} is empty` }
  }
  const found = readPath(v.value[picked.index], m.field)
  if (!found.found || found.value === null || found.value === undefined) return { failure: `${name}[${picked.index}] has no ${m.field}` }
  return { value: found.value }
}

async function runItemStep({ page, step, vars, tracker, timeoutMs = exec.RESOLVE_TIMEOUT_MS, sleep, now = Date.now, onAct = () => {} }) {
  const item = step.item
  const key = item.key
  const resolved = resolveMatch(item.match, vars)
  if (resolved.failure) return { status: 'failed', reason: resolved.failure }
  const value = resolved.value
  const found = await listExec.findCards({ page, list: item.list, tracker, timeoutMs, sleep, now, attr: key.by === 'attr' ? key.attr : null })
  if (!found.ok) return { status: 'failed', reason: found.reason }
  const rows = found.texts.map((text, i) => ({ text, attr: found.attrs ? found.attrs[i] : '' }))
  const match = skMatchRow(rows, key, value)
  const listFragile = found.candidate.kind === 'path'
  const facts = { item: { key, value, index: match.index, count: match.count, total: match.total, how: match.how } }
  if (match.index === null) {
    return { status: 'failed', reason: skDescribeMatch(match, key, value), ...facts, usedCandidates: { list: found.candidate }, fragile: listFragile }
  }
  let hit = null
  try {
    hit = await exec.resolve({
      page: found.cards[match.index], within: true, candidates: item.control.candidates, preferred: item.control.preferred,
      timeoutMs: listExec.CARD_ELEMENT_TIMEOUT_MS, sleep, now
    })
  } catch {
    hit = null
  }
  if (!hit) {
    return { status: 'failed', reason: `no selector resolved for the control inside row ${match.index + 1}`, ...facts, usedCandidates: { list: found.candidate }, fragile: listFragile }
  }
  let outcome
  try {
    outcome = await exec.runAction({ page, step, hit, timeoutMs, sleep, now, onAct })
  } catch (err) {
    outcome = { status: 'failed', reason: String(err && err.message) }
  }
  return {
    ...outcome, ...facts,
    usedCandidates: { list: found.candidate, control: hit.candidate },
    fragile: listFragile || rank.isFragile(hit.candidate)
  }
}

module.exports = { resolveMatch, runItemStep }
