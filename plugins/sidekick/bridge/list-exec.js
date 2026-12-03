// plugins/sidekick/bridge/list-exec.js
// Replaying a "for each" check (Plan 11, spec §7.2): find the cards with the stored list selector, read the
// array from its capture, pair them (pairing.js), and run the rule's when / then / otherwise on each pair.
//
// One row per card, so a report can say which card is wrong. An API item with no card is ignored and
// listed (V8); a card with no item, with two, or sharing one with another card fails (V9). Hidden cards
// (another tab's, still in the DOM) are skipped and counted. No visible card at all is a failure: a list
// check never passes vacuously (spec §9).
'use strict'
const rank = require('./selector-rank')
const sessionOrigins = require('./session-origins')
const assertVocab = require('./asserts')
const conditions = require('./conditions')
const pairing = require('./pairing')
const { readPath } = require('./values')
const { redact } = require('./redact')
const exec = require('./replay-exec')

// The list has settled (network idle, then a settle) before any card is looked inside, so an element in a
// card is either there or not: a missing badge on each of ten cards must not cost 90 s apiece (ruling 9).
const CARD_ELEMENT_TIMEOUT_MS = 2000
const MAX_IGNORED_KEYS = 10
const MAX_CARD_LABEL = 120
const HIDE_SIDEKICK_CSS = '#dev-chat-host { visibility: hidden !important; }'

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clip = (value, max = MAX_CARD_LABEL) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
const sameCss = (a, b) => Boolean(a && b) && a.kind === b.kind && a.css === b.css

// How many elements a candidate matches, or only the visible ones. A malformed selector is one bad
// candidate, as in resolveOnce: it counts 0.
async function countOf(page, candidate, { visible = false } = {}) {
  try {
    const locator = page.locator(candidate.css)
    return await (visible ? locator.filter({ visible: true }) : locator).count()
  } catch {
    return 0
  }
}

// Which candidate the cards are read from, once the page has settled: only one with a visible match; a
// positional `path` only when nothing else has one, so a path a bad run used can't stick through
// `preferred`; then the visible count closest to the recorded `count` (0 means unknown); then the order.
function chooseList(measured, recordedCount) {
  const rankOf = (m) => [
    m.candidate.kind === 'path' ? 1 : 0,
    recordedCount > 0 ? Math.abs(m.visible - recordedCount) : 0,
    m.index
  ]
  const ranked = measured.filter((m) => m.visible > 0).map((m) => ({ m, r: rankOf(m) }))
  ranked.sort((a, b) => a.r[0] - b.r[0] || a.r[1] - b.r[1] || a.r[2] - b.r[2])
  return ranked.length ? ranked[0].m : null
}

// Waits until any candidate (the one that found the cards last time first) matches anything; then the
// network goes quiet and the page settles; only then is a candidate chosen (chooseList), so a broad
// selector that matched while the page was loading can't win. Only visible
// cards count. With `attr` (Plan 12), each visible card's attribute value is read too, for pairing only.
async function findCards({ page, list, tracker, waitFor, timeoutMs = exec.RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now, attr = null }) {
  const stored = (list && list.candidates) || []
  const preferred = list && list.preferred
  const ordered = preferred ? [preferred, ...stored.filter((c) => !sameCss(c, preferred))] : stored
  if (!ordered.length) return { ok: false, reason: 'no cards found — the list has no selector' }
  const deadline = now() + timeoutMs
  let matched = false
  for (;;) {
    for (const candidate of ordered) {
      if (await countOf(page, candidate) > 0) {
        matched = true
        break
      }
    }
    if (matched || now() >= deadline) break
    await sleep(exec.RESOLVE_POLL_MS)
  }
  if (!matched) return { ok: false, reason: `no cards found — ${ordered.map((c) => c.css).join(' or ')} matched nothing` }

  const idle = waitFor && waitFor.mode === 'networkIdle'
  const origin = (idle && waitFor.origin) || sessionOrigins.primary()
  const idleMs = (waitFor && waitFor.timeoutMs) || exec.DEFAULT_IDLE_WAIT_MS
  if (!await exec.waitForNetworkIdle({ tracker, origin, timeoutMs: idleMs, sleep, now })) {
    return { ok: false, reason: `wait failed: network to ${origin} did not go idle within ${idleMs}ms` }
  }
  await sleep(exec.ABSENCE_SETTLE_MS)

  const measured = []
  for (const [index, candidate] of ordered.entries()) {
    measured.push({ candidate, index, total: await countOf(page, candidate), visible: await countOf(page, candidate, { visible: true }) })
  }
  const chosen = chooseList(measured, Number(list.count) || 0)
  if (!chosen) {
    const first = measured.find((m) => m.total > 0) || measured[0]
    return { ok: false, reason: `no cards found — ${first.candidate.css} matched nothing visible`, hidden: first.total }
  }
  const found = { candidate: chosen.candidate, locator: page.locator(chosen.candidate.css) }

  const cards = []
  const texts = []
  const attrs = []
  let hidden = 0
  let count = 0
  try {
    count = await found.locator.count()
  } catch {
    count = 0
  }
  for (let i = 0; i < count; i += 1) {
    const card = found.locator.nth(i)
    let visible = false
    try {
      visible = await card.isVisible()
    } catch {
      visible = false
    }
    if (!visible) {
      hidden += 1
      continue
    }
    let text = ''
    try {
      text = String(await card.innerText())
    } catch {
      // a card with no readable text pairs with nothing, and fails as unmatched
    }
    cards.push(card)
    texts.push(text)
    if (typeof attr === 'string') {
      let value = ''
      try {
        value = (await card.getAttribute(attr)) || ''
      } catch {
        // a card without the attribute pairs with nothing, and fails as unmatched
      }
      attrs.push(String(value))
    }
  }
  if (!cards.length) return { ok: false, reason: `no cards found — ${found.candidate.css} matched nothing visible`, hidden }
  return { ok: true, candidate: found.candidate, locator: found.locator, cards, texts, hidden, ...(typeof attr === 'string' ? { attrs } : {}) }
}

// The recording variables a for-each rule names, other than its array and its item fields.
function recordingNames(step) {
  const names = new Set(conditions.namesIn(step.when))
  for (const check of [...(step.then || []), ...(step.otherwise || [])]) {
    if (check.subject && check.subject.kind === 'var') names.add(check.subject.name)
    if (check.ref) names.add(check.ref)
  }
  return [...names].filter((name) => name && !conditions.isItemName(name))
}

const unreadReason = (vars, name) => {
  const v = vars.get(name)
  if (!v) return `${name} couldn't be read: it was never captured`
  if (v.status !== 'ok') return `${name} couldn't be read: ${v.reason || 'unknown reason'}`
  return null
}

// A value a check reads: an item field from the paired item, or a recording variable. Missing fails the
// check (ruling 3), unless the comparison is about being missing.
function valueOf(name, { item, vars }, { allowMissing = false } = {}) {
  if (conditions.isItemName(name)) {
    const found = readPath(item, conditions.itemField(name))
    if (!found.found) return allowMissing ? { value: undefined } : { failure: `${name} is missing` }
    return { value: found.value }
  }
  const v = vars.get(name)
  if (!v || v.status !== 'ok') return { failure: unreadReason(vars, name) }
  if (v.missing) return allowMissing ? { value: undefined } : { failure: `${name} is missing` }
  return { value: v.value }
}

function describeCardCheck(check) {
  if (!check.subject || check.subject.kind !== 'card') return exec.describeCheck(check)
  const spec = assertVocab.KINDS[check.kind]
  const value = check.ref ? check.ref : `"${check.value}"`
  return `card ${spec ? spec.label : check.kind} ${value}${check.ignoreCase ? ' (any case)' : ''}`
}

async function evaluateCardCheck({ card, check, item, vars, used, key, sleep, now }) {
  const subject = check.subject || {}
  const fail = (reason, observed) => ({ status: 'failed', reason, ...(observed === undefined ? {} : { observed }) })
  let right = check.value
  if (check.ref) {
    const r = valueOf(check.ref, { item, vars })
    if (r.failure) return fail(r.failure)
    right = r.value
  }
  const asText = right == null ? '' : String(right)
  if (subject.kind === 'card') {
    const outcome = await exec.evaluateAssert(card, { kind: check.kind, value: asText, ignoreCase: check.ignoreCase })
    return outcome.status === 'ok' ? { status: 'ok' } : fail(outcome.reason, outcome.observed)
  }
  if (subject.kind === 'element') {
    const candidates = (subject.target && subject.target.candidates) || []
    if (check.kind === 'notPresent') {
      const total = await exec.countEverywhere(card, rank.identifying(candidates), { within: true })
      return total === 0 ? { status: 'ok' } : fail(`${total} element(s) still present`)
    }
    let hit = null
    try {
      hit = await exec.resolve({
        page: card, within: true, candidates, preferred: subject.preferred, timeoutMs: CARD_ELEMENT_TIMEOUT_MS, sleep, now
      })
    } catch {
      hit = null
    }
    if (!hit) return fail('no selector resolved for this element inside the card')
    if (!used[key]) used[key] = hit.candidate
    const outcome = await exec.evaluateAssert(hit.locator, { kind: check.kind, value: asText, ignoreCase: check.ignoreCase })
    return outcome.status === 'ok' ? { status: 'ok' } : fail(outcome.reason, outcome.observed)
  }
  const allowMissing = check.kind === 'exists' || check.kind === 'isMissing'
  const left = valueOf(subject.name, { item, vars }, { allowMissing })
  if (left.failure) return fail(left.failure)
  const result = assertVocab.compareValues(check.kind, left.value, right)
  if (result.ok) return { status: 'ok', observed: exec.showValue(left.value) }
  return fail(result.reason || `${subject.name} was ${exec.showValue(left.value)}`, exec.showValue(left.value))
}

// The pairing value shown for a card, redacted by its field's name (V13): a list paired by `email` or
// `phoneNumber` must not print every customer's address in the report.
function keyOf(item, index, pairBy) {
  if (pairBy && pairBy.position) return `item ${index}`
  const field = String((pairBy && pairBy.field) || '')
  const found = readPath(item, field)
  if (!found.found) return `item ${index}`
  const key = field.split(/[.[\]]/).filter(Boolean).pop() || field
  return pairing.pairValue(redact(found.value, { key })) || `item ${index}`
}

async function runListCheckpoint({
  page, step, vars = new Map(), shotPath = () => null, writeFile = () => {}, tracker = exec.createNetworkTracker(),
  timeoutMs = exec.RESOLVE_TIMEOUT_MS, sleep = defaultSleep, now = Date.now
}) {
  const f = step.forEach || {}
  const result = {
    status: 'ok',
    branch: null,
    trace: [],
    checks: [],
    cards: [],
    ignored: { count: 0, keys: [] },
    hidden: 0,
    ...(step.recorded ? { recorded: step.recorded } : {}),
    screenshot: null
  }
  const failWith = (reason) => ({ ...result, status: 'failed', reason })

  // V11: the array and every recording variable the rule names must have been read.
  for (const name of [f.array, ...recordingNames(step)]) {
    const problem = unreadReason(vars, name)
    if (problem) return failWith(problem)
  }
  const array = vars.get(f.array)
  // Missing reads as empty (Plan 10 ruling 3), so every card is then unmatched: never a silent pass.
  const items = array.missing ? [] : array.value
  if (!Array.isArray(items)) return failWith(`${f.array} is not a list (${exec.showValue(items)})`)

  const attr = f.pairBy && typeof f.pairBy.attr === 'string' ? f.pairBy.attr : null
  const found = await findCards({ page, list: f.list, tracker, waitFor: step.waitFor, timeoutMs, sleep, now, attr })
  if (!found.ok) {
    if (found.hidden) result.hidden = found.hidden
    return failWith(found.reason)
  }
  result.hidden = found.hidden
  const used = { list: found.candidate }
  const paired = pairing.pair(attr ? found.attrs : found.texts, items, f.pairBy)
  const by = pairing.describePairBy(f.pairBy)
  result.trace.push(`${found.cards.length} cards (${found.hidden} hidden, skipped), ${items.length} items in ${f.array}, paired ${by}`)
  if (paired.capped) result.trace.push(`only the first ${pairing.MAX_CARDS} cards were checked`)
  result.ignored = {
    count: paired.ignored.length,
    keys: paired.ignored.slice(0, MAX_IGNORED_KEYS).map((j) => keyOf(items[j], j, f.pairBy))
  }

  for (const pair of paired.cards) {
    const card = found.cards[pair.index]
    const row = { index: pair.index, key: '', text: clip(found.texts[pair.index]), status: 'failed', trace: [], checks: [] }
    if (pair.status === 'unmatched') row.reason = `no item in ${f.array} matches this card (${by})`
    else if (pair.status === 'ambiguous') row.reason = `matches items ${pair.candidates.join(', ')} ${by}`
    else if (pair.status === 'duplicate') {
      row.key = keyOf(items[pair.item], pair.item, f.pairBy)
      row.reason = `pairs with the same item as card ${pair.other}`
    }
    if (pair.status !== 'paired') {
      result.cards.push(row)
      continue
    }
    const item = items[pair.item]
    row.key = keyOf(item, pair.item, f.pairBy)
    let branch = 'then'
    if (step.when) {
      const decided = conditions.evaluateWhen(step.when, vars, { item })
      row.trace = decided.trace
      if (decided.failure) {
        row.reason = decided.failure
        result.cards.push(row)
        continue
      }
      branch = decided.result ? 'then' : 'otherwise'
    }
    const checks = branch === 'then' ? (step.then || []) : (step.otherwise || [])
    if (branch === 'otherwise' && !checks.length) {
      result.cards.push({ ...row, status: 'na', branch: 'na' })
      continue
    }
    row.branch = branch
    row.status = 'ok'
    for (let i = 0; i < checks.length; i += 1) {
      const outcome = await evaluateCardCheck({ card, check: checks[i], item, vars, used, key: `${branch}.${i}`, sleep, now })
      row.checks.push({ text: describeCardCheck(checks[i]), ...outcome })
      if (outcome.status === 'failed') row.status = 'failed'
    }
    result.cards.push(row)
  }

  if (result.cards.some((c) => c.status === 'failed')) result.status = 'failed'
  else if (result.cards.every((c) => c.status === 'na')) result.status = 'na'
  result.usedCandidates = used
  if (step.note && result.status !== 'na') {
    result.note = step.note
    result.review = 'pending'
  }

  // The screenshot is of the list: the cards' container (spec §7.3).
  if (step.screenshot && step.screenshot !== 'none') {
    try {
      const buffer = step.screenshot === 'element'
        ? await found.cards[0].locator('xpath=..').screenshot({ style: HIDE_SIDEKICK_CSS })
        : await page.screenshot({ fullPage: step.screenshot === 'fullpage', style: HIDE_SIDEKICK_CSS })
      const file = shotPath(step.n)
      writeFile(file, buffer)
      result.screenshot = file
      if (step.referenceImage) result.imageDiff = await exec.runImageDiff({ page, step, buffer, file, writeFile })
    } catch {
      // A screenshot is evidence, not the result.
    }
  }
  return result
}

module.exports = { findCards, runListCheckpoint, describeCardCheck, CARD_ELEMENT_TIMEOUT_MS }
