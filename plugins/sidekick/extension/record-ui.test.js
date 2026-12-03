// plugins/sidekick/extension/record-ui.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadUI() {
  const src = fs.readFileSync(path.join(__dirname, 'record-ui.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_RECORD_UI, 'record-ui.js did not set DEV_CHAT_RECORD_UI')
  return sandbox.DEV_CHAT_RECORD_UI
}

const XSS = '<img src=x onerror="alert(1)">'

describe('inputs on the bar and the save card (Plan 18)', () => {
  test('the bar has {x} Input before {x} Variable, and an armed state', () => {
    const html = loadUI().renderRecordBar({ steps: 1, checks: 0 })
    assert.match(html, /data-record-input="1"/)
    assert.ok(html.indexOf('data-record-input') < html.indexOf('data-record-variable'))
    assert.doesNotMatch(html, /Click the control to make it an input/)
    const armed = loadUI().renderRecordBar({ steps: 1, checks: 0, armed: true })
    assert.match(armed, /Click the control to make it an input\. Esc to cancel\./)
  })

  test('a step row offers {x} which …? for a click in a list, {x} from input for a fill, and a badge once set', () => {
    const ui = loadUI()
    const hint = { levels: [{ candidates: [{ kind: 'css', css: '.todos > div.todo-row' }], rows: [] }], level: 0 }
    assert.match(ui.renderStepRow({ n: 4, verb: 'click', target: { text: '+' }, listHint: hint }), /data-record-target="4"[^>]*>\{x\} which todo\?/)
    assert.match(ui.renderStepRow({ n: 4, verb: 'click', target: { text: '+' }, listHint: { levels: [{ candidates: [{ kind: 'css', css: 'main > div' }] }], level: 0 } }), /\{x\} which row\?/)
    assert.doesNotMatch(ui.renderStepRow({ n: 4, verb: 'click', target: { text: '+' } }), /data-record-target/)
    assert.match(ui.renderStepRow({ n: 7, verb: 'fill', field: 'Quantity', value: '1' }), /data-record-target="7"[^>]*>\{x\} from input/)
    const set = ui.renderStepRow({ n: 4, verb: 'click', target: { text: '+' }, listHint: hint, item: { match: { input: 'todo' } } })
    assert.match(set, /\{x\} todo/)
    assert.doesNotMatch(set, /data-record-target/)
    assert.match(ui.renderStepRow({ n: 7, verb: 'fill', field: 'Qty', valueFrom: { var: XSS } }), /&lt;img/)
  })
})

describe('record bar', () => {
  test('shows the counts and a Stop button', () => {
    const html = loadUI().renderRecordBar({ steps: 7, checks: 2 })
    assert.match(html, /7 steps/)
    assert.match(html, /2 checks/)
    assert.match(html, /data-record-stop/)
  })

  test('singular counts read correctly', () => {
    const html = loadUI().renderRecordBar({ steps: 1, checks: 1 })
    assert.match(html, /1 step\b/)
    assert.match(html, /1 check\b/)
  })

  test('tells the user how to add a check', () => {
    // The gesture is invisible otherwise: nothing on screen suggests holding Alt.
    assert.match(loadUI().renderRecordBar({ steps: 0, checks: 0 }), /Alt.?\+.?click/i)
  })

  test('offers a Variable and a Checkpoint button, and counts variables once there are any', () => {
    const ui = loadUI()
    const html = ui.renderRecordBar({ steps: 4, checks: 1, variables: 2 })
    assert.match(html, /data-record-variable/)
    assert.match(html, /data-record-checkpoint/)
    assert.match(html, /· 2 variables/)
    assert.doesNotMatch(ui.renderRecordBar({ steps: 4, checks: 1 }), /variable[s]? ·|· 0 variables/)
  })

  test('missing counts render as zero rather than NaN', () => {
    assert.match(loadUI().renderRecordBar({}), /0 steps/)
  })
})

describe('save card', () => {
  const steps = [
    { n: 1, verb: 'click', target: { text: 'Add', candidates: [{ kind: 'testid', css: '[data-testid="a"]' }] } },
    { n: 2, verb: 'fill', field: 'cardNumber', value: '4111111111111111', secret: true, target: { candidates: [] } },
    { n: 3, verb: 'checkpoint', label: 'Cart is right', asserts: [{ kind: 'containsText', value: '$16.30' }] },
    { n: 4, verb: 'click', target: { text: 'Remove', candidates: [{ kind: 'path', css: 'div > button' }] } }
  ]

  test('prefills the name and offers Save and Discard', () => {
    const html = loadUI().renderSaveCard({ steps, suggestedName: 'todos · 4 steps · 14:32' })
    assert.match(html, /value="todos · 4 steps · 14:32"/)
    assert.match(html, /data-record-save/)
    assert.match(html, /data-record-discard/)
  })

  test('a capture step is listed by its variable name', () => {
    const html = loadUI().renderSaveCard({ steps: [{ n: 1, verb: 'capture', name: 'isArchived', source: { kind: 'api' } }], suggestedName: 'x' })
    assert.match(html, /isArchived/)
  })

  test('lists every step with a drop button keyed by step number', () => {
    const html = loadUI().renderSaveCard({ steps, suggestedName: 'x' })
    for (const n of [1, 2, 3, 4]) assert.match(html, new RegExp(`data-record-drop="${n}"`))
  })

  test('a secret value is never rendered, even to the user', () => {
    // The card is on screen in a shared session and may be screen-shared. The value is in the
    // recording; it does not need to be on the page a second time.
    const html = loadUI().renderSaveCard({ steps, suggestedName: 'x' })
    assert.ok(!html.includes('4111111111111111'), 'a secret value must not reach the DOM')
    assert.match(html, /cardNumber/)
  })

  test('a fragile step is marked so it can be dropped or fixed before saving', () => {
    const html = loadUI().renderSaveCard({ steps, suggestedName: 'x' })
    assert.match(html, /fragile/i)
  })

  test('page text in a step is escaped', () => {
    const html = loadUI().renderSaveCard({
      steps: [{ n: 1, verb: 'click', target: { text: XSS, candidates: [] } }],
      suggestedName: XSS
    })
    assert.ok(!html.includes('<img src=x'), 'page text reached the DOM unescaped')
    assert.match(html, /&lt;img/)
  })

  test('an empty recording says so instead of offering an empty save', () => {
    const html = loadUI().renderSaveCard({ steps: [], suggestedName: 'x' })
    assert.match(html, /nothing was recorded/i)
    assert.ok(!/data-record-save/.test(html), 'saving nothing must not be offered')
  })
})

describe('checkpoint modal', () => {
  const target = {
    tag: 'div',
    text: '$16.30 Total',
    candidates: [
      { kind: 'testid', css: '[data-testid="cart-total"]', unique: true },
      { kind: 'path', css: 'div > div:nth-of-type(2)', unique: true }
    ]
  }

  test('offers every field the design settled on', () => {
    const html = loadUI().renderCheckpointModal({ target })
    for (const el of ['cp-label', 'cp-note', 'cp-shot', 'cp-severity', 'cp-wait', 'cp-waitms',
      'cp-wait-origin', 'cp-assert-kind', 'cp-assert-value', 'cp-selector', 'cp-image']) {
      assert.match(html, new RegExp(`data-el="${el}"`), `the modal has no ${el} field`)
    }
    assert.match(html, /data-cp-save/)
    assert.match(html, /data-cp-cancel/)
  })

  test('offers a Case sensitive checkbox for contains-text, ticked by default', () => {
    // Ticked by default because that is how every check behaved before the option existed.
    const html = loadUI().renderCheckpointModal({ target })
    assert.match(html, /<input type="checkbox" data-el="cp-assert-case" checked>/)
    assert.match(html, /Case sensitive/)
  })

  test('editing a case-insensitive check shows the box unticked', () => {
    const html = loadUI().renderCheckpointModal({
      target, existing: { n: 2, asserts: [{ kind: 'containsText', value: 'before you', ignoreCase: true }] }
    })
    assert.match(html, /<input type="checkbox" data-el="cp-assert-case">/)
  })

  test('an unticked Case sensitive box applies to equals text too', () => {
    const { checkpointAsserts } = loadUI()
    assert.deepEqual(checkpointAsserts({ kind: 'equalsText', value: '$34', caseSensitive: false }),
      [{ kind: 'equalsText', value: '$34', ignoreCase: true }])
    assert.deepEqual(checkpointAsserts({ kind: 'equalsText', value: '$34', caseSensitive: true }),
      [{ kind: 'equalsText', value: '$34' }])
  })

  test('checkpointAsserts turns the modal fields into the asserts list the bridge expects', () => {
    const { checkpointAsserts } = loadUI()
    assert.deepEqual(checkpointAsserts({ kind: '', value: 'x', caseSensitive: false }), [])
    assert.deepEqual(checkpointAsserts({ kind: 'containsText', value: 'Total', caseSensitive: true }),
      [{ kind: 'containsText', value: 'Total' }])
    assert.deepEqual(checkpointAsserts({ kind: 'containsText', value: 'before you', caseSensitive: false }),
      [{ kind: 'containsText', value: 'before you', ignoreCase: true }])
    // The box means nothing to the other kinds, so an unticked box must not leak onto them.
    assert.deepEqual(checkpointAsserts({ kind: 'visible', value: '', caseSensitive: false }),
      [{ kind: 'visible', value: '' }])
  })

  test('the reference-image field accepts only PNG/JPEG and has no remove checkbox when there is nothing to remove', () => {
    const html = loadUI().renderCheckpointModal({ target })
    assert.match(html, /accept="image\/png,image\/jpeg"[^>]*data-el="cp-image"/)
    assert.ok(!/data-el="cp-image-remove"/.test(html), 'nothing attached yet, so no remove option')
  })

  test('editing a check that already has a reference image offers a way to remove it', () => {
    const html = loadUI().renderCheckpointModal({
      target, existing: { n: 3, label: 'Cart matches the comp', referenceImage: true }
    })
    assert.match(html, /data-el="cp-image-remove"/)
  })

  test('defaults to an element screenshot and a blocking severity', () => {
    const html = loadUI().renderCheckpointModal({ target })
    assert.match(html, /value="element"[^>]*selected/)
    assert.match(html, /value="blocking"[^>]*selected/)
  })

  test('lists the ranked candidates so a bad auto-pick can be overridden', () => {
    const html = loadUI().renderCheckpointModal({ target })
    assert.match(html, /cart-total/)
    assert.match(html, /nth-of-type/)
  })

  test('offers exactly the assertion kinds the bridge accepts', () => {
    const ui = loadUI()
    const html = ui.renderCheckpointModal({ target })
    for (const kind of ui.ASSERT_KINDS) assert.match(html, new RegExp(`value="${kind}"`))
    // A kind the bridge would reject must not be offered, or the user picks it and the check vanishes.
    assert.deepEqual(ui.ASSERT_KINDS, Object.keys(require('../bridge/asserts').KINDS))
    assert.equal(ui.ASSERT_LABELS.equalsText, 'equals text')
  })

  test('editing a saved check prefills what was saved', () => {
    const html = loadUI().renderCheckpointModal({
      target,
      existing: {
        n: 3,
        label: 'Cart is right',
        note: 'includes tax',
        severity: 'warning',
        screenshot: 'viewport',
        asserts: [{ kind: 'containsText', value: '$16.30' }],
        waitFor: { state: 'visible', timeoutMs: 5000 }
      }
    })
    assert.match(html, /value="Cart is right"/)
    assert.match(html, /includes tax/)
    assert.match(html, /value="warning"[^>]*selected/)
    assert.match(html, /value="viewport"[^>]*selected/)
    assert.match(html, /value="\$16\.30"/)
    assert.match(html, /data-cp-n="3"/)
    // No mode on the saved waitFor (a recording from before networkIdle existed) still means
    // 'element' — the mode this checkbox-turned-select used to mean on its own.
    assert.match(html, /value="element"[^>]*selected/)
    assert.match(html, /value="5000"/)
  })

  test('defaults to no wait when the check has none', () => {
    const html = loadUI().renderCheckpointModal({ target })
    assert.match(html, /<option value="" selected>Don&#39;t wait<\/option>/)
  })

  test('a networkIdle wait prefills its mode and origin', () => {
    const html = loadUI().renderCheckpointModal({
      target,
      existing: {
        n: 4,
        waitFor: { mode: 'networkIdle', timeoutMs: 8000, origin: 'http://local.todoapp.test:3000' }
      }
    })
    assert.match(html, /value="networkIdle"[^>]*selected/)
    assert.match(html, /value="8000"/)
    assert.match(html, /value="http:\/\/local\.todoapp\.test:3000"/)
  })

  test('the element text and the label are escaped', () => {
    const html = loadUI().renderCheckpointModal({
      target: { tag: 'div', text: XSS, candidates: [] },
      existing: { label: XSS, note: XSS }
    })
    assert.ok(!html.includes('<img src=x'))
  })

  // One element can carry several checks — the cart total before and after adding an item is the same node
  // read at two different moments. So Alt+clicking an element that already has a check opens a *new*
  // one, and editing the old one is the explicit choice rather than the default.
  const existingList = [
    { n: 3, label: 'total before', asserts: [{ kind: 'containsText', value: '$11.30' }] },
    { n: 7, label: 'total after', asserts: [{ kind: 'containsText', value: '$16.30' }] }
  ]

  test('opens blank and ready to add, even when the element already has checks', () => {
    const html = loadUI().renderCheckpointModal({ target, existingList })
    assert.ok(!/data-cp-n=/.test(html), 'a new check must not carry an existing step number')
    // The fields, not the whole document: an existing check's label legitimately appears in its chip.
    assert.match(html, /data-el="cp-label" value=""/, 'a new check must not inherit a label')
    assert.match(html, /data-el="cp-note" rows="2" placeholder="[^"]*"><\/textarea>/, 'a new check must not inherit a note')
    assert.match(html, /data-cp-save="1">Add check</)
  })

  test('names the checks already on this element, each one clickable to edit', () => {
    const html = loadUI().renderCheckpointModal({ target, existingList })
    assert.match(html, /data-cp-edit="3"/)
    assert.match(html, /data-cp-edit="7"/)
    assert.match(html, /#3/)
    assert.match(html, /#7/)
  })

  test('an element with no checks yet shows no edit chips at all', () => {
    const html = loadUI().renderCheckpointModal({ target, existingList: [] })
    assert.ok(!/data-cp-edit/.test(html), 'nothing to edit means nothing to offer')
  })

  test('editing one of several marks which is open and offers a way back to a new check', () => {
    const html = loadUI().renderCheckpointModal({
      target, existingList, existing: existingList[1]
    })
    assert.match(html, /data-cp-n="7"/)
    assert.match(html, /Update check 7/)
    assert.match(html, /data-cp-new/, 'there must be a way back to adding a new check')
    // Which of the two is being edited has to be visible, or the chips are a row of identical buttons.
    assert.match(html, /class="cpchip on" data-cp-edit="7"/)
  })

  test('the labels of existing checks are escaped in the chips', () => {
    const html = loadUI().renderCheckpointModal({
      target, existingList: [{ n: 1, label: XSS }]
    })
    assert.ok(!html.includes('<img src=x'))
  })
})

describe('recordings list', () => {
  const rows = [
    { id: 'r_1', name: 'Todos happy path', steps: 8, checks: 2, lastRun: { passed: 7, failed: 1, review: 2 } },
    { id: 'r_2', name: 'Board change', steps: 4, checks: 1, lastRun: null }
  ]

  // The bridge lists newest first; the panel shows newest at the bottom, like the chat.
  test('rows render oldest first, newest last, without reordering the caller\'s array', () => {
    const newestFirst = [{ id: 'r_new', name: 'Newest', steps: 1, checks: 0 }, { id: 'r_old', name: 'Oldest', steps: 1, checks: 0 }]
    const html = loadUI().renderRecordingsList(newestFirst, { launcher: true })
    assert.ok(html.indexOf('Oldest') < html.indexOf('Newest'), 'oldest above, newest below')
    assert.equal(newestFirst[0].id, 'r_new', 'the cache the panel holds keeps the bridge order')
  })

  test('one row per recording, with all four actions keyed by id', () => {
    const html = loadUI().renderRecordingsList(rows, { launcher: true })
    for (const attr of ['data-run', 'data-rename', 'data-export', 'data-delete']) {
      assert.match(html, new RegExp(`${attr}="r_1"`))
      assert.match(html, new RegExp(`${attr}="r_2"`))
    }
  })

  test('a previous run is summarised, and a recording never run says so', () => {
    const html = loadUI().renderRecordingsList(rows, { launcher: true })
    assert.match(html, /7 passed/)
    assert.match(html, /1 failed/)
    assert.match(html, /never run/i)
  })

  test('with no launcher attached, the actions are disabled and the reason is given', () => {
    // Neither recording nor replay means anything without a launcher, and a button that silently does
    // nothing is worse than one that explains itself.
    const html = loadUI().renderRecordingsList(rows, { launcher: false })
    assert.match(html, /Relaunch with <code>sidekick launch<\/code>/)
    assert.match(html, /disabled/)
  })

  test('an empty list explains how to make one', () => {
    const html = loadUI().renderRecordingsList([], { launcher: true })
    assert.match(html, /No recordings yet/i)
    assert.match(html, /Rec/)
  })

  test('a recording name is escaped', () => {
    const html = loadUI().renderRecordingsList([{ id: 'r_1', name: XSS, steps: 1, checks: 0 }], { launcher: true })
    assert.ok(!html.includes('<img src=x'))
  })

  test('every row offers a History toggle, closed by default', () => {
    const html = loadUI().renderRecordingsList(rows, { launcher: true })
    assert.match(html, /data-history-toggle="r_1"/)
    assert.match(html, /data-history-toggle="r_2"/)
    assert.ok(!html.includes('rechistory-row'), 'nothing is expanded until asked')
  })

  test('a recording from before per-project lists is tagged legacy; a stamped one shows its env', () => {
    const html = loadUI().renderRecordingsList([
      { id: 'r_1', name: 'Old', steps: 1, checks: 0, legacy: true },
      { id: 'r_2', name: 'New', steps: 1, checks: 0, legacy: false, env: 'staging' }
    ], { launcher: true })
    assert.equal((html.match(/class="rec-legacy"/g) || []).length, 1)
    assert.match(html, /staging · 1 step/)
    // Rename pre-fills from .reclist-name's textContent, so the tag must live outside it.
    assert.match(html, /<div class="reclist-name">Old<\/div>/)
  })

  test('the head offers Import, each row a download, and an imported recording says it has not run here', () => {
    const html = loadUI().renderRecordingsList([
      { id: 'r_1', name: 'Shared', steps: 2, checks: 0, legacy: false, lastRun: { runId: '', imported: true } }
    ], { launcher: true })
    assert.match(html, /<div class="reclist-head">[^]*data-import="1"[^]*<\/div>/)
    assert.match(html, /data-download="r_1"/)
    assert.match(html, /imported · not run here yet/)
    assert.doesNotMatch(html, /0 passed/)
    assert.match(loadUI().renderRecordingsList([], { launcher: false }), /data-import="1"/, 'import needs no launcher, and works on an empty list')
  })
})

describe('recordings list — run history', () => {
  const rows = [{ id: 'r_1', name: 'Todos happy path', steps: 8, checks: 2, lastRun: null }]
  const runs = [
    {
      runId: 'run_2', startedAt: '2026-08-27T22:11:00.000Z', finishedAt: '2026-08-27T22:11:20.000Z',
      outcome: 'failed', steps: 6, summary: { passed: 5, failed: 1, fragile: 3, review: 0 }
    },
    {
      runId: 'run_1', startedAt: '2026-08-27T20:05:00.000Z', finishedAt: '2026-08-27T20:05:18.000Z',
      outcome: 'passed', steps: 11, summary: { passed: 9, failed: 0, fragile: 4, review: 0 }
    }
  ]

  test('a row the user has not expanded shows no history section at all', () => {
    // The toggle button itself carries a `rechistory-toggle` class regardless of state, so this
    // checks for the CONTENT classes the section would render, not the substring "rechistory".
    const html = loadUI().renderRecordingsList(rows, { launcher: true, expandedHistory: [] })
    assert.ok(!/rechistory-(row|loading|empty)\b/.test(html))
  })

  test('an expanded row with no history fetched yet shows a loading state', () => {
    const html = loadUI().renderRecordingsList(rows, {
      launcher: true, expandedHistory: ['r_1'], history: { r_1: 'loading' }
    })
    assert.match(html, /Loading/)
  })

  test('an expanded row with an empty history says so rather than rendering nothing', () => {
    const html = loadUI().renderRecordingsList(rows, {
      launcher: true, expandedHistory: ['r_1'], history: { r_1: [] }
    })
    assert.match(html, /No runs on record/i)
  })

  test('each past run shows its time, outcome, step count and pass/fail tally, newest first as given', () => {
    const html = loadUI().renderRecordingsList(rows, {
      launcher: true, expandedHistory: ['r_1'], history: { r_1: runs }
    })
    assert.match(html, /failed/)
    assert.match(html, /11 steps/)
    assert.match(html, /6 steps/)
    assert.match(html, /9 passed/)
    assert.match(html, /5 passed/)
    assert.match(html, /1 failed/)
    // run_2 (the failed one, listed first in `runs`) must render before run_1 — order is the
    // caller's (bridge/runs.js's forRecording already sorts newest-first), this just must not reshuffle it.
    assert.ok(html.indexOf('data-run-expand="run_2"') < html.indexOf('data-run-expand="run_1"'))
  })

  test('a past run\'s expand button reuses data-run-expand, so no new click handler is needed', () => {
    const html = loadUI().renderRecordingsList(rows, {
      launcher: true, expandedHistory: ['r_1'], history: { r_1: runs }
    })
    assert.match(html, /data-run-expand="run_1"/)
    assert.match(html, /data-run-expand="run_2"/)
  })

  test('a row not in expandedHistory renders no history even if history data exists for it', () => {
    // A stale cache entry (from a previous expand) must not leak through if the row is collapsed.
    const html = loadUI().renderRecordingsList(rows, { launcher: true, expandedHistory: [], history: { r_1: runs } })
    assert.ok(!html.includes('rechistory-row'))
  })

  test('the toggle button reflects open vs closed state', () => {
    const closed = loadUI().renderRecordingsList(rows, { launcher: true, expandedHistory: [] })
    const open = loadUI().renderRecordingsList(rows, { launcher: true, expandedHistory: ['r_1'], history: { r_1: [] } })
    assert.match(closed, /▸ History/)
    assert.match(open, /▾ History/)
  })

  test('formatRunTime renders month, day, year and time, and tolerates a missing/invalid timestamp', () => {
    // A history list can span years (recordings are never pruned, only runs are) — deliberately not
    // locale-formatted (see the comment on MONTH_ABBR), so this shape is exact.
    const { formatRunTime } = loadUI()
    assert.match(formatRunTime('2026-08-27T22:11:00.000Z'), /^[A-Z][a-z]{2} \d{1,2} \d{4}, \d{2}:\d{2}$/)
    assert.equal(formatRunTime(''), '')
    assert.equal(formatRunTime(undefined), '')
    assert.equal(formatRunTime('not a date'), '')
  })
})

describe('suggestName', () => {
  test('derives a name from the starting route, the step count and the time', () => {
    const name = loadUI().suggestName({
      startUrl: 'http://local.todoapp.test:3000/en/app/todos',
      steps: 8,
      now: new Date('2026-08-13T14:32:00Z')
    })
    assert.match(name, /todos/)
    assert.match(name, /8 steps/)
  })

  test('falls back to something usable when the URL is unhelpful', () => {
    const name = loadUI().suggestName({ startUrl: '', steps: 1, now: new Date('2026-08-13T14:32:00Z') })
    assert.match(name, /recording/)
    assert.match(name, /1 step\b/)
  })
})

describe('run report', () => {
  const report = {
    name: 'todos-happy-path',
    runId: 'run_1',
    ms: 4100,
    summary: { passed: 7, failed: 1, fragile: 1, review: 2, outcome: 'failed' },
    rows: [
      { n: 1, verb: 'click', label: 'Add', status: 'ok', via: 'testid', ms: 142, detail: '', fragile: false, secret: false, review: null, screenshot: null },
      { n: 2, verb: 'fill', label: 'cardNumber', status: 'ok', via: 'testid', ms: 88, detail: '', fragile: false, secret: true, review: null, screenshot: null },
      { n: 3, verb: 'click', label: 'Remove', status: 'ok', via: 'path', ms: 96, detail: '', fragile: true, secret: false, review: null, screenshot: null },
      { n: 4, verb: 'checkpoint', label: 'Cart is right', status: 'pending', via: 'testid', ms: 30, detail: 'contains "$16.30"', fragile: false, secret: false, review: 'pending', screenshot: '/runs/run_1/04.png' },
      { n: 5, verb: 'checkpoint', label: 'Price includes tax', status: 'failed', via: 'testid', ms: 24, detail: 'was "$16.30", now "$11.30"', fragile: false, secret: false, review: 'pending', screenshot: null },
      { n: 6, verb: 'click', label: 'Pay', status: 'skipped', via: '', ms: 0, detail: 'not reached', fragile: false, secret: false, review: null, screenshot: null }
    ]
  }

  test('the header names the recording and the tally', () => {
    const html = loadUI().renderRunReport(report)
    assert.match(html, /todos-happy-path/)
    assert.match(html, /7 passed/)
    assert.match(html, /1 failed/)
    assert.match(html, /1 fragile/)
    assert.match(html, /2 awaiting review/)
  })

  test('each status gets its own marker, and skipped is visibly not a pass', () => {
    const html = loadUI().renderRunReport(report)
    assert.match(html, /row ok/)
    assert.match(html, /row failed/)
    assert.match(html, /row pending/)
    assert.match(html, /row skipped/)
  })

  test('a pending note renders as awaiting review, never as passed — and not as failed either', () => {
    // The single most important thing this renderer must not do. Unsettled and broken are different
    // claims, so an unjudged note gets its own hourglass mark rather than either ✔ or ✖.
    const html = loadUI().renderRunReport(report)
    assert.match(html, /awaiting review/)
    // Bounded by the row's own opening <div> and the next one — not by label text on either side,
    // which sits after the mark on entry and would leak the *next* row's mark in on exit.
    const rowStart = html.lastIndexOf('<div class="row', html.indexOf('Cart is right'))
    const rowEnd = html.indexOf('<div class="row', rowStart + 1)
    const pendingRow = html.slice(rowStart, rowEnd)
    assert.ok(!/passed/i.test(pendingRow), 'a pending note must not read as passed')
    assert.match(pendingRow, /⏳/, 'nobody has judged this yet — the mark must not claim broken')
    assert.ok(!pendingRow.includes('✔'), 'the row must not claim a clean pass either')
    assert.ok(!pendingRow.includes('✖'), 'unjudged and broken are not the same claim')
  })

  test('a fragile row says so, and names the selector kind that carried it', () => {
    const html = loadUI().renderRunReport(report)
    assert.match(html, /fragile/)
    assert.match(html, /path/)
  })

  test('a secret fill shows the field name and a mask, never a value', () => {
    const html = loadUI().renderRunReport(report)
    assert.match(html, /cardNumber/)
    assert.match(html, /····/)
  })

  test('a screenshot is offered as a path the agent can read', () => {
    assert.match(loadUI().renderRunReport(report), /run_1\/04\.png/)
  })

  test('a checkpoint with an image diff shows the mismatch percentage and both file paths', () => {
    const html = loadUI().renderRunReport({
      ...report,
      rows: [
        ...report.rows,
        {
          n: 7, verb: 'checkpoint', label: 'Design match', status: 'ok', via: 'testid', ms: 40,
          detail: '', fragile: false, secret: false, review: 'pending', screenshot: '/runs/run_1/07.png',
          imageDiff: { mismatchPct: 4.5, reference: '/runs/run_1/07-reference.png', diff: '/runs/run_1/07-diff.png' }
        }
      ]
    })
    assert.match(html, /4\.5% pixels differ/)
    assert.match(html, /07-reference\.png/)
    assert.match(html, /07-diff\.png/)
  })

  test('a scaled image diff names both sizes', () => {
    const html = loadUI().renderRunReport({
      ...report,
      rows: [{
        n: 7, verb: 'checkpoint', label: 'x', status: 'ok', via: 'testid', ms: 10,
        detail: '', fragile: false, secret: false, review: null, screenshot: null,
        imageDiff: {
          mismatchPct: 2.1, reference: '/runs/run_1/07-reference.png', diff: '/runs/run_1/07-diff.png',
          referenceSize: { width: 752, height: 223 }, observedSize: { width: 751, height: 220 }, scaled: true
        }
      }]
    })
    assert.match(html, /reference 752x223 scaled to match observed 751x220/)
  })

  test('an image diff that could not be computed shows its reason, not a percentage', () => {
    const html = loadUI().renderRunReport({
      ...report,
      rows: [{
        n: 7, verb: 'checkpoint', label: 'x', status: 'ok', via: 'testid', ms: 10,
        detail: '', fragile: false, secret: false, review: null, screenshot: null,
        imageDiff: { error: 'no screenshot was captured to compare against' }
      }]
    })
    assert.match(html, /no screenshot was captured to compare against/)
    assert.ok(!/% pixels differ/.test(html))
  })

  test('a row with no image diff renders no extra line', () => {
    const html = loadUI().renderRunReport(report)
    assert.ok(!/pixels differ/.test(html))
  })

  test('the card always offers an expand button, tagged with its own run id', () => {
    const html = loadUI().renderRunReport(report)
    assert.match(html, /data-run-expand="run_1"/)
  })

  test('a failed run with no analysis yet offers a "Why did it fail?" button', () => {
    const html = loadUI().renderRunReport(report)
    assert.match(html, /data-run-analyze="run_1"/)
    assert.match(html, /Why did it fail\?/)
  })

  test('a passed run with nothing to review offers no analyze button at all', () => {
    const html = loadUI().renderRunReport({ ...report, summary: { ...report.summary, outcome: 'passed' } })
    assert.ok(!/data-run-analyze/.test(html), 'nothing failed, so there is nothing to investigate')
  })

  test('once an analysis exists, the finding replaces the button with a Re-analyze one', () => {
    const html = loadUI().renderRunReport({
      ...report, analysis: { text: 'a feature flag hid the button behind a redesign', at: '2026-08-25T00:00:00.000Z' }
    })
    assert.match(html, /a feature flag hid the button/)
    assert.match(html, /↻ Re-analyze/)
    assert.match(html, /data-run-analyze="run_1"/)
    assert.ok(!/Why did it fail\?/.test(html), 'the question has already been answered')
  })

  test('the analysis text is escaped, same as every other page-derived string', () => {
    const html = loadUI().renderRunReport({ ...report, analysis: { text: XSS, at: null } })
    assert.ok(!html.includes('<img src=x'))
  })

  test('the card always offers a download button, tagged with its own run id', () => {
    const html = loadUI().renderRunReport(report)
    assert.match(html, /data-run-download="run_1"/)
  })

  test('an aborted run says so, above the step list', () => {
    const html = loadUI().renderRunReport({ ...report, aborted: true, abortReason: 'stopped by the user' })
    assert.match(html, /Run aborted: stopped by the user/)
  })

  test('a run that finished on its own shows no abort notice', () => {
    const html = loadUI().renderRunReport(report)
    assert.ok(!/Run aborted/.test(html))
  })
})

describe('the expanded run view', () => {
  const report = {
    name: 'todos-happy-path',
    runId: 'run_1',
    ms: 4100,
    summary: { passed: 1, failed: 1, fragile: 1, review: 0, outcome: 'failed' },
    rows: [
      { n: 1, verb: 'click', label: 'Add', status: 'ok', via: 'testid', ms: 142, detail: '', fragile: false, secret: false, review: null, screenshot: null },
      { n: 2, verb: 'click', label: 'Remove', status: 'ok', via: 'path', ms: 96, detail: '', fragile: true, secret: false, review: null, screenshot: null },
      {
        n: 3, verb: 'checkpoint', label: 'Price includes tax', status: 'failed', via: 'testid', ms: 24,
        detail: 'expected contains "$16.30" — was "$16.30 Total", now "$11.30 Total"',
        fragile: false, secret: false, review: null, screenshot: '/runs/run_1/03.png'
      }
    ]
  }

  test('the header names the run and offers a close button', () => {
    const html = loadUI().renderRunModal({ report })
    assert.match(html, /todos-happy-path/)
    assert.match(html, /data-runmodal-close/)
  })

  test('every step renders, in order, with its own detail line', () => {
    const html = loadUI().renderRunModal({ report })
    assert.match(html, /Add/)
    assert.match(html, /Remove/)
    assert.match(html, /Price includes tax/)
    assert.match(html, /was &quot;\$16\.30 Total&quot;, now &quot;\$11\.30 Total&quot;/)
  })

  test('a step with a fetched screenshot gets an <img>, keyed by step number', () => {
    const html = loadUI().renderRunModal({
      report, shots: { 3: 'data:image/png;base64,AAAA' }
    })
    assert.match(html, /<img class="runmodal-shot" src="data:image\/png;base64,AAAA"/)
  })

  test('a step whose screenshot never arrived renders no broken <img>', () => {
    const html = loadUI().renderRunModal({ report, shots: {} })
    assert.ok(!html.includes('runmodal-shot'))
  })

  test('console and network evidence render in a collapsible section, when there is any', () => {
    const html = loadUI().renderRunModal({
      report,
      evidence: { console: [{ level: 'error', text: 'boom' }], network: [{ status: 500, url: '/api/x' }] }
    })
    assert.match(html, /<details class="runmodal-evidence">/)
    assert.match(html, /boom/)
    assert.match(html, /\/api\/x/)
  })

  test('no evidence section at all when the run has none to show', () => {
    const html = loadUI().renderRunModal({ report, evidence: { console: [], network: [] } })
    assert.ok(!html.includes('runmodal-evidence'))
  })

  test('the analyze button and any existing analysis ride along in the modal too', () => {
    const html = loadUI().renderRunModal({ report })
    assert.match(html, /data-run-analyze="run_1"/)
    const withAnalysis = loadUI().renderRunModal({
      report: { ...report, analysis: { text: 'root cause found', at: null } }
    })
    assert.match(withAnalysis, /root cause found/)
  })

  test('a report with no rows says so rather than rendering an empty steps block', () => {
    const html = loadUI().renderRunModal({ report: { ...report, rows: [] } })
    assert.match(html, /recorded no steps/)
  })

  test('a missing report renders nothing rather than throwing', () => {
    assert.equal(loadUI().renderRunModal({}), '')
    assert.equal(loadUI().renderRunModal(), '')
  })

  test('the elapsed time is shown when known and omitted when not', () => {
    assert.match(loadUI().renderRunReport(report), /4\.1s/)
    assert.ok(!/NaN/.test(loadUI().renderRunReport({ ...report, ms: null })))
  })

  test('labels from the page are escaped', () => {
    const html = loadUI().renderRunReport({
      ...report,
      rows: [{ ...report.rows[0], label: '<img src=x onerror="alert(1)">' }]
    })
    assert.ok(!html.includes('<img src=x'))
  })

  test('a report with no rows says the run did nothing', () => {
    const html = loadUI().renderRunReport({ name: 'x', ms: 0, summary: { passed: 0, failed: 0, fragile: 0, review: 0 }, rows: [] })
    assert.match(html, /no steps/i)
  })

  test('a missing report renders nothing rather than throwing', () => {
    assert.equal(loadUI().renderRunReport(null), '')
  })

  test('the modal always offers a download button, tagged with its own run id', () => {
    const html = loadUI().renderRunModal({ report })
    assert.match(html, /data-run-download="run_1"/)
  })

  test('a checkpoint\'s English note, the automatic check description, and any reviewer comment render, even once judged', () => {
    // This is the exact gap the panel used to have: once a note was reviewed, everything about what
    // it actually checked disappeared from the expanded view.
    const html = loadUI().renderRunModal({
      report: {
        ...report,
        rows: [{
          n: 1, verb: 'checkpoint', label: 'Cart total', status: 'ok', via: 'testid', ms: 30,
          detail: 'contains "Total"', fragile: false, secret: false, review: 'passed',
          reviewComment: 'matches the invoice', note: 'verify the subtotal includes tax',
          recorded: { text: 'Subtotal $35.00' }, observed: { text: 'Subtotal $35.00 Tax $2.80' },
          screenshot: null
        }]
      }
    })
    assert.match(html, /verify the subtotal includes tax/)
    assert.match(html, /contains &quot;Total&quot;/)
    assert.match(html, /matches the invoice/)
  })

  test('recorded/observed text is deliberately not shown in the expanded view', () => {
    // On request: the note plus the automatic check description already say what was being
    // verified, and the screenshot is the actual evidence — the full recorded/observed text was
    // redundant with the picture. The fields still ride the report row for the CLI and for whoever
    // is judging the note (see replay.js's buildReport); only this rendering was asked to drop them.
    const html = loadUI().renderRunModal({
      report: {
        ...report,
        rows: [{
          n: 1, verb: 'checkpoint', label: 'Cart total', status: 'ok', via: 'testid', ms: 30,
          detail: '', fragile: false, secret: false, review: 'passed', note: 'verify cart calculations',
          recorded: { text: 'Subtotal $35.00' }, observed: { text: 'Subtotal $35.00 Tax $2.80' },
          screenshot: null
        }]
      }
    })
    assert.ok(!html.includes('Subtotal $35.00'))
    assert.ok(!html.includes('Tax $2.80'))
    assert.ok(!/Recorded:|Observed:/.test(html))
  })

  test('the full selector renders using the same formatter the checkpoint modal uses', () => {
    const html = loadUI().renderRunModal({
      report: {
        ...report,
        rows: [{
          n: 1, verb: 'click', label: 'Pay', status: 'ok', via: 'role', ms: 10,
          detail: '', fragile: false, secret: false, review: null, screenshot: null,
          selector: { kind: 'role', role: 'button', name: 'Pay now', css: null, text: null }
        }]
      }
    })
    assert.match(html, /role: button &quot;Pay now&quot;/)
  })

  test('a step with no selector renders no selector line', () => {
    const html = loadUI().renderRunModal({ report })
    assert.ok(!html.includes('runmodal-step-selector'))
  })

  test('an aborted run shows its reason in the tally area', () => {
    const html = loadUI().renderRunModal({ report: { ...report, aborted: true, abortReason: 'run exceeded its 120s cap' } })
    assert.match(html, /Run aborted: run exceeded its 120s cap/)
  })

  test('note, recorded/observed and the reviewer comment are escaped, same as every other page string', () => {
    const html = loadUI().renderRunModal({
      report: {
        ...report,
        rows: [{
          n: 1, verb: 'checkpoint', label: 'x', status: 'ok', via: '', ms: 0,
          detail: '', fragile: false, secret: false, review: null, screenshot: null,
          note: XSS, recorded: { text: XSS }, observed: { text: XSS }, reviewComment: XSS
        }]
      }
    })
    assert.ok(!html.includes('<img src=x'))
  })
})

test('a resumed page load says so on the save card', () => {
  const ui = loadUI()
  const html = ui.renderSaveCard({ steps: [{ n: 1, verb: 'navigate', url: '/en/next', cause: 'load', late: true }], suggestedName: 'x' })
  assert.match(html, /\/en\/next \(page load — recorder re-attached\)/)
})

describe('Plan 10 in the panel\'s reports', () => {
  test('runSummary counts n/a, and an inconclusive run says so instead of passed', () => {
    const ui = loadUI()
    const rows = (lastRun) => ui.renderRecordingsList([{ id: 'r_1', name: 'x', steps: 2, checks: 2, lastRun }], { launcher: true })
    assert.match(rows({ passed: 3, notApplicable: 2, outcome: 'passed' }), /3 passed · 2 n\/a/)
    const inconclusive = rows({ passed: 0, notApplicable: 2, outcome: 'inconclusive' })
    assert.match(inconclusive, /inconclusive · 2 n\/a/)
    assert.doesNotMatch(inconclusive, /0 passed/)
  })

  test('a report row with status na renders "not applicable" and its trace lines escaped', () => {
    const html = loadUI().renderRunReport({
      name: 'r', runId: 'run_1', summary: { passed: 0, failed: 0, notApplicable: 1, outcome: 'inconclusive' },
      rows: [{ n: 1, verb: 'checkpoint', label: 'Overdue', status: 'na', branch: 'na', detail: 'not applicable', trace: ['a <img src=x onerror=alert(1)> = true ✗'], checks: [] }]
    })
    assert.match(html, /not applicable/)
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.doesNotMatch(html, /<img src=x/)
    assert.match(html, /inconclusive/)
    assert.match(html, /1 n\/a/)
  })

  test('a for-each row renders one escaped line per card, then the ignored items (Plan 11)', () => {
    const html = loadUI().renderRunReport({
      name: 'r', runId: 'run_1', summary: { passed: 0, failed: 1, outcome: 'failed' },
      rows: [{
        n: 3, verb: 'checkpoint', label: 'starred', status: 'failed', detail: '1 of 2 cards ok · 1 failed · 2 ignored', trace: [], checks: [],
        cards: [
          { key: 'bread', text: 'Bread', status: 'ok', branch: 'otherwise', detail: '→ ✓ <Starred> is not present' },
          { key: '', text: '<img src=x onerror=alert(1)>', status: 'failed', detail: 'no item in boards matches this card (by name)' }
        ],
        ignored: { count: 2, keys: ['pens & paper', 'max'] }, hidden: 1
      }]
    })
    assert.equal((html.match(/class="rep-card/g) || []).length, 2)
    assert.match(html, /✔ bread/)
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.doesNotMatch(html, /<img src=x/)
    assert.match(html, /2 items had no card \(ignored\): pens &amp; paper, max/)
    assert.match(html, /1 hidden card skipped/)
  })

  test('a rule checkpoint row lists its checks', () => {
    const html = loadUI().renderRunReport({
      name: 'r', runId: 'run_1', summary: { passed: 0, failed: 1 },
      rows: [{ n: 1, verb: 'checkpoint', label: 'fee', status: 'failed', branch: 'then', detail: 'x', trace: [], checks: [{ text: '<fee> is visible', status: 'failed', reason: 'not visible' }] }]
    })
    assert.match(html, /&lt;fee&gt; is visible — not visible/)
  })
})


describe('checkpoint chips are shared with the rule modal', () => {
  test('renderCheckpointChips is exported', () => {
    const html = loadUI().renderCheckpointChips({ existingList: [{ n: 3, label: 'a' }, { n: 4, label: 'b' }] })
    assert.match(html, /data-cp-edit="3"/)
    assert.match(html, /data-cp-edit="4"/)
  })
})

// Plan 13 Task 10: Download HAR, reachable recording or not, two clicks to a file.
describe('Download HAR', () => {
  test('record-ui: the recordings list and the record bar both offer Download HAR', () => {
    const ui = loadUI()
    for (const html of [ui.renderRecordingsList([], { launcher: true }), ui.renderRecordingsList([{ id: 'r1', name: 'a', steps: 1 }], { launcher: true })]) {
      assert.match(html, /<button[^>]*data-har="1"[^>]*>[^<]*Download HAR<\/button>/)
    }
    assert.match(ui.renderRecordBar({ steps: 1, checks: 0 }), /<button[^>]*data-rec-har="1"[^>]*>[^<]*HAR<\/button>/)
  })

  test('record-ui: renderHarModal offers 5 min, 15 min and the whole session', () => {
    const html = loadUI().renderHarModal()
    const buttons = [...html.matchAll(/<button[^>]*data-har-since="(\d+)"[^>]*>([^<]+)<\/button>/g)].map((m) => [m[1], m[2]])
    assert.deepEqual(buttons, [['300000', 'Last 5 min'], ['900000', 'Last 15 min'], ['0', 'Whole session']])
    assert.match(html, /data-har-cancel="1"[^>]*>Cancel</)
    assert.match(html, /HAR/)
  })
})

// Plan 14 Task 11: Export session, one click, beside Download HAR.
describe('Export session', () => {
  test('the record bar and the list head both offer Export session beside Download HAR', () => {
    const ui = loadUI()
    for (const html of [ui.renderRecordingsList([], { launcher: true }), ui.renderRecordingsList([{ id: 'r1', name: 'a', steps: 1 }], { launcher: true })]) {
      assert.match(html, /data-har="1"[^>]*>[^<]*Download HAR<\/button><button[^>]*data-session-export="1"[^>]*>[^<]*Export session<\/button>/)
    }
    assert.match(ui.renderRecordBar({ steps: 1, checks: 0 }), /data-rec-har="1"[^>]*>[^<]*HAR<\/button><button[^>]*data-session-export="1"[^>]*>[^<]*Session<\/button>/)
  })
})

// Plan 19 (ruling 16): one card for a batch, a line per row.
describe('the batch card', () => {
  const XSS = '<img src=x onerror="alert(1)">'
  const ROW = (row, outcome, extra = {}) => ({
    row, runId: `run_${row}`, outcome, inputs: [{ name: 'todo', value: `item ${row}` }],
    summary: { passed: 5, failed: 0, review: 0, outcome }, ms: 18200, failure: null, abortReason: null, ...extra
  })
  const BATCH = (extra = {}) => ({
    batchId: 'batch_1', name: 'todos', of: 3, ran: 3, passed: 2, failed: 1, ms: 54100,
    rows: [ROW(1, 'passed'), ROW(2, 'failed', { failure: { n: 1, label: '+', detail: '0 of 9 rows matched "Get milk" (text, any case)' } }), ROW(3, 'passed')],
    notRun: null,
    ...extra
  })

  test('a head, a line per row, Why did it fail? on the failed row only', () => {
    const html = loadUI().renderBatchReport(BATCH())
    assert.match(html, /▶ todos · 3 rows · 2 of 3 passed · 54\.1s/)
    const expands = [...html.matchAll(/data-run-expand="([^"]+)"/g)].map((m) => m[1])
    assert.deepStrictEqual(expands, ['run_1', 'run_2', 'run_3'])
    assert.strictEqual((html.match(/data-run-download="/g) || []).length, 3)
    const analyze = [...html.matchAll(/data-run-analyze="([^"]+)"/g)].map((m) => m[1])
    assert.deepStrictEqual(analyze, ['run_2'])
    assert.match(html, /#1 \+ — 0 of 9 rows matched/)
    assert.match(html, /row 1/)
    assert.match(html, /todo = item 1/)
  })

  test('the rows a stopped batch never ran', () => {
    assert.match(loadUI().renderBatchReport(BATCH({ of: 5, notRun: { rows: [4, 5], reason: 'stopped' } })), /rows 4–5 not run \(stopped\)/)
    assert.match(loadUI().renderBatchReport(BATCH({ notRun: { rows: [3], reason: 'stopped' } })), /row 3 not run \(stopped\)/)
  })

  test('row values and labels are escaped', () => {
    const html = loadUI().renderBatchReport(BATCH({
      name: XSS,
      rows: [ROW(1, 'failed', { inputs: [{ name: XSS, value: XSS }], failure: { n: 1, label: XSS, detail: XSS } })]
    }))
    assert.doesNotMatch(html, /<img src=x/)
  })

  test('the list says how a batch went', () => {
    assert.match(loadUI().runSummary({ passed: 1, failed: 0, batch: { id: 'batch_1', of: 3, passed: 2, failed: 1 } }), /rows: 2 of 3 passed/)
  })
})

// Plan 20 (ruling 12): folders in the recordings list.
describe('folders in the list (Plan 20)', () => {
  const ui = loadUI()
  const recs = [
    { id: 'r_x', name: 'X newest', steps: 1, checks: 0, lastRun: null, folderId: null },
    { id: 'r_y', name: 'Y older', steps: 1, checks: 0, lastRun: null, folderId: null },
    { id: 'r_a', name: 'A', steps: 2, checks: 0, lastRun: null, folderId: 'f_1' },
    { id: 'r_b', name: 'B', steps: 3, checks: 1, lastRun: null, folderId: 'f_1' },
    { id: 'r_c', name: 'C', steps: 1, checks: 0, lastRun: null, folderId: 'f_2' }
  ]
  const folders = [
    { id: 'f_1', name: 'F', recordingIds: ['r_b', 'r_a'], lastRun: { batchId: 'batch_1', of: 3, passed: 2, failed: 1 } },
    { id: 'f_2', name: 'G', recordingIds: ['r_c'], lastRun: null }
  ]
  const at = (html, needle) => html.indexOf(needle)

  test('folders first, in the order given, then the top level newest at the bottom; a folder\'s rows in its order', () => {
    const html = ui.renderRecordingsList(recs, { launcher: true, folders })
    assert.ok(at(html, 'data-folder-id="f_1"') < at(html, 'data-folder-id="f_2"'))
    assert.ok(at(html, 'data-folder-id="f_2"') < at(html, 'data-run="r_y"'))
    assert.ok(at(html, 'data-run="r_y"') < at(html, 'data-run="r_x"'))
    assert.ok(at(html, 'data-run="r_b"') < at(html, 'data-run="r_a"'))
    assert.ok(at(html, 'data-run="r_a"') < at(html, 'data-folder-id="f_2"'))
    assert.match(html, /📁 F · 2 recordings · last run 2 of 3 passed/)
    assert.match(html, /📁 G · 1 recording</)
    assert.match(html, /data-new-folder="1"/)
    assert.ok(at(html, 'data-new-folder') < at(html, 'data-import'))
  })

  test('a folder\'s rows carry in-folder and a handle; the first has no ↑, the last no ↓', () => {
    const html = ui.renderRecordingsList(recs, { launcher: true, folders })
    const row = (id) => html.slice(html.lastIndexOf('<div class="reclist-row', at(html, `data-run="${id}"`)), html.indexOf('</div></div>', at(html, `data-run="${id}"`)))
    for (const id of ['r_b', 'r_a']) {
      assert.match(row(id), /class="reclist-row in-folder"/)
      assert.match(row(id), /data-drag-handle="1"/)
    }
    assert.doesNotMatch(row('r_b'), /data-move-up/)
    assert.match(row('r_b'), /data-move-down="r_b"/)
    assert.match(row('r_a'), /data-move-up="r_a"/)
    assert.doesNotMatch(row('r_a'), /data-move-down/)
    assert.doesNotMatch(row('r_x'), /in-folder|data-drag-handle|data-move-up|data-move-down/)
    assert.match(row('r_x'), /draggable="true"/)
    assert.match(row('r_x'), /data-move-menu="r_x"/)
  })

  test('a closed folder shows ▸ and none of its rows; an open one ▾', () => {
    const html = ui.renderRecordingsList(recs, { launcher: true, folders, closedFolders: ['f_1'] })
    assert.match(html, /data-folder-toggle="f_1"[^>]*>▸/)
    assert.match(html, /data-folder-toggle="f_2"[^>]*>▾/)
    assert.doesNotMatch(html, /data-run="r_a"|data-run="r_b"/)
    assert.match(html, /data-run="r_c"/)
  })

  test('an empty folder can\'t be run, and says why; nor can any without a launcher', () => {
    const empty = [{ id: 'f_3', name: 'E', recordingIds: [], lastRun: null }]
    const html = ui.renderRecordingsList([], { launcher: true, folders: empty })
    assert.match(html, /data-run-folder="f_3" disabled title="This folder has no recordings"/)
    assert.match(html, /📁 E · 0 recordings/)
    assert.doesNotMatch(html, /No recordings yet/)
    assert.match(ui.renderRecordingsList(recs, { launcher: false, folders }), /data-run-folder="f_1" disabled/)
    for (const attr of ['data-folder-rename="f_3"', 'data-folder-download="f_3"', 'data-folder-delete="f_3"']) assert.ok(html.includes(attr), attr)
  })

  test('a legacy row can\'t be dragged or moved, and its tag says how to make it foldable', () => {
    const html = ui.renderRecordingsList([{ id: 'r_l', name: 'L', steps: 1, checks: 0, legacy: true, folderId: null }], { launcher: true, folders })
    assert.doesNotMatch(html, /draggable|data-move-menu/)
    assert.match(html, /title="[^"]* — import it again to put it in a folder"/)
  })

  test('renderFolderDeleteModal: folder only is the default; the red button counts; an empty folder is a plain confirm', () => {
    const four = ui.renderFolderDeleteModal({ name: 'F', count: 4 })
    assert.match(four, /Delete "F"\?/)
    assert.match(four, /It holds 4 recordings\./)
    assert.match(four, /<button class="cpmodal-save" data-folder-delete-only="1" autofocus>Delete folder only<\/button>/)
    assert.match(four, /<button class="cpmodal-danger" data-folder-delete-all="1">Delete folder and its 4 recordings<\/button>/)
    assert.match(four, /data-confirm-cancel="1"/)
    assert.match(ui.renderFolderDeleteModal({ name: 'F', count: 1 }), /Delete folder and its 1 recording</)
    assert.match(ui.renderFolderDeleteModal({ name: 'F', count: 1 }), /It holds 1 recording\./)
    const empty = ui.renderFolderDeleteModal({ name: 'F', count: 0 })
    assert.match(empty, /Delete folder "F"\?/)
    assert.match(empty, /data-folder-delete-only="1"[^>]*>Delete</)
    assert.doesNotMatch(empty, /data-folder-delete-all/)
  })

  test('renderMoveMenu: no Top level for a top-level recording; from a folder, Top level and every other folder', () => {
    const top = ui.renderMoveMenu({ name: 'X', folders, currentFolderId: null })
    assert.doesNotMatch(top, /data-move-to=""/)
    assert.match(top, /data-move-to="f_1"/)
    assert.match(top, /data-move-to="f_2"/)
    const inF = ui.renderMoveMenu({ name: 'A', folders, currentFolderId: 'f_1' })
    assert.match(inF, /data-move-to=""[^>]*>Top level</)
    assert.doesNotMatch(inF, /data-move-to="f_1"/)
    assert.match(inF, /data-move-to="f_2"[^>]*>📁 G</)
    assert.match(inF, /data-confirm-cancel="1"/)
  })

  test('folder and recording names are escaped in the head, the menu and the dialog', () => {
    const bad = [{ id: 'f_9', name: XSS, recordingIds: [], lastRun: null }]
    for (const html of [
      ui.renderRecordingsList([], { launcher: true, folders: bad }),
      ui.renderMoveMenu({ name: XSS, folders: bad, currentFolderId: null }),
      ui.renderFolderDeleteModal({ name: XSS, count: 2 })
    ]) assert.doesNotMatch(html, /<img/)
  })

  test('with no folders the list is today\'s, but for ＋ Folder, Move to…, draggable and the legacy tag\'s longer title', () => {
    const rows = [
      { id: 'r_2', name: 'B', steps: 2, checks: 1, lastRun: null, env: 'local' },
      { id: 'r_1', name: 'A', steps: 1, checks: 0, lastRun: { passed: 1, failed: 0 }, inputs: 1 },
      { id: 'r_0', name: 'L', steps: 1, checks: 0, legacy: true, lastRun: null }
    ]
    const today = "<div class=\"reclist\"><div class=\"reclist-head\">Recordings<button class=\"reclist-import\" data-import=\"1\" title=\"Import a recording file (.json or .zip) someone shared\">\u2912 Import</button><button class=\"reclist-har\" data-har=\"1\" title=\"The session's network calls as a HAR file, for DevTools or a ticket\">\u2913 Download HAR</button><button class=\"reclist-export\" data-session-export=\"1\" title=\"Export the last 5 minutes: screen recording, calls, console and a summary, as one zip\">\u2913 Export session</button><button class=\"reclist-close\" data-list-close=\"1\">\u2715</button></div><div class=\"reclist-row\"><div class=\"reclist-name\">L</div><div class=\"reclist-meta\"><span class=\"rec-legacy\" title=\"Recorded before recordings were kept per project \u2014 listed in every project\">legacy</span> 1 step \u00b7 0 checks \u00b7 <span class=\"rec-never\">never run</span></div><div class=\"reclist-actions\"><button data-run=\"r_0\" title=\"Replay this recording\">\u25b6 Run</button><button class=\"rechistory-toggle\" data-history-toggle=\"r_0\" title=\"Show past runs\">\u25b8 History</button><button data-rename=\"r_0\" title=\"Rename\">\u270e</button><button data-export=\"r_0\" title=\"Export as a Playwright spec\">\u2913</button><button data-download=\"r_0\" title=\"Download the recording file to share \u2014 every typed value included, so it replays as recorded\">\u21e9</button><button data-delete=\"r_0\" title=\"Delete\">\u2715</button></div></div><div class=\"reclist-row\"><div class=\"reclist-name\">A</div><div class=\"reclist-meta\">1 step \u00b7 0 checks \u00b7 <span class=\"rec-lastrun\">1 passed</span></div><div class=\"reclist-actions\"><button data-run=\"r_1\" data-run-inputs=\"1\" title=\"Replay this recording\">\u25b6 Run</button><button class=\"rechistory-toggle\" data-history-toggle=\"r_1\" title=\"Show past runs\">\u25b8 History</button><button data-rename=\"r_1\" title=\"Rename\">\u270e</button><button data-export=\"r_1\" title=\"Export as a Playwright spec\">\u2913</button><button data-download=\"r_1\" title=\"Download the recording file to share \u2014 every typed value included, so it replays as recorded\">\u21e9</button><button data-delete=\"r_1\" title=\"Delete\">\u2715</button></div></div><div class=\"reclist-row\"><div class=\"reclist-name\">B</div><div class=\"reclist-meta\">local \u00b7 2 steps \u00b7 1 check \u00b7 <span class=\"rec-never\">never run</span></div><div class=\"reclist-actions\"><button data-run=\"r_2\" title=\"Replay this recording\">\u25b6 Run</button><button class=\"rechistory-toggle\" data-history-toggle=\"r_2\" title=\"Show past runs\">\u25b8 History</button><button data-rename=\"r_2\" title=\"Rename\">\u270e</button><button data-export=\"r_2\" title=\"Export as a Playwright spec\">\u2913</button><button data-download=\"r_2\" title=\"Download the recording file to share \u2014 every typed value included, so it replays as recorded\">\u21e9</button><button data-delete=\"r_2\" title=\"Delete\">\u2715</button></div></div></div>"
    const now = ui.renderRecordingsList(rows, { launcher: true })
      .replace(/<button class="reclist-folder" data-new-folder="1"[^>]*>＋ Folder<\/button>/, '')
      .replace(/<button data-move-menu="[^"]*"[^>]*>Move to…<\/button>/g, '')
      .replace(/ draggable="true"/g, '')
      .replace(/ data-recording-id="[^"]*"/g, '')
      .replace(' — import it again to put it in a folder', '')
    assert.equal(now, today)
  })
})

describe('the save card\'s folder (Plan 20, ruling 14)', () => {
  const ui = loadUI()
  const steps = [{ n: 1, verb: 'click', target: { text: 'Go', candidates: [] } }]
  const folders = [{ id: 'f_1', name: 'F' }, { id: 'f_2', name: XSS }]

  test('a select of Top level, each folder and ＋ New folder…, the given folder selected', () => {
    const html = ui.renderSaveCard({ steps, suggestedName: 'x', folders, folderId: 'f_1' })
    assert.match(html, /<select data-el="rec-folder">/)
    assert.match(html, /<option value="">Top level<\/option>/)
    assert.match(html, /<option value="f_1" selected>📁 F<\/option>/)
    assert.match(html, /<option value="__new__">＋ New folder…<\/option>/)
    assert.doesNotMatch(html, /<img/)
    assert.doesNotMatch(html, /data-el="rec-new-folder"/)
    assert.match(ui.renderSaveCard({ steps, suggestedName: 'x', folders }), /<option value="" selected>Top level/)
  })

  test('nothing recorded: no folder select', () => {
    assert.doesNotMatch(ui.renderSaveCard({ steps: [], folders }), /rec-folder/)
  })
})

describe('the import conflict popup (Plan 20, F27)', () => {
  const ui = loadUI()
  test('lists what exists, then Replace (the default), Keep both and Cancel', () => {
    const html = ui.renderImportConflictModal({ conflict: { folder: 'F', recordings: ['A', 'B', 'C'] } })
    assert.match(html, /Some of this already exists in this project/)
    assert.match(html, /Folder: F/)
    assert.match(html, /Recordings \(3\): A · B · C/)
    assert.match(html, /<button class="cpmodal-save" data-import-replace="1" autofocus>Replace<\/button>/)
    assert.match(html, /<button data-import-keep="1">Keep both<\/button>/)
    assert.match(html, /data-confirm-cancel="1"/)
    assert.ok(html.indexOf('data-import-replace') < html.indexOf('data-import-keep'))
  })
  test('no folder line without a folder; names escaped', () => {
    const html = ui.renderImportConflictModal({ conflict: { folder: null, recordings: [XSS] } })
    assert.doesNotMatch(html, /Folder:/)
    assert.match(html, /Recordings \(1\): /)
    assert.doesNotMatch(html, /<img/)
    assert.doesNotMatch(ui.renderImportConflictModal({ conflict: { folder: XSS, recordings: [] } }), /<img|Recordings \(/)
  })
})

describe('the folder run\'s card (Plan 20, ruling 17)', () => {
  const ui = loadUI()
  const folder = { id: 'f_1', name: 'F' }
  const ROW = (row, recording, recordingRow, recordingRows, outcome, extra = {}) => ({
    row, recording, recordingRow, recordingRows, runId: `run_${row}`, outcome, inputs: [],
    summary: { passed: 3, failed: 0, review: 0 }, ms: 1000, failure: null, abortReason: null, ...extra
  })
  const BATCH = (extra = {}) => ({
    batchId: 'batch_1', name: 'F', folder, of: 3, ran: 3, passed: 2, failed: 1, ms: 54100, notRun: null,
    rows: [
      ROW(1, 'overview', 1, 1, 'passed'),
      ROW(2, 'todos', 1, 2, 'failed', { inputs: [{ name: 'todo', value: 'X' }], failure: { n: 4, label: 'Continue', detail: 'not found' } }),
      ROW(3, 'todos', 2, 2, 'passed', { inputs: [{ name: 'todo', value: 'Y' }] })
    ],
    ...extra
  })
  const text = (html) => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"')

  test('the head names the folder and counts tests; each line its recording and its row of it', () => {
    const html = ui.renderBatchReport(BATCH())
    assert.match(text(html), /Folder "F" · 3 tests · 2 of 3 passed · 54\.1s/)
    assert.match(text(html), /✔ 1 overview 3 passed/)
    assert.match(text(html), /✖ 2 todos · row 1 of 2 · todo = X/)
    assert.doesNotMatch(text(html), /overview · row/)
    assert.equal((html.match(/data-run-analyze=/g) || []).length, 1)
    assert.match(html, /data-run-analyze="run_2"/)
  })

  test('tests not run say tests', () => {
    assert.match(text(ui.renderBatchReport(BATCH({ notRun: { rows: [2, 3], reason: 'stopped' } }))), /tests 2–3 not run \(stopped\)/)
    assert.match(text(ui.renderBatchReport(BATCH({ notRun: { rows: [3], reason: 'stopped' } }))), /test 3 not run \(stopped\)/)
  })
})

// Plan 21 (rulings 9–11): ⤓ All and Why did these fail? on a folder run's card, a row's finding, a folder's History.
describe('a folder run as one zip, in the panel (Plan 21)', () => {
  const ui = loadUI()
  const folder = { id: 'f_1', name: 'F' }
  const ROW = (row, outcome, extra = {}) => ({
    row, recording: 'todos', recordingRow: 1, recordingRows: 1, runId: `run_${row}`, outcome, inputs: [],
    summary: { passed: 3, failed: 0, review: 0, outcome }, ms: 1000, failure: null, abortReason: null, ...extra
  })
  const FOLDER_BATCH = (extra = {}) => ({
    batchId: 'batch_1', name: 'F', folder, of: 3, ran: 3, passed: 2, failed: 1, ms: 3000, notRun: null,
    rows: [ROW(1, 'passed'), ROW(2, 'failed', { failure: { n: 4, label: 'Continue', detail: 'not found' } }), ROW(3, 'passed')],
    ...extra
  })
  const ROWS_BATCH = () => ({
    batchId: 'batch_2', name: 'todos', of: 2, ran: 2, passed: 1, failed: 1, ms: 2000, notRun: null,
    rows: [{ ...ROW(1, 'passed'), recording: undefined }, { ...ROW(2, 'failed'), recording: undefined }]
  })

  test('a folder card has one ⤓ All and, when a test failed, one Why did these fail?', () => {
    const html = ui.renderBatchReport(FOLDER_BATCH())
    assert.equal((html.match(/data-folder-run-download="batch_1"/g) || []).length, 1)
    assert.match(html, /data-folder-run-download="batch_1"[^>]*title="Download the whole folder run as one zip — every test's screen recording, calls and console; it holds customer data, so share it as you would the account"[^>]*>⤓ All</)
    assert.equal((html.match(/data-batch-analyze="batch_1"/g) || []).length, 1)
    assert.match(html, /data-batch-analyze="batch_1"[^>]*>Why did these fail\?</)
    const passed = ui.renderBatchReport(FOLDER_BATCH({ failed: 0, passed: 3, rows: [ROW(1, 'passed'), ROW(2, 'passed'), ROW(3, 'passed')] }))
    assert.match(passed, /data-folder-run-download=/)
    assert.doesNotMatch(passed, /data-batch-analyze=/)
  })

  test('a Plan 19 card has neither', () => {
    const html = ui.renderBatchReport(ROWS_BATCH())
    assert.doesNotMatch(html, /data-folder-run-download=|data-batch-analyze=/)
  })

  test('a row with a finding shows it with ↻ Re-analyze; a failed row without one keeps Why did it fail?', () => {
    const html = ui.renderBatchReport(FOLDER_BATCH({
      rows: [ROW(1, 'passed'), ROW(2, 'failed', { analysis: { text: 'The board id changed', at: 1 } }), ROW(3, 'failed')]
    }))
    assert.match(html, /The board id changed/)
    assert.match(html, /data-run-analyze="run_2"[^>]*>↻ Re-analyze</)
    assert.doesNotMatch(html, /data-run-analyze="run_2"[^>]*>Why did it fail\?</)
    assert.match(html, /data-run-analyze="run_3"[^>]*>Why did it fail\?</)
  })

  test('the folder head has ▸ History after ▶ Run folder, ▾ when open', () => {
    const recs = [{ id: 'r_a', name: 'A', steps: 1, checks: 0, lastRun: null, folderId: 'f_1' }]
    const folders = [{ id: 'f_1', name: 'F', recordingIds: ['r_a'], lastRun: null }]
    const closed = ui.renderRecordingsList(recs, { launcher: true, folders })
    assert.ok(closed.indexOf('data-run-folder="f_1"') < closed.indexOf('data-folder-history="f_1"'))
    assert.match(closed, /data-folder-history="f_1"[^>]*>▸ History</)
    const open = ui.renderRecordingsList(recs, { launcher: true, folders, expandedFolderHistory: ['f_1'], folderHistory: { f_1: 'loading' } })
    assert.match(open, /data-folder-history="f_1"[^>]*>▾ History</)
    assert.match(open, /Loading…/)
  })

  test('renderFolderHistory: loading, none, a row per run, an expanded run\'s card, names escaped', () => {
    assert.match(ui.renderFolderHistory('loading', []), /Loading…/)
    assert.match(ui.renderFolderHistory([], []), /No folder runs on record\./)
    const runs = [
      { batchId: 'batch_2', startedAt: '2026-10-26T10:00:00.000Z', report: FOLDER_BATCH({ batchId: 'batch_2' }) },
      { batchId: 'batch_1', startedAt: '2026-10-25T10:00:00.000Z', report: FOLDER_BATCH() }
    ]
    const html = ui.renderFolderHistory(runs, [])
    const text = html.replace(/<[^>]+>/g, ' ')
    assert.match(text, new RegExp(`${ui.formatRunTime(runs[0].startedAt)} · 2 of 3 passed`))
    assert.match(text, new RegExp(`${ui.formatRunTime(runs[1].startedAt)} · 2 of 3 passed`))
    assert.equal((html.match(/data-folder-run-download="/g) || []).length, 2)
    assert.equal((html.match(/data-folder-run-expand="/g) || []).length, 2)
    assert.doesNotMatch(html, /batchreport/)
    const expanded = ui.renderFolderHistory(runs, ['batch_2'])
    assert.match(expanded, /data-folder-run-expand="batch_2"[^>]*>▾</)
    assert.match(expanded, /batchreport/)
    assert.equal((expanded.match(/class="runreport batchreport"/g) || []).length, 1)
    const XSS = '<img src=x onerror=alert(1)>'
    const evil = ui.renderFolderHistory([{ batchId: 'b', startedAt: runs[0].startedAt, report: FOLDER_BATCH({ batchId: 'b', name: XSS, folder: { id: 'f', name: XSS } }) }], ['b'])
    assert.doesNotMatch(evil, /<img src=x/)
  })
})
