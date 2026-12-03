// plugins/sidekick/extension/probe.test.js
// probe.js runs in the page's MAIN world and reads React fibers, so the only things it needs from a
// browser are `window`, `document` and `CSS`. Handing it fakes for those three runs the real file
// with no browser involved — the same idea as pick.test.js, one level up.
//
// The fiber shapes below are the ones React 17 actually produces: `return` walks up, `memoizedProps`
// holds a component's props, and a context provider keeps its value on `memoizedProps.value`.
'use strict'
const { test, describe: suite } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

// `win` and `doc` are the page's window and document, stubbed per test. They are mutated, not copied, so a
// test can put a throwing getter on them first.
function loadProbe({ win = {}, doc = {} } = {}) {
  const src = fs.readFileSync(path.join(__dirname, 'probe.js'), 'utf8')
  if (!win.addEventListener) win.addEventListener = () => {}
  if (!win.postMessage) win.postMessage = () => {}
  // plain.js first, as the manifest loads it: contributions are flattened through it.
  new Function('globalThis', fs.readFileSync(path.join(__dirname, 'plain.js'), 'utf8'))(win)
  if (!doc.querySelector) doc.querySelector = () => null
  const css = { escape: (s) => s }
  new Function('window', 'document', 'CSS', src)(win, doc, css)
  assert.ok(win.DEV_CHAT_PROBE, 'probe.js did not expose DEV_CHAT_PROBE')
  return win.DEV_CHAT_PROBE
}

// Builds a fiber chain and hangs the leaf off a DOM-ish node, the way React does. chain[0] is the
// leaf; each later entry is its parent, reached through `return`.
function nodeWithFibers(chain) {
  const fibers = chain.map((spec) => ({ ...spec, return: null }))
  fibers.forEach((f, i) => { f.return = fibers[i + 1] || null })
  return { __reactFiber$abc123: fibers[0] }
}

const comp = (name, props = {}, extra = {}) => ({
  type: Object.assign(function () {}, { displayName: name }),
  memoizedProps: props,
  ...extra
})

suite('props capture', () => {
  test('returns the props of the nearest component fiber', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: { className: 'x' } },
      comp('TodoCard', { boardId: 'TASK-50', pinnedBoard: false })
    ])

    const { props } = probe.describe(node)

    assert.equal(props.boardId, 'TASK-50')
    assert.equal(props.pinnedBoard, false)
  })

  test('summarises values that would blow up the payload', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      comp('TodoCard', {
        content: { a: 1, b: 2, c: 3 },
        items: [1, 2, 3, 4],
        onClick: () => {},
        children: 'should not be here',
        label: 'x'.repeat(500)
      })
    ])

    const { props } = probe.describe(node)

    assert.match(props.content, /obj:3 keys/)
    assert.match(props.items, /arr:4/)
    assert.match(props.onClick, /fn/)
    assert.equal(props.children, undefined,
      'children is the whole subtree — it is what outerHTML is for, and it dwarfs everything else')
    assert.ok(props.label.length < 500, 'a long string must be clipped, not carried whole')
  })

  test('reports no props when React is a production build with no fiber', () => {
    const probe = loadProbe()
    const result = probe.describe({})
    assert.equal(result.available, false)
    assert.equal(result.props, undefined)
  })
})

suite('existing behaviour still holds', () => {
  test('still reports the component stack and nearest debug source', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {}, _debugSource: { fileName: '/repo/app/src/TodoCard.js', lineNumber: 42 } },
      comp('TodoCard', {}),
      comp('TodoList', {})
    ])

    const result = probe.describe(node)

    assert.deepEqual(result.stack, ['TodoCard', 'TodoList'])
    assert.equal(result.source.lineNumber, 42)
    assert.equal(result.available, true)
  })
})

suite('reaching providers on a real tree', () => {
  // On a typical app the component stack for a deep
  // element is ~8 names, but the fiber chain beneath those names is far longer — host elements,
  // styled-components wrappers and loadable boundaries all count. MAX_DEPTH bounds the *stack* walk
  // at 24 fibers, which is plenty for names and nowhere near enough to reach the top-level context
  // providers where an app keeps its state. So the provider walk needs its own, much larger budget.
  test('reaches a provider far above the stack-walk depth', () => {
    const probe = loadProbe()
    const filler = Array.from({ length: 60 }, () => ({ type: 'div', memoizedProps: {} }))
    const node = nodeWithFibers([
      { type: 'span', memoizedProps: {} },
      ...filler,
      comp('SettingsProvider', { value: { settings: { featureFlags: { darkMode: true } } } })
    ])

    let seen
    probe.contribute('ctx', { collect: ({ contextValues }) => { seen = contextValues } })
    const { contexts } = probe.describe(node)

    assert.ok(contexts && contexts.some((c) => c.provider === 'SettingsProvider'),
      'a provider 60 fibers up is completely ordinary')
    assert.deepEqual(seen, [{ settings: { featureFlags: { darkMode: true } } }],
      'and its value reaches the contributors')
  })

  test('the provider walk is still bounded', () => {
    const probe = loadProbe()
    const filler = Array.from({ length: 5000 }, () => ({ type: 'div', memoizedProps: {} }))
    const node = nodeWithFibers([{ type: 'span', memoizedProps: {} }, ...filler])

    assert.doesNotThrow(() => probe.describe(node))
    assert.equal(probe.describe(node).contexts, undefined)
  })
})

suite('context providers', () => {
  test('enumerates providers above the element by name and keys', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      comp('UserProvider', { value: { user: { a: 1 }, loading: false } }),
      comp('TodosProvider', { value: { todos: [1, 2, 3] } })
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts.length, 2)
    assert.equal(contexts[0].provider, 'UserProvider')
    assert.deepEqual(contexts[0].keys, ['user', 'loading'])
    assert.match(contexts[1].shapes.todos, /arr:3/)
  })

  // In a typical app, the fiber holding `.value` is the raw `Context.Provider` element, and most
  // contexts never set `.displayName` on it — every provider came back `(anonymous)` before this
  // fallback existed. The name a human would recognise
  // (`UserProvider`, `SettingsProvider`, ...) belongs to whatever rendered that
  // `<Context.Provider value={...}>` JSX, which is one fiber further up the chain (`.return`) — not
  // the provider fiber itself. `comp()` puts the name and the value on the same fake fiber, which is
  // why the fixture above never needed this fallback; this one mirrors the real shape instead.
  test('falls back to the wrapping component\'s name when the provider fiber itself is anonymous', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      // the raw Context.Provider fiber: carries the value, but — like most providers —
      // no name of its own
      { type: {}, memoizedProps: { value: { user: { a: 1 } } } },
      // the component the app actually authored, one fiber up: this is what rendered the provider
      comp('UserProvider', {})
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].provider, 'UserProvider')
  })

  // react-router's own history context is the one real provider that does not fit the pattern above
  // — its wrapping fiber is unnamed too — but it names itself directly on the context object
  // (`_context.displayName`), confirmed live (`Router-History`). That is the last fallback tried.
  test('falls back to the context object\'s own displayName when the wrapper is also anonymous', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      {
        type: { _context: { displayName: 'Router-History' } },
        memoizedProps: { value: { length: 3, action: 'PUSH' } }
      },
      { type: {}, memoizedProps: {} } // the wrapper is anonymous too, same as the real Router internals
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts[0].provider, 'Router-History')
  })

  // `React.memo` is the one wrapper `displayName` never unwrapped, and it is the single case where
  // the `.return` fallback fabricates a name instead of merely failing to find one. A memo fiber's
  // `type` is `{ $$typeof: Symbol.for('react.memo'), type: Component }` — the authored component
  // hides under `.type`, not under `.render` (that is forwardRef, which was already handled). So a
  // memo'd component resolved to null and inherited its PARENT's name.
  //
  // That matters because `describeProvider` matches any fiber with an object-typed `value` prop by
  // design, so a memo'd `<Select value={{ id, label }}>` is a candidate — and it was being reported
  // as its parent, e.g. `AddressForm`, a component that provides no context whatsoever. Verified
  // against the real file before the fix:
  //   memo-with-value -> [{"provider":"AddressForm","keys":["id","label"],...}]
  // Pre-fallback this read `(anonymous)`, which was obviously junk. A plausible-but-wrong name is
  // strictly worse than an obviously-useless one: nobody double-checks a name that looks right.
  test('a memo-wrapped component is named after itself, never after its parent', () => {
    const probe = loadProbe()
    const Select = function Select() {}
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      // the real React 17 memo shape — the component is one level down, under `.type`
      {
        type: { $$typeof: Symbol.for('react.memo'), type: Select },
        memoizedProps: { value: { id: 'a1', label: 'Home' } }
      },
      comp('AddressForm', {})
    ])

    const { contexts, stack } = probe.describe(node)

    assert.equal(contexts[0].provider, 'Select',
      'a memo-wrapped Select must not be attributed to the innocent component above it')
    assert.ok(stack.includes('Select'),
      'unwrapping memo also restores the component stack entry it used to swallow')
  })

  // A one-level unwrap is not enough to close the fabrication, because the wrappers nest:
  // `memo(forwardRef(Select))` is ordinary in component libraries (styled-components and several
  // UI kit components produce exactly this), and its name sits two levels down — under
  // `.type.render`, which neither the forwardRef branch nor a single memo unwrap reaches. Left
  // alone, that shape produces the same plausible lie this whole section exists to remove.
  test('a memo(forwardRef(X)) is still named after itself, not after its parent', () => {
    const probe = loadProbe()
    const Select = function Select() {}
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      {
        type: {
          $$typeof: Symbol.for('react.memo'),
          type: { $$typeof: Symbol.for('react.forward_ref'), render: Select }
        },
        memoizedProps: { value: { id: 'a1', label: 'Home' } }
      },
      comp('AddressForm', {})
    ])

    assert.equal(probe.describe(node).contexts[0].provider, 'Select')
  })

  // The unwrap must stay bounded: a self-referential type is not something React produces, but this
  // code reads page-supplied objects and must not hang or blow the stack on a hostile one.
  test('the wrapper unwrap is bounded and survives a self-referential type', () => {
    const probe = loadProbe()
    const cyclic = { $$typeof: Symbol.for('react.memo') }
    cyclic.type = cyclic
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      { type: cyclic, memoizedProps: { value: { k: 1 } } }
    ])

    assert.doesNotThrow(() => probe.describe(node))
    assert.equal(probe.describe(node).contexts[0].provider, '(anonymous)')
  })

  // Honesty net: if a future provider shape defeats every fallback, the field must say so plainly
  // rather than fabricate a name — `(anonymous)` costs nothing and does not leak anything, unlike a
  // guessed name would.
  test('reports (anonymous) rather than guessing when no name is reachable at all', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      { type: {}, memoizedProps: { value: { k: 1 } } } // no name on this fiber, its parent, or its context
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts[0].provider, '(anonymous)')
  })

  // The `.return` fallback has a second cost: when a wrapper component itself takes `value` as a
  // prop and forwards it, BOTH fibers match describeProvider and both now resolve to the same name,
  // producing two byte-identical entries that read as two distinct stores holding the same state —
  // and burning two of the 25 MAX_CONTEXTS slots the outermost providers are competing for.
  //
  // A common pattern, not a hypothetical one: a helper context written as
  // `({ children, value }) => <BaseFiltersContext.Provider value={value}>{children}</BaseFiltersContext.Provider>`,
  // rendered as `<FiltersContext value={{ boards, updateFilter, ... }}>` from a page component.
  test('a wrapper that forwards its own `value` prop is not reported twice', () => {
    const probe = loadProbe()
    const value = { boards: [1, 2, 3], updateFilter: () => {} }
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      // BaseFiltersContext.Provider: anonymous, so it takes its name from `.return` below
      { type: {}, memoizedProps: { value } },
      // FiltersContext, the wrapper: same name, and — the load-bearing part — the *same object*
      comp('FiltersContext', { value })
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts.length, 1, 'the wrapper and the provider it renders are one store, not two')
    assert.equal(contexts[0].provider, 'FiltersContext')
  })

  // The constraint that makes the de-dup non-trivial. Live output legitimately contains `Router`
  // twice — two genuine <Router> instances, each rendering its own context value — and collapsing
  // those would delete real information. Reference identity is what separates the two cases: the
  // wrapper above forwards the *same* object, whereas these hold different ones. Name equality
  // alone would be wrong here.
  test('two same-named providers holding DIFFERENT values are both kept', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      { type: {}, memoizedProps: { value: { location: { pathname: '/inner' }, match: {} } } },
      comp('Router', {}),
      { type: {}, memoizedProps: { value: { location: { pathname: '/outer' }, match: {} } } },
      comp('Router', {})
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts.length, 2, 'two real Routers are two real providers — de-dup must not eat one')
    assert.deepEqual(contexts.map((c) => c.provider), ['Router', 'Router'])
  })

  test('SHAPE ONLY — a provider string value never reaches the output', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      comp('ProfileProvider', { value: { nickname: 'SUPERSECRETNICKNAME', count: 3 } })
    ])

    const { contexts } = probe.describe(node)

    assert.doesNotMatch(JSON.stringify(contexts), /SUPERSECRETNICKNAME/,
      'this section answers "is the store populated", never "what is in it" — relaxing this ' +
      'turns a debugging aid into a customer-data extraction tool')
    // The regex-absence check above would stay green for a truncating preview too — 'x'.slice(0, 8)
    // never matches the full-string pattern, so a well-meant "show the first few chars" change would
    // ship undetected. Pinning the exact output format catches that: nothing but a length marker is
    // an acceptable shape for a string, ever.
    assert.equal(contexts[0].shapes.nickname, '<str:19>')
  })

  test('booleans and numbers survive, because they are the answer to "is it on"', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      comp('AppProvider', { value: { loading: false, retries: 2 } })
    ])

    const { shapes } = probe.describe(node).contexts[0]
    assert.equal(shapes.loading, false)
    assert.equal(shapes.retries, 2)
  })

  test('is bounded and absent when there are no providers', () => {
    const probe = loadProbe()
    const many = Array.from({ length: 60 }, (_, i) => comp(`P${i}`, { value: { k: i } }))
    const node = nodeWithFibers([{ type: 'div', memoizedProps: {} }, ...many])
    // Pinned to the exact bound, not "<= 25" — an implementation capped at 1 would also satisfy "<=
    // 25" and this test would never notice.
    assert.equal(probe.describe(node).contexts.length, 25)

    const bare = nodeWithFibers([{ type: 'div', memoizedProps: {} }, comp('Plain', {})])
    assert.equal(probe.describe(bare).contexts, undefined)
  })

  test('bounds keys (and shapes) per provider to MAX_CONTEXT_KEYS', () => {
    const probe = loadProbe()
    const bigValue = {}
    for (let i = 0; i < 30; i += 1) bigValue[`k${i}`] = i
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      comp('BigProvider', { value: bigValue })
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts[0].keys.length, 20)
    assert.equal(Object.keys(contexts[0].shapes).length, 20)
  })

  test('a throwing getter on a provider value degrades to <unreadable> for that key only', () => {
    const probe = loadProbe()
    const value = { ok: 1 }
    Object.defineProperty(value, 'explode', { enumerable: true, get() { throw new Error('boom') } })
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      comp('BigProvider', { value })
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts[0].shapes.explode, '<unreadable>')
    assert.equal(contexts[0].shapes.ok, 1)
  })

  // Reproduces the crowd-out the reviewer found: describeProvider matches ANY fiber with an
  // object-typed `value` prop, not only genuine context providers, so a run of Select-shaped fibers
  // near the leaf can fill the entire 25-slot budget before the walk ever reaches the real,
  // page-wide provider sitting at the root — silently, with no sign in the output that anything was
  // dropped. In a large app that is realistic: a couple of dozen contexts put 26+ provider-
  // shaped fibers on a deep page, and the ones lost to nearest-first truncation are exactly the ones
  // worth having (AppContext, AuthContext, ThemeContext).
  test('an outermost real provider survives even when 30 near-leaf fibers also match', () => {
    const probe = loadProbe()
    const junk = Array.from({ length: 30 }, (_, i) => comp(`Select${i}`, { value: { x: i } }))
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      ...junk,
      comp('AppProvider', { value: { currentLocale: 'en-US' } })
    ])

    const { contexts } = probe.describe(node)

    assert.equal(contexts.length, 25, 'still bounded to MAX_CONTEXTS')
    assert.ok(contexts.some((c) => c.provider === 'AppProvider'),
      'the outermost provider must win the budget over nearer-to-leaf clutter, not lose to it')
  })

  // Same failure class as the deepFind bug below, one line short of where that fix stopped. Naming a
  // provider reads several caller-supplied properties with no guard anywhere between them and the
  // page's message handler: `fiber.memoizedProps.value`, `type.displayName`, `fiber.return`,
  // `type._context.displayName`. describe() has no try/catch of its own, so one throwing getter or
  // hostile Proxy discarded the ENTIRE capture — stack, source, props, flags and every other
  // provider — and reported {available: false}, which reads as "React was never here".
  test('a fiber whose name throws is skipped, not fatal to the whole capture', () => {
    const probe = loadProbe()
    const hostile = {}
    Object.defineProperty(hostile, 'displayName', { get() { throw new Error('boom') } })
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {}, _debugSource: { fileName: '/repo/app/src/TodoCard.js', lineNumber: 42 } },
      comp('TodoCard', {}),
      { type: hostile, memoizedProps: { value: { k: 1 } } },
      { type: 'div', memoizedProps: {} },
      comp('UserProvider', { value: { user: { a: 1 } } })
    ])

    assert.doesNotThrow(() => probe.describe(node))
    const result = probe.describe(node)

    assert.equal(result.available, true)
    assert.deepEqual(result.stack, ['TodoCard', 'UserProvider'],
      'the stack must survive one poisoned fiber — including the names above it')
    assert.equal(result.source.lineNumber, 42, 'so must the source')
    assert.ok(result.contexts.some((c) => c.provider === 'UserProvider'),
      'and so must every provider that is perfectly readable')
  })

  // Found by testing the guard rather than trusting it: `fiber.memoizedProps.value` is read TWICE
  // per fiber — once by describeProvider at the guarded call site, and once earlier in the same loop
  // by the flag search. Guarding only the call site left the earlier read exposed, so a throwing
  // `value` getter (as opposed to a throwing key *inside* the value, which deepFind already handles)
  // still took the whole capture down. Both reads are of the same page-supplied property and both
  // need the same net.
  test('a throwing `value` getter on memoizedProps does not sink the whole capture', () => {
    const probe = loadProbe()
    const hostileProps = {}
    Object.defineProperty(hostileProps, 'value', { enumerable: true, get() { throw new Error('boom') } })
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {}, _debugSource: { fileName: '/repo/app/src/TodoCard.js', lineNumber: 42 } },
      comp('TodoCard', {}),
      { type: {}, memoizedProps: hostileProps },
      comp('SettingsProvider', { value: { settings: { featureFlags: { darkMode: true } } } })
    ])

    assert.doesNotThrow(() => probe.describe(node))
    const result = probe.describe(node)

    assert.equal(result.available, true)
    assert.equal(result.source.lineNumber, 42)
    assert.ok(result.contexts.some((c) => c.provider === 'SettingsProvider'),
      'the provider sits one fiber past the poisoned one — the walk must go on through it')
  })

  // The other half of the same guard: a throw from deeper inside providerNameOf — here the context
  // object itself — never reaches displayName's own catch, so the call site has to hold the net.
  test('a hostile context object costs that one provider, nothing else', () => {
    const probe = loadProbe()
    const hostile = {}
    Object.defineProperty(hostile, '_context', { get() { throw new Error('boom') } })
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      comp('TodoCard', {}),
      { type: hostile, memoizedProps: { value: { k: 1 } } },
      { type: 'div', memoizedProps: {} },
      comp('SettingsProvider', { value: { settings: { featureFlags: { darkMode: true } } } })
    ])

    const result = probe.describe(node)

    assert.equal(result.available, true)
    assert.deepEqual(result.stack, ['TodoCard', 'SettingsProvider'])
    assert.ok(result.contexts.some((c) => c.provider === 'SettingsProvider'))
  })

  // Pre-existing bug in deepFind, surfaced by this task: a throwing getter anywhere in a context
  // value used to escape describe() entirely (deepFind has no try/catch of its own), and describe()
  // itself has none either — only the page's message handler does, several layers up. That meant the
  // *whole* capture degraded to {available: false}, losing stack, source, props, flags AND contexts
  // together, not just the poisoned key. deepFind's reads must be guarded the same way
  // describeProvider's already are.
  test('a throwing getter on a context value does not sink the whole capture', () => {
    const probe = loadProbe()
    const poisoned = {}
    Object.defineProperty(poisoned, 'explode', { enumerable: true, get() { throw new Error('boom') } })
    poisoned.settings = { featureFlags: { darkMode: true } }
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: {} },
      comp('TodoCard', {}),
      comp('SettingsProvider', { value: poisoned })
    ])

    assert.doesNotThrow(() => probe.describe(node))
    const result = probe.describe(node)
    assert.equal(result.available, true)
    assert.ok(result.contexts.some((c) => c.provider === 'SettingsProvider'))
  })
})

// Props answer "what was this component given". Hooks answer "what did it then decide", which is
// where "why is this empty" almost always lives.
suite('hook state', () => {
  test('reads the memoizedState chain in declaration order, shape only', () => {
    const probe = loadProbe()
    const fiber = {
      type: { name: 'ActivityHistory' },
      memoizedProps: {},
      memoizedState: {
        memoizedState: [],
        next: { memoizedState: 'a-real-token-value', next: { memoizedState: false, next: null } }
      }
    }
    const hooks = probe.hooksOf(fiber)
    assert.deepEqual(hooks, ['<arr:0>', '<str:18>', false])
    assert.doesNotMatch(JSON.stringify(hooks), /a-real-token-value/, 'values must never travel')
  })

  test('a component with no hooks reports nothing rather than an empty shell', () => {
    const probe = loadProbe()
    assert.equal(probe.hooksOf({ type: {}, memoizedState: null }), undefined)
    assert.equal(probe.hooksOf({ type: {} }), undefined)
    assert.equal(probe.hooksOf(null), undefined)
  })

  test('a cyclic or over-long chain terminates', () => {
    const probe = loadProbe()
    const head = { memoizedState: 1 }
    head.next = head
    assert.ok(probe.hooksOf({ type: {}, memoizedState: head }).length <= 25)

    let tail = { memoizedState: 0, next: null }
    for (let i = 0; i < 60; i += 1) tail = { memoizedState: i, next: tail }
    assert.equal(probe.hooksOf({ type: {}, memoizedState: tail }).length, 25)
  })

  test('rides describe() on the same fiber that supplied the props', () => {
    const probe = loadProbe()
    const node = nodeWithFibers([
      { type: 'div', memoizedProps: { className: 'x' } },
      comp('ActivityHistory', { accountId: '123' }, {
        memoizedState: { memoizedState: [], next: { memoizedState: true, next: null } }
      })
    ])

    const described = probe.describe(node)
    assert.equal(described.props.accountId, '123')
    assert.deepEqual(described.hooks, ['<arr:0>', true],
      'an empty todoDetails array in state is the answer, and props never carried it')
  })

  test('a host element with no component above it reports no hooks', () => {
    const probe = loadProbe()
    const described = probe.describe(nodeWithFibers([{ type: 'div', memoizedProps: {} }]))
    assert.equal(described.hooks, undefined)
  })
})

// The page side of a pick: probe.js's message handler, with a node to find and a postMessage to watch.
function loadProbeWindow({ node, postMessage }) {
  const listeners = {}
  const win = { addEventListener: (type, fn) => { listeners[type] = fn }, postMessage }
  new Function('globalThis', fs.readFileSync(path.join(__dirname, 'plain.js'), 'utf8'))(win)
  const doc = { querySelector: () => node }
  new Function('window', 'document', 'CSS', fs.readFileSync(path.join(__dirname, 'probe.js'), 'utf8'))(win, doc, { escape: (s) => s })
  const inspect = () => listeners.message({ source: win, data: { channel: 'devchat', type: 'inspect', token: 't1' } })
  return { probe: win.DEV_CHAT_PROBE, inspect }
}

suite('probe contributions', () => {
  const STORE = { settings: { appSettings: { darkMode: true } } }
  const tree = () => nodeWithFibers([
    { type: 'button', memoizedProps: {} },
    comp('TodoCard', { board: 'x' }),
    comp('AppProvider', { value: STORE })
  ])

  test('a contributor gets the node, the leaf fiber and the context values above it', () => {
    const probe = loadProbe()
    let seen
    probe.contribute('store', { collect: (args) => { seen = args; return { count: args.contextValues.length } } })
    const node = tree()
    const result = probe.describe(node)
    assert.equal(seen.node, node)
    assert.equal(seen.fiber, node.__reactFiber$abc123)
    assert.deepEqual(seen.contextValues, [STORE])
    assert.deepEqual(result.extra, { store: { scope: 'element', redactKeys: true, value: { count: 1 } } })
  })

  test('scope and redactKeys are carried as registered', () => {
    const probe = loadProbe()
    probe.contribute('flags', { scope: 'page', redactKeys: false, collect: () => ({ on: true }) })
    assert.deepEqual(probe.describe(tree()).extra.flags, { scope: 'page', redactKeys: false, value: { on: true } })
  })

  test('undefined means nothing to say: no extra at all', () => {
    const probe = loadProbe()
    probe.contribute('quiet', { collect: () => undefined })
    assert.equal('extra' in probe.describe(tree()), false)
  })

  test('a contributor that throws or returns a Promise is reported, and costs nothing else', () => {
    const probe = loadProbe()
    probe.contribute('boom', { collect: () => { throw new Error('kaput') } })
    probe.contribute('later', { collect: async () => 1 })
    probe.contribute('fine', { collect: () => 2 })
    const result = probe.describe(tree())
    assert.deepEqual(result.stack, ['TodoCard', 'AppProvider'])
    assert.match(result.extra.boom.error, /kaput/)
    assert.match(result.extra.later.error, /Promise/)
    assert.equal(result.extra.fine.value, 2)
  })

  test('a DOM node or a cycle in a value is flattened, not posted by reference', () => {
    const probe = loadProbe()
    const self = { name: 's' }
    self.self = self
    probe.contribute('x', { collect: () => ({ el: { nodeType: 1, nodeName: 'DIV' }, self }) })
    assert.deepEqual(probe.describe(tree()).extra.x.value, { el: '<DIV>', self: { name: 's', self: '<circular>' } })
  })

  test('contributors run where React is absent too, with no fiber and no context values', () => {
    const probe = loadProbe()
    let seen
    probe.contribute('page', { scope: 'page', collect: (args) => { seen = args; return 1 } })
    const result = probe.describe({})
    assert.equal(result.available, false)
    assert.deepEqual([seen.fiber, seen.contextValues], [null, []])
    assert.equal(result.extra.page.value, 1)
  })

  test('a bad registration throws at registration, naming the problem', () => {
    const probe = loadProbe()
    assert.throws(() => probe.contribute('bad name!', { collect: () => 1 }), /name/)
    assert.throws(() => probe.contribute('x', { scope: 'global', collect: () => 1 }), /scope/)
    assert.throws(() => probe.contribute('x', {}), /collect/)
  })

  test('a result that still fails to clone is posted again without extra — the pick survives', () => {
    const posted = []
    const node = tree()
    const { probe, inspect } = loadProbeWindow({
      node,
      postMessage: (msg) => {
        if (msg.result && msg.result.extra) throw new Error('DataCloneError: could not be cloned')
        posted.push(msg)
      }
    })
    probe.contribute('x', { collect: () => 1 })
    inspect()
    assert.equal(posted.length, 1)
    assert.deepEqual(posted[0].result.stack, ['TodoCard', 'AppProvider'])
    assert.equal('extra' in posted[0].result, false)
    assert.match(posted[0].result.extraDropped, /DataCloneError/)
  })
})

test('the core probe no longer reads feature flags — that is a project contribution now', () => {
  const probe = loadProbe()
  const node = nodeWithFibers([
    { type: 'button', memoizedProps: {} },
    comp('Messages', { value: { settings: { appSettings: { darkMode: true } } } })
  ])
  const result = probe.describe(node)
  assert.equal('flags' in result, false)
  assert.equal(probe.deepFind, undefined)
})

suite('the source ladder', () => {
  const at = (attrs, parent = null) => ({ getAttribute: (n) => (n in attrs ? attrs[n] : null), parentElement: parent })

  test('rung 1: data-source on the node or an ancestor wins, with its column', () => {
    const probe = loadProbe()
    const node = Object.assign(at({}, at({ 'data-source': 'src/Card.jsx:12:5' })), nodeWithFibers([
      { type: 'div', memoizedProps: {}, _debugSource: { fileName: '/r/src/Other.js', lineNumber: 1 } }
    ]))
    assert.deepEqual(probe.describe(node).source, { via: 'data-source', fileName: 'src/Card.jsx', lineNumber: 12, columnNumber: 5 })
  })

  test('rung 2: _debugSource, as React 18 dev builds attach it', () => {
    const probe = loadProbe()
    const node = Object.assign(at({}), nodeWithFibers([{ type: 'div', memoizedProps: {}, _debugSource: { fileName: '/r/src/A.js', lineNumber: 7 } }]))
    assert.deepEqual(probe.describe(node).source, { via: 'debugSource', fileName: '/r/src/A.js', lineNumber: 7 })
  })

  test("rung 3: React 19's _debugStack — the first frame that is not React's", () => {
    const probe = loadProbe()
    const stack = [
      'Error: react-stack-top-frame',
      '    at exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:250:33)',
      '    at TodoCard (http://localhost:5173/src/TodoCard.jsx?t=9:14:7)',
      '    at renderWithHooks (http://localhost:5173/node_modules/.vite/deps/react-dom_client.js?v=1:400:1)'
    ].join('\n')
    const node = Object.assign(at({}), nodeWithFibers([{ type: 'div', memoizedProps: {}, _debugStack: { stack } }]))
    assert.deepEqual(probe.describe(node).source,
      { via: 'debugStack', fileName: 'http://localhost:5173/src/TodoCard.jsx?t=9', lineNumber: 14, columnNumber: 7 })
  })

  test("rung 3, webpack-bundled React: the jsxDEV frame is skipped by name, whatever its URL", () => {
    const probe = loadProbe()
    const stack = 'Error: react-stack-top-frame\n    at jsxDEV (http://localhost:3001/static/js/bundle.js:9:1)\n    at Card (http://localhost:3001/static/js/bundle.js:500:12)'
    const node = Object.assign(at({}), nodeWithFibers([{ type: 'div', memoizedProps: {}, _debugStack: { stack } }]))
    assert.equal(probe.describe(node).source.lineNumber, 500)
  })

  // React 19.2's own text (react-jsx-dev-runtime.development.js: UnknownOwner, bound through
  // react_stack_bottom_frame). Past 10,000 elements every element gets this one stack, and in a webpack
  // bundle every frame of it is on the app's own bundle URL — so the frame names are the only tell.
  const PLACEHOLDER_WEBPACK = [
    'Error: react-stack-top-frame',
    '    at UnknownOwner (http://localhost:3001/static/js/bundle.js:119:14)',
    '    at Object.react_stack_bottom_frame (http://localhost:3001/static/js/bundle.js:312:22)',
    '    at ./node_modules/react/cjs/react-jsx-dev-runtime.development.js (http://localhost:3001/static/js/bundle.js:317:5)',
    '    at __webpack_require__ (http://localhost:3001/static/js/bundle.js:9:1)'
  ].join('\n')

  test("React 19's placeholder past the 10,000-element cap: no source, names kept, and the dev build is still seen", () => {
    const probe = loadProbe()
    const node = Object.assign(at({}), nodeWithFibers([{ type: 'div', memoizedProps: {}, _debugStack: { stack: PLACEHOLDER_WEBPACK } }, comp('Card')]))
    const result = probe.describe(node)
    assert.equal(result.source, null)
    assert.deepEqual(result.stack, ['Card'])
    assert.equal(result.debugStackSeen, true, 'a React 19 dev build must not be reported as production')
  })

  test('React 19.0/19.1 spell the bottom frame with dashes; a Vite placeholder is skipped the same way', () => {
    const probe = loadProbe()
    const stack = 'Error: react-stack-top-frame\n    at UnknownOwner (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:119:14)\n    at react-stack-bottom-frame (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:300:1)\n    at http://localhost:5173/src/main.jsx:4:1'
    const node = Object.assign(at({}), nodeWithFibers([{ type: 'div', memoizedProps: {}, _debugStack: { stack } }, comp('Card')]))
    assert.equal(probe.describe(node).source, null, 'the placeholder never names a source, whatever frames follow it')
  })
})

suite('contributors that misbehave in odd ways', () => {
  const tree = () => nodeWithFibers([{ type: 'button', memoizedProps: {} }, comp('TodoCard', { board: 'x' })])

  test('a throw with no string form costs that contributor, never the pick', () => {
    const probe = loadProbe()
    probe.contribute('bare', { collect: () => { throw Object.create(null) } })
    const hostile = {}
    Object.defineProperty(hostile, 'message', { get () { throw new Error('nope') } })
    probe.contribute('hostile', { collect: () => { throw hostile } })
    const result = probe.describe(tree())
    assert.deepEqual(result.stack, ['TodoCard'])
    assert.equal(result.extra.bare.error, '<unprintable error>')
    assert.equal(result.extra.hostile.error, '<unprintable error>')
  })

  test('a rejected Promise is reported, and never becomes an unhandled rejection the recorder logs as an app error', async () => {
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const probe = loadProbe()
      probe.contribute('later', { collect: () => Promise.reject(new Error('no')) })
      assert.match(probe.describe(tree()).extra.later.error, /Promise/)
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(unhandled, [])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

// Spec §17.3: verbatim from ~/projects/todo-next (Next 16.2.9, React 19.2.7) on 2026-10-14 — the
// `_debugStack.stack` of `main h1` on /setup (SetupPage, a Client Component) and of `body` (RootLayout, a
// Server Component), first lines of each, under Turbopack (`next dev`) and webpack (`next dev --webpack`).
const NEXT_STACKS = {
  turbopackClient: [
    'Error: react-stack-top-frame',
    '    at exports.jsxDEV (http://localhost:3310/_next/static/chunks/node_modules_1ku_hyc._.js:211:33)',
    '    at SetupPage (http://localhost:3310/_next/static/chunks/src_0j_e141._.js:2318:231)',
    '    at Object.react_stack_bottom_frame (http://localhost:3310/_next/static/chunks/node_modules_next_dist_compiled_react-dom_096_9a-._.js:15037:24)'
  ].join('\n'),
  turbopackServer: [
    'Error: react-stack-top-frame',
    '    at fakeJSXCallSite (http://localhost:3310/_next/static/chunks/node_modules_next_dist_compiled_react-server-dom-turbopack_164kp-6._.js:1981:16)',
    '    at RootLayout (about://React/Server/file:///Users/me/projects/todo-next/.next/dev/server/chunks/ssr/src_1l0-o3z._.js?1:145:270)',
    '    at Object.react_stack_bottom_frame (http://localhost:3310/_next/static/chunks/node_modules_next_dist_compiled_react-server-dom-turbopack_164kp-6._.js:2741:93)',
    '    at initializeElement (http://localhost:3310/_next/static/chunks/node_modules_next_dist_compiled_react-server-dom-turbopack_164kp-6._.js:1150:154)'
  ].join('\n'),
  webpackClient: [
    'Error: react-stack-top-frame',
    '    at exports.jsxDEV (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/compiled/react/cjs/react-jsx-dev-runtime.development.js:333:29)',
    '    at SetupPage (webpack-internal:///(app-pages-browser)/./src/app/setup/page.tsx:25:104)',
    '    at Object.react_stack_bottom_frame (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/compiled/react-dom/cjs/react-dom-client.development.js:28242:20)'
  ].join('\n'),
  webpackServer: [
    'Error: react-stack-top-frame',
    '    at fakeJSXCallSite (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.browser.development.js:3469:14)',
    '    at RootLayout (about://React/Server/webpack-internal:///(rsc)/./src/app/layout.tsx?1:29:94)',
    '    at Object.react_stack_bottom_frame (webpack-internal:///(app-pages-browser)/./node_modules/next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.browser.development.js:5068:12)'
  ].join('\n')
}

suite('Next.js frames (spec §17.2 item 3)', () => {
  const sourceOf = (stack) => loadProbe().describe(Object.assign(
    { getAttribute: () => null, parentElement: null },
    nodeWithFibers([{ type: 'h1', memoizedProps: {}, _debugStack: { stack } }])
  )).source

  test('Turbopack, Client Component: the chunk frame after jsxDEV (pins what already works)', () => {
    assert.deepEqual(sourceOf(NEXT_STACKS.turbopackClient),
      { via: 'debugStack', fileName: 'http://localhost:3310/_next/static/chunks/src_0j_e141._.js', lineNumber: 2318, columnNumber: 231 })
  })

  test("Turbopack, Server Component: the Flight client's fakeJSXCallSite is skipped, the server frame is read on its file, ?1 dropped", () => {
    assert.deepEqual(sourceOf(NEXT_STACKS.turbopackServer), {
      via: 'debugStack',
      fileName: 'file:///Users/me/projects/todo-next/.next/dev/server/chunks/ssr/src_1l0-o3z._.js',
      lineNumber: 145,
      columnNumber: 270,
      server: true
    })
  })

  test('webpack, Client Component: the layer stays in the URL for the bridge to strip', () => {
    assert.deepEqual(sourceOf(NEXT_STACKS.webpackClient),
      { via: 'debugStack', fileName: 'webpack-internal:///(app-pages-browser)/./src/app/setup/page.tsx', lineNumber: 25, columnNumber: 104 })
  })

  test('webpack, Server Component', () => {
    assert.deepEqual(sourceOf(NEXT_STACKS.webpackServer),
      { via: 'debugStack', fileName: 'webpack-internal:///(rsc)/./src/app/layout.tsx', lineNumber: 29, columnNumber: 94, server: true })
  })

  // Derived from the captured webpack server stack, with one of Next's own Server Components' frames put
  // in front of RootLayout's: Next's frames are skipped the way React's are.
  test("Next's own Server Components are skipped like React's", () => {
    const lines = NEXT_STACKS.webpackServer.split('\n')
    lines.splice(2, 0, '    at InnerLayoutRouter (about://React/Server/webpack-internal:///(rsc)/./node_modules/next/dist/client/components/layout-router.js?2:10:5)')
    assert.equal(sourceOf(lines.join('\n')).fileName, 'webpack-internal:///(rsc)/./src/app/layout.tsx')
  })

  test('a server frame that does not parse is skipped, never read as a client frame', () => {
    assert.equal(sourceOf('Error: react-stack-top-frame\n    at RootLayout about://React/Server/file:///x/y.js?1:1:1'), null)
  })
})

suite('Server Components in the component chain (spec §17.2 item 4)', () => {
  // A Server Component has no fiber; React 19 dev hangs this on the elements it rendered instead. The key
  // set is the one captured from <body>'s `_debugOwner` on ~/projects/todo-next (Next 16.2.9), 2026-10-14.
  const SERVER_OWNER = { name: 'RootLayout', key: null, env: 'Server', stack: null, props: {}, debugTask: null, debugStack: { stack: 'Error: react-stack-top-frame' } }
  const ROUTER_FIBER = { tag: 0, type: function Router () {} } // a Client Component's owner is its fiber
  const host = (fibers) => Object.assign({ getAttribute: () => null, parentElement: null }, nodeWithFibers(fibers))

  test("a Server Component's elements name it once, before the client boundaries above them", () => {
    const node = host([
      { type: 'body', memoizedProps: {}, _debugOwner: SERVER_OWNER },
      { type: 'html', memoizedProps: {}, _debugOwner: SERVER_OWNER },
      comp('__next_root_layout_boundary__', {}, { _debugOwner: ROUTER_FIBER }),
      comp('RedirectErrorBoundary', {}, { _debugOwner: ROUTER_FIBER })
    ])
    assert.deepEqual(loadProbe().describe(node).stack, ['RootLayout (Server)', '__next_root_layout_boundary__', 'RedirectErrorBoundary'])
  })

  test('a Client Component rendered by a Server Component sits below it', () => {
    const node = host([
      { type: 'div', memoizedProps: {} },
      comp('ThemeProvider', {}, { _debugOwner: SERVER_OWNER }),
      { type: 'body', memoizedProps: {}, _debugOwner: SERVER_OWNER }
    ])
    assert.deepEqual(loadProbe().describe(node).stack, ['ThemeProvider', 'RootLayout (Server)'])
  })

  test('a fiber owner is not a Server Component, and a throwing owner costs only itself', () => {
    const node = host([comp('Card', {}, { _debugOwner: ROUTER_FIBER }), comp('Page')])
    Object.defineProperty(node.__reactFiber$abc123.return, '_debugOwner', { get () { throw new Error('hostile') } })
    assert.deepEqual(loadProbe().describe(node).stack, ['Card', 'Page'])
  })
})

suite('the framework, from page globals (spec §17.2 item 5)', () => {
  // window.next as Next sets it, captured 2026-10-14: todo-next (16.2.9, App Router, both bundlers) and
  // todo-login (14.2.35, Pages Router). The router object and the emitter's functions are stubbed.
  const NEXT16_TURBOPACK = { version: '16.2.9', appDir: true, turbopack: true, router: {}, __internal_src_page: '/setup/page' }
  const NEXT16_WEBPACK = { version: '16.2.9', appDir: true, router: {}, __internal_src_page: '/setup/page' }
  const NEXT14_PAGES = { version: '14.2.35', router: {}, emitter: { on () {}, off () {}, emit () {} } }
  const leaf = () => Object.assign({ getAttribute: () => null, parentElement: null }, nodeWithFibers([comp('Page')]))
  const frameworkWith = (win) => loadProbe({ win }).describe(leaf()).framework

  test('App Router under Turbopack: window.next says both, and TURBOPACK is defined', () => {
    assert.deepEqual(frameworkWith({ next: NEXT16_TURBOPACK, TURBOPACK: {} }), { name: 'Next.js', version: '16.2.9', router: 'App Router', bundler: 'Turbopack' })
  })

  test('App Router under webpack: no bundler is named — unknown pieces are omitted, never guessed', () => {
    assert.deepEqual(frameworkWith({ next: NEXT16_WEBPACK }), { name: 'Next.js', version: '16.2.9', router: 'App Router' })
  })

  test('Pages Router: __NEXT_DATA__ and no appDir', () => {
    assert.deepEqual(frameworkWith({ next: NEXT14_PAGES, __NEXT_DATA__: { page: '/' } }), { name: 'Next.js', version: '14.2.35', router: 'Pages Router' })
  })

  test("not Next: nothing on the page, or a window.next with no version and no __NEXT_DATA__", () => {
    assert.equal(frameworkWith({}), undefined)
    assert.equal(frameworkWith({ next: { router: {} } }), undefined)
  })

  test('a throwing window.next, __NEXT_DATA__ or TURBOPACK costs the framework, never the pick', () => {
    for (const name of ['next', '__NEXT_DATA__', 'TURBOPACK']) {
      const win = {}
      Object.defineProperty(win, name, { get () { throw new Error('hostile') } })
      const node = Object.assign({ getAttribute: () => null, parentElement: null }, nodeWithFibers([
        { type: 'div', memoizedProps: {}, _debugSource: { fileName: '/r/src/A.js', lineNumber: 7 } },
        comp('Page')
      ]))
      const result = loadProbe({ win }).describe(node)
      assert.equal(result.framework, undefined, name)
      assert.deepEqual(result.stack, ['Page'], name)
      assert.deepEqual(result.source, { via: 'debugSource', fileName: '/r/src/A.js', lineNumber: 7 }, name)
    }
  })

  test('the framework rides along on a pick with no fiber too', () => {
    const result = loadProbe({ win: { next: NEXT14_PAGES, __NEXT_DATA__: {} } }).describe({ getAttribute: () => null, parentElement: null })
    assert.equal(result.available, false)
    assert.equal(result.framework.router, 'Pages Router')
  })
})

suite("a pick outside React's tree (spec §17.2 item 6)", () => {
  const bare = () => ({ getAttribute: () => null, parentElement: null }) // a node with no fiber

  test('<body> on the Pages Router: no fiber, but #__next is a React root — outside, not "no React"', () => {
    const result = loadProbe({ doc: { documentElement: {}, body: { children: [{ id: '__next', __reactContainer$abc: {} }] } } }).describe(bare())
    assert.equal(result.available, false)
    assert.equal(result.outside, true)
  })

  test('the App Router marks the document itself (hydrateRoot(document))', () => {
    assert.equal(loadProbe({ doc: { documentElement: {}, body: { children: [] }, __reactContainer$abc: {} } }).describe(bare()).outside, true)
  })

  test('a React 17 legacy root carries _reactRootContainer', () => {
    assert.equal(loadProbe({ doc: { documentElement: {}, body: { children: [{ id: 'root', _reactRootContainer: {} }] } } }).describe(bare()).outside, true)
  })

  test('a page with no React at all is not "outside": it is no React, as today', () => {
    assert.equal(loadProbe({ doc: { documentElement: {}, body: { children: [{ id: 'app' }] } } }).describe(bare()).outside, undefined)
  })

  test('a document that throws on .body costs the mark, never the pick', () => {
    const doc = {}
    Object.defineProperty(doc, 'body', { get () { throw new Error('hostile') } })
    const result = loadProbe({ doc }).describe(bare())
    assert.equal(result.available, false)
    assert.equal(result.outside, undefined)
  })
})
