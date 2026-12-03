// plugins/sidekick/extension/capture.test.js
// capture.js assigns to globalThis and takes `getComputedStyle` as an argument, so it runs against
// fake elements with no browser involved — same trick as pick.test.js.
//
// These three are what panel.js could not answer before: what the element's computed styles are,
// what is above it, and — when it is not on screen — which ancestor is responsible.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadCapture() {
  const src = fs.readFileSync(path.join(__dirname, 'capture.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_CAPTURE, 'capture.js did not set DEV_CHAT_CAPTURE')
  return sandbox.DEV_CHAT_CAPTURE
}

// A DOM element is a tag, some identity, a parent and a box. Anything more would be scaffolding the
// module never touches.
function el(tag, { id = '', classes = [], parent = null, box = { width: 10, height: 10 } } = {}) {
  return {
    tagName: tag.toUpperCase(),
    id,
    classList: classes,
    parentElement: parent,
    getBoundingClientRect: () => ({ x: 0, y: 0, ...box })
  }
}

// getComputedStyle stand-in: a map of element → declared properties, everything else defaulting the
// way a browser would.
function styler(map) {
  return (node) => {
    const own = map.get(node) || {}
    return { getPropertyValue: (prop) => (own[prop] === undefined ? '' : own[prop]) }
  }
}

describe('computed styles', () => {
  test('captures the properties the bridge knows how to render', () => {
    const cap = loadCapture()
    const node = el('div')
    const styles = cap.computedStylesOf(node, styler(new Map([[node, { display: 'flex', color: 'rgb(0, 0, 0)' }]])))

    assert.equal(styles.display, 'flex')
    assert.equal(styles.color, 'rgb(0, 0, 0)')
  })

  test('includes flex properties, which only mean anything under a flex display', () => {
    const cap = loadCapture()
    const node = el('div')
    const styles = cap.computedStylesOf(node, styler(new Map([[node, {
      display: 'flex', 'justify-content': 'space-between'
    }]])))

    assert.equal(styles['justify-content'], 'space-between',
      'the panel captures generously — the bridge decides what is worth rendering')
  })

  test('drops properties the page never set, rather than shipping empty strings', () => {
    const cap = loadCapture()
    const node = el('div')
    const styles = cap.computedStylesOf(node, styler(new Map([[node, { display: 'block' }]])))

    assert.equal(Object.prototype.hasOwnProperty.call(styles, 'z-index'), false)
  })

  test('a styler that throws yields no styles rather than losing the element', () => {
    const cap = loadCapture()
    const node = el('div')
    const boom = () => { throw new Error('detached node') }
    assert.doesNotThrow(() => cap.computedStylesOf(node, boom))
    assert.equal(cap.computedStylesOf(node, boom), undefined)
  })
})

describe('ancestors', () => {
  test('walks up recording tag, id and classes', () => {
    const cap = loadCapture()
    const root = el('main', { id: 'app' })
    const mid = el('div', { classes: ['board-grid'], parent: root })
    const leaf = el('span', { parent: mid })

    const chain = cap.ancestorsOf(leaf, styler(new Map()))

    assert.equal(chain.length, 2, 'the element itself is not its own ancestor')
    assert.equal(chain[0].tag, 'div')
    assert.deepEqual(chain[0].classes, ['board-grid'])
    assert.equal(chain[1].id, 'app')
  })

  test('stops at a bounded depth so a deep tree cannot blow up the payload', () => {
    const cap = loadCapture()
    let node = el('body')
    for (let i = 0; i < 40; i += 1) node = el('div', { parent: node })

    assert.ok(cap.ancestorsOf(node, styler(new Map())).length <= cap.MAX_ANCESTORS)
  })
})

describe('visibility', () => {
  test('an element with a box and no hiding styles is visible', () => {
    const cap = loadCapture()
    const node = el('div')
    assert.deepEqual(cap.visibilityOf(node, styler(new Map())), { visible: true })
  })

  test('names the ancestor responsible for hiding it', () => {
    const cap = loadCapture()
    const hidden = el('div', { classes: ['board-grid'] })
    const leaf = el('span', { parent: hidden, box: { width: 0, height: 0 } })
    const styles = styler(new Map([[hidden, { display: 'none' }]]))

    const verdict = cap.visibilityOf(leaf, styles)

    assert.equal(verdict.visible, false)
    assert.match(verdict.reason, /div\.board-grid/,
      '"it is not showing" is useless without which node to go and look at')
    assert.match(verdict.reason, /display:\s*none/)
  })

  test('reports the element itself when it is the one hiding', () => {
    const cap = loadCapture()
    const node = el('div', { box: { width: 0, height: 0 } })
    const verdict = cap.visibilityOf(node, styler(new Map([[node, { visibility: 'hidden' }]])))

    assert.equal(verdict.visible, false)
    assert.match(verdict.reason, /visibility:\s*hidden/)
  })

  test('a zero-size element with no hiding style still reports why it looks absent', () => {
    const cap = loadCapture()
    const node = el('div', { box: { width: 0, height: 0 } })
    const verdict = cap.visibilityOf(node, styler(new Map()))

    assert.equal(verdict.visible, false)
    assert.match(verdict.reason, /zero/)
  })
})

// The picker cannot reach into an iframe — the frame consumes the pointer events, so the parent
// document never sees the mousemove, and content scripts are all_frames:false by design. Listing the
// frames from the parent answers the question the picker cannot.
describe('iframe inventory', () => {
  test('lists frames from the parent document — no cross-origin access needed', () => {
    const { iframesOf } = loadCapture()
    const doc = {
      querySelectorAll: () => ([
        {
          getAttribute: (k) => ({ src: 'https://app.todoapp.test/chat?lang=en', id: 'chat', name: '' }[k]),
          getBoundingClientRect: () => ({ width: 420, height: 640 })
        }
      ])
    }
    assert.deepEqual(iframesOf(doc), [
      { src: 'https://app.todoapp.test/chat?lang=en', id: 'chat', name: '', w: 420, h: 640 }
    ])
  })

  test('a page with no frames reports nothing, not an empty array', () => {
    const { iframesOf } = loadCapture()
    assert.equal(iframesOf({ querySelectorAll: () => [] }), undefined)
  })

  test('a document that throws is survivable', () => {
    const { iframesOf } = loadCapture()
    assert.equal(iframesOf({ querySelectorAll: () => { throw new Error('nope') } }), undefined)
  })

  test('a frame with no src is listed rather than skipped — an empty src is itself the bug', () => {
    const { iframesOf } = loadCapture()
    const frames = iframesOf({
      querySelectorAll: () => ([{ getAttribute: () => null, getBoundingClientRect: () => ({ width: 0, height: 0 }) }])
    })
    assert.deepEqual(frames, [{ src: '', id: '', name: '', w: 0, h: 0 }])
  })

  test('a page full of frames is capped', () => {
    const { iframesOf } = loadCapture()
    const one = { getAttribute: () => 'x', getBoundingClientRect: () => ({ width: 1, height: 1 }) }
    assert.equal(iframesOf({ querySelectorAll: () => new Array(40).fill(one) }).length, 10)
  })
})

describe('test ids follow the project\'s attribute', () => {
  const el = (attrs, extra = {}) => ({ getAttribute: (n) => (n in attrs ? attrs[n] : null), ...extra })

  test('testIdOf reads the configured attribute only', () => {
    const cap = loadCapture()
    assert.equal(cap.testIdOf(el({ 'data-qa': 'pay' }), 'data-qa'), 'pay')
    assert.equal(cap.testIdOf(el({ 'data-testid': 'pay' }), 'data-qa'), '')
    assert.equal(cap.testIdOf(el({}), 'data-testid'), '')
  })

  test('selectorFor prefers the configured test id, then the id, then a short tag path', () => {
    const cap = loadCapture()
    assert.equal(cap.selectorFor(el({ 'data-qa': 'pay' }), 'data-qa'), '[data-qa="pay"]')
    assert.equal(cap.selectorFor(el({}, { id: 'main' }), 'data-qa'), '#main')
  })
})

describe('lang', () => {
  test('<html lang> wins, then a locale path segment, then nothing', () => {
    const cap = loadCapture()
    assert.equal(cap.langOf({ docLang: 'de-DE', pathname: '/en/app' }), 'de-DE')
    assert.equal(cap.langOf({ docLang: '', pathname: '/de/app' }), 'de')
    assert.equal(cap.langOf({ docLang: '  ', pathname: '/app' }), '')
  })
})

describe('the probe result, forwarded', () => {
  test('reactOf forwards everything the bridge reads — hooks included — and normalises the source', () => {
    const cap = loadCapture()
    const react = cap.reactOf({
      available: true, stack: ['A'], props: { p: 1 }, hooks: ['<arr:0>'], contexts: [{}],
      source: { fileName: '/r/app/src/A.js', lineNumber: 4, columnNumber: 9, via: 'debugSource' },
      extra: { x: { scope: 'element', value: 1 } }
    })
    assert.deepEqual(react, {
      available: true, stack: ['A'], props: { p: 1 }, hooks: ['<arr:0>'],
      source: { file: '/r/app/src/A.js', line: 4, col: 9, via: 'debugSource' }
    })
  })

  test('reactOf of an empty probe is the same shape as today', () => {
    const cap = loadCapture()
    assert.deepEqual(cap.reactOf({ available: false, stack: [], source: null }), { available: false, stack: [], source: null })
  })

  test('reactOf keeps a Server Component source marked', () => {
    const cap = loadCapture()
    const react = cap.reactOf({ available: true, stack: [], source: { via: 'debugStack', fileName: 'file:///p/.next/x.js', lineNumber: 145, columnNumber: 270, server: true } })
    assert.deepEqual(react.source, { file: 'file:///p/.next/x.js', line: 145, col: 270, via: 'debugStack', server: true })
  })

  test('extrasOf splits contributions by scope', () => {
    const cap = loadCapture()
    const flags = { scope: 'page', redactKeys: false, value: { on: true } }
    const row = { scope: 'element', redactKeys: true, value: 3 }
    assert.deepEqual(cap.extrasOf({ extra: { flags, row } }), { page: { flags }, element: { row } })
    assert.deepEqual(cap.extrasOf({}), { page: {}, element: {} })
  })
})

describe('the build story and the page-extra cache', () => {
  test("nextBuild: a pick outside React's tree keeps the page's build; any other pick replaces it", () => {
    const cap = loadCapture()
    const before = { react: true, via: 'debugStack', framework: { name: 'Next.js' } }
    assert.equal(cap.nextBuild(before, { available: false, outside: true, stack: [], source: null }), before)
    assert.equal(cap.nextBuild(null, { available: false, outside: true }), null)
    assert.deepEqual(cap.nextBuild(before, { available: false, stack: [], source: null }), { react: false, via: '' }, 'no React on the page: said as today')
    assert.deepEqual(cap.nextBuild(before, { available: true, source: { via: 'debugSource' } }), { react: true, via: 'debugSource' })
  })

  test('buildOf carries the framework; reactOf leaves it off the element', () => {
    const cap = loadCapture()
    const framework = { name: 'Next.js', version: '16.2.9', router: 'App Router', bundler: 'Turbopack' }
    assert.deepEqual(cap.buildOf({ available: true, source: { via: 'debugStack' }, framework }), { react: true, via: 'debugStack', framework })
    assert.equal(cap.reactOf({ available: true, stack: [], source: null, framework }).framework, undefined)
  })

  test('buildOf names the rung, and says a React 19 dev build was seen even when no rung was reached', () => {
    const cap = loadCapture()
    assert.deepEqual(cap.buildOf({ available: true, source: { via: 'debugSource' } }), { react: true, via: 'debugSource' })
    assert.deepEqual(cap.buildOf({ available: true, source: null, debugStackSeen: true }), { react: true, via: '', devStack: true })
    assert.deepEqual(cap.buildOf({ available: false, source: null }), { react: false, via: '' })
  })

  test('nextPageExtra merges page-scope values, and forgets them when a pick dropped its contributions', () => {
    const cap = loadCapture()
    const flags = { scope: 'page', value: 1 }
    const row = { scope: 'page', value: 2 }
    assert.deepEqual(cap.nextPageExtra(null, { extra: { flags } }), { flags })
    assert.deepEqual(cap.nextPageExtra({ flags }, { extra: { row } }), { flags, row })
    assert.equal(cap.nextPageExtra({ flags }, { extraDropped: 'DataCloneError' }), null, 'stale values must not pass for current ones')
    assert.deepEqual(cap.nextPageExtra({ flags }, {}), { flags })
  })
})

// Spec §15's strict-CSP fixture: `style-src 'self'` refuses a <style> element, even in a shadow root. A
// constructed sheet is not subject to style-src, so it goes first.
describe('applyStyles', () => {
  const capture = loadCapture()
  const fakeRoot = () => ({ adoptedStyleSheets: [], children: [], appendChild (el) { this.children.push(el) } })
  const fakeDoc = { createElement: (tag) => ({ tag, textContent: '' }) }
  class Sheet { replaceSync (css) { this.css = css } }

  test('adopts a constructed sheet when the engine has one', () => {
    const root = fakeRoot()
    assert.equal(capture.applyStyles(root, '.a{}', { Sheet, doc: fakeDoc }), 'adopted')
    assert.equal(root.adoptedStyleSheets[0].css, '.a{}')
    assert.equal(root.children.length, 0)
  })

  test('falls back to <style> without one, or when adopting throws', () => {
    const root = fakeRoot()
    assert.equal(capture.applyStyles(root, '.a{}', { Sheet: null, doc: fakeDoc }), 'style')
    assert.deepEqual(root.children, [{ tag: 'style', textContent: '.a{}' }])
    class Broken { replaceSync () { throw new Error('nope') } }
    const other = fakeRoot()
    assert.equal(capture.applyStyles(other, '.b{}', { Sheet: Broken, doc: fakeDoc }), 'style')
  })
})

describe('keepAttached (spec §17.2 item 1)', () => {
  // A host, an <html> that records appends, a fake MutationObserver whose callback the test fires, a frame
  // queue the test flushes, and a clock.
  function world() {
    const appended = []
    const frames = []
    const warnings = []
    const host = { isConnected: true }
    const html = { appendChild (node) { appended.push([this, node]); node.isConnected = true } }
    const doc = { documentElement: html }
    let observer = null
    class Observer {
      constructor (cb) { this.cb = cb; this.targets = []; observer = this }
      observe (target, opts) { this.targets.push([target, opts]) }
      disconnect () { this.disconnected = true }
    }
    let t = 0
    const w = {
      appended, frames, warnings, host, html, doc,
      get observer () { return observer },
      remove () { host.isConnected = false; observer.cb([]) },
      flush () { while (frames.length) frames.shift()() },
      at (ms) { t = ms }
    }
    w.handle = loadCapture().keepAttached(host, {
      doc, Observer, schedule: (fn) => frames.push(fn), now: () => t,
      warn: (m) => warnings.push(m), onReattach: (n) => { w.lastCount = n }
    })
    return w
  }

  test("watches <html>'s children and the document's own", () => {
    const w = world()
    assert.deepEqual(w.observer.targets.map(([target, opts]) => [target === w.doc ? 'doc' : target === w.html ? 'html' : '?', opts]),
      [['doc', { childList: true }], ['html', { childList: true }]])
  })

  test('a removed host goes back on the next frame — the same element, into <html>', () => {
    const w = world()
    w.remove()
    assert.equal(w.appended.length, 0, 'not synchronously: on the next animation frame')
    w.flush()
    assert.equal(w.appended.length, 1)
    assert.equal(w.appended[0][0], w.html)
    assert.equal(w.appended[0][1], w.host)
    assert.equal(w.lastCount, 1)
  })

  test('a mutation that leaves the host attached does nothing; two removals before a frame re-attach once', () => {
    const w = world()
    w.observer.cb([])
    assert.equal(w.frames.length, 0)
    w.host.isConnected = false
    w.observer.cb([])
    w.observer.cb([])
    w.flush()
    assert.equal(w.appended.length, 1)
  })

  test('past 5 re-attaches in 10 s it stops, says so once, and lets go', () => {
    const w = world()
    for (let i = 0; i < 5; i += 1) { w.at(i * 1000); w.remove(); w.flush() }
    assert.equal(w.appended.length, 5)
    w.at(5000); w.remove(); w.flush()
    assert.equal(w.appended.length, 5, 'the sixth inside the window is not re-attached')
    assert.deepEqual(w.warnings, ['[sidekick] the page keeps removing the panel — stopped re-attaching'])
    assert.equal(w.observer.disconnected, true)
    w.observer.cb([]); w.flush()
    assert.equal(w.warnings.length, 1, 'said once')
  })

  test('the window slides: removals spread out over time keep coming back', () => {
    const w = world()
    for (let i = 0; i < 12; i += 1) { w.at(i * 2500); w.remove(); w.flush() }
    assert.equal(w.appended.length, 12)
    assert.deepEqual(w.warnings, [])
  })

  test('a replaced <html> is followed: watched, and the host goes into the new one', () => {
    const w = world()
    const html2 = { appendChild (node) { w.appended.push([this, node]); node.isConnected = true } }
    w.doc.documentElement = html2
    w.remove()
    w.flush()
    assert.equal(w.appended[0][0], html2)
    assert.ok(w.observer.targets.some(([target]) => target === html2), 'the new <html> is watched')
  })
})
