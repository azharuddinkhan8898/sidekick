// plugins/sidekick/bridge/export.test.js
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const exporter = require('./export')
const assertVocab = require('./asserts')

const testid = { kind: 'testid', css: '[data-testid="plus-button"]', unique: true }
const dompath = { kind: 'path', css: 'div.todo-grid > button:nth-of-type(3)', unique: true }

const recording = (over = {}) => ({
  id: 'r_1',
  name: 'Todos happy path',
  slug: 'todos-happy-path',
  createdAt: '2026-08-13T14:32:00.000Z',
  recordedAs: 'demo.user@example.com',
  startUrl: 'http://local.todoapp.test:3000/en/app/todos',
  lang: 'en',
  steps: [
    { n: 1, verb: 'click', target: { text: 'Add', candidates: [testid] } },
    { n: 2, verb: 'fill', field: 'newTodo', value: 'SAVE10', target: { candidates: [testid] } },
    { n: 3, verb: 'navigate', url: '/en/app/cart', cause: 'spa' },
    {
      n: 4,
      verb: 'checkpoint',
      label: 'List shows both todos',
      note: 'the total should include tax',
      asserts: [{ kind: 'containsText', value: '$16.30' }],
      waitFor: { state: 'visible', timeoutMs: 8000 },
      target: { candidates: [{ kind: 'testid', css: '[data-testid="cart-total"]', unique: true }] }
    }
  ],
  lastRun: null,
  ...over
})

describe('locatorExpr', () => {
  test('each candidate kind emits the Playwright call a human would have written', () => {
    assert.equal(exporter.locatorExpr(testid), `page.locator('[data-testid="plus-button"]')`)
    assert.equal(exporter.locatorExpr({ kind: 'id', css: '#x' }), `page.locator('#x')`)
    assert.equal(
      exporter.locatorExpr({ kind: 'role', role: 'button', name: 'Add' }),
      `page.getByRole('button', { name: 'Add' })`
    )
    assert.equal(exporter.locatorExpr({ kind: 'text', text: 'Add' }), `page.getByText('Add', { exact: true })`)
  })

  test('a clipped (prefix) text candidate exports as the same anchored regex replay used', () => {
    assert.equal(
      exporter.locatorExpr({ kind: 'text', text: 'BEFORE YOU (now)', prefix: true }),
      "page.getByText(new RegExp('^BEFORE\\\\s*YOU\\\\s*\\\\(now\\\\)'))"
    )
  })

  test('a quote in a selector or a name is escaped, not left to break the file', () => {
    assert.equal(
      exporter.locatorExpr({ kind: 'role', role: 'button', name: "Nathan's board" }),
      `page.getByRole('button', { name: 'Nathan\\'s board' })`
    )
  })

  test('an unusable candidate yields null', () => {
    assert.equal(exporter.locatorExpr({ kind: 'testid' }), null)
    assert.equal(exporter.locatorExpr(null), null)
  })
})

describe('expectExpr', () => {
  test('every assertion kind the bridge accepts has an emitter', () => {
    // The exhaustiveness guard. A kind added to asserts.js without a case here would silently vanish
    // from every exported spec — a check that passes locally and does not exist in CI.
    for (const kind of Object.keys(assertVocab.KINDS)) {
      const emitted = exporter.expectExpr({ kind, value: 'x' }, 'loc')
      assert.ok(emitted, `no expect() emitter for assertion kind "${kind}"`)
      assert.match(emitted, /^await expect\(loc\)/)
    }
  })

  test('the emitted assertions are the ones Playwright actually has', () => {
    assert.equal(exporter.expectExpr({ kind: 'visible' }, 'loc'), 'await expect(loc).toBeVisible()')
    assert.equal(exporter.expectExpr({ kind: 'notPresent' }, 'loc'), 'await expect(loc).toHaveCount(0)')
    assert.equal(exporter.expectExpr({ kind: 'exists' }, 'loc'), 'await expect(loc).toHaveCount(1)')
    assert.equal(exporter.expectExpr({ kind: 'enabled' }, 'loc'), 'await expect(loc).toBeEnabled()')
    assert.equal(
      exporter.expectExpr({ kind: 'containsText', value: '$16.30' }, 'loc'),
      `await expect(loc).toContainText('$16.30')`
    )
  })

  test('equalsText exports as toHaveText', () => {
    assert.equal(exporter.expectExpr({ kind: 'equalsText', value: '$34' }, 'L'), `await expect(L).toHaveText('$34')`)
    assert.equal(
      exporter.expectExpr({ kind: 'equalsText', value: '$34', ignoreCase: true }, 'L'),
      `await expect(L).toHaveText('$34', { ignoreCase: true })`
    )
  })

  test('a case-insensitive containsText exports with ignoreCase', () => {
    assert.equal(
      exporter.expectExpr({ kind: 'containsText', value: 'before you', ignoreCase: true }, 'loc'),
      `await expect(loc).toContainText('before you', { ignoreCase: true })`
    )
  })

  test('an unknown kind emits nothing rather than invalid TypeScript', () => {
    assert.equal(exporter.expectExpr({ kind: 'looksNice' }, 'loc'), null)
  })
})

describe('pathOf', () => {
  test('strips the origin and the leading slash, ready for the URL template', () => {
    assert.equal(exporter.pathOf('http://local.todoapp.test:3000/en/app/cart'), 'en/app/cart')
    assert.equal(exporter.pathOf('https://staging.todoapp.test/en/x'), 'en/x', 'any origin, not just the two local ones')
    assert.equal(exporter.pathOf('/en/app/cart'), 'en/app/cart')
    assert.equal(exporter.pathOf('en/app/cart'), 'en/app/cart')
    assert.equal(exporter.pathOf('http://local.todoapp.test:3000/'), '')
  })

  test('a query string survives, because apps branch on it', () => {
    assert.equal(
      exporter.pathOf('http://local.todoapp.test:3000/en/app/board?from=overview'),
      'en/app/board?from=overview'
    )
  })
})

describe('envVarFor', () => {
  test('a field name becomes a screaming-snake env var under the template prefix', () => {
    assert.equal(exporter.envVarFor('cardNumber'), 'SIDEKICK_CARD_NUMBER')
    assert.equal(exporter.envVarFor('Card number', 'DEVCHAT_'), 'DEVCHAT_CARD_NUMBER')
    assert.equal(exporter.envVarFor('cc-num', 'DEVCHAT_'), 'DEVCHAT_CC_NUM')
    assert.equal(exporter.envVarFor(''), 'SIDEKICK_VALUE')
  })
})

const ex = (over, opts) => exporter.exportRecording(recording(over), { exportDir: 'e2e/tests', ...opts })

describe('the step walk (shared by every template)', () => {
  test('each verb emits its Playwright call', () => {
    const { content } = ex({
      steps: [
        { n: 1, verb: 'click', target: { candidates: [testid] } },
        { n: 2, verb: 'fill', field: 'reminder', value: 'SAVE10', target: { candidates: [testid] } },
        { n: 3, verb: 'select', value: 'high', target: { candidates: [testid] } },
        { n: 4, verb: 'check', checked: true, target: { candidates: [testid] } },
        { n: 5, verb: 'check', checked: false, target: { candidates: [testid] } },
        { n: 6, verb: 'press', key: 'Enter', target: { candidates: [testid] } }
      ]
    })
    for (const call of [/\.click\(\)/, /\.fill\('SAVE10'\)/, /\.selectOption\('high'\)/, /\.check\(\)/, /\.uncheck\(\)/, /\.press\('Enter'\)/]) assert.match(content, call)
  })

  test('a secret value — flagged, or only card-shaped — becomes an env var, listed in the header and the run command', () => {
    const out = ex({
      steps: [
        { n: 1, verb: 'fill', field: 'cardNumber', value: '4111111111111111', secret: true, target: { candidates: [testid] } },
        { n: 2, verb: 'fill', field: 'number', value: '4111 1111 1111 1111', target: { candidates: [testid] } }
      ]
    })
    assert.ok(!out.content.includes('4111'), 'a card number reached the emitted spec')
    assert.deepEqual(out.envVars, ['SIDEKICK_CARD_NUMBER', 'SIDEKICK_NUMBER'])
    assert.match(out.content, /Requires: SIDEKICK_CARD_NUMBER, SIDEKICK_NUMBER/)
    assert.match(out.runCommand, /^SIDEKICK_CARD_NUMBER=… SIDEKICK_NUMBER=… npx playwright test/)
  })

  test('presets become expect(); a waitFor its explicit wait; a note and a reference image TODOs, counted', () => {
    const out = ex()
    assert.match(out.content, /await expect\(page\.locator\('\[data-testid="cart-total"\]'\)\)\.toContainText\('\$16\.30'\)/)
    assert.match(out.content, /toBeVisible\(\{ timeout: 8000 \}\)/)
    assert.match(out.content, /\/\/ TODO manual check — "the total should include tax"/)
    assert.equal(out.manualChecks, 1)
    const both = ex({ steps: [{ n: 1, verb: 'checkpoint', label: 'x', note: 'ok', referenceImage: true, target: { candidates: [testid] } }] })
    assert.equal(both.manualChecks, 2)
    assert.ok(!both.content.includes('toHaveScreenshot'))
  })

  test("a networkIdle wait uses the template's origin expression, with the helper emitted once", () => {
    const out = ex({ steps: [1, 2].map((n) => ({ n, verb: 'checkpoint', label: 'x', waitFor: { mode: 'networkIdle', timeoutMs: 6000, origin: 'http://local.todoapp.test:3000' }, target: { candidates: [testid] } })) })
    assert.equal((out.content.match(/await waitForNetworkIdle\(page, new URL\(baseURL\)\.origin, 6000\)/g) || []).length, 2)
    assert.equal((out.content.match(/async function waitForNetworkIdle/g) || []).length, 1)
    assert.match(out.content, /the origin-scoped tracking Sidekick used live/)
    assert.ok(!out.content.includes('local.todoapp.test'))
  })

  test('a fragile selector is warned; a proven one wins; no selector is a commented line; an empty recording says so', () => {
    assert.equal(ex({ steps: [{ n: 1, verb: 'click', target: { candidates: [dompath] } }] }).warnings.length, 1)
    assert.match(ex({ steps: [{ n: 1, verb: 'click', target: { candidates: [testid, dompath] } }], lastRun: { runId: 'run_1', usedCandidates: { 1: dompath } } }).content, /todo-grid/)
    const none = ex({ steps: [{ n: 1, verb: 'click', target: { candidates: [] } }] })
    assert.match(none.content, /\/\/ step 1: no selector could be emitted/)
    assert.match(ex({ steps: [] }).content, /no steps were recorded/i)
  })
})

describe('defaultTemplate (a project with no export template)', () => {
  test('plain @playwright/test, baseURL navigation, sidekick names', () => {
    const out = ex()
    assert.equal(out.filename, 'sidekick-todos-happy-path.spec.ts')
    assert.equal(out.tag, '@sidekick-todos-happy-path')
    assert.match(out.content, /^import \{ test, expect \} from '@playwright\/test'$/m)
    assert.match(out.content, /^test\('Todos happy path @sidekick-todos-happy-path', async \(\{ page, baseURL \}\) => \{$/m)
    assert.match(out.content, /await page\.goto\(new URL\('\/en\/app\/todos', baseURL\)\.href\)/)
    assert.match(out.content, /await page\.goto\(new URL\('\/en\/app\/cart', baseURL\)\.href\)/)
    assert.doesNotMatch(out.content, /fixtures|local\.todoapp\.test|devchat/i)
    assert.equal(out.runCommand, 'npx playwright test e2e/tests/sidekick-todos-happy-path.spec.ts --grep @sidekick-todos-happy-path')
  })

  test('quote: double turns every emitted literal double, helper included', () => {
    const out = ex({ steps: [...recording().steps, { n: 5, verb: 'checkpoint', label: 'x', waitFor: { mode: 'networkIdle', timeoutMs: 1 }, target: { candidates: [testid] } }] }, { quote: 'double' })
    assert.match(out.content, /page\.locator\("\[data-testid=\\"plus-button\\"\]"\)/)
    assert.match(out.content, /from "@playwright\/test"/)
    const code = out.content.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'))
    for (const line of code) assert.ok(!line.includes("'"), `a single quote in double mode: ${line}`)
  })

  test('the emitted source follows prettier style: no semicolons, even indentation, single-quoted literals', () => {
    const code = ex().content.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'))
    for (const line of code) {
      assert.ok(!/;\s*$/.test(line), `emitted line ends with a semicolon: ${line}`)
      assert.equal(line.match(/^ */)[0].length % 2, 0, `odd indentation: ${line}`)
      assert.ok(!line.replace(/'(?:[^'\\]|\\.)*'/g, '').includes('"'), `a string literal is double-quoted: ${line}`)
    }
  })
})

describe('exportRecording guards a project template', () => {
  test('a template that throws, returns a path, a Promise or no content is refused by name', () => {
    const bad = (template) => () => exporter.exportRecording(recording(), { template })
    assert.throws(bad(() => { throw new Error('boom') }), /the export template threw: boom/)
    assert.throws(bad(() => ({ filename: '../evil.ts', content: '' })), /unsafe filename/)
    assert.throws(bad(() => ({ filename: 'sub/x.ts', content: '' })), /unsafe filename/)
    assert.throws(bad(() => Promise.resolve({ filename: 'x.ts', content: '' })), /not a Promise/)
    assert.throws(bad(() => ({ filename: 'x.ts', content: 7 })), /no content string/)
  })

  test('a template gets the helpers and the step walk; what it does not return is empty, never invented', () => {
    let seen
    const out = exporter.exportRecording(recording(), {
      template: (r, h) => { seen = h; return { filename: 'x.spec.ts', content: h.steps(r, { goto: (p) => `go ${p}`, envPrefix: 'X_', networkIdleOrigin: 'o' }).lines.join('\n') } }
    })
    assert.equal(typeof seen.locatorExpr, 'function')
    assert.match(out.content, /^go en\/app\/cart$/m)
    assert.deepEqual([out.runCommand, out.tag, out.envVars, out.warnings, out.manualChecks], ['', '', [], [], 0])
  })

  test('loadTemplate re-reads the file on every export and insists on a function', () => {
    const fs = require('fs')
    const os = require('os')
    const path = require('path')
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-tpl-')), 'export-template.js')
    fs.writeFileSync(file, "module.exports = () => ({ filename: 'a.ts', content: 'one' })")
    assert.equal(exporter.loadTemplate(file)(null).content, 'one')
    fs.writeFileSync(file, "module.exports = () => ({ filename: 'a.ts', content: 'two' })")
    assert.equal(exporter.loadTemplate(file)(null).content, 'two')
    fs.writeFileSync(file, 'module.exports = {}')
    assert.throws(() => exporter.loadTemplate(file), /must export a function/)
  })
})

// Final review, Critical 1: an imported recording is someone else's text, and a template that frames it in
// a JS template literal must be able to escape it.
describe('tlit (template-literal text)', () => {
  test('escapes the backslash, the backtick and ${, and nothing else', () => {
    const h = exporter.helpersFor()
    assert.equal(h.tlit('en/app?x=1'), 'en/app?x=1')
    assert.equal(h.tlit('a`b${c}\\d'), 'a\\`b\\${c}\\\\d')
  })
})

test('a resumed page load exports as a goto of its path, like any navigate', () => {
  const { lines } = exporter.steps({ steps: [{ n: 1, verb: 'navigate', url: '/en/next', cause: 'load', late: true, originIndex: 0 }] }, { goto: (p) => `GOTO ${p}` })
  assert.deepEqual(lines, ['GOTO en/next'])
})

// Carried from Plan 3b's final review: loadTemplate evicted only the template module, so an edit to a
// helper it requires needed a bridge restart.
test('loadTemplate picks up an edit to a module the template requires', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-tpl-'))
  fs.writeFileSync(path.join(dir, 'helper.js'), "module.exports = 'one'\n")
  fs.writeFileSync(path.join(dir, 'template.js'), "const h = require('./helper'); module.exports = () => ({ filename: 'a.spec.ts', content: h, runCommand: '' })\n")
  const file = path.join(dir, 'template.js')
  assert.equal(exporter.loadTemplate(file)({}, {}).content, 'one')
  fs.writeFileSync(path.join(dir, 'helper.js'), "module.exports = 'two'\n")
  assert.equal(exporter.loadTemplate(file)({}, {}).content, 'two')
})

test('helpers.steps without goto names the option', () => {
  assert.throws(() => exporter.steps({ steps: [] }, {}), /steps\(\) needs \{ goto: \(path\) => '<a navigation line>' \}/)
})

// ---------------------------------------------------------------------------
// Plan 10: captures and rule checkpoints
// ---------------------------------------------------------------------------

const fee = { kind: 'testid', css: '[data-testid="fee"]', unique: true }
const feeAlt = { kind: 'path', css: 'div.fees > span', unique: true }
const graphql = (operation) => ({ method: 'POST', path: '/graphql', operation, params: [{ name: 'variables.listId', value: 'L1', on: true }, { name: 'variables.lang', value: 'en', on: false }] })
const THREEG_FIXTURE = recording({
  name: 'Overdue badge', slug: 'overdue-badge',
  startUrl: '/en/app/overview',
  steps: [
    { n: 1, verb: 'capture', name: 'flag', source: { kind: 'api', match: { method: 'GET', path: '/api/flags', operation: null, params: [] }, field: 'featureFlagOverdueBadge' }, after: 0 },
    { n: 2, verb: 'click', target: { text: 'Board', candidates: [testid] } },
    { n: 3, verb: 'capture', name: 'reminders', source: { kind: 'api', match: graphql('BoardDetails'), field: 'data.sharedLists' }, after: 2, itemFields: ['isShared', 'isArchived'] },
    { n: 4, verb: 'capture', name: 'state', source: { kind: 'api', match: graphql('Account'), field: 'data.accountState' }, after: 2 },
    { n: 5, verb: 'capture', name: 'status', source: { kind: 'api', match: graphql('Account'), field: '$status' }, after: 0 },
    {
      n: 6, verb: 'checkpoint', label: 'Overdue badge shown only on unarchived shared lists', note: '', screenshot: 'element', severity: 'blocking',
      when: { mode: 'any', entries: [
        { group: { mode: 'all', label: 'shared, not archived', entries: [
          { var: 'flag', op: 'isTrue' },
          { var: 'reminders', quantifier: 'any', where: [{ field: 'isShared', op: 'isTrue' }, { field: 'isArchived', op: 'isFalse' }] }] } },
        { group: { mode: 'all', label: 'locked with a shared list', entries: [
          { var: 'flag', op: 'isTrue' }, { var: 'state', op: 'equals', value: 'LOCKED' },
          { var: 'reminders', quantifier: 'any', where: [{ field: 'isShared', op: 'isTrue' }] }] } }] },
      then: [{ subject: { kind: 'element', target: { candidates: [fee, feeAlt] } }, kind: 'visible' }],
      otherwise: [{ subject: { kind: 'element', target: { candidates: [fee, feeAlt] } }, kind: 'notPresent' }]
    }
  ]
})
const LEGACY_FIXTURE = recording()

describe('Plan 10: captures and rule checkpoints in the export', () => {
  const vm = require('vm')
  const asserts = require('./asserts')
  const values = require('./values')
  const conditions = require('./conditions')
  const parses = (content) => {
    const js = content.split('\n').filter((line) => !/^import /.test(line)).join('\n')
    assert.doesNotThrow(() => new Function('test', 'expect', js), content) // eslint-disable-line no-new-func
  }

  test('a recording without captures or rule checkpoints has no helperBlocks and no preamble', () => {
    const walked = exporter.steps(LEGACY_FIXTURE, { goto: (p) => `  await page.goto('${p}')` })
    assert.deepEqual(walked.helperBlocks, []); assert.deepEqual(walked.preamble, [])
  })

  test('the overdue rule exports as if / else with the collector started in the preamble', () => {
    const out = exporter.exportRecording(THREEG_FIXTURE).content
    assert.match(out, /const responses = collectResponses\(page\)/)
    assert.ok(out.indexOf('collectResponses(page)\n') < out.indexOf('await page.goto('), 'the collector starts before the first navigation')
    assert.ok(out.indexOf('function collectResponses(page)') < out.indexOf('test('), 'the helpers are top level')
    assert.match(out, /responses\.mark\(2\)\n.*\.click\(\)/)
    assert.match(out, /const flag = skPath\(\(await responses\.latest\(\{ method: 'GET', path: '\/api\/flags', operation: null, params: \[\] \}, \{ after: 0, timeoutMs: 90000 \}\)\)\.json, 'featureFlagOverdueBadge'\)/)
    assert.match(out, /const reminders = skPath\(\(await responses\.latest\(\{ method: 'POST', path: '\/graphql', operation: 'BoardDetails', params: \[\{ name: 'variables\.listId', value: 'L1' \}\] \}, \{ after: 2, timeoutMs: 90000 \}\)\)\.json, 'data\.sharedLists'\)/)
    assert.match(out, /const status = \(await responses\.latest\(.*\)\)\.status\n/)
    assert.match(out, /if \(\(skCompare\('isTrue', flag\) && skQuantify\('any', reminders, \(item\) => skHas\(item, 'isShared'\) && skCompare\('isTrue', skPath\(item, 'isShared'\)\)/)
    assert.match(out, /\) \|\| \(skCompare\('isTrue', flag\) && skCompare\('equals', state, 'LOCKED'\)/)
    assert.match(out, /skRequire\(\{ flag, state \}\)\n\s+if \(/)
    assert.match(out, /\{\n\s+await expect\(page\.locator\('\[data-testid="fee"\]'\)\)\.toBeVisible\(\)\n\s+\} else \{/)
    // Absence is every identifying candidate absent (ruling 6; not the positional path), after the
    // network settles (spec §5.4).
    assert.match(out, /\} else \{\n\s+await waitForNetworkIdle\(page, new URL\(baseURL\)\.origin, 10000\)\n\s+await page\.waitForTimeout\(1000\)\n\s+await expect\(page\.locator\('\[data-testid="fee"\]'\)\)\.toHaveCount\(0\)\n\s+\}/)
    assert.equal((out.match(/async function waitForNetworkIdle/g) || []).length, 1)
    assert.match(out, /\/\/ ↓ Overdue badge shown only on unarchived shared lists/)
    parses(out)
  })

  test('absence exports only the identifying candidates, never the positional path (unless nothing else)', () => {
    const recorded = { kind: 'element', target: { candidates: [{ kind: 'text', text: 'fee' }, { kind: 'path', css: 'main > div:nth-of-type(2)', unique: true }] } }
    const onlyPath = { kind: 'element', target: { candidates: [{ kind: 'path', css: 'main > div:nth-of-type(2)', unique: true }] } }
    const out = exporter.exportRecording(recording({ steps: [
      { n: 1, verb: 'checkpoint', label: 'a', then: [{ subject: recorded, kind: 'notPresent' }] },
      { n: 2, verb: 'checkpoint', label: 'b', then: [{ subject: onlyPath, kind: 'notPresent' }] }
    ] })).content
    const a = out.slice(out.indexOf('// ↓ a'), out.indexOf('// ↓ b'))
    assert.match(a, /getByText\('fee', \{ exact: true \}\)\)\.toHaveCount\(0\)/)
    assert.doesNotMatch(a, /nth-of-type/)
    assert.match(out.slice(out.indexOf('// ↓ b')), /page\.locator\('main > div:nth-of-type\(2\)'\)\)\.toHaveCount\(0\)/)
  })

  test('a variable only one branch uses is required in that branch, not before the if (replay fails only the branch it takes)', () => {
    const out = exporter.exportRecording(recording({ steps: [
      { n: 1, verb: 'capture', name: 'hasFee', source: { kind: 'api', match: { method: 'GET', path: '/api/x', operation: null, params: [] }, field: 'hasFee' }, after: 0 },
      { n: 2, verb: 'capture', name: 'feeAmount', source: { kind: 'api', match: { method: 'GET', path: '/api/x', operation: null, params: [] }, field: 'fee' }, after: 0 },
      { n: 3, verb: 'checkpoint', label: 'fee', when: { mode: 'all', entries: [{ var: 'hasFee', op: 'isTrue' }] },
        then: [{ subject: { kind: 'var', name: 'feeAmount' }, kind: 'equals', value: '5' }],
        otherwise: [{ subject: { kind: 'page' }, kind: 'containsText', value: 'No fee' }] }
    ] })).content
    assert.match(out, /skRequire\(\{ hasFee \}\)\n\s+if \(skCompare\('isTrue', hasFee\)\) \{\n\s+skRequire\(\{ feeAmount \}\)\n\s+expect\(skCompare/)
    assert.doesNotMatch(out.slice(out.indexOf('} else {')), /skRequire/)
  })

  test('no otherwise checks exports a not-applicable annotation in the else', () => {
    const steps = THREEG_FIXTURE.steps.map((s) => (s.n === 6 ? { ...s, otherwise: undefined } : s))
    const out = exporter.exportRecording({ ...THREEG_FIXTURE, steps }).content
    assert.match(out, /\} else \{\n\s+test\.info\(\)\.annotations\.push\(\{ type: 'not applicable', description: 'Overdue badge shown only on unarchived shared lists' \}\)\n\s+\}/)
    parses(out)
  })

  test('a var check exports expect(skCompare(...), "<describe>").toBe(true)', () => {
    const out = exporter.exportRecording(recording({ steps: [
      { n: 1, verb: 'capture', name: 'apiPrice', source: { kind: 'api', match: { method: 'GET', path: '/api/board', operation: null, params: [] }, field: 'price' }, after: 0 },
      { n: 2, verb: 'capture', name: 'pagePrice', source: { kind: 'page', target: { candidates: [testid] }, asNumber: true } },
      { n: 3, verb: 'checkpoint', label: 'prices agree', note: 'and it looks right', then: [
        { subject: { kind: 'var', name: 'apiPrice' }, kind: 'equals', ref: 'pagePrice' },
        { subject: { kind: 'element', target: { candidates: [testid] } }, kind: 'containsText', ref: 'apiPrice', ignoreCase: true },
        { subject: { kind: 'page' }, kind: 'urlContains', value: '/boards' },
        { subject: { kind: 'page' }, kind: 'containsText', value: 'Total' }
      ] }
    ] })).content
    assert.match(out, /const pagePrice = skNumber\(\(await page\.locator\('\[data-testid="plus-button"\]'\)\.innerText\(\)\)\.replace\(\/\\s\+\/g, ' '\)\.trim\(\)\)/)
    assert.match(out, /skRequire\(\{ apiPrice, pagePrice \}\)/)
    assert.match(out, /expect\(skCompare\('equals', apiPrice, pagePrice\), 'apiPrice equals pagePrice'\)\.toBe\(true\)/)
    assert.match(out, /await expect\(page\.locator\('\[data-testid="plus-button"\]'\)\)\.toContainText\(String\(apiPrice\), \{ ignoreCase: true \}\)/)
    assert.match(out, /expect\(page\.url\(\)\)\.toContain\('\/boards'\)/)
    assert.match(out, /await expect\(page\.locator\('body'\)\)\.toContainText\('Total'\)/)
    assert.match(out, /\/\/ TODO manual check — "and it looks right"/)
    assert.doesNotMatch(out.slice(out.indexOf("\ntest(")), /\bif \(/, "no condition, no branch")
    parses(out)
  })

  test('a ticked param that looks personal is an env var in the spec, never a literal', () => {
    const out = exporter.exportRecording(recording({ steps: [
      { n: 1, verb: 'capture', name: 'stats', after: 0,
        source: { kind: 'api', match: { method: 'POST', path: '/graphql', operation: 'Stats', params: [{ name: 'variables.email', value: 'avery@example.com', on: true }] }, field: 'data' } }
    ] }))
    assert.doesNotMatch(out.content, /avery@example\.com/)
    assert.match(out.content, /\{ name: 'variables\.email', value: process\.env\.SIDEKICK_EMAIL \|\| '' \}/)
    assert.deepEqual(out.envVars, ['SIDEKICK_EMAIL'])
  })

  test('a rule checkpoint subject prefers the candidate its last run resolved', () => {
    const out = exporter.exportRecording({ ...THREEG_FIXTURE, lastRun: { runId: 'r', usedCandidates: { '6.then.0': feeAlt } } }).content
    assert.match(out, /await expect\(page\.locator\('div\.fees > span'\)\)\.toBeVisible\(\)/)
  })

  test('every exported rule spec parses, in double quotes too', () => {
    parses(exporter.exportRecording(THREEG_FIXTURE).content)
    parses(exporter.exportRecording(THREEG_FIXTURE, { quote: 'double' }).content)
  })

  test('the emitted helpers agree with the bridge on a table of cases', () => {
    const ctx = vm.createContext({})
    vm.runInContext(exporter.valueHelpers(), ctx)
    const rows = [
      ['equals', 34, '34.00'], ['equals', 'Bread', 'bread'], ['equals', ' Bread ', 'Bread'], ['equals', false, 'false'],
      ['equals', '34,00 €', '$34.00'], ['equals', 'Total: $16.30', '16.3'], ['notEquals', 'a', 'b'], ['notEquals', 1, '1'],
      ['contains', 'Weekly shop', 'shop'], ['contains', ['a', 'b'], 'b'], ['contains', ['ab'], 'b'], ['contains', 'abc', 'z'],
      ['isTrue', 'true'], ['isTrue', true], ['isTrue', 1], ['isFalse', 0], ['isFalse', false], ['isFalse', 'false'],
      ['greaterThan', '$55', 40], ['greaterThan', 40, 40], ['lessThan', '1 234,56 €', 2000], ['lessThan', 5, '4'],
      ['exists', null], ['exists', 0], ['exists', ''], ['isMissing', undefined], ['isMissing', null], ['isMissing', 'x'],
      ['equals', 'LOCKED', 'LOCKED'], ['contains', 5, '5'],
      ['lessThan', 'abc', 4], ['greaterThan', 4, 'N/A'], ['nope', 1]
    ]
    for (const [op, left, right] of rows) {
      const bridge = asserts.compareValues(op, left, right)
      ctx.args = [op, left, right]
      if (bridge.reason) {
        assert.throws(() => vm.runInContext('skCompare(...args)', ctx), undefined, `${op} ${left} ${right} must throw`)
      } else {
        assert.equal(vm.runInContext('skCompare(...args)', ctx), bridge.ok, `${op} ${JSON.stringify(left)} ${JSON.stringify(right)}`)
      }
    }
    for (const text of ['$34.00', '34,00 €', '$1,234.56', '1 234,56 €', '1 234,56 €', '-5', 'Total: $16.30', '1,234', '1.234', '1.5', 42, 'abc', '', null, true,
      '$34.00 30 days', '$55 10 items', '5 1234567890', '1 234 567,89 €', '12 345', '3 tasks']) {
      ctx.text = text
      assert.equal(vm.runInContext('skNumber(text)', ctx), values.parseNumber(text), String(text))
    }
    for (const [obj, path] of [[{ a: { b: [1, { c: null }] } }, 'a.b[1].c'], [{ a: 1 }, 'a.b'], [[1, 2], '[1]'], [{}, 'toString'], [{ a: [1] }, 'a.length']]) {
      ctx.obj = obj
      ctx.path = path
      const want = values.readPath(obj, path)
      assert.equal(vm.runInContext('skHas(obj, path)', ctx), want.found, path)
      assert.deepEqual(vm.runInContext('skPath(obj, path)', ctx), want.value, path)
    }
    const fn = (item) => item.x === true
    for (const q of ['any', 'every', 'none']) {
      ctx.q = q
      ctx.fn = fn
      for (const arr of [[], undefined, null, [{ x: true }], [{ x: false }, { x: true }]]) {
        ctx.arr = arr
        const want = conditions.evaluateWhen({ mode: 'all', entries: [{ var: 'a', quantifier: q, where: [{ field: 'x', op: 'isTrue' }] }] },
          new Map([['a', arr == null ? { status: 'ok', value: undefined, missing: true } : { status: 'ok', value: arr }]])).result
        assert.equal(vm.runInContext('skQuantify(q, arr, fn)', ctx), want, `${q} ${JSON.stringify(arr)}`)
      }
    }
    ctx.five = 5
    assert.throws(() => vm.runInContext("skQuantify('any', five, () => true)", ctx), /not an array/)
    assert.throws(() => vm.runInContext('skRequire({ a: undefined })', ctx), /a is missing/)
    assert.doesNotThrow(() => vm.runInContext('skRequire({ a: 0, b: false })', ctx))
  })

  test('the collector matches calls as the bridge does (GraphQL operation, ticked params)', async () => {
    const ctx = vm.createContext({ setTimeout, Date, JSON, URL })
    vm.runInContext(exporter.responseCollectorHelper(), ctx)
    const handlers = {}
    const page = { on: (event, fn) => { handlers[event] = fn } }
    ctx.page = page
    const responses = vm.runInContext('collectResponses(page)', ctx)
    const call = (url, post, body) => {
      const request = { resourceType: () => 'fetch', method: () => 'POST', url: () => url, postData: () => post }
      handlers.request(request)
      handlers.response({ request: () => request, status: () => 200, text: async () => body })
    }
    call('http://x/graphql', JSON.stringify({ operationName: 'BoardDetails', variables: { listId: 'L2' } }), '{"n":"other list"}')
    call('http://x/graphql', JSON.stringify({ operationName: 'Account', variables: { listId: 'L1' } }), '{"n":"other op"}')
    call('http://x/graphql', JSON.stringify({ operationName: 'BoardDetails', variables: { listId: 'L1' } }), '{"n":"right"}')
    call('http://x/graphql', JSON.stringify({ operationName: 'BoardDetails', variables: { listId: 'L9' } }), '{"n":"also other list"}')
    const got = await responses.latest({ method: 'POST', path: '/graphql', operation: 'BoardDetails', params: [{ name: 'variables.listId', value: 'L1' }] }, { after: 0, timeoutMs: 100 })
    assert.deepEqual(got.json, { n: 'right' })
    await assert.rejects(responses.latest({ method: 'GET', path: '/nope', operation: null, params: [] }, { after: 0, timeoutMs: 10 }), /no GET \/nope response/)
  })

  test('the collector dates a request by when the browser started it, so a late-heard stale one is not fresh', async () => {
    const ctx = vm.createContext({ setTimeout, Date, JSON, URL })
    vm.runInContext(exporter.responseCollectorHelper(), ctx)
    const handlers = {}
    ctx.page = { on: (event, fn) => { handlers[event] = fn } }
    const responses = vm.runInContext('collectResponses(page)', ctx)
    responses.mark(1)
    const marked = Date.now()
    const call = (body, startTime) => {
      const request = { resourceType: () => 'fetch', method: () => 'GET', url: () => 'http://x/api/stats', postData: () => null,
        ...(startTime ? { timing: () => ({ startTime }) } : {}) }
      handlers.request(request)
      handlers.response({ request: () => request, status: () => 200, text: async () => body })
    }
    call('{"fresh":true}')
    call('{"stale":true}', marked - 5000) // started before step 1, heard after it
    const got = await responses.latest({ method: 'GET', path: '/api/stats', operation: null, params: [] }, { after: 1, timeoutMs: 100 })
    assert.deepEqual(got.json, { fresh: true })
  })
})

// ---------------------------------------------------------------------------
// Plan 11: "for each" list checks
// ---------------------------------------------------------------------------

const LIST_TESTID = { kind: 'testid', css: '[data-testid="boards"] > [data-testid="board-card"]' }
const LIST_PATH = { kind: 'path', css: 'main > section > div' }
const badgeSubject = { kind: 'element', target: { candidates: [{ kind: 'text', text: 'Starred' }, { kind: 'path', css: ':scope > span', unique: true }] } }
const STARRED_FIXTURE = recording({
  name: 'Starred boards', slug: 'starred-boards',
  startUrl: '/en/app/board',
  steps: [
    { n: 1, verb: 'capture', name: 'boards', after: 0, itemFields: ['name', 'price', 'starred'],
      source: { kind: 'api', match: { method: 'GET', path: '/api/boards', operation: null, params: [] }, field: 'boards' } },
    {
      n: 2, verb: 'checkpoint', label: 'starred boards', note: '', screenshot: 'element', severity: 'blocking',
      forEach: { list: { candidates: [LIST_TESTID, LIST_PATH], count: 3, tag: 'div' }, array: 'boards', pairBy: { field: 'name' } },
      when: { mode: 'all', entries: [{ var: 'item.starred', op: 'isTrue' }] },
      then: [{ subject: badgeSubject, kind: 'visible' }, { subject: { kind: 'card' }, kind: 'containsText', ref: 'item.price' }],
      otherwise: [{ subject: badgeSubject, kind: 'notPresent' }]
    }
  ]
})

describe('Plan 11: for-each checks in the export', () => {
  const vm = require('vm')
  const pairing = require('./pairing')
  const parses = (content) => {
    const js = content.split('\n').filter((line) => !/^import /.test(line)).join('\n')
    assert.doesNotThrow(() => new Function('test', 'expect', js), content) // eslint-disable-line no-new-func
  }

  test('a recording without a for-each emits no list helpers', () => {
    assert.doesNotMatch(exporter.exportRecording(THREEG_FIXTURE).content, /skPair|skCards|skItem/)
    assert.doesNotMatch(exporter.exportRecording(LEGACY_FIXTURE).content, /skPair/)
  })

  test('a for-each exports as a loop over the paired cards', () => {
    const out = exporter.exportRecording(STARRED_FIXTURE).content
    assert.match(out, /\/\/ ↓ starred boards — for each card ↔ boards \(by name\)/)
    assert.match(out, /const skList = page\.locator\('\[data-testid="boards"\] > \[data-testid="board-card"\]'\)/)
    assert.match(out, /await expect\(skList\.first\(\)\)\.toBeAttached\(\{ timeout: 90000 \}\)/)
    assert.match(out, /await waitForNetworkIdle\(page, new URL\(baseURL\)\.origin, 10000\)\n\s+await page\.waitForTimeout\(1000\)/)
    assert.match(out, /const skPairs = skPair\(await skCards\(skList\), boards \|\| \[\], \{ field: 'name' \}\)/)
    assert.match(out, /expect\(skPairs\.cards\.length, 'cards found'\)\.toBeGreaterThan\(0\)/)
    assert.match(out, /for \(const \{ card: skCard, item, problem \} of skPairs\.cards\) \{\n\s+expect\(problem, 'card pairs with one item'\)\.toBeUndefined\(\)/)
    assert.match(out, /if \(skHas\(item, 'starred'\) && skCompare\('isTrue', skPath\(item, 'starred'\)\)\) \{/)
    assert.match(out, /await expect\(skCard\.getByText\('Starred', \{ exact: true \}\)\)\.toBeVisible\(\)/)
    assert.match(out, /await expect\(skCard\)\.toContainText\(String\(skItem\(item, 'price'\)\)\)/)
    assert.match(out, /\} else \{\n\s+await expect\(skCard\.getByText\('Starred', \{ exact: true \}\)\)\.toHaveCount\(0\)/)
    assert.doesNotMatch(out, /skRequire\(\{[^}]*item\./)
    assert.ok(out.indexOf('function skPair(') < out.indexOf('\ntest('), 'the helpers are top level')
    assert.equal((out.match(/async function waitForNetworkIdle/g) || []).length, 1)
    parses(out)
    parses(exporter.exportRecording(STARRED_FIXTURE, { quote: 'double' }).content)
  })

  test('a for-each paired by a card attribute exports skAttrCards; others export exactly as before (Plan 12)', () => {
    const steps = STARRED_FIXTURE.steps.map((s) => (s.n === 2 ? { ...s, forEach: { ...s.forEach, pairBy: { field: 'id', attr: 'data-testid' } } } : s))
    const out = exporter.exportRecording({ ...STARRED_FIXTURE, steps }).content
    assert.match(out, /\/\/ ↓ starred boards — for each card ↔ boards \(by id ↔ card data-testid\)/)
    assert.match(out, /const skPairs = skPair\(await skAttrCards\(skList, 'data-testid'\), boards \|\| \[\], \{ field: 'id', attr: 'data-testid' \}\)/)
    assert.equal((out.match(/async function skAttrCards/g) || []).length, 1)
    parses(out)
    parses(exporter.exportRecording({ ...STARRED_FIXTURE, steps }, { quote: 'double' }).content)
    assert.doesNotMatch(exporter.exportRecording(STARRED_FIXTURE).content, /skAttrCards/)
    assert.equal(exporter.listHelpers(), exporter.listHelpers({ attr: false }))
  })

  test('the list selector is the one that last found the cards; by position and no condition export too', () => {
    const steps = STARRED_FIXTURE.steps.map((s) => (s.n === 2
      ? { ...s, forEach: { ...s.forEach, pairBy: { position: true } }, when: undefined, otherwise: undefined }
      : s))
    const out = exporter.exportRecording({ ...STARRED_FIXTURE, steps, lastRun: { runId: 'r', usedCandidates: { '2.list': LIST_PATH } } }).content
    assert.match(out, /const skList = page\.locator\('main > section > div'\)/)
    assert.match(out, /skPair\(await skCards\(skList\), boards \|\| \[\], \{ position: true \}\)/)
    assert.doesNotMatch(out.slice(out.indexOf('for (const { card: skCard')), /\bif \(/)
    parses(out)
  })

  test('no otherwise checks exports the not-applicable annotation per card', () => {
    const steps = STARRED_FIXTURE.steps.map((s) => (s.n === 2 ? { ...s, otherwise: undefined } : s))
    const out = exporter.exportRecording({ ...STARRED_FIXTURE, steps }).content
    assert.match(out, /\} else \{\n\s+test\.info\(\)\.annotations\.push\(\{ type: 'not applicable', description: 'starred boards' \}\)/)
    parses(out)
  })

  test('an array test inside a for-each binds its element as skEl, so item stays the card\'s item', () => {
    const steps = [
      STARRED_FIXTURE.steps[0],
      { n: 2, verb: 'capture', name: 'reminders', after: 0, itemFields: ['code'], source: { kind: 'api', match: { method: 'GET', path: '/api/reminders', operation: null, params: [] }, field: 'reminders' } },
      { ...STARRED_FIXTURE.steps[1], n: 3,
        when: { mode: 'all', entries: [{ var: 'reminders', quantifier: 'any', where: [{ field: 'code', op: 'equals', ref: 'item.reminder' }] }] } }
    ]
    const out = exporter.exportRecording({ ...STARRED_FIXTURE, steps }).content
    assert.match(out, /skQuantify\('any', reminders, \(skEl\) => skHas\(skEl, 'code'\) && skHas\(item, 'reminder'\) && skCompare\('equals', skPath\(skEl, 'code'\), skPath\(item, 'reminder'\)\)\)/)
    assert.match(out, /skRequire\(\{ reminders \}\)|skQuantify/)
    parses(out)
  })

  test('locatorExpr scopes to the card', () => {
    assert.equal(exporter.locatorExpr({ kind: 'text', text: 'Starred' }, { scope: 'skCard' }), "skCard.getByText('Starred', { exact: true })")
    assert.equal(exporter.locatorExpr({ kind: 'path', css: ':scope > span' }, { scope: 'skCard' }), "skCard.locator(':scope > span')")
    assert.equal(exporter.locatorExpr({ kind: 'role', role: 'img', name: 'x' }, { scope: 'skCard' }), "skCard.getByRole('img', { name: 'x' })")
    assert.equal(exporter.locatorExpr({ kind: 'text', text: 'Starred' }), "page.getByText('Starred', { exact: true })")
  })

  test('skPair agrees with pairing.pair on a table of cases', () => {
    const ctx = vm.createContext({})
    vm.runInContext(`${exporter.valueHelpers()}\n${exporter.listHelpers()}`, ctx)
    const BOARDS = [{ name: 'Bread', price: 4, starred: false }, { name: 'Bread rolls', price: 6 }, { name: 'Weekly shop', price: 12, starred: true }, { name: 'Pens & Paper', price: 134 }]
    const cases = [
      [['Weekly shop  $12 Pinned', 'Bread rolls $6', 'BREAD $4'], BOARDS, { field: 'name' }],
      [['Pens  &  PAPER  $134', '$34.00'], BOARDS, { field: 'name' }],
      [['$134', '$4.00'], BOARDS, { field: 'price' }],
      [['Apple or Pear', 'Plum'], [{ name: 'Apple' }, { name: 'Pear' }], { field: 'name' }],
      [['Apple pie', 'Apple juice'], [{ name: 'Apple' }, { name: 'Pear' }], { field: 'name' }],
      [['true', 'false'], [{ name: true }, { name: false }], { field: 'name' }],
      [['a', 'b', 'c'], [{}, {}], { position: true }],
      [['a'], [{}, {}], { position: true }],
      [['Bread $4'], [{ board: { title: 'Bread' } }], { field: 'board.title' }],
      [['List Bread 34,00 €'], [{ name: 'list bread' }], { field: 'name' }],
      [[`${'x '.repeat(2000)} Bread`], [{ name: 'Bread' }], { field: 'name' }],
      [['12 items'], [{ name: '40' }, { name: null }, { name: '' }], { field: 'name' }],
      // Plan 12: attribute values in place of texts; skPair is unchanged, so the rule is the same.
      [['TASK-1', 'todo-card-TASK-2', ''], [{ id: 'TASK-1' }, { id: 'TASK-2' }, { id: 'TASK-3' }], { field: 'id', attr: 'id' }],
      [['board-42', 'board-420'], [{ id: 42 }], { field: 'id', attr: 'id' }],
      [['TASK-1 TASK-2'], [{ id: 'TASK-1' }, { id: 'TASK-2' }], { field: 'id', attr: 'id' }]
    ]
    for (const [texts, items, pairBy] of cases) {
      const want = pairing.pair(texts, items, pairBy)
      ctx.args = [texts, items, pairBy]
      const got = vm.runInContext('skPair(...args)', ctx)
      assert.deepEqual(got.cards.map((c) => [c.status, c.itemIndex]), want.cards.map((c) => [c.status, c.item]), JSON.stringify(texts))
      assert.deepEqual([...got.ignored], want.ignored, JSON.stringify(texts))
      for (const c of got.cards) {
        if (c.status === 'paired') assert.equal(c.problem, undefined)
        else assert.equal(typeof c.problem, 'string')
      }
    }
    ctx.it = { a: 1 }
    assert.throws(() => vm.runInContext("skItem(it, 'b')", ctx), /item\.b is missing/)
    assert.equal(vm.runInContext("skItem(it, 'a')", ctx), 1)
  })
})

test('a for-each comment line stays one line whatever the recording holds (final review)', () => {
  const step = STARRED_FIXTURE.steps[1]
  const crafted = { ...STARRED_FIXTURE, steps: [STARRED_FIXTURE.steps[0], { ...step, forEach: { ...step.forEach, pairBy: { field: 'name\u2028globalThis.PWNED=1\u2028//' } } }] }
  const out = exporter.exportRecording(crafted).content
  const lines = out.split(/\r\n|[\n\r\u2028\u2029]/)
  const comment = lines.find((line) => line.includes('// ↓'))
  assert.match(comment, /PWNED/, 'the payload stays inside the comment')
  assert.ok(!/[\u2028\u2029]/.test(out), 'no raw line separator anywhere in the spec: string literals escape them')
  assert.match(out, /\{ field: 'name\\u2028globalThis\.PWNED=1\\u2028\/\/' \}/)
})

// Backlog S1: a recording started on a sign-in landing page carries `#id_token=<JWT>` in its URLs; a
// generated spec is committed to the project, so no credential may reach it.
test('exportRecording: a credential in the start URL or a navigate step\'s URL never reaches the spec', () => {
  const JWT = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIiLCJleHAiOjF9.c2lnbmF0dXJlLXBhcnQtb25l'
  const rec = recording({
    startUrl: `https://staging.test/en/app/overview?acr_values=loa2pm#id_token=${JWT}`,
    steps: [
      { n: 1, verb: 'navigate', url: `https://staging.test/en/app/overview#id_token=${JWT}&access_token=opaque123`, cause: 'load' },
      { n: 2, verb: 'click', target: { text: 'Add', candidates: [testid] } }
    ]
  })
  const out = exporter.exportRecording(rec).content
  assert.ok(!out.includes(JWT.slice(0, 24)), 'no JWT in the spec')
  assert.ok(!out.includes('opaque123'), 'no access_token value in the spec')
  assert.match(out, /en\/app\/overview/)
})

// ---- Plan 18: inputs, item-targeted steps, values from inputs, the rows block ----------------------

describe('export with inputs (Plan 18)', () => {
  const vm = require('vm')
  const PLUS = { kind: 'role', role: 'button', name: 'plus' }
  const ROWS_CSS = '.todos > div.todo-row'
  const withInputs = (over = {}) => ({
    id: 'r_2', name: 'todos', slug: 'todos', startUrl: '/en/app/todos',
    inputs: [{ name: 'todo', default: 'Pack for the trip' }, { name: 'qty', default: '1' }, { name: 'pin', default: '1234', secret: true }],
    steps: [
      { n: 1, verb: 'capture', name: 'boards', after: 0, itemFields: ['id', 'starred'], source: { kind: 'api', match: { method: 'GET', path: '/api/boards', operation: null, params: [] }, field: 'boards' } },
      { n: 2, verb: 'click', target: { text: '+', candidates: [PLUS] },
        item: { list: { candidates: [{ kind: 'css', css: ROWS_CSS }, { kind: 'path', css: 'main > div > div' }], count: 9, tag: 'div' }, key: { by: 'text' }, match: { input: 'todo' }, control: { candidates: [PLUS] } } },
      { n: 3, verb: 'fill', field: 'Quantity', value: '1', valueFrom: { input: 'qty' }, target: { candidates: [{ kind: 'testid', css: '#qty' }] } },
      { n: 4, verb: 'click', target: { text: 'Delete Now', candidates: [] },
        item: { list: { candidates: [{ kind: 'css', css: 'section > div.card' }], count: 2 }, key: { by: 'attr', attr: 'id' },
          match: { var: 'boards', field: 'id', where: [{ field: 'starred', op: 'isTrue' }] }, control: { candidates: [{ kind: 'role', role: 'button', name: 'Delete Now' }] } } }
    ],
    lastRun: null,
    ...over
  })

  test('a recording without inputs exports byte for byte as before', () => {
    const before = exporter.exportRecording(recording()).content
    assert.doesNotMatch(before, /sidekick:rows|skEachRow|skOneRow/)
  })

  test('the rows block, the loop, the destructure and the item step', () => {
    const out = exporter.exportRecording(withInputs())
    const c = out.content
    assert.match(c, /\/\/ ── sidekick:rows ──/)
    assert.ok(c.includes('const skRows = [\n  {\n    "todo": "Pack for the trip",\n    "qty": "1"\n  }\n]'), c)
    assert.match(c, /\/\/ ── end sidekick:rows ──/)
    assert.match(c, /for \(const skRow of skEachRow\(skRows, skInputs\)\) \{/)
    assert.match(c, /const \{ todo, qty, pin \} = skRow/)
    assert.match(c, /const skHit2 = await skOneRow\(page, '\.todos > div\.todo-row', \{ by: 'text' \}, todo\)/)
    assert.match(c, /await skHit2\.getByRole\('button', \{ name: 'plus' \}\)\.click\(\)/)
    assert.match(c, /\.fill\(String\(qty\)\)/)
    assert.match(c, /skOneRow\(page, 'section > div\.card', \{ by: 'attr', attr: 'id' \}, skPick\(boards, 'id', \(skEl\) => skHas\(skEl, 'starred'\) && skCompare\('isTrue', skPath\(skEl, 'starred'\)\), 'boards'\)\)/)
    assert.doesNotMatch(c, /1234/, 'a secret input never reaches the spec')
    assert.ok(out.envVars.includes('SIDEKICK_TODO') && out.envVars.includes('SIDEKICK_PIN'), out.envVars.join())
    assert.match(c, /Setting an input's env var \(SIDEKICK_TODO, …\) runs one row instead of skRows/)
    assert.match(c, /test\(`todos · \$\{skRow\.skTitle\} @sidekick-todos`, async/)
    assert.deepEqual(exporter.readRows(c), { rows: [{ todo: 'Pack for the trip', qty: '1' }] })
  })

  test('the proven list and control candidates win, as on replay', () => {
    const c = exporter.exportRecording(withInputs({ lastRun: { usedCandidates: { '2.list': { kind: 'path', css: 'main > div > div' }, '2.control': PLUS } } })).content
    assert.match(c, /skOneRow\(page, 'main > div > div'/)
  })

  test('quotes and punctuation survive the rows block and never reach the title literal (Review Focus 3)', () => {
    const value = 'Mop "Plus" \'n Bucket `${x}`'
    const c = exporter.exportRecording(withInputs(), { rows: [{ todo: value }, { todo: 'Trip packing list (3 bags)' }] }).content
    assert.deepEqual(exporter.readRows(c).rows, [{ todo: value }, { todo: 'Trip packing list (3 bags)' }])
    assert.ok(!c.includes(`test(\`todos · ${value}`), 'the value is never spliced into the title')
  })

  test('readRows: absent, broken, and wrong shapes', () => {
    assert.deepEqual(exporter.readRows('test(1)'), { absent: true })
    const broken = '// ── sidekick:rows ── x\nconst skRows = [\n  { "todo": "A" },\n]\n// ── end sidekick:rows ──\n'
    assert.ok(exporter.readRows(broken).error)
    assert.doesNotMatch(exporter.readRows(broken).error, /\n/, 'one line, for a 409 reason')
    assert.ok(exporter.readRows('// ── sidekick:rows ──\nconst skRows = {"a":"b"}\n// ── end sidekick:rows ──').error)
    assert.ok(exporter.readRows('// ── sidekick:rows ──\nconst skRows = [{"a":1}]\n// ── end sidekick:rows ──').error)
    assert.ok(exporter.readRows('// ── sidekick:rows ──\nconst skRows = [1]\n// ── end sidekick:rows ──').error)
    assert.deepEqual(exporter.readRows('// ── sidekick:rows ──\nconst skRows = []\n// ── end sidekick:rows ──'), { rows: [] })
  })

  // The emitted helpers, run in a vm as the spec would run them.
  const helpersOf = (content, env = {}) => {
    const start = content.indexOf('\n', content.indexOf("from '@playwright/test'"))
    const code = content.slice(start, content.indexOf('// ── sidekick:rows ──'))
    const sandbox = { process: { env }, Array, Object, String, JSON, Number, Error, RegExp, Map, Set }
    vm.runInNewContext(`${code}\nthis.skMatchRow = skMatchRow; this.skEachRow = skEachRow; this.skPick = typeof skPick === 'function' ? skPick : null`, sandbox)
    return sandbox
  }
  const INPUTS = [{ name: 'todo', env: 'SIDEKICK_TODO', default: 'D' }, { name: 'pin', env: 'SIDEKICK_PIN', secret: true }]

  test('skEachRow: rows over defaults, one row from the env (I14), secrets only from the env, unique titles', () => {
    const content = exporter.exportRecording(withInputs()).content
    const h = helpersOf(content)
    const two = h.skEachRow([{ todo: 'A' }, { todo: 'B' }], INPUTS)
    assert.deepEqual(two.map((r) => [r.todo, r.skTitle]), [['A', 'todo = A'], ['B', 'todo = B']])
    assert.deepEqual(h.skEachRow([{ todo: '' }], INPUTS).map((r) => [r.todo, r.skTitle]), [['D', 'defaults']])
    const fromEnv = helpersOf(content, { SIDEKICK_TODO: 'C' }).skEachRow([{ todo: 'A' }, { todo: 'B' }], INPUTS)
    assert.deepEqual(fromEnv.map((r) => r.todo), ['C'])
    const secretSet = helpersOf(content, { SIDEKICK_PIN: '9' }).skEachRow([{ todo: 'A' }, { todo: 'B' }], INPUTS)
    assert.equal(secretSet.length, 2, 'a secret input set in the environment does not narrow to one row')
    assert.equal(secretSet[0].pin, '9')
    const dup = h.skEachRow([{ todo: 'A' }, { todo: 'A' }], INPUTS)
    assert.deepEqual(dup.map((r) => r.skTitle), ['todo = A', 'todo = A (row 2)'])
    assert.equal(h.skEachRow([], INPUTS).length, 1, 'an emptied block still runs the defaults')
  })

  test('skPick mirrors firstWhere: the first passing item\'s field, or a throw saying why', () => {
    const h = helpersOf(exporter.exportRecording(withInputs()).content)
    const conditions = require('./conditions')
    const items = [{ starred: false, id: 'TASK-1' }, { id: 'TASK-3' }, { starred: true, id: 'TASK-2' }]
    const test = (x) => vm.runInNewContext('skHas(x, "starred") && skCompare("isTrue", skPath(x, "starred"))', { ...h, x })
    assert.equal(h.skPick(items, 'id', test, 'boards'), 'TASK-2')
    assert.equal(items[conditions.firstWhere(items, [{ field: 'starred', op: 'isTrue' }], new Map()).index].id, 'TASK-2')
    assert.throws(() => h.skPick([{ starred: false }], 'id', test, 'boards'), /boards: no item matches/)
    assert.throws(() => h.skPick([{ starred: true }], 'id', test, 'boards'), /boards has no id/)
    assert.throws(() => h.skPick('x', 'id', test, 'boards'), /boards is not a list/)
    assert.equal(h.skPick(items, 'id', () => true, 'boards'), 'TASK-1', 'no tests: the first item')
  })

  test('a template that ignores the rows block is refused', () => {
    const lazy = (rec, hh) => {
      const walked = hh.steps(rec, { goto: (p) => `  await page.goto('/${p}')` })
      return { filename: 'x.spec.ts', content: walked.lines.join('\n'), runCommand: '' }
    }
    assert.throws(() => exporter.exportRecording(withInputs(), { template: lazy }), /the export template predates inputs — it must emit walked\.rowsBlock and walked\.rowLoop/)
    assert.doesNotThrow(() => exporter.exportRecording(recording(), { template: lazy }))
  })

  test('steps() gives no inputs, rows block or loop for an old recording', () => {
    const walked = exporter.steps(recording(), { goto: (p) => p })
    assert.deepEqual(walked.inputs, [])
    assert.deepEqual(walked.rowsBlock, [])
    assert.deepEqual(walked.rowLoop, { open: '', close: '', title: '' })
  })
})

describe('readRows after a formatter (final review I1)', () => {
  const block = (body) => `// ── sidekick:rows ── x\nconst skRows = ${body}\n// ── end sidekick:rows ──\n`

  test('the literal Prettier writes is read back: bare keys, single quotes, escapes, comments', () => {
    const prettier = "[\n  {\n    todo: 'Pack for the trip',\n    qty: '1'\n  },\n  { todo: 'Mop \"Plus\" \\'n Bucket', 'odd key': \"a\\\\b\\u00e9\" } // QA's second row\n]"
    assert.deepEqual(exporter.readRows(block(prettier)), {
      rows: [{ todo: 'Pack for the trip', qty: '1' }, { todo: 'Mop "Plus" \'n Bucket', 'odd key': 'a\\bé' }]
    })
    assert.deepEqual(exporter.readRows(block('[]')), { rows: [] })
  })

  test('still not code: a trailing comma, a number, a call or a template literal is refused', () => {
    for (const bad of ["[{ todo: 'A' },]", "[{ todo: 'A', }]", '[{ todo: 1 }]', '[{ todo: f() }]', '[{ todo: `x` }]', "[{ todo: 'A' }] + 1", "[{ todo 'A' }]"]) {
      assert.ok(exporter.readRows(block(bad)).error, bad)
    }
  })
})

test('an item-targeted secret fill exports from the environment, never its literal (final review I4a)', () => {
  const rec = {
    id: 'r_9', name: 'pins', slug: 'pins', startUrl: '/en', inputs: [{ name: 'card', default: 'Visa' }],
    steps: [{ n: 1, verb: 'fill', field: 'password', value: 'hunter2SECRET', secret: true, target: { candidates: [] },
      item: { list: { candidates: [{ kind: 'css', css: 'div.row' }], count: 2 }, key: { by: 'text' }, match: { input: 'card' }, control: { candidates: [{ kind: 'testid', css: 'input.pw' }] } } }]
  }
  const out = exporter.exportRecording(rec)
  assert.doesNotMatch(out.content, /hunter2SECRET/)
  assert.match(out.content, /\.fill\(process\.env\.SIDEKICK_PASSWORD \|\| ''\)/)
  assert.ok(out.envVars.includes('SIDEKICK_PASSWORD'))
})

// Plan 19 (rulings 17 and 18): the saved rows go into the block, merged with QA's on a re-export, and a
// row key that names no input (M5) or a secret input stops the spec at collection.
describe('export with saved rows (Plan 19)', () => {
  const vm = require('vm')
  const PLUS = { kind: 'role', role: 'button', name: 'plus' }
  const todos = (over = {}) => ({
    id: 'r_3', name: 'todos', slug: 'todos', startUrl: '/en/app/todos',
    inputs: [{ name: 'todo', default: 'Pack for the trip' }, { name: 'qty', default: '1' }],
    steps: [
      { n: 1, verb: 'click', target: { text: '+', candidates: [PLUS] },
        item: { list: { candidates: [{ kind: 'css', css: 'div.row' }], count: 3, tag: 'div' }, key: { by: 'text' }, match: { input: 'todo' }, control: { candidates: [PLUS] } } },
      { n: 2, verb: 'fill', field: 'Quantity', value: '1', valueFrom: { input: 'qty' }, target: { candidates: [{ kind: 'testid', css: '#qty' }] } }
    ],
    lastRun: null,
    ...over
  })
  const helpersOf = (content, env = {}) => {
    const start = content.indexOf('\n', content.indexOf("from '@playwright/test'"))
    const code = content.slice(start, content.indexOf('// ── sidekick:rows ──'))
    const sandbox = { process: { env }, Array, Object, String, JSON, Number, Error, RegExp, Map, Set }
    vm.runInNewContext(`${code}\nthis.skEachRow = skEachRow`, sandbox)
    return sandbox
  }
  const INPUTS = [{ name: 'todo', env: 'SIDEKICK_TODO', default: 'D' }, { name: 'qty', env: 'SIDEKICK_QTY', default: '1' }]
  const WITH_SECRET = [...INPUTS, { name: 'pin', env: 'SIDEKICK_PIN', secret: true }]

  test('the saved rows are the block, one test each', () => {
    const rows = [{ todo: 'A' }, { todo: '' }, { todo: 'B', qty: '2' }]
    const content = exporter.exportRecording(todos({ rows })).content
    assert.deepEqual(exporter.readRows(content).rows, rows)
    const inputs = todos().inputs.map((input) => ({ ...input, env: exporter.envVarFor(input.name) }))
    assert.deepEqual(helpersOf(content).skEachRow(rows, inputs).map((r) => r.skTitle), ['todo = A', 'defaults', 'todo = B · qty = 2'])
  })

  test('given rows (an old block) still win over the saved ones', () => {
    const content = exporter.exportRecording(todos({ rows: [{ todo: 'A' }] }), { rows: [{ todo: 'X' }] }).content
    assert.deepEqual(exporter.readRows(content).rows, [{ todo: 'X' }])
  })

  test('mergeRows: QA\'s rows first, then each saved row no kept row already runs (Review Focus 4)', () => {
    const declared = [{ name: 'todo', default: 'Get milk' }]
    assert.deepEqual(exporter.mergeRows([{ todo: 'X' }, { todo: '' }], [{ todo: 'Get milk' }, { todo: 'B' }], declared),
      [{ todo: 'X' }, { todo: '' }, { todo: 'B' }])
    assert.deepEqual(exporter.mergeRows([], [{ todo: 'B' }], declared), [{ todo: 'B' }])
    assert.deepEqual(exporter.mergeRows([{ todo: 'B' }], [], declared), [{ todo: 'B' }])
    assert.deepEqual(exporter.mergeRows([{ todo: 'X' }], [{ todo: 'B' }, { todo: 'B' }], declared), [{ todo: 'X' }, { todo: 'B' }])
  })

  test('skEachRow refuses a key that names no input, and a secret input (M5)', () => {
    const h = helpersOf(exporter.exportRecording(todos()).content)
    assert.throws(() => h.skEachRow([{ tdo: 'x' }], INPUTS), { message: 'skRows row 1: no input called "tdo" — inputs: todo, qty' })
    assert.throws(() => h.skEachRow([{}, { pin: '9' }], WITH_SECRET), { message: 'skRows row 2: pin is a secret input — set SIDEKICK_PIN' })
    const fromEnv = helpersOf(exporter.exportRecording(todos()).content, { SIDEKICK_TODO: 'C' })
    assert.deepEqual(fromEnv.skEachRow([{ tdo: 'x' }], INPUTS).map((r) => r.todo), ['C'], 'the env row is built from known names; the block is not read')
  })
})
