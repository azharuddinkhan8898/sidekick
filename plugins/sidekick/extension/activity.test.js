// plugins/sidekick/extension/activity.test.js
// activity.js touches no DOM and assigns to globalThis, so it runs with no browser — same trick as
// pending.test.js, scroll.test.js, consent.test.js, capture.test.js and pick.test.js.
//
// What these pin is a set of reported UI failures, not hypotheticals: a feed whose rows all looked
// identical, a feed that vanished the moment it became useful to read, and rows that snapped shut
// under the reader because the panel rebuilds its markup several times a second.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadActivity() {
  const src = fs.readFileSync(path.join(__dirname, 'activity.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_ACTIVITY, 'activity.js did not set DEV_CHAT_ACTIVITY')
  return sandbox.DEV_CHAT_ACTIVITY
}

const { renderActivity, renderPastActivity, toggle, rowKey, listKey, hasBody } = loadActivity()

const entry = (over = {}) => ({ tool: 'Bash', target: 'npm test', count: 1, ...over })

describe('rows', () => {
  test('a row with no detail or result stays flat and un-expandable', () => {
    // Older hooks, and tools whose shape the summariser does not recognise, send tool+target only.
    // They must degrade to exactly the previous rendering rather than growing a caret that does
    // nothing when clicked.
    const html = renderActivity([entry()], { expanded: new Set() })
    assert.match(html, /class="actrow plain"/)
    assert.doesNotMatch(html, /data-toggle/)
    assert.doesNotMatch(html, /caret/)
  })

  test('a row with detail is expandable and renders IN and OUT when open', () => {
    const list = [entry({ detail: 'node --test bridge/', result: 'ok\n80 pass' })]
    const closed = renderActivity(list, { expanded: new Set() })
    assert.match(closed, /data-toggle="live#0"/)
    assert.match(closed, /aria-expanded="false"/)
    assert.doesNotMatch(closed, /class="act open"/)

    const open = renderActivity(list, { expanded: new Set(['live#0']) })
    assert.match(open, /class="act open"/)
    assert.match(open, /aria-expanded="true"/)
    assert.match(open, /<span class="lbl">IN<\/span><pre>node --test bridge\/<\/pre>/)
    assert.match(open, /<span class="lbl">OUT<\/span><pre>ok\n80 pass<\/pre>/)
  })

  test('only the sections that exist are rendered', () => {
    const onlyIn = renderActivity([entry({ detail: 'x' })], { expanded: new Set(['live#0']) })
    assert.match(onlyIn, />IN</)
    assert.doesNotMatch(onlyIn, />OUT</)

    const onlyOut = renderActivity([entry({ result: 'y' })], { expanded: new Set(['live#0']) })
    assert.match(onlyOut, />OUT</)
    assert.doesNotMatch(onlyOut, />IN</)
  })

  test('a repeat count is shown, a single call is not', () => {
    assert.match(renderActivity([entry({ count: 3 })], {}), /×3/)
    assert.doesNotMatch(renderActivity([entry({ count: 1 })], {}), /×/)
  })

  test('an empty feed renders nothing at all, not an empty list', () => {
    assert.equal(renderActivity([], {}), '')
    assert.equal(renderActivity(undefined, {}), '')
    assert.equal(renderActivity(null, {}), '')
  })

  // Tool output is arbitrary text from the machine — a grep hit in an HTML file, a React warning
  // quoting markup. Rendered into innerHTML unescaped it would execute inside the panel's shadow
  // root, which shares the page with an authenticated account.
  test('tool text is escaped, not interpreted', () => {
    const nasty = '<img src=x onerror="alert(1)">'
    const html = renderActivity([entry({ target: nasty, detail: nasty, result: nasty })], {
      expanded: new Set(['live#0'])
    })
    assert.doesNotMatch(html, /<img/)
    assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/)
  })
})

describe('scope keys', () => {
  // The panel replaces its whole body on every bridge event. Expansion therefore lives in a Set
  // keyed by these ids, and the ids have to distinguish the live turn's third step from some past
  // turn's third step — otherwise opening one opens the other.
  test('live rows and a past turn\'s rows do not collide', () => {
    assert.notEqual(rowKey('live', 2), rowKey('42-abcd', 2))
    assert.notEqual(listKey('42-abcd'), listKey('43-ef01'))
  })

  test('two past turns keep independent open state', () => {
    const expanded = new Set([listKey('42-abcd')])
    const first = renderPastActivity([entry({ detail: 'a' })], { scope: '42-abcd', expanded })
    const second = renderPastActivity([entry({ detail: 'b' })], { scope: '43-ef01', expanded })
    assert.match(first, /class="past open"/)
    assert.match(second, /class="past"/)
    assert.doesNotMatch(second, /class="past open"/)
  })
})

describe('a finished turn under its reply', () => {
  test('collapsed by default, and says how many steps', () => {
    const html = renderPastActivity([entry(), entry(), entry()], { scope: 'm1', expanded: new Set() })
    assert.match(html, /3 steps/)
    assert.doesNotMatch(html, /class="acts"/, 'the list itself is not rendered until opened')
  })

  test('one step is singular', () => {
    assert.match(renderPastActivity([entry()], { scope: 'm1', expanded: new Set() }), /1 step</)
  })

  test('opening it renders the rows', () => {
    const html = renderPastActivity([entry({ detail: 'x' })], {
      scope: 'm1', expanded: new Set([listKey('m1')])
    })
    assert.match(html, /class="past open"/)
    assert.match(html, /class="acts"/)
    assert.match(html, /data-toggle="m1#0"/)
  })

  test('a turn with no recorded activity renders nothing', () => {
    assert.equal(renderPastActivity([], { scope: 'm1', expanded: new Set() }), '')
    assert.equal(renderPastActivity(undefined, { scope: 'm1', expanded: new Set() }), '')
  })

  test('without a scope there is no stable key, so nothing is rendered', () => {
    // Rendering with an undefined scope would give every past turn the key "undefined$list" and
    // make them all open and close together.
    assert.equal(renderPastActivity([entry()], { expanded: new Set() }), '')
  })
})

describe('toggle', () => {
  test('flips membership and reports the new state', () => {
    const expanded = new Set()
    assert.equal(toggle(expanded, 'live#0'), true)
    assert.ok(expanded.has('live#0'))
    assert.equal(toggle(expanded, 'live#0'), false)
    assert.ok(!expanded.has('live#0'))
  })

  test('is a no-op on missing arguments rather than a throw', () => {
    assert.equal(toggle(null, 'k'), false)
    assert.equal(toggle(new Set(), ''), false)
    assert.equal(toggle(new Set(), undefined), false)
  })

  // The reason expansion is held outside the DOM at all.
  test('open rows survive a re-render', () => {
    const expanded = new Set()
    const list = [entry({ detail: 'first' })]
    toggle(expanded, rowKey('live', 0))
    assert.match(renderActivity(list, { expanded }), /class="act open"/)
    // A new tool call arrives and the whole feed is re-rendered from scratch.
    list.push(entry({ detail: 'second' }))
    const after = renderActivity(list, { expanded })
    assert.match(after, /class="act open"/)
    assert.match(after, /first/)
    assert.match(after, /second/)
  })
})

describe('hasBody', () => {
  test('is what decides whether a row can be opened', () => {
    assert.equal(hasBody(entry()), false)
    assert.equal(hasBody(entry({ detail: 'x' })), true)
    assert.equal(hasBody(entry({ result: 'y' })), true)
    assert.equal(hasBody(entry({ detail: '', result: '' })), false)
    assert.equal(hasBody(null), false)
  })
})
