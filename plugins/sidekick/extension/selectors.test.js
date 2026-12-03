// plugins/sidekick/extension/selectors.test.js
// selectors.js assigns to globalThis, so it loads into a scratch object with no browser involved —
// the same trick pick.test.js uses.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadSelectors() {
  const src = fs.readFileSync(path.join(__dirname, 'selectors.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_SELECTORS, 'selectors.js did not set DEV_CHAT_SELECTORS')
  return sandbox.DEV_CHAT_SELECTORS
}

// A DOM node is a handful of properties here. `children` and `parentElement` are wired by hand so a
// path can be walked without a browser.
function fakeEl({ tag = 'BUTTON', attrs = {}, id = '', text = '', children = [] } = {}) {
  const el = {
    tagName: tag,
    nodeType: 1,
    id,
    innerText: text,
    children,
    parentElement: null,
    getAttribute: (k) => (attrs[k] === undefined ? null : attrs[k])
  }
  for (const child of children) child.parentElement = el
  return el
}

// Only querySelectorAll is used, and only for a count.
const fakeDoc = (counts = {}, body = null) => ({
  body,
  querySelectorAll: (css) => ({ length: counts[css] === undefined ? 1 : counts[css] })
})

describe('selectors', () => {
  test('a testid produces the top candidate, marked unique when it matches one node', () => {
    const sel = loadSelectors()
    const el = fakeEl({ attrs: { 'data-testid': 'plus-button' }, text: 'Add' })
    const candidates = sel.candidatesFor(el, fakeDoc({ '[data-testid="plus-button"]': 1 }))
    assert.deepEqual(candidates[0], {
      kind: 'testid', css: '[data-testid="plus-button"]', unique: true
    })
  })

  test("the project's test-id attribute is the testid candidate, not data-testid", () => {
    const sandbox = { DEV_CHAT_SESSION_CONFIG: { testIdAttribute: 'data-qa' } }
    new Function('globalThis', fs.readFileSync(path.join(__dirname, 'selectors.js'), 'utf8'))(sandbox)
    const el = fakeEl({ attrs: { 'data-qa': 'pay', 'data-testid': 'other' }, text: 'Pay' })
    const candidates = sandbox.DEV_CHAT_SELECTORS.candidatesFor(el, fakeDoc({ '[data-qa="pay"]': 1 }))
    assert.deepEqual(candidates[0], { kind: 'testid', css: '[data-qa="pay"]', unique: true })
  })

  test('a testid matching several nodes is recorded as unique:false rather than dropped', () => {
    // Recording the ambiguity is what lets the report separate "the page changed" from "this
    // selector was never good". selector-rank demotes it; nothing here hides it.
    const sel = loadSelectors()
    const el = fakeEl({ attrs: { 'data-testid': 'tile' } })
    const candidates = sel.candidatesFor(el, fakeDoc({ '[data-testid="tile"]': 6 }))
    assert.equal(candidates[0].unique, false)
  })

  test('role and text candidates carry no `unique` field at all', () => {
    const sel = loadSelectors()
    const el = fakeEl({ text: 'Add' })
    const candidates = sel.candidatesFor(el, fakeDoc())
    const role = candidates.find((c) => c.kind === 'role')
    const text = candidates.find((c) => c.kind === 'text')
    assert.deepEqual(role, { kind: 'role', role: 'button', name: 'Add' })
    assert.deepEqual(text, { kind: 'text', text: 'Add' })
    assert.ok(!('unique' in role), 'role must not claim a uniqueness it never checked')
    assert.ok(!('unique' in text), 'text must not claim a uniqueness it never checked')
  })

  test('an explicit role attribute wins over the tag default', () => {
    const sel = loadSelectors()
    const el = fakeEl({ tag: 'DIV', attrs: { role: 'tab' }, text: 'Done' })
    assert.equal(sel.roleOf(el), 'tab')
  })

  test('input types map to their roles, and an unknown type falls back to textbox', () => {
    const sel = loadSelectors()
    assert.equal(sel.roleOf(fakeEl({ tag: 'INPUT', attrs: { type: 'checkbox' } })), 'checkbox')
    assert.equal(sel.roleOf(fakeEl({ tag: 'INPUT', attrs: { type: 'radio' } })), 'radio')
    assert.equal(sel.roleOf(fakeEl({ tag: 'INPUT', attrs: { type: 'email' } })), 'textbox')
    assert.equal(sel.roleOf(fakeEl({ tag: 'A' })), 'link')
    assert.equal(sel.roleOf(fakeEl({ tag: 'SELECT' })), 'combobox')
  })

  test('the accessible name prefers aria-label over inner text', () => {
    const sel = loadSelectors()
    const el = fakeEl({ attrs: { 'aria-label': 'Add milk' }, text: 'Add' })
    assert.equal(sel.nameOf(el), 'Add milk')
  })

  test('the accessible name is collapsed and clipped', () => {
    const sel = loadSelectors()
    const el = fakeEl({ text: `  Add   the\n todo  ${'x'.repeat(80)}` })
    const name = sel.nameOf(el)
    assert.ok(!name.includes('\n'), 'newlines must be collapsed')
    assert.ok(!name.includes('  '), 'runs of whitespace must be collapsed')
    assert.equal(name.length, sel.MAX_TEXT)
  })

  test('a path uses nth-of-type only where a tag repeats among its siblings', () => {
    const sel = loadSelectors()
    const first = fakeEl({ tag: 'BUTTON' })
    const second = fakeEl({ tag: 'BUTTON' })
    const only = fakeEl({ tag: 'SPAN' })
    const wrap = fakeEl({ tag: 'DIV', children: [first, second, only] })
    const body = fakeEl({ tag: 'BODY', children: [wrap] })
    const doc = fakeDoc({}, body)
    assert.equal(sel.pathFor(second, doc), 'div > button:nth-of-type(2)')
    assert.equal(sel.pathFor(only, doc), 'div > span')
  })

  test('a path stops at the body and never includes it', () => {
    const sel = loadSelectors()
    const el = fakeEl({ tag: 'BUTTON' })
    const body = fakeEl({ tag: 'BODY', children: [el] })
    assert.equal(sel.pathFor(el, fakeDoc({}, body)), 'button')
  })

  test('a broken selector engine yields a candidate with no uniqueness claim', () => {
    // A malformed id like `#2col` throws in querySelectorAll. Losing the candidate would be worse
    // than losing the count.
    const sel = loadSelectors()
    const el = fakeEl({ id: '2col' })
    const doc = { body: null, querySelectorAll: () => { throw new Error('bad selector') } }
    const idCandidate = sel.candidatesFor(el, doc).find((c) => c.kind === 'id')
    assert.equal(idCandidate.css, '#2col')
    assert.ok(!('unique' in idCandidate))
  })

  test('candidates come back in precedence order, testid through path', () => {
    const sel = loadSelectors()
    const el = fakeEl({ attrs: { 'data-testid': 'x' }, id: 'y', text: 'Add' })
    const body = fakeEl({ tag: 'BODY', children: [el] })
    const kinds = sel.candidatesFor(el, fakeDoc({}, body)).map((c) => c.kind)
    assert.deepEqual(kinds, ['testid', 'id', 'role', 'text', 'path'])
  })

  test('an element with nothing to name it still yields a path', () => {
    const sel = loadSelectors()
    const el = fakeEl({ tag: 'DIV' })
    const body = fakeEl({ tag: 'BODY', children: [el] })
    const candidates = sel.candidatesFor(el, fakeDoc({}, body))
    assert.deepEqual(candidates.map((c) => c.kind), ['path'])
  })

  test('candidatesFor tolerates a missing element', () => {
    assert.deepEqual(loadSelectors().candidatesFor(null, fakeDoc()), [])
  })

  test('fieldNameFor prefers the name attribute and falls back through label, id, placeholder', () => {
    const sel = loadSelectors()
    assert.equal(sel.fieldNameFor(fakeEl({ tag: 'INPUT', attrs: { name: 'cardNumber' } })), 'cardNumber')
    assert.equal(sel.fieldNameFor(fakeEl({ tag: 'INPUT', attrs: { 'aria-label': 'Card number' } })), 'Card number')
    assert.equal(sel.fieldNameFor(fakeEl({ tag: 'INPUT', id: 'cc-num' })), 'cc-num')
    assert.equal(sel.fieldNameFor(fakeEl({ tag: 'INPUT', attrs: { placeholder: 'MM/YY' } })), 'MM/YY')
    assert.equal(sel.fieldNameFor(fakeEl({ tag: 'INPUT' })), 'input')
  })

  describe('sameElement', () => {
    test('a matching testid identifies the same element even if everything else about it changed', () => {
      const sel = loadSelectors()
      const before = [
        { kind: 'testid', css: '[data-testid="cart-total"]', unique: true },
        { kind: 'text', text: 'old total' }
      ]
      const after = [
        { kind: 'testid', css: '[data-testid="cart-total"]', unique: true },
        { kind: 'text', text: 'new total, different text entirely' }
      ]
      assert.equal(sel.sameElement(before, after), true)
    })

    test('a matching id identifies the same element the same way a testid does', () => {
      const sel = loadSelectors()
      const before = [{ kind: 'id', css: '#reminder-code' }]
      const after = [{ kind: 'id', css: '#reminder-code' }, { kind: 'path', css: 'div > input:nth-of-type(2)' }]
      assert.equal(sel.sameElement(before, after), true)
    })

    test('two different testids are not the same element, even sharing a role and name', () => {
      const sel = loadSelectors()
      const a = [
        { kind: 'testid', css: '[data-testid="remove-line-1"]', unique: true },
        { kind: 'role', role: 'button', name: 'Remove' }
      ]
      const b = [
        { kind: 'testid', css: '[data-testid="remove-line-2"]', unique: true },
        { kind: 'role', role: 'button', name: 'Remove' }
      ]
      assert.equal(sel.sameElement(a, b), false,
        'a strong testid mismatch must not be overridden by a shared role/name')
    })

    test('with no testid or id on either side, falls back to role, text or path', () => {
      const sel = loadSelectors()
      const a = [{ kind: 'role', role: 'button', name: 'Add' }, { kind: 'path', css: 'div > button' }]
      const b = [{ kind: 'role', role: 'button', name: 'Add' }, { kind: 'path', css: 'section > button' }]
      assert.equal(sel.sameElement(a, b), true)
    })

    test('the documented false-positive risk: two untagged, identical rows read as one element', () => {
      // No testid or id on either side, and the same role/name/path — this is exactly the repeated
      // "Remove" button case the fallback cannot tell apart. Pinning it here as documentation of the
      // limitation, not as desired behaviour.
      const sel = loadSelectors()
      const rowOne = [{ kind: 'role', role: 'button', name: 'Remove' }, { kind: 'path', css: 'li:nth-of-type(1) > button' }]
      const rowTwoSamePosition = [{ kind: 'role', role: 'button', name: 'Remove' }, { kind: 'path', css: 'li:nth-of-type(1) > button' }]
      assert.equal(sel.sameElement(rowOne, rowTwoSamePosition), true)
    })

    test('unrelated elements with nothing in common are not the same', () => {
      const sel = loadSelectors()
      const a = [{ kind: 'role', role: 'button', name: 'Add' }, { kind: 'path', css: 'div > button' }]
      const b = [{ kind: 'role', role: 'link', name: 'Learn more' }, { kind: 'path', css: 'footer > a' }]
      assert.equal(sel.sameElement(a, b), false)
    })

    test('tolerates missing or empty candidate lists', () => {
      const sel = loadSelectors()
      assert.equal(sel.sameElement([], []), false)
      assert.equal(sel.sameElement(null, undefined), false)
    })
  })

  describe('checkpointsOn', () => {
    const total = [{ kind: 'testid', css: '[data-testid="cart-total"]', unique: true }]
    const other = [{ kind: 'testid', css: '[data-testid="cart-count"]', unique: true }]
    const steps = [
      { n: 1, verb: 'click', target: { candidates: total } },
      { n: 2, verb: 'checkpoint', label: 'total before', target: { candidates: total } },
      { n: 3, verb: 'click', target: { candidates: other } },
      { n: 4, verb: 'checkpoint', label: 'count changed', target: { candidates: other } },
      { n: 5, verb: 'checkpoint', label: 'total after', target: { candidates: total } }
    ]

    test('returns every checkpoint already on that element, in step order', () => {
      // The whole point of the feature: one element can carry several checks taken at different
      // moments in the flow, so this answers with all of them rather than the first.
      const found = loadSelectors().checkpointsOn(steps, total)
      assert.deepEqual(found.map((step) => step.n), [2, 5])
    })

    test('ignores steps on that element that are not checkpoints', () => {
      // Step 1 clicked the same element. A click is not a check and must never be offered for editing.
      const found = loadSelectors().checkpointsOn(steps, total)
      assert.ok(found.every((step) => step.verb === 'checkpoint'))
    })

    test('returns nothing for an element that has never been checked', () => {
      const fresh = [{ kind: 'testid', css: '[data-testid="reminder-code"]', unique: true }]
      assert.deepEqual(loadSelectors().checkpointsOn(steps, fresh), [])
    })

    test('finds a rule checkpoint whose then or otherwise checks that element', () => {
      const rule = [
        { n: 1, verb: 'checkpoint', label: 'fee shown', then: [{ subject: { kind: 'element', target: { candidates: total } }, kind: 'visible' }] },
        { n: 2, verb: 'checkpoint', label: 'fee gone', then: [{ subject: { kind: 'page' }, kind: 'urlContains', value: '/x' }],
          otherwise: [{ subject: { kind: 'element', target: { candidates: total } }, kind: 'notPresent' }] },
        { n: 3, verb: 'checkpoint', label: 'elsewhere', then: [{ subject: { kind: 'element', target: { candidates: other } }, kind: 'visible' }] },
        { n: 4, verb: 'checkpoint', label: 'vars only', then: [{ subject: { kind: 'var', name: 'a' }, kind: 'isTrue' }] }
      ]
      assert.deepEqual(loadSelectors().checkpointsOn(rule, total).map((step) => step.n), [1, 2])
    })

    test('tolerates a missing step list and steps with no target', () => {
      const sel = loadSelectors()
      assert.deepEqual(sel.checkpointsOn(null, total), [])
      assert.deepEqual(sel.checkpointsOn([{ n: 1, verb: 'checkpoint' }], total), [])
      assert.deepEqual(sel.checkpointsOn(steps, null), [])
    })
  })
})

// Names are clipped to MAX_TEXT, but replay matched text exactly — so a clipped name was a candidate
// that could never resolve, on any run. Live case: the "BEFORE YOU DELETE THIS LIST…" checkpoint, whose
// 60-character text candidate failed with "no selector resolved". A clipped name now says so.
describe('clipped names', () => {
  const LONG = 'BEFORE YOU DELETE THIS LIST All of its todos, reminders and shared links will be removed for everyone'

  test('a name longer than MAX_TEXT is marked prefix on its text candidate', () => {
    const sel = loadSelectors()
    const text = sel.candidatesFor(fakeEl({ tag: 'DIV', text: LONG }), fakeDoc()).find((c) => c.kind === 'text')
    assert.equal(text.text.length, sel.MAX_TEXT)
    assert.ok(LONG.startsWith(text.text))
    assert.equal(text.prefix, true)
  })

  test('a clipped role name is marked prefix too', () => {
    const sel = loadSelectors()
    const role = sel.candidatesFor(fakeEl({ tag: 'BUTTON', text: LONG }), fakeDoc()).find((c) => c.kind === 'role')
    assert.equal(role.prefix, true)
  })

  test('a name that fits carries no prefix key at all, so existing recordings compare unchanged', () => {
    const sel = loadSelectors()
    const out = sel.candidatesFor(fakeEl({ tag: 'BUTTON', text: 'Add' }), fakeDoc())
    for (const c of out) assert.ok(!('prefix' in c), `${c.kind} should not carry prefix`)
  })

  test('whitespace collapsing alone does not count as clipping', () => {
    const sel = loadSelectors()
    const text = sel.candidatesFor(fakeEl({ tag: 'DIV', text: '  Manage\n\n  Boards ' }), fakeDoc()).find((c) => c.kind === 'text')
    assert.equal(text.text, 'Manage Boards')
    assert.ok(!('prefix' in text))
  })
  test('checkpointsOn: a for-each check is "on" an element inside one of its cards (Plan 11)', () => {
    const sel = loadSelectors()
    const card = { contains: (el) => el === inside }
    const inside = fakeEl({ tag: 'SPAN', text: 'Starred' })
    const outside = fakeEl({ tag: 'SPAN', text: 'Header' })
    const doc = { querySelectorAll: (css) => (css === 'main > div.card' ? [card] : []) }
    const list = { n: 4, verb: 'checkpoint', label: 'boards', then: [],
      forEach: { list: { candidates: [{ kind: 'css', css: 'main > div.card' }] }, array: 'boards', pairBy: { field: 'name' } } }
    const candidates = sel.candidatesFor(inside, fakeDoc())
    assert.deepEqual(sel.checkpointsOn([list], candidates, { el: inside, doc }).map((s) => s.n), [4])
    assert.deepEqual(sel.checkpointsOn([list], candidates, { el: outside, doc }), [])
    assert.deepEqual(sel.checkpointsOn([list], candidates), [], 'never without the element')
    const broken = { querySelectorAll: () => { throw new Error('bad selector') } }
    assert.deepEqual(sel.checkpointsOn([list], candidates, { el: inside, doc: broken }), [])
  })
})
