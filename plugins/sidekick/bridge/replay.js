// plugins/sidekick/bridge/replay.js
// The half of replay that needs no browser: what to run, whether to ask first, and what happened.
//
// Kept apart from replay-exec.js so that three things are testable without Playwright — the program a
// recording turns into, the destructive-flow check that gates the Run button, and the report format
// both the panel and the CLI render. The executor is then small enough to be about Playwright and
// nothing else.
//
// One rule runs through all of it: the launcher reports facts and this module arranges them. Neither
// ever decides whether an English note passed — that is the agent's half, and an unjudged note is
// reported as awaiting review rather than as a pass.
'use strict'
const rank = require('./selector-rank')
const assertVocab = require('./asserts')
const { redact, redactText } = require('./redact')
const { skDescribeMatch } = require('./row-match')
const { normaliseText } = require('./pairing')
const { SECRET_SHOWN, usedInputValues } = require('./inputs')
const sessionOrigins = require('./session-origins')
const { isRuleCheckpoint } = require('./rules')

// Words that mean money moves. Matched against a step's visible text and its selectors, because either
// one is enough to recognise a checkout button and neither is reliable alone.
const DESTRUCTIVE_PATTERNS = [
  /\bpay(ment|now)?\b/i,
  /\bpurchase\b/i,
  /\bbuy\b/i,
  /\bcheckout\b/i,
  /\bplace[\s_-]?order\b/i,
  /\bconfirm[\s_-]?(order|purchase|payment)\b/i,
  // Money flows that aren't phrased as pay/buy/checkout — test ids such as:
  // subscribe-btn, upgrade-to-pro, enable-auto-pay, donate-now.
  /\bsubscri(be|ption)\b/i,
  /\bupgrade\b/i,
  /auto[\s_-]?pay/i,
  /\bdonat(e|ion)\b/i
]
const MAX_REASONS = 5 // a confirmation dialog that lists twelve reasons is not read

// Actions only. A checkpoint reads and changes nothing, so flagging one would train the user to click
// through the confirmation that exists for the steps that do act.
const ACTING_VERBS = ['click', 'fill', 'select', 'check', 'press', 'navigate']

const textOf = (step) => {
  const target = step.target || {}
  const fromCandidates = (target.candidates || [])
    .map((c) => c.css || c.name || c.text || '')
    .join(' ')
  return `${step.label || ''} ${target.text || ''} ${step.url || ''} ${fromCandidates}`
}

// Plan 18 ruling 12: a project's own trigger words (`confirmWords`, an account change such as "Change
// Now"), plain strings matched like a row's text — case and spacing ignored, on word boundaries.
const wordPattern = (word) => {
  const text = normaliseText(word)
  return text ? new RegExp(`(?<![\\p{L}\\p{N}])${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u') : null
}

// `values` (Plan 18): what the run's item-targeted and valueFrom steps will use, as strings or
// `{ name, value }`, so a row naming "… Auto-Pay …" still asks.
function looksDestructive(recording, { words = [], values = [] } = {}) {
  const reasons = []
  const projectWords = (words || []).map((word) => ({ word: String(word), re: wordPattern(word) })).filter((w) => w.re)
  const why = (text) => {
    if (DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(text))) return 'payment word'
    const normalised = normaliseText(text)
    const hit = projectWords.find((w) => w.re.test(normalised))
    return hit ? `project word "${hit.word}"` : null
  }
  for (const step of (recording && recording.steps) || []) {
    if (!ACTING_VERBS.includes(step.verb)) continue
    const reason = why(textOf(step))
    if (!reason) continue
    const label = (step.target && step.target.text) || step.label || step.url || step.verb
    // A built-in match reads as it always has; a project word says so, so the user can see why it asks.
    reasons.push(`step ${step.n}: ${String(label).slice(0, 60)}${reason === 'payment word' ? '' : ` (${reason})`}`)
    if (reasons.length >= MAX_REASONS) break
  }
  for (const entry of values || []) {
    if (reasons.length >= MAX_REASONS) break
    const name = entry && typeof entry === 'object' ? entry.name : ''
    const value = String(entry && typeof entry === 'object' ? entry.value : entry)
    const reason = why(value)
    if (reason) reasons.push(`input${name ? ` ${name}` : ''} = ${JSON.stringify(redactText(value).slice(0, 60))} (${reason})`)
  }
  return { destructive: reasons.length > 0, reasons }
}

// The launcher gets candidates already in precedence order, so the executor tries them top-down and
// never ranks anything itself. `preferred` is what the previous run actually resolved — honouring it
// keeps a run that worked working, and is what makes an export emit a proven selector.
// Injectable so this stays testable without touching disk — see recordings.js's writeReferenceImage
// for where the bytes actually come from. Reads by (recordingId, stepN) and returns a Buffer or null.
// A recording made on one env replays on another (spec §7.8). New recordings store a path plus the
// origin's position; older ones an absolute URL, which keeps its origin while that is still a session
// origin and otherwise moves to the primary one — the path is what names the screen. No session
// origins at all (a unit test, a bridge nobody launched): nothing to rebase onto, so nothing changes.
function rebaseUrl(url, index, { origins = [] } = {}) {
  const raw = String(url || '')
  const pick = (Number.isInteger(index) && origins[index]) || origins[0] || ''
  if (!raw || !pick) return raw
  if (raw.startsWith('/')) return `${pick}${raw}`
  let u
  try { u = new URL(raw) } catch { return raw }
  if (origins.includes(u.origin)) return raw
  return `${pick}${u.pathname}${u.search}${u.hash}`
}

function rebaseOrigin(origin, index, { origins = [], assetOrigins = [] } = {}) {
  if (origins.includes(origin) || assetOrigins.includes(origin)) return origin
  return (Number.isInteger(index) && origins[index]) || origins[0] || origin
}

// A variable (Plan 10): an API one needs no element; a page one resolves like any step, so it carries
// ranked candidates and the one the last run used.
function captureProgram(step, used) {
  const source = step.source || {}
  const candidates = source.kind === 'page' ? rank.order((source.target && source.target.candidates) || []) : []
  const preferred = source.kind === 'page' ? used[step.n] : undefined
  return {
    n: step.n, verb: 'capture', label: step.name || '', name: step.name || '', source,
    after: Number.isInteger(step.after) ? step.after : 0,
    candidates, ...(preferred ? { preferred } : {})
  }
}

// A rule checkpoint has a subject per check rather than one target, so each element subject carries its
// own ranked candidates and its own proven one, keyed `<n>.<branch>.<i>` in lastRun.usedCandidates.
function ruleChecks(checks, n, branch, used) {
  return (checks || []).map((check, i) => {
    if (!check.subject || check.subject.kind !== 'element') return check
    const target = check.subject.target || {}
    const preferred = used[`${n}.${branch}.${i}`]
    return {
      ...check,
      subject: {
        ...check.subject,
        target: { ...target, candidates: rank.order(target.candidates || []) },
        ...(preferred ? { preferred } : {})
      }
    }
  })
}

function ruleProgram(step, used, { source, readReferenceImage, session }) {
  const program = {
    n: step.n, verb: 'checkpoint', rule: true, label: step.label || '', candidates: [],
    note: step.note || '', severity: step.severity || 'blocking', screenshot: step.screenshot || 'element',
    then: ruleChecks(step.then, step.n, 'then', used)
  }
  // Plan 11: the list, with the candidate that found the cards last time tried first.
  if (step.forEach) {
    const preferred = used[`${step.n}.list`]
    program.forEach = { ...step.forEach, list: { ...step.forEach.list, ...(preferred ? { preferred } : {}) } }
  }
  if (step.when) program.when = step.when
  if (step.otherwise && step.otherwise.length) program.otherwise = ruleChecks(step.otherwise, step.n, 'otherwise', used)
  if (step.waitFor) {
    program.waitFor = step.waitFor.mode === 'networkIdle'
      ? { ...step.waitFor, origin: rebaseOrigin(step.waitFor.origin, step.waitFor.originIndex, session) }
      : step.waitFor
  }
  if (step.recorded) program.recorded = step.recorded
  if (step.referenceImage) {
    const buffer = readReferenceImage(source.id, step.n)
    if (buffer) program.referenceImage = buffer.toString('base64')
  }
  return program
}

// `inputs` (Plan 18): this run's values by name, over the recording's defaults. A recording without
// inputs builds exactly the program it always did.
function buildProgram(recording, { readReferenceImage = () => null, session = sessionOrigins.snapshot(), inputs = {} } = {}) {
  const source = recording || {}
  const used = (source.lastRun && source.lastRun.usedCandidates) || {}
  const declared = Array.isArray(source.inputs) ? source.inputs : []
  const steps = (source.steps || []).map((step) => {
    if (step.verb === 'capture') return captureProgram(step, used)
    if (isRuleCheckpoint(step)) return ruleProgram(step, used, { source, readReferenceImage, session })
    const candidates = rank.order((step.target && step.target.candidates) || [])
    const preferred = used[step.n]
    const program = {
      n: step.n,
      verb: step.verb,
      candidates,
      // Kept for the report and for a failure message that names something a human recognises.
      label: step.verb === 'checkpoint'
        ? (step.label || '')
        : ((step.target && step.target.text) || step.field || step.url || ''),
      ...(preferred ? { preferred } : {})
    }
    if (step.verb === 'fill') {
      program.value = step.value
      program.field = step.field || ''
      if (step.secret) program.secret = true
    }
    if (step.verb === 'select') program.value = step.value
    if (step.item) {
      const withPreferred = (part, key) => ({ ...part, ...(used[`${step.n}.${key}`] ? { preferred: used[`${step.n}.${key}`] } : {}) })
      program.item = { ...step.item, list: withPreferred(step.item.list, 'list'), control: withPreferred(step.item.control, 'control') }
    }
    if (step.valueFrom) program.valueFrom = step.valueFrom
    if (step.verb === 'check') program.checked = Boolean(step.checked)
    if (step.verb === 'press') program.key = step.key
    if (step.verb === 'navigate') {
      program.url = Number.isInteger(step.originIndex) ? rebaseUrl(step.url, step.originIndex, session) : step.url
      if (step.cause) program.cause = step.cause
      if (step.late) program.late = true
    }
    if (step.verb === 'checkpoint') {
      program.asserts = step.asserts || []
      program.severity = step.severity || 'blocking'
      program.screenshot = step.screenshot || 'element'
      program.note = step.note || ''
      if (step.waitFor) {
        program.waitFor = step.waitFor.mode === 'networkIdle'
          ? { ...step.waitFor, origin: rebaseOrigin(step.waitFor.origin, step.waitFor.originIndex, session) }
          : step.waitFor
      }
      if (step.recorded) program.recorded = step.recorded
      // Only the flag lives on the step (see recordings.js) — the bytes are read fresh here so a
      // program built from a stale in-memory recording object can never ship stale image bytes.
      if (step.referenceImage) {
        const buffer = readReferenceImage(source.id, step.n)
        if (buffer) program.referenceImage = buffer.toString('base64')
      }
    }
    return program
  })
  const program = {
    startUrl: rebaseUrl(source.startUrl, source.startOrigin, session),
    lang: source.lang || '',
    viewport: source.viewport || null,
    steps
  }
  if (declared.length) {
    program.inputs = {}
    for (const input of declared) {
      const given = inputs[input.name]
      program.inputs[input.name] = given === undefined || given === null || given === '' ? input.default : String(given)
    }
  }
  return program
}

// A note is awaiting review while it exists and has no verdict. `inconclusive` counts as judged: the
// agent looked and said so, which is an answer.
// A not-applicable checkpoint (Plan 10) checked nothing, so its note has nothing to be judged against.
const awaitingReview = (step) =>
  step.verb === 'checkpoint' && step.status !== 'na' && Boolean(step.note) && (!step.review || step.review === 'pending')

// Distinct from `awaitingReview` on purpose: that predicate only answers "is this note still
// pending judgment," not "was this note judged as good." A settled review of 'inconclusive' or
// 'failed' is not a pending review — but it is also never a pass. Only an explicit `'passed'`
// verdict (or no note to judge at all) may agree with an `ok` status.
const reviewRejected = (step) =>
  step.verb === 'checkpoint' && Boolean(step.note) &&
  Boolean(step.review) && step.review !== 'pending' && step.review !== 'passed'

function summarise(artifact) {
  const steps = (artifact && artifact.steps) || []
  const notApplicable = steps.filter((s) => s.status === 'na').length
  return {
    // An unjudged note is never a pass, no matter what its status says — the safety net that matters
    // most in this whole module. Nor is a note judged as inconclusive or rejected.
    passed: steps.filter((s) => s.status === 'ok' && !awaitingReview(s) && !reviewRejected(s)).length,
    // `failed` and `review` used to overlap — a still-pending note counted toward both, so the tally
    // could read "1 failed · 1 awaiting review" for the very same single step, right next to a row
    // that (correctly) refused to call it failed. Mutually exclusive now, the same way the row's own
    // `pending` status is its own thing rather than a flavour of `failed`: nobody has looked yet is a
    // different claim from looked-and-broken, and only the latter belongs in `failed`.
    failed: steps.filter((s) => s.status === 'failed' || reviewRejected(s)).length,
    // A warning, not a result: the step passed, and the selector that carried it is one to fix.
    fragile: steps.filter((s) => s.fragile).length,
    review: steps.filter(awaitingReview).length,
    // Plan 10: checkpoints whose data took a branch with no checks. Never a pass, never a failure; only
    // present when there are some, so a run without rule checkpoints summarises exactly as before.
    ...(notApplicable ? { notApplicable } : {}),
    outcome: artifact && artifact.outcome
  }
}

// Leads with "expected X", then "was X, now Y": the assertion's own expected value can diverge from
// what the recording captured (a hand-typed value that does not match the auto-captured snapshot),
// and that divergence is itself the bug half the time — dropping it forced a raw artifact.json read
// just to see what the check actually expected.
const showValue = (value) => {
  const text = value === undefined ? 'missing' : JSON.stringify(value)
  return text.length > 60 ? `${text.slice(0, 59)}…` : text
}

function detailFor(step) {
  if (step.status === 'skipped') return 'not reached'
  // Plan 18: which row an item-targeted step acted on, or how many matched (the value is input or API
  // data, so redacted).
  if (step.item) return redactText(step.status === 'ok' ? skDescribeMatch(step.item, step.item.key, step.item.value) : String(step.reason || ''))
  // A variable: what it read (redacted: it is page or API data), or why it couldn't (V11, V13).
  if (step.verb === 'capture') {
    if (step.status === 'unread') return `couldn't read: ${redactText(step.reason || '')}`
    if (step.missing) return `${step.label} is missing`
    return `${step.label} = ${redactText(showValue(redact(step.value, { key: step.label })))}`
  }
  // Plan 11: a for-each's row is a tally of its cards; each card has its own line (cardRow).
  if (step.verb === 'checkpoint' && Array.isArray(step.cards)) {
    if (!step.cards.length) return redactText(step.reason || 'no cards were checked')
    const n = (status) => step.cards.filter((c) => c.status === status).length
    const ignored = (step.ignored && step.ignored.count) || 0
    return [
      `${n('ok')} of ${step.cards.length} cards ok`,
      ...(n('failed') ? [`${n('failed')} failed`] : []),
      ...(n('na') ? [`${n('na')} n/a`] : []),
      ...(ignored ? [`${ignored} ignored`] : [])
    ].join(' · ')
  }
  if (step.verb === 'checkpoint' && Array.isArray(step.checks)) {
    if (step.status === 'na') return 'not applicable — the condition was false and there are no "otherwise" checks'
    const failed = step.checks.filter((c) => c.status === 'failed')
    if (failed.length) return failed.map((c) => `expected ${redactText(c.text)} — ${redactText(c.reason || '')}`).join('; ')
    if (step.reason) return redactText(step.reason)
    return step.checks.map((c) => redactText(c.text)).join(' · ')
  }
  if (step.verb === 'checkpoint') {
    const failed = (step.asserts || []).filter((a) => a.status === 'failed')
    // Redacted here, not on the artifact on disk: this is the one function every report line runs
    // through, and the page text a checkpoint captures routinely holds a phone number, email or
    // address — the same reason props and console lines are redacted on the way out.
    const was = step.recorded && redactText(step.recorded.text)
    const now = step.observed && redactText(step.observed.text)
    if (failed.length) {
      const expected = failed.map(assertVocab.describe).map((d) => `expected ${d}`).join('; ')
      return was && now ? `${expected} — was "${was}", now "${now}"` : expected
    }
    if (step.reason) return step.reason
    return (step.asserts || []).map(assertVocab.describe).join(' · ')
  }
  return step.reason || ''
}

// The full selector that carried a step, redacted the same as any other page-derived string —
// `text`/`name` are frequently the element's own visible copy. Kept in the shape record-ui.js's
// own `candidateLabel` already expects (`{kind, css, role, name, text}`), so the panel renders it
// with the exact same formatter the checkpoint modal uses rather than a second one duplicated here.
function selectorFor(candidate) {
  if (!candidate) return null
  return {
    kind: candidate.kind || '',
    css: candidate.css || null,
    role: candidate.role || null,
    name: candidate.name ? redactText(candidate.name) : null,
    text: candidate.text ? redactText(candidate.text) : null
  }
}

// One card of a for-each: why its branch, then each check; or why it couldn't be paired. Card text and
// pairing values are page and API data, so redacted like every other string in a report.
function cardRow(card) {
  const checks = (card.checks || []).map((c) => `${c.status === 'failed' ? '✗' : '✓'} ${c.text}${c.status === 'failed' && c.reason ? ` — ${c.reason}` : ''}`)
  const detail = card.reason && !checks.length
    ? card.reason
    : [(card.trace || []).join('; '), checks.length ? `→ ${checks.join(' · ')}` : (card.status === 'na' ? '→ not applicable' : '')].filter(Boolean).join(' ')
  return {
    key: redactText(card.key || ''),
    text: redactText(card.text || ''),
    status: card.status,
    ...(card.branch ? { branch: card.branch } : {}),
    detail: redactText(detail)
  }
}

const actedWith = (step) => step.usedCandidate || (step.item && step.usedCandidates && step.usedCandidates.control) || null

function buildReport(artifact) {
  const source = artifact || {}
  const started = Date.parse(source.startedAt || '')
  const finished = Date.parse(source.finishedAt || '')
  return {
    name: source.name || '',
    runId: source.runId || '',
    ms: Number.isFinite(started) && Number.isFinite(finished) ? finished - started : null,
    summary: summarise(source),
    // Plan 18: the values this run used, redacted like any page or API data; a secret one was stored as ····.
    inputs: Object.entries(source.inputs || {}).map(([name, value]) => ({
      name, value: value === SECRET_SHOWN ? value : redactText(String(redact(value == null ? '' : value, { key: name })))
    })),
    // Redacted the same as every other page-derived string in this report — the free-form
    // investigation can quote console/network content, which routinely carries account data.
    analysis: source.analysis
      ? { text: redactText(source.analysis.text || ''), at: source.analysis.at || null }
      : null,
    // Why the run stopped early, distinct from a step simply failing — a stop or a time-cap trips
    // `skipRest`, which reports every remaining step as a bare `skipped`/`not reached` with nothing
    // to say WHY. That reason lived only in artifact.json until now: neither the panel nor the CLI
    // ever showed it.
    aborted: Boolean(source.abortReason),
    abortReason: source.abortReason ? redactText(String(source.abortReason)) : null,
    rows: (source.steps || []).map((step) => ({
      n: step.n,
      verb: step.verb,
      // A label is often the element's own visible text (see record.js), so it gets the same
      // redaction as detail below rather than travelling to a terminal verbatim.
      label: redactText(step.label || ''),
      // The same "never a pass" rule summarise() uses for its `failed` bucket, applied per row rather
      // than only in aggregate — otherwise a checkpoint with an unsettled or rejected note renders a
      // plain ✔ here while the tally below it counts that very row against the pass count, and the
      // two halves of the same report contradict each other. `pending` is kept distinct from `failed`
      // rather than folded into it: nobody has looked yet, which is not the same claim as "broken."
      status: (step.status === 'failed' || reviewRejected(step))
        ? 'failed'
        : awaitingReview(step) ? 'pending' : (step.status || 'skipped'),
      // An item-targeted step's (Plan 18) is the control it found inside the row.
      via: (actedWith(step) && actedWith(step).kind) || '',
      // The full selector, not just its kind — `via` above is a compact badge, this is the detail an
      // expanded view can afford to show when a fragile step needs a `data-testid` added.
      selector: selectorFor(actedWith(step)),
      ms: Number(step.ms) || 0,
      detail: detailFor(step),
      fragile: Boolean(step.fragile),
      // The value itself is never in a row — only the fact that there was one. A report is rendered in
      // the panel and printed to a terminal, neither of which needs a card number in it.
      secret: Boolean(step.secret),
      review: step.review || null,
      // The reviewer's own comment, if any — captured by applyReview but, before this, only ever
      // reachable through the raw artifact.json, never a report row.
      reviewComment: step.reviewComment ? redactText(step.reviewComment) : null,
      // The checkpoint's own English question, kept once and shown consistently: `reviewables()`
      // already surfaces this while a note is pending, but it used to vanish from every view the
      // moment the note was judged — the same gap this whole change is closing for the panel.
      note: step.note || null,
      // Kept as their own fields, not merged into `detail` — `detailFor` already narrates
      // recorded/observed for a FAILED assert ("was X, now Y"), but a checkpoint with no automatic
      // assert (review-only) or a PASSING assert has no such narration, so this is the only place
      // that text survives at all once the run is done.
      recorded: step.recorded ? { text: redactText(step.recorded.text) } : null,
      observed: step.observed ? { text: redactText(step.observed.text) } : null,
      screenshot: step.screenshot || null,
      // Informational alongside the note review, never a pass/fail signal of its own — see
      // replay-exec.js's diffImages for why a mismatch percentage cannot be text-content-aware.
      imageDiff: step.imageDiff || null,
      // Plan 10's rule checkpoints: which branch the data chose, why, and each check. Only on rows that
      // have them, so a legacy row is exactly what it was. Redacted like every page-derived string here.
      ...(step.branch !== undefined ? { branch: step.branch } : {}),
      ...(Array.isArray(step.trace) ? { trace: step.trace.map((line) => redactText(line)) } : {}),
      ...(Array.isArray(step.checks)
        ? { checks: step.checks.map((c) => ({ text: redactText(c.text || ''), status: c.status, ...(c.reason ? { reason: redactText(c.reason) } : {}) })) }
        : {}),
      // Plan 11: a for-each's cards, the items with no card (V8) and the hidden cards it skipped.
      ...(Array.isArray(step.cards)
        ? {
            cards: step.cards.map(cardRow),
            ignored: {
              count: (step.ignored && step.ignored.count) || 0,
              keys: ((step.ignored && step.ignored.keys) || []).map((k) => redactText(String(k)))
            },
            hidden: Number(step.hidden) || 0
          }
        : {})
    }))
  }
}

// Plan 19 (ruling 5, spec §7.4): one confirmation for a batch. The step reasons once, then each row's
// value reasons, the same text once however many rows give it; `changing` is how many rows would ask on
// their own, and `kind` says whether only the project's words asked (an account change) or not.
function gateRows(recording, rowValues = [], { words = [] } = {}) {
  const reasons = [...looksDestructive(recording, { words }).reasons]
  const valuesOnly = { steps: [] }
  let changing = 0
  for (const values of rowValues) {
    const used = usedInputValues(recording, values)
    if (looksDestructive(recording, { words, values: used }).destructive) changing += 1
    for (const reason of looksDestructive(valuesOnly, { words, values: used }).reasons) {
      if (reasons.length < MAX_REASONS && !reasons.includes(reason)) reasons.push(reason)
    }
  }
  const gate = { destructive: reasons.length > 0, reasons, rows: rowValues.length, changing }
  if (reasons.length) gate.kind = reasons.every((reason) => reason.includes('(project word')) ? 'change' : 'payment'
  return gate
}

// Plan 20 (ruling 5): one confirmation across a folder run. `entries` are [{ recording, rows: values[] }] in
// run order; each recording's gate is gateRows', its reasons named by recording, the changes summed.
function gateFolder(entries = [], { words = [] } = {}) {
  const reasons = []
  let changing = 0
  let tests = 0
  for (const { recording, rows } of entries) {
    const gate = gateRows(recording, rows, { words })
    changing += gate.changing
    tests += rows.length
    for (const reason of gate.reasons) {
      const named = `${recording.name}: ${reason}`
      if (reasons.length < MAX_REASONS && !reasons.includes(named)) reasons.push(named)
    }
  }
  const gate = { destructive: reasons.length > 0, reasons, tests, changing }
  if (reasons.length) gate.kind = reasons.every((reason) => reason.includes('(project word')) ? 'change' : 'payment'
  return gate
}

// Plan 19 (ruling 10): a batch's result, one line per row that ran, built from each row's own report so
// its values are redacted the same way. `artifacts` are the batch's runs in row order.
function buildBatchReport({ batchId, name, of, artifacts = [] }) {
  const rows = artifacts.map((artifact) => {
    const report = buildReport(artifact)
    const failed = report.rows.find((r) => r.status === 'failed')
    // Plan 20 (ruling 15): a folder run's test also says which recording, and which of its rows.
    const inFolder = Boolean(artifact.batch && artifact.batch.folder)
    return {
      row: artifact.batch ? artifact.batch.row : null,
      ...(inFolder ? { recording: artifact.name, recordingRow: artifact.batch.recordingRow, recordingRows: artifact.batch.recordingRows } : {}),
      runId: report.runId,
      outcome: artifact.outcome,
      inputs: report.inputs,
      summary: report.summary,
      ms: report.ms,
      failure: failed ? { n: failed.n, label: failed.label, detail: failed.detail } : null,
      abortReason: report.abortReason,
      // Plan 19 M7 (Plan 21 ruling 10): the agent's finding stays on its line; absent when there is none.
      ...(report.analysis ? { analysis: report.analysis } : {})
    }
  })
  const first = artifacts[0]
  const last = artifacts[artifacts.length - 1]
  const started = Date.parse((first && first.startedAt) || '')
  const finished = Date.parse((last && last.finishedAt) || '')
  const ran = new Set(rows.map((r) => r.row))
  const missing = Array.from({ length: Number(of) || 0 }, (_, i) => i + 1).filter((n) => !ran.has(n))
  return {
    batchId,
    name,
    ...(first && first.batch && first.batch.folder ? { folder: first.batch.folder } : {}),
    of,
    ran: rows.length,
    passed: rows.filter((r) => r.outcome === 'passed').length,
    failed: rows.filter((r) => r.outcome === 'failed' || r.outcome === 'aborted').length,
    ms: Number.isFinite(started) && Number.isFinite(finished) ? finished - started : null,
    rows,
    notRun: missing.length ? { rows: missing, reason: (last && last.batch && last.batch.notRun) || null } : null
  }
}

// What the agent has to judge, with the evidence to judge it from and nothing else.
const reviewables = (artifact) => ((artifact && artifact.steps) || [])
  .filter(awaitingReview)
  .map((step) => ({
    n: step.n,
    // Page-derived, so redacted — `label` is the element's own text and `recorded`/`observed` are
    // exactly what the page said. `note` is the dev's own English annotation, not scraped content,
    // and is left verbatim for the same reason a picked element's text is elsewhere in this skill.
    label: redactText(step.label || ''),
    note: step.note || '',
    status: step.status,
    asserts: step.asserts || [],
    recorded: step.recorded ? { text: redactText(step.recorded.text) } : null,
    observed: step.observed ? { text: redactText(step.observed.text) } : null,
    screenshot: step.screenshot || null
  }))

module.exports = {
  buildProgram, rebaseUrl, rebaseOrigin, looksDestructive, gateRows, gateFolder, summarise, buildReport, buildBatchReport, reviewables,
  DESTRUCTIVE_PATTERNS, ACTING_VERBS, MAX_REASONS
}
