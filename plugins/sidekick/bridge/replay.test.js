// plugins/sidekick/bridge/replay.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const replay = require('./replay')

const testid = { kind: 'testid', css: '[data-testid="plus-button"]', unique: true }
const dompath = { kind: 'path', css: 'div > button:nth-of-type(3)', unique: true }

const recording = (over = {}) => ({
  id: 'r_1',
  name: 'todos-happy-path',
  startUrl: 'http://local.todoapp.test:3000/en/app/todos',
  lang: 'en',
  viewport: { w: 1536, h: 864 },
  steps: [
    { n: 1, verb: 'click', target: { candidates: [dompath, testid], text: 'Add' } },
    { n: 2, verb: 'navigate', url: '/en/app/cart', cause: 'spa' },
    {
      n: 3,
      verb: 'checkpoint',
      label: 'List shows both todos',
      note: 'the total should include tax',
      asserts: [{ kind: 'containsText', value: '$16.30' }],
      severity: 'blocking',
      screenshot: 'element',
      recorded: { text: '$16.30 Total' },
      target: { candidates: [testid] }
    }
  ],
  lastRun: null,
  ...over
})

describe('buildProgram', () => {
  test('a capture program step carries its source and after; a page one ranks its candidates', () => {
    const api = { kind: 'api', match: { method: 'GET', path: '/api/stats', operation: null, params: [] }, field: 'data.x' }
    const program = replay.buildProgram(recording({ steps: [
      { n: 1, verb: 'capture', name: 'x', source: api, after: 0, sample: true },
      { n: 2, verb: 'capture', name: 'price', source: { kind: 'page', target: { candidates: [dompath, testid] }, asNumber: true } }
    ], lastRun: { runId: 'r', usedCandidates: { 2: dompath } } }))
    assert.deepEqual(program.steps[0], { n: 1, verb: 'capture', label: 'x', name: 'x', source: api, after: 0, candidates: [] })
    assert.deepEqual(program.steps[1].candidates.map((c) => c.kind), ['testid', 'path'])
    assert.deepEqual(program.steps[1].preferred, dompath)
    assert.equal(program.steps[1].after, 0)
  })

  test('a rule checkpoint passes when/then/otherwise through, with element subjects ranked', () => {
    const when = { mode: 'all', entries: [{ var: 'x', op: 'isTrue' }] }
    const program = replay.buildProgram(recording({ steps: [{
      n: 1, verb: 'checkpoint', label: 'fee', note: '', screenshot: 'element', severity: 'warning', when,
      then: [{ subject: { kind: 'element', target: { text: 'fee', candidates: [dompath, testid] } }, kind: 'visible' }],
      otherwise: [{ subject: { kind: 'page' }, kind: 'urlContains', value: '/x' }]
    }], lastRun: { runId: 'r', usedCandidates: { '1.then.0': dompath } } }))
    const [step] = program.steps
    assert.equal(step.rule, true)
    assert.deepEqual(step.when, when)
    assert.equal(step.severity, 'warning')
    assert.deepEqual(step.then[0].subject.target.candidates.map((c) => c.kind), ['testid', 'path'])
    assert.deepEqual(step.then[0].subject.preferred, dompath)
    assert.deepEqual(step.otherwise, [{ subject: { kind: 'page' }, kind: 'urlContains', value: '/x' }])
    assert.equal(step.asserts, undefined)
  })

  test('a for-each keeps forEach, prefers the list candidate that last found the cards, ranks in-card subjects (Plan 11)', () => {
    const LIST = { candidates: [{ kind: 'testid', css: '[data-testid="board-card"]' }, { kind: 'path', css: 'main > div' }], count: 3, tag: 'div' }
    const program = replay.buildProgram(recording({ steps: [{
      n: 3, verb: 'checkpoint', label: 'starred', note: '', screenshot: 'element', severity: 'blocking',
      forEach: { list: LIST, array: 'boards', pairBy: { field: 'name' } },
      then: [{ subject: { kind: 'element', target: { candidates: [{ kind: 'path', css: ':scope > span' }, { kind: 'text', text: 'Starred' }] } }, kind: 'visible' }]
    }], lastRun: { runId: 'r', usedCandidates: { '3.list': LIST.candidates[1], '3.then.0': { kind: 'text', text: 'Starred' } } } }))
    const [step] = program.steps
    assert.deepEqual(step.forEach, { list: { ...LIST, preferred: LIST.candidates[1] }, array: 'boards', pairBy: { field: 'name' } })
    assert.deepEqual(step.then[0].subject.target.candidates.map((c) => c.kind), ['text', 'path'])
    assert.deepEqual(step.then[0].subject.preferred, { kind: 'text', text: 'Starred' })
    const fresh = replay.buildProgram(recording({ steps: [{ n: 1, verb: 'checkpoint', label: 'x', forEach: { list: LIST, array: 'boards', pairBy: { position: true } }, then: [] }] }))
    assert.deepEqual(fresh.steps[0].forEach.list, LIST, 'no preferred key without a last run')
  })

  test('carries the page identity the run needs before step one', () => {
    const program = replay.buildProgram(recording())
    assert.equal(program.startUrl, 'http://local.todoapp.test:3000/en/app/todos')
    assert.equal(program.lang, 'en')
    assert.deepEqual(program.viewport, { w: 1536, h: 864 })
    assert.equal(program.steps.length, 3)
  })

  test('candidates arrive pre-ordered, so the executor never has to rank', () => {
    // Ordering in one place is what keeps the executor and the exporter from disagreeing.
    const [first] = replay.buildProgram(recording()).steps
    assert.deepEqual(first.candidates.map((c) => c.kind), ['testid', 'path'])
  })

  test('a step whose last run resolved a candidate carries it as preferred', () => {
    const program = replay.buildProgram(recording({
      lastRun: { runId: 'run_1', usedCandidates: { 1: dompath } }
    }))
    assert.deepEqual(program.steps[0].preferred, dompath)
  })

  test('no last run means no preference, not an empty object', () => {
    assert.equal(replay.buildProgram(recording()).steps[0].preferred, undefined)
  })

  test('a navigate step keeps its url and needs no candidates', () => {
    const [, nav] = replay.buildProgram(recording()).steps
    assert.equal(nav.verb, 'navigate')
    assert.equal(nav.url, '/en/app/cart')
    assert.deepEqual(nav.candidates, [])
  })

  test('a checkpoint keeps its checks, severity, wait and recorded text', () => {
    const [, , check] = replay.buildProgram(recording()).steps
    assert.equal(check.severity, 'blocking')
    assert.equal(check.screenshot, 'element')
    assert.deepEqual(check.asserts, [{ kind: 'containsText', value: '$16.30' }])
    assert.equal(check.recorded.text, '$16.30 Total')
  })

  test('the recorded `at` timing is deliberately not carried into the program', () => {
    // Replaying a human's hesitation would be slow and still flaky. Auto-waiting and explicit
    // waitFor checkpoints do the job; `at` stays in the recording as diagnostics.
    const withTiming = recording()
    withTiming.steps[0].at = 4200
    assert.equal(replay.buildProgram(withTiming).steps[0].at, undefined)
  })

  test('an empty recording yields an empty program rather than throwing', () => {
    const program = replay.buildProgram({ steps: [] })
    assert.deepEqual(program.steps, [])
  })

  test('a checkpoint flagged with a reference image gets its bytes read and base64-encoded', () => {
    const withImage = recording()
    withImage.steps[2].referenceImage = true
    const reads = []
    const program = replay.buildProgram(withImage, {
      readReferenceImage: (id, n) => { reads.push([id, n]); return Buffer.from('fake-png-bytes') }
    })
    assert.deepEqual(reads, [['r_1', 3]], 'read by this recording\'s id and this step\'s n')
    assert.equal(program.steps[2].referenceImage, Buffer.from('fake-png-bytes').toString('base64'))
  })

  test('a checkpoint with no reference image never calls the reader', () => {
    let called = false
    replay.buildProgram(recording(), { readReferenceImage: () => { called = true; return null } })
    assert.equal(called, false)
  })

  test('a flagged reference image that fails to read leaves the program step without one', () => {
    // Deleted from disk since the flag was set, or a stale in-memory recording — either way the
    // executor must see "no image" rather than a program.steps entry with garbage in it.
    const withImage = recording()
    withImage.steps[2].referenceImage = true
    const program = replay.buildProgram(withImage, { readReferenceImage: () => null })
    assert.equal(program.steps[2].referenceImage, undefined)
  })

  test('with no reader injected at all, a flagged checkpoint still builds a program', () => {
    const withImage = recording()
    withImage.steps[2].referenceImage = true
    assert.doesNotThrow(() => replay.buildProgram(withImage))
  })
})

describe('looksDestructive with project words and input values (Plan 18 ruling 12)', () => {
  const addTodo = () => recording({ steps: [
    { n: 1, verb: 'click', target: { text: 'Boards', candidates: [] } },
    { n: 2, verb: 'click', target: { text: 'Next', candidates: [] } },
    { n: 3, verb: 'click', target: { text: 'Delete Now', candidates: [{ kind: 'role', role: 'button', name: 'Delete Now' }] } },
    { n: 4, verb: 'checkpoint', label: 'delete now confirmed' }
  ] })

  test('a project word makes an account change ask, and says which list matched', () => {
    assert.deepEqual(replay.looksDestructive(addTodo(), { words: ['delete now'] }), { destructive: true, reasons: ['step 3: Delete Now (project word "delete now")'] })
    assert.deepEqual(replay.looksDestructive(addTodo(), { words: ['DELETE   now'] }).reasons, ['step 3: Delete Now (project word "DELETE   now")'])
    assert.equal(replay.looksDestructive(addTodo()).destructive, false, 'today\'s behaviour without words')
    assert.equal(replay.looksDestructive(addTodo(), { words: ['delete no'] }).destructive, false, 'word boundaries')
  })

  test('an input value with a payment or project word asks too', () => {
    assert.deepEqual(replay.looksDestructive(addTodo(), { values: ['Auto-Pay subscription'] }).reasons, ['input = "Auto-Pay subscription" (payment word)'])
    assert.deepEqual(replay.looksDestructive(addTodo(), { values: [{ name: 'todo', value: 'Auto-Pay subscription' }] }).reasons, ['input todo = "Auto-Pay subscription" (payment word)'])
    assert.deepEqual(replay.looksDestructive(addTodo(), { words: ['unsubscribe'], values: [{ name: 'action', value: 'Unsubscribe' }] }).reasons, ['input action = "Unsubscribe" (project word "unsubscribe")'])
    assert.equal(replay.looksDestructive(addTodo(), { values: ['Get milk'] }).destructive, false)
  })

  test('a built-in match reads as it always did', () => {
    const pay = recording({ steps: [{ n: 1, verb: 'click', target: { text: 'Pay now', candidates: [] } }] })
    assert.deepEqual(replay.looksDestructive(pay, { words: ['pay now'] }).reasons, ['step 1: Pay now'])
  })
})

describe('looksDestructive', () => {
  test('a payment-shaped label is flagged with a reason', () => {
    const result = replay.looksDestructive(recording({
      steps: [{ n: 1, verb: 'click', target: { text: 'Pay now', candidates: [] } }]
    }))
    assert.equal(result.destructive, true)
    assert.match(result.reasons[0], /step 1/)
    assert.match(result.reasons[0], /Pay now/)
  })

  test('a purchase-shaped selector is flagged even with innocuous text', () => {
    const result = replay.looksDestructive(recording({
      steps: [{ n: 1, verb: 'click', target: { text: 'Continue', candidates: [{ kind: 'testid', css: '[data-testid="checkout-submit"]' }] } }]
    }))
    assert.equal(result.destructive, true)
  })

  test('a checkpoint label mentioning payment is not flagged — a check acts on nothing', () => {
    // Confirming before a run is about actions, and a checkpoint only reads. Flagging it would train
    // the user to click through the confirmation.
    const result = replay.looksDestructive(recording({
      steps: [{ n: 1, verb: 'checkpoint', label: 'Payment method is shown', target: { candidates: [] } }]
    }))
    assert.equal(result.destructive, false)
  })

  test('an ordinary add-to-cart flow is not flagged', () => {
    assert.equal(replay.looksDestructive(recording()).destructive, false)
  })

  test('English money flows that are not phrased as pay/buy/checkout are flagged', () => {
    // Test ids like subscribe-btn, upgrade-to-pro, enable-auto-pay or auto-pay-toggle.
    for (const text of ['Subscribe', 'Upgrade to Pro', 'Donate now']) {
      const result = replay.looksDestructive(recording({
        steps: [{ n: 1, verb: 'click', target: { text, candidates: [] } }]
      }))
      assert.equal(result.destructive, true, `"${text}" should be flagged`)
    }
    const autopay = replay.looksDestructive(recording({
      steps: [{ n: 1, verb: 'click', target: { text: 'Continue', candidates: [{ kind: 'testid', css: '[data-testid="auto-pay-toggle"]' }] } }]
    }))
    assert.equal(autopay.destructive, true, 'an auto-pay testid should be flagged')
  })

  test('every reason names its step, and reasons are capped', () => {
    const steps = new Array(12).fill(null).map((_, i) => ({
      n: i + 1, verb: 'click', target: { text: 'Pay now', candidates: [] }
    }))
    const result = replay.looksDestructive({ steps })
    assert.ok(result.reasons.length <= 5, 'a confirmation dialog cannot show twelve reasons')
    assert.equal(result.destructive, true)
  })
})

describe('summarise', () => {
  const artifact = {
    outcome: 'failed',
    steps: [
      { n: 1, verb: 'click', status: 'ok' },
      { n: 2, verb: 'click', status: 'ok', fragile: true },
      { n: 3, verb: 'checkpoint', status: 'ok', note: 'includes tax', review: 'pending' },
      { n: 4, verb: 'checkpoint', status: 'failed', note: 'total is right', review: 'pending' },
      { n: 5, verb: 'click', status: 'skipped' }
    ]
  }

  test('counts passed, failed, fragile and awaiting review separately, with no overlap', () => {
    // n3 is a checkpoint with a still-pending note and an `ok` mechanical status — genuinely
    // unsettled, not a failure yet. It counts toward `review` only. n4 is mechanically `failed`
    // regardless of its own still-pending note, so it counts toward `failed` only. A step that
    // counted toward both used to make the tally say "1 failed · 1 awaiting review" about the same
    // single row that a moment later, once judged, would only ever say one or the other.
    assert.deepEqual(replay.summarise(artifact), {
      passed: 2, failed: 1, fragile: 1, review: 2, outcome: 'failed'
    })
  })

  test('a fragile step still counts as passed — fragile is a warning, not a result', () => {
    const one = replay.summarise({ outcome: 'passed', steps: [{ n: 1, status: 'ok', fragile: true }] })
    assert.equal(one.passed, 1)
    assert.equal(one.fragile, 1)
  })

  test('a checkpoint with no note is not awaiting review', () => {
    const one = replay.summarise({
      outcome: 'passed',
      steps: [{ n: 1, verb: 'checkpoint', status: 'ok', asserts: [{ kind: 'visible' }] }]
    })
    assert.equal(one.review, 0)
  })

  test('a note already judged is no longer awaiting review', () => {
    const one = replay.summarise({
      outcome: 'passed',
      steps: [{ n: 1, verb: 'checkpoint', status: 'ok', note: 'x', review: 'passed' }]
    })
    assert.equal(one.review, 0)
    // The happy path: a settled 'passed' verdict is the one review outcome allowed to agree with
    // an `ok` status.
    assert.equal(one.passed, 1)
    assert.equal(one.failed, 0)
  })

  test('a note the agent could not judge is settled but never a pass', () => {
    // `awaitingReview` alone would call this "not pending" and let it fall through to passed —
    // that is the exact bug this test guards against. Inconclusive is an answer, but it is not a
    // passing one.
    const one = replay.summarise({
      outcome: 'passed',
      steps: [{ n: 1, verb: 'checkpoint', status: 'ok', note: 'x', review: 'inconclusive' }]
    })
    assert.equal(one.passed, 0)
    assert.equal(one.failed, 1)
    assert.equal(one.review, 0, 'a settled verdict is no longer awaiting review')
  })

  test('a note the agent explicitly rejected is never a pass, even with status ok', () => {
    const one = replay.summarise({
      outcome: 'passed',
      steps: [{ n: 1, verb: 'checkpoint', status: 'ok', note: 'x', review: 'failed' }]
    })
    assert.equal(one.passed, 0)
    assert.equal(one.failed, 1)
    assert.equal(one.review, 0, 'a settled verdict is no longer awaiting review')
  })

  test('a note still pending review counts toward review only, never toward failed', () => {
    // Regression test: this exact shape — one checkpoint, ok status, review still pending — used to
    // land in both `failed` and `review` at once, so the printed tally read "1 failed · 1 awaiting
    // review" about a single step nobody had judged yet, right below a row that (correctly, since the
    // buildReport fix) never called it failed.
    const one = replay.summarise({
      outcome: 'passed',
      steps: [{ n: 1, verb: 'checkpoint', status: 'ok', note: 'x', review: 'pending' }]
    })
    assert.equal(one.failed, 0, 'unsettled is not the same claim as broken')
    assert.equal(one.review, 1)
    assert.equal(one.passed, 0, 'still not a pass either — the safety net summarise() exists for')
  })

  test('an empty artifact summarises to zeroes', () => {
    assert.deepEqual(replay.summarise({ steps: [] }), {
      passed: 0, failed: 0, fragile: 0, review: 0, outcome: undefined
    })
  })
})

describe('buildReport', () => {
  const artifact = {
    name: 'todos-happy-path',
    outcome: 'failed',
    startedAt: '2026-08-13T14:40:00.000Z',
    finishedAt: '2026-08-13T14:40:04.100Z',
    steps: [
      { n: 1, verb: 'click', status: 'ok', ms: 142, label: 'Add', usedCandidate: { kind: 'testid', css: '[data-testid="a"]' } },
      { n: 2, verb: 'fill', status: 'ok', ms: 88, label: 'cardNumber', secret: true, usedCandidate: { kind: 'testid', css: '#c' } },
      { n: 3, verb: 'click', status: 'ok', ms: 96, label: 'Remove', fragile: true, usedCandidate: { kind: 'path', css: 'div > button' } },
      {
        n: 4,
        verb: 'checkpoint',
        status: 'failed',
        label: 'Price includes tax',
        severity: 'warning',
        asserts: [{ kind: 'containsText', value: '$16.30', status: 'failed' }],
        recorded: { text: '$16.30 Total' },
        observed: { text: '$11.30 Total' },
        note: 'the total should include tax',
        review: 'pending',
        screenshot: '/runs/run_1/04.png'
      },
      { n: 5, verb: 'click', status: 'skipped', label: 'Pay' }
    ]
  }

  test('one row per step, carrying what the panel and the CLI both need', () => {
    const report = buildFor(artifact)
    assert.equal(report.rows.length, 5)
    assert.deepEqual(report.rows[0], {
      n: 1, verb: 'click', label: 'Add', status: 'ok', via: 'testid',
      selector: { kind: 'testid', css: '[data-testid="a"]', role: null, name: null, text: null },
      ms: 142, detail: '', fragile: false, secret: false, review: null, reviewComment: null,
      note: null, recorded: null, observed: null, screenshot: null, imageDiff: null
    })
  })

  test('a checkpoint carries its English note and recorded/observed text even once reviewed', () => {
    // Before this, `note`/`recorded`/`observed` only ever reached `reviewables()` — the moment a
    // note was judged, this information disappeared from every view (the panel's expanded modal and
    // `dev-chat run --report` alike), leaving no way to see what a passed check had actually verified.
    const reviewed = {
      n: 7, verb: 'checkpoint', status: 'ok', label: 'cart total',
      note: 'verify the subtotal includes tax', review: 'passed', reviewComment: 'matches the invoice',
      recorded: { text: 'Subtotal $35.00' }, observed: { text: 'Subtotal $35.00 Tax $2.80' }
    }
    const row = buildFor({ ...artifact, steps: [reviewed] }).rows[0]
    assert.equal(row.note, 'verify the subtotal includes tax')
    assert.equal(row.recorded.text, 'Subtotal $35.00')
    assert.equal(row.observed.text, 'Subtotal $35.00 Tax $2.80')
    assert.equal(row.reviewComment, 'matches the invoice')
  })

  test('recorded/observed text and the reviewer comment are redacted, same as label and detail', () => {
    // `note` is deliberately excluded here — it is the dev's own English annotation, not page
    // content, and `reviewables()` next to this function already leaves it verbatim for exactly
    // that reason. `recorded`/`observed`/`reviewComment` are page-derived (or can quote it), so
    // they get the same treatment as every other captured string.
    const step = {
      n: 1, verb: 'checkpoint', status: 'ok', label: 'x',
      recorded: { text: 'cardNumber: 4111111111111111' },
      observed: { text: 'cardNumber: 4111111111111111' },
      reviewComment: 'cardNumber: 4111111111111111'
    }
    const row = buildFor({ ...artifact, steps: [step] }).rows[0]
    for (const value of [row.recorded.text, row.observed.text, row.reviewComment]) {
      assert.ok(!value.includes('4111111111111111'), `card number leaked: ${value}`)
    }
  })

  test('the full selector rides along, not just its kind', () => {
    const step = {
      n: 1, verb: 'click', status: 'ok', label: 'x',
      usedCandidate: { kind: 'role', role: 'button', name: 'Pay $56.50' }
    }
    const row = buildFor({ ...artifact, steps: [step] }).rows[0]
    assert.equal(row.selector.kind, 'role')
    assert.equal(row.selector.role, 'button')
    assert.equal(row.selector.name, 'Pay $56.50')
  })

  test('a credential-shaped selector name is redacted the same as label and detail', () => {
    const step = {
      n: 1, verb: 'click', status: 'ok', label: 'x',
      usedCandidate: { kind: 'role', role: 'button', name: 'token: sk_live_abc123' }
    }
    const row = buildFor({ ...artifact, steps: [step] }).rows[0]
    assert.ok(!row.selector.name.includes('sk_live_abc123'), `credential leaked: ${row.selector.name}`)
  })

  test('a step with no resolved candidate carries no selector rather than an empty object', () => {
    const row = buildFor({ ...artifact, steps: [{ n: 1, verb: 'navigate', status: 'ok', label: 'x' }] }).rows[0]
    assert.equal(row.selector, null)
  })

  test('an aborted run carries its reason at the top level, redacted', () => {
    const aborted = { ...artifact, abortReason: 'stopped by the user', steps: artifact.steps }
    const report = buildFor(aborted)
    assert.equal(report.aborted, true)
    assert.equal(report.abortReason, 'stopped by the user')
  })

  test('a run that finished on its own carries no abort reason', () => {
    const report = buildFor(artifact)
    assert.equal(report.aborted, false)
    assert.equal(report.abortReason, null)
  })

  test('a checkpoint with an image diff carries its mismatch percentage and file paths in the row', () => {
    const withDiff = {
      ...artifact,
      steps: [
        ...artifact.steps,
        {
          n: 6, verb: 'checkpoint', status: 'ok',
          imageDiff: { mismatchPct: 4.5, reference: '/runs/run_1/06-reference.png', diff: '/runs/run_1/06-diff.png' }
        }
      ]
    }
    const row = buildFor(withDiff).rows[5]
    assert.deepEqual(row.imageDiff, { mismatchPct: 4.5, reference: '/runs/run_1/06-reference.png', diff: '/runs/run_1/06-diff.png' })
  })

  test('a secret fill is reported by field name and never by value', () => {
    const row = buildFor(artifact).rows[1]
    assert.equal(row.label, 'cardNumber')
    assert.equal(row.secret, true)
    assert.ok(!JSON.stringify(row).includes('4111'), 'a value must not appear in a report row')
  })

  test('a fragile step says which selector kind carried it', () => {
    const row = buildFor(artifact).rows[2]
    assert.equal(row.fragile, true)
    assert.equal(row.via, 'path')
  })

  test('a failed check reads as was-then-now, which is the useful form', () => {
    const row = buildFor(artifact).rows[3]
    assert.match(row.detail, /\$16\.30/)
    assert.match(row.detail, /\$11\.30/)
    assert.equal(row.review, 'pending')
    assert.equal(row.screenshot, '/runs/run_1/04.png')
  })

  test('a checkpoint the launcher passed but review has not cleared never reads as a plain ok, matching the tally', () => {
    // Regression test: the row used to carry the raw mechanical status ('ok') even when
    // awaitingReview/reviewRejected made summarise() count the very same step toward `failed` —
    // so the row rendered a plain checkmark while the tally below it said otherwise. `pending` is
    // its own status rather than folded into `failed`: nobody has looked yet is not the same claim
    // as "looked, and it's broken" — a second regression the icon confused before this test existed.
    const pending = {
      n: 1, verb: 'checkpoint', status: 'ok', label: 'cart total', note: 'check the total', review: 'pending'
    }
    const inconclusive = { ...pending, n: 2, review: 'inconclusive' }
    const cleared = { ...pending, n: 3, review: 'passed' }
    const report = buildFor({ ...artifact, steps: [pending, inconclusive, cleared] })
    assert.equal(report.rows[0].status, 'pending', 'unjudged is never a pass, but it is not a failure either')
    assert.equal(report.rows[1].status, 'failed', 'inconclusive is a settled non-pass')
    assert.equal(report.rows[2].status, 'ok', 'an explicit pass verdict may agree with the ok status')
  })

  test('the summary and the elapsed time come along', () => {
    const report = buildFor(artifact)
    assert.equal(report.name, 'todos-happy-path')
    assert.equal(report.summary.failed, 1)
    assert.equal(report.ms, 4100)
  })

  test('no analysis yet reads as null, not an empty object', () => {
    assert.equal(buildFor(artifact).analysis, null)
  })

  test('an on-demand analysis rides along once one exists', () => {
    const report = buildFor({ ...artifact, analysis: { text: 'the click hit a stale node', at: '2026-08-25T00:00:00.000Z' } })
    assert.equal(report.analysis.text, 'the click hit a stale node')
    assert.equal(report.analysis.at, '2026-08-25T00:00:00.000Z')
  })

  test('the analysis text is redacted the same as every other page-derived string', () => {
    const report = buildFor({ ...artifact, analysis: { text: 'cardNumber: 4111111111111111', at: null } })
    assert.ok(!report.analysis.text.includes('4111111111111111'))
  })

  test('an unfinished run reports no elapsed time rather than a negative one', () => {
    const report = buildFor({ ...artifact, finishedAt: null })
    assert.equal(report.ms, null)
  })

  test('a key-prefixed credential in the recorded/observed text is redacted, not printed verbatim', () => {
    // A report is printed straight to a terminal by `dev-chat run --report` — the same reason
    // console lines and activity details are redacted on the way out. Matches redact.js's own
    // scope: key-name and shape-matched values, same as every other free-text path in this bridge.
    const withSecret = {
      ...artifact,
      steps: [{
        n: 1, verb: 'checkpoint', status: 'failed', label: 'Card on file',
        asserts: [{ kind: 'containsText', value: 'x', status: 'failed' }],
        recorded: { text: 'cardNumber: 4111111111111111' },
        observed: { text: 'cardNumber: 4111111111111111' }
      }]
    }
    const row = buildFor(withSecret).rows[0]
    assert.ok(!row.detail.includes('4111111111111111'), `card number leaked into the report: ${row.detail}`)
  })

  function buildFor(a) {
    return replay.buildReport(a)
  }
})

describe('reviewables', () => {
  test('returns only the checkpoints with an English note still unjudged, with their evidence', () => {
    const artifact = {
      steps: [
        { n: 1, verb: 'click', status: 'ok' },
        { n: 2, verb: 'checkpoint', status: 'ok', label: 'a', note: 'looks right', review: 'pending', observed: { text: 'x' }, screenshot: '/s/02.png', asserts: [] },
        { n: 3, verb: 'checkpoint', status: 'ok', label: 'b', asserts: [{ kind: 'visible' }] },
        { n: 4, verb: 'checkpoint', status: 'ok', label: 'c', note: 'judged already', review: 'passed' }
      ]
    }
    const pending = replay.reviewables(artifact)
    assert.deepEqual(pending.map((r) => r.n), [2])
    assert.equal(pending[0].note, 'looks right')
    assert.equal(pending[0].screenshot, '/s/02.png')
    assert.equal(pending[0].observed.text, 'x')
  })

  test('an artifact with nothing to judge returns an empty list', () => {
    assert.deepEqual(replay.reviewables({ steps: [{ n: 1, verb: 'click', status: 'ok' }] }), [])
  })

  test('a key-prefixed credential in observed/recorded text is redacted before the agent sees it', () => {
    // `note` (the dev's own English annotation) is left verbatim on purpose — it is not page
    // content. `observed`/`recorded` are exactly what the page said, so they go through the same
    // redaction every other free-text path out of the bridge does.
    const artifact = {
      steps: [{
        n: 1, verb: 'checkpoint', status: 'ok', label: 'Card on file', note: 'still the same card',
        review: 'pending',
        recorded: { text: 'cardNumber: 4111111111111111' },
        observed: { text: 'cardNumber: 4111111111111111' }
      }]
    }
    const [row] = replay.reviewables(artifact)
    assert.equal(row.note, 'still the same card')
    assert.ok(!row.observed.text.includes('4111111111111111'))
    assert.ok(!row.recorded.text.includes('4111111111111111'))
  })
})

describe('rebasing onto the session origins (spec §7.8)', () => {
  const staging = { origins: ['https://staging.test'], assetOrigins: [] }
  const idle = (over) => ({ n: 1, verb: 'checkpoint', label: 'x', target: { candidates: [testid] }, waitFor: { mode: 'networkIdle', timeoutMs: 5000, ...over } })

  test('a legacy recording made on local replays on staging', () => {
    const program = replay.buildProgram(recording({ steps: [idle({ origin: 'http://local.todoapp.test:3000' })] }), { session: staging })
    assert.equal(program.startUrl, 'https://staging.test/en/app/todos')
    assert.equal(program.steps[0].waitFor.origin, 'https://staging.test')
  })

  test('a new recording finds its origin by index; an asset origin of this session stays', () => {
    const session = { origins: ['http://a.test', 'http://sso.test'], assetOrigins: ['http://cdn.test'] }
    const program = replay.buildProgram(recording({
      startUrl: '/login?next=1', startOrigin: 1,
      steps: [idle({ origin: 'http://old-sso.test', originIndex: 1 }), { ...idle({ origin: 'http://cdn.test' }), n: 2 }]
    }), { session })
    assert.equal(program.startUrl, 'http://sso.test/login?next=1')
    assert.equal(program.steps[0].waitFor.origin, 'http://sso.test')
    assert.equal(program.steps[1].waitFor.origin, 'http://cdn.test')
  })

  test('an index this env lacks falls back to the primary; a start URL already on a session origin is kept', () => {
    assert.equal(replay.buildProgram(recording({ startUrl: '/x', startOrigin: 3 }), { session: staging }).startUrl, 'https://staging.test/x')
    assert.equal(replay.buildProgram(recording({ startUrl: 'https://staging.test/y?z=1' }), { session: staging }).startUrl, 'https://staging.test/y?z=1')
  })

  test('an element wait is not touched, and with no session origins nothing is rebased', () => {
    const element = { n: 1, verb: 'checkpoint', label: 'x', target: { candidates: [testid] }, waitFor: { mode: 'element', state: 'visible', timeoutMs: 5000 } }
    assert.deepEqual(replay.buildProgram(recording({ steps: [element] }), { session: staging }).steps[0].waitFor, element.waitFor)
    assert.equal(replay.buildProgram(recording(), { session: { origins: [], assetOrigins: [] } }).startUrl, recording().startUrl)
  })
})

test('a resumed page load is rebased onto the session origins and keeps cause and late', () => {
  const session = { origins: ['https://staging.test'], assetOrigins: [] }
  const program = replay.buildProgram({ steps: [{ n: 1, verb: 'navigate', url: '/en/next', cause: 'load', late: true, originIndex: 0 }] }, { session })
  assert.deepEqual([program.steps[0].url, program.steps[0].cause, program.steps[0].late], ['https://staging.test/en/next', 'load', true])
})

describe('Plan 10 in the report', () => {
  const capOk = { n: 1, verb: 'capture', label: 'email', status: 'ok', value: 'jane@example.com', ms: 3 }
  const capUnread = { n: 2, verb: 'capture', label: 'fee', status: 'unread', reason: 'no GET /api/x response within 90s', ms: 9 }
  const na = { n: 3, verb: 'checkpoint', label: 'Overdue', status: 'na', branch: 'na', trace: ['isArchived is false — isArchived = true ✗'], checks: [] }
  const ok = { n: 4, verb: 'checkpoint', label: 'phone', status: 'ok', branch: 'then',
    trace: ['phone equals "x" — phone = "555-555-0199" ✓'], checks: [{ text: 'page contains "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk"', status: 'ok' }] }
  const naNoted = { ...na, n: 5, note: 'looks right' }
  const artifact = { name: 'r', runId: 'run_1', outcome: 'passed', steps: [capOk, capUnread, na, ok, naNoted] }

  test('summarise counts na as notApplicable and never as passed; unread captures count nowhere', () => {
    assert.deepEqual(replay.summarise(artifact), { passed: 2, failed: 0, fragile: 0, review: 0, notApplicable: 2, outcome: 'passed' })
  })

  test('an na checkpoint with a note is not in reviewables', () => {
    assert.deepEqual(replay.reviewables(artifact), [])
  })

  test('a capture row says what it read, redacted, or why it couldn\'t', () => {
    const rows = replay.buildReport(artifact).rows
    assert.equal(rows[0].status, 'ok')
    assert.match(rows[0].detail, /^email = /)
    assert.ok(!rows[0].detail.includes('@example.com'), rows[0].detail)
    assert.equal(rows[1].status, 'unread')
    assert.equal(rows[1].detail, "couldn't read: no GET /api/x response within 90s")
  })

  test('a rule checkpoint row carries its branch, trace and checks, redacted', () => {
    const rows = replay.buildReport(artifact).rows
    assert.equal(rows[2].status, 'na')
    assert.equal(rows[2].branch, 'na')
    assert.match(rows[2].detail, /not applicable/)
    assert.equal(rows[3].branch, 'then')
    assert.ok(!rows[3].trace.join('\n').includes('555-555-0199'), rows[3].trace.join('\n'))
    assert.ok(!rows[3].checks[0].text.includes('eyJhbGciOiJIUzI1NiJ9'), rows[3].checks[0].text)
    assert.equal(rows[3].checks[0].status, 'ok')
  })

  test('a failed rule checkpoint says which checks failed and why', () => {
    const failed = { n: 1, verb: 'checkpoint', label: 'fee', status: 'failed', branch: 'otherwise', trace: [],
      checks: [{ text: '<fee> is not present', status: 'failed', reason: '1 element(s) still present' }, { text: 'page contains "x"', status: 'ok' }] }
    const [row] = replay.buildReport({ steps: [failed] }).rows
    assert.equal(row.detail, 'expected <fee> is not present — 1 element(s) still present')
    const early = { n: 1, verb: 'checkpoint', label: 'fee', status: 'failed', branch: null, trace: [], checks: [], reason: "isArchived couldn't be read: gone" }
    assert.equal(replay.buildReport({ steps: [early] }).rows[0].detail, "isArchived couldn't be read: gone")
  })

  // Plan 11: a for-each check's row lists every card, and the items with no card.
  const listStep = {
    n: 3, verb: 'checkpoint', label: 'starred', status: 'failed', branch: null, hidden: 1,
    trace: ['3 cards (1 hidden, skipped), 6 items in boards, paired by name'], checks: [],
    cards: [
      { index: 0, key: 'weekly shop', text: 'Weekly shop $12 Pinned', status: 'ok', branch: 'then',
        trace: ['item.starred is true — item.starred = true ✓'], checks: [{ text: '<Starred> is visible', status: 'ok' }] },
      { index: 1, key: 'bread', text: 'Bread $4 phone: 555-555-0199', status: 'ok', branch: 'otherwise',
        trace: ['item.starred is true — item.starred missing ✗'], checks: [{ text: '<Starred> is not present', status: 'ok' }] },
      { index: 2, key: '', text: 'Gift card email=jane@example.com', status: 'failed', trace: [], checks: [], reason: 'no item in boards matches this card (by name)' }
    ],
    ignored: { count: 3, keys: ['pens & paper', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk', 'x'] }
  }

  test('a for-each row lists every card and the ignored items, with a tally as its detail', () => {
    const [row] = replay.buildReport({ steps: [listStep] }).rows
    assert.equal(row.detail, '2 of 3 cards ok · 1 failed · 3 ignored')
    assert.equal(row.cards.length, 3)
    assert.deepEqual(row.cards.map((c) => [c.key, c.status, c.branch]), [['weekly shop', 'ok', 'then'], ['bread', 'ok', 'otherwise'], ['', 'failed', undefined]])
    assert.equal(row.cards[0].detail, 'item.starred is true — item.starred = true ✓ → ✓ <Starred> is visible')
    assert.equal(row.cards[2].detail, 'no item in boards matches this card (by name)')
    assert.equal(row.ignored.count, 3)
    assert.equal(row.hidden, 1)
  })

  test('a for-each row redacts card texts and ignored keys', () => {
    const [row] = replay.buildReport({ steps: [listStep] }).rows
    const text = JSON.stringify(row)
    assert.ok(!text.includes('555-555-0199'), text)
    assert.ok(!text.includes('jane@example.com'), text)
    assert.ok(!text.includes('eyJhbGciOiJIUzI1NiJ9'), text)
  })

  test('a for-each that found no cards says why; an all-na one says so; zero parts are left out', () => {
    const early = { n: 3, verb: 'checkpoint', label: 'x', status: 'failed', cards: [], ignored: { count: 0, keys: [] }, hidden: 0, trace: [], checks: [], reason: 'no cards found — main > div matched nothing' }
    assert.equal(replay.buildReport({ steps: [early] }).rows[0].detail, 'no cards found — main > div matched nothing')
    const allNa = { ...listStep, status: 'na', ignored: { count: 0, keys: [] }, cards: [{ index: 0, key: 'bread', text: 'Bread', status: 'na', branch: 'na', trace: [], checks: [] }] }
    assert.equal(replay.buildReport({ steps: [allNa] }).rows[0].detail, '0 of 1 cards ok · 1 n/a')
  })

  test('buildReport of a plain rule artifact gets no card keys', () => {
    const [row] = replay.buildReport(artifact).rows.slice(3)
    for (const key of ['cards', 'ignored', 'hidden']) assert.equal(key in row, false, key)
  })

  test('buildReport of a legacy artifact gets no new keys on its rows', () => {
    const legacy = { steps: [{ n: 1, verb: 'checkpoint', status: 'ok', label: 't', asserts: [{ kind: 'visible', status: 'ok' }] }] }
    const [row] = replay.buildReport(legacy).rows
    for (const key of ['branch', 'trace', 'checks']) assert.equal(key in row, false, key)
    assert.equal('notApplicable' in replay.buildReport(legacy).summary, false)
  })
})


describe('buildProgram with inputs (Plan 18)', () => {
  const LIST = { candidates: [{ kind: 'css', css: 'main > div.row' }], count: 9, tag: 'div' }
  const PLUS = { candidates: [{ kind: 'role', role: 'button', name: 'plus' }] }
  const withInputs = () => recording({
    inputs: [{ name: 'todo', default: 'Get milk' }, { name: 'qty', default: '1' }],
    steps: [
      { n: 1, verb: 'click', target: { candidates: [testid], text: '+' }, item: { list: LIST, key: { by: 'text' }, match: { input: 'todo' }, control: PLUS } },
      { n: 2, verb: 'fill', field: 'Qty', value: '1', valueFrom: { input: 'qty' }, target: { candidates: [testid] } }
    ],
    lastRun: { usedCandidates: { '1.list': LIST.candidates[0], '1.control': PLUS.candidates[0] } }
  })

  test('carries the run\'s inputs over the defaults, the item with both preferreds, and valueFrom', () => {
    const program = replay.buildProgram(withInputs(), { inputs: { todo: 'Travel' } })
    assert.deepEqual(program.inputs, { todo: 'Travel', qty: '1' })
    assert.deepEqual(program.steps[0].item, {
      list: { ...LIST, preferred: LIST.candidates[0] }, key: { by: 'text' }, match: { input: 'todo' }, control: { ...PLUS, preferred: PLUS.candidates[0] }
    })
    assert.deepEqual(program.steps[1].valueFrom, { input: 'qty' })
    assert.deepEqual(replay.buildProgram(withInputs()).inputs, { todo: 'Get milk', qty: '1' }, 'no run inputs: the defaults')
  })

  test('without a lastRun the item has no preferreds', () => {
    const program = replay.buildProgram({ ...withInputs(), lastRun: null })
    assert.equal('preferred' in program.steps[0].item.list, false)
    assert.equal('preferred' in program.steps[0].item.control, false)
  })

  test('a recording without inputs builds exactly the program it always did', () => {
    const program = replay.buildProgram(recording())
    assert.equal('inputs' in program, false)
    assert.deepEqual(Object.keys(program), ['startUrl', 'lang', 'viewport', 'steps'])
    assert.equal(program.steps.some((s) => 'item' in s || 'valueFrom' in s), false)
  })
})

describe('buildReport with inputs and item steps (Plan 18)', () => {
  const key = { by: 'text' }
  const artifact = (steps, extra = {}) => ({ name: 'todos', runId: 'run_1', startedAt: '2026-10-24T00:00:00Z', finishedAt: '2026-10-24T00:00:02Z', steps, ...extra })
  const PLUS = { kind: 'role', role: 'button', name: 'plus' }

  test('the run\'s inputs, redacted, secrets as they were stored', () => {
    const report = replay.buildReport(artifact([], { inputs: { todo: 'Get milk', email: 'someone@example.com', pin: '····' } }))
    assert.deepEqual(report.inputs.map((i) => i.name), ['todo', 'email', 'pin'])
    assert.equal(report.inputs[0].value, 'Get milk')
    assert.doesNotMatch(report.inputs[1].value, /someone@example\.com/)
    assert.equal(report.inputs[2].value, '····')
    assert.deepEqual(replay.buildReport(artifact([])).inputs, [])
  })

  test('an item step\'s row says which row matched, or how many did', () => {
    const report = replay.buildReport(artifact([
      { n: 1, verb: 'click', label: '+', status: 'ok', item: { key, value: 'Get milk', index: 2, count: 1, total: 9, how: 'exact' },
        usedCandidates: { list: { kind: 'path', css: 'main > div' }, control: PLUS }, fragile: true },
      { n: 2, verb: 'click', label: '+', status: 'failed', reason: '0 of 9 rows matched "Nope" (text, any case)', item: { key, value: 'Nope', index: null, count: 0, total: 9, how: null },
        usedCandidates: { list: { kind: 'css', css: 'div.row' } } }
    ]))
    assert.equal(report.rows[0].detail, 'row 3 of 9 · text matches "Get milk"')
    assert.equal(report.rows[0].fragile, true)
    assert.equal(report.rows[0].via, 'role')
    assert.equal(report.rows[0].selector.name, 'plus')
    assert.equal(report.rows[1].detail, '0 of 9 rows matched "Nope" (text, any case)')
  })
})

// Plan 19 (rulings 5 and 10): one confirmation and one report for a batch of rows.
describe('batches', () => {
  const ITEM = { list: { candidates: [{ kind: 'css', css: 'div.row' }] }, key: { by: 'text' }, match: { input: 'todo' }, control: { kind: 'role', role: 'button', name: 'plus' } }
  const todos = {
    name: 'todos', inputs: [{ name: 'todo', default: 'Get milk' }],
    steps: [{ n: 1, verb: 'click', target: { text: '+', candidates: [] }, item: ITEM }]
  }
  const addTodo = { name: 'add todo', steps: [{ n: 1, verb: 'click', target: { text: 'Delete Now', candidates: [] } }] }

  test('gateRows: a value only one row uses still asks, and counts one change (Review Focus 5)', () => {
    assert.deepEqual(replay.gateRows(todos, [{ todo: 'Get milk' }, { todo: 'Travel' }, { todo: 'Auto-Pay subscription' }]),
      { destructive: true, reasons: ['input todo = "Auto-Pay subscription" (payment word)'], rows: 3, changing: 1, kind: 'payment' })
  })

  test('gateRows: a step reason is listed once and every row counts', () => {
    assert.deepEqual(replay.gateRows(addTodo, [{}, {}], { words: ['delete now'] }),
      { destructive: true, reasons: ['step 1: Delete Now (project word "delete now")'], rows: 2, changing: 2, kind: 'change' })
  })

  test('gateRows: the same value in two rows is one reason', () => {
    const gate = replay.gateRows(todos, [{ todo: 'Auto-Pay subscription' }, { todo: 'Auto-Pay subscription' }])
    assert.deepEqual(gate.reasons, ['input todo = "Auto-Pay subscription" (payment word)'])
    assert.equal(gate.changing, 2)
  })

  test('gateRows: nothing found', () => {
    assert.deepEqual(replay.gateRows(todos, [{ todo: 'A' }, { todo: 'B' }]), { destructive: false, reasons: [], rows: 2, changing: 0 })
  })

  const at = (s) => new Date(Date.UTC(2026, 9, 24, 10, 0, s)).toISOString()
  const row = (n, of, outcome, { steps = [], startedAt = at(n * 10), finishedAt = at(n * 10 + 5), ...over } = {}) => ({
    runId: `run_${n}`, name: 'todos', recordingId: 'r_1', startedAt, finishedAt, outcome,
    inputs: { todo: `item ${n}` }, batch: { id: 'batch_x', row: n, of }, steps, ...over
  })
  const FAILED_ITEM = { n: 1, verb: 'click', label: '+', status: 'failed', reason: '0 of 9 rows matched "Get milk" (text, any case)',
    item: { key: { by: 'text' }, value: 'Get milk', index: null, count: 0, total: 9, how: null } }

  test('buildBatchReport: a line per row, the first failure, the counts', () => {
    const artifacts = [
      row(1, 3, 'passed', { steps: [{ n: 1, verb: 'click', label: '+', status: 'ok' }] }),
      row(2, 3, 'failed', { steps: [FAILED_ITEM] }),
      row(3, 3, 'inconclusive')
    ]
    const report = replay.buildBatchReport({ batchId: 'batch_x', name: 'todos', of: 3, artifacts })
    assert.equal(report.batchId, 'batch_x')
    assert.equal(report.name, 'todos')
    assert.equal(report.of, 3)
    assert.equal(report.ran, 3)
    assert.equal(report.passed, 1)
    assert.equal(report.failed, 1)
    assert.equal(report.notRun, null)
    assert.equal(report.ms, 25000)
    assert.deepEqual(report.rows.map((r) => [r.row, r.runId, r.outcome]), [[1, 'run_1', 'passed'], [2, 'run_2', 'failed'], [3, 'run_3', 'inconclusive']])
    assert.deepEqual(report.rows[1].failure, { n: 1, label: '+', detail: '0 of 9 rows matched "Get milk" (text, any case)' })
    assert.equal(report.rows[0].failure, null)
    report.rows.forEach((r, i) => {
      const single = replay.buildReport(artifacts[i])
      assert.deepEqual(r.inputs, single.inputs)
      assert.deepEqual(r.summary, single.summary)
      assert.equal(r.ms, single.ms)
    })
  })

  test('buildBatchReport over a folder run: its folder, and each row\'s recording and row of it (Plan 20)', () => {
    const folder = { id: 'f_1', name: 'F' }
    const tagged = (n, name, recordingRow, recordingRows, outcome) => row(n, 3, outcome, {
      name, batch: { id: 'batch_x', row: n, of: 3, folder, recordingRow, recordingRows }
    })
    const report = replay.buildBatchReport({ batchId: 'batch_x', name: 'F', of: 3, artifacts: [tagged(1, 'overview', 1, 1, 'passed'), tagged(2, 'todos', 1, 2, 'failed'), tagged(3, 'todos', 2, 2, 'passed')] })
    assert.deepEqual(report.folder, folder)
    assert.deepEqual(report.rows.map((r) => [r.row, r.recording, r.recordingRow, r.recordingRows]), [[1, 'overview', 1, 1], [2, 'todos', 1, 2], [3, 'todos', 2, 2]])
    const plain = replay.buildBatchReport({ batchId: 'batch_x', name: 'todos', of: 1, artifacts: [row(1, 1, 'passed')] })
    assert.equal('folder' in plain, false)
    assert.equal('recording' in plain.rows[0], false)
  })

  test('buildBatchReport: a row keeps its analysis; a row without one has no analysis key (Plan 19 M7, Plan 21)', () => {
    const report = replay.buildBatchReport({
      batchId: 'batch_x', name: 'todos', of: 2,
      artifacts: [row(1, 2, 'failed', { analysis: { text: 'The board id changed', at: 5 } }), row(2, 2, 'passed')]
    })
    assert.equal(report.rows[0].analysis.text, 'The board id changed')
    assert.equal('analysis' in report.rows[1], false)
  })

  test('buildBatchReport: a stopped batch lists the rows it never ran', () => {
    const report = replay.buildBatchReport({
      batchId: 'batch_x', name: 'todos', of: 4,
      artifacts: [row(1, 4, 'passed'), row(2, 4, 'aborted', { abortReason: 'stopped by the user', batch: { id: 'batch_x', row: 2, of: 4, notRun: 'stopped' } })]
    })
    assert.equal(report.failed, 1)
    assert.equal(report.rows[1].abortReason, 'stopped by the user')
    assert.deepEqual(report.notRun, { rows: [3, 4], reason: 'stopped' })
  })

  test('buildBatchReport: row values are redacted like any report', () => {
    const report = replay.buildBatchReport({
      batchId: 'batch_x', name: 'todos', of: 1, artifacts: [row(1, 1, 'passed', { inputs: { todo: 'Get milk', email: 'someone@example.com' } })]
    })
    assert.equal(report.rows[0].inputs[0].value, 'Get milk')
    assert.doesNotMatch(report.rows[0].inputs[1].value, /someone@example\.com/)
  })
})

// Plan 20 (ruling 5): one confirmation across a folder run — every recording's gate, its reasons prefixed.
describe('folder runs', () => {
  const addTodo = { name: 'Add todo', steps: [{ n: 1, verb: 'click', target: { text: 'Delete Now', candidates: [] } }] }
  const plain = { name: 'Overview', steps: [{ n: 1, verb: 'click', target: { text: 'Stats', candidates: [] } }] }

  test('gateFolder: every recording\'s gate, reasons prefixed with its name, changes summed, tests counted', () => {
    assert.deepEqual(replay.gateFolder([{ recording: addTodo, rows: [{}, {}] }, { recording: plain, rows: [{}] }], { words: ['delete now'] }),
      { destructive: true, reasons: ['Add todo: step 1: Delete Now (project word "delete now")'], tests: 3, changing: 2, kind: 'change' })
  })

  test('gateFolder: nothing found', () => {
    assert.deepEqual(replay.gateFolder([{ recording: addTodo, rows: [{}, {}] }, { recording: plain, rows: [{}] }]),
      { destructive: false, reasons: [], tests: 3, changing: 0 })
  })
})
