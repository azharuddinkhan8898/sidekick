// extension/probe.js — runs in the page's MAIN world. This file is the reason the feature works.
//
// A normal content script runs in an isolated world: same DOM, separate JS heap. Expando properties
// that page scripts attach to DOM nodes — and `__reactFiber$<hash>` is exactly that — are NOT
// visible from an isolated world. So a content script asking a node for its React fiber gets
// `undefined`, with no error to explain why. React DevTools solves it the same way: run in the page.
//
// The cost of living in MAIN is that `chrome.*` is unavailable here, so the only channel back to
// panel.js is window.postMessage. DOM nodes are not structured-cloneable, so the panel cannot hand
// us the element directly — it tags the element with a one-shot attribute instead and we look it up.
(() => {
  'use strict'
  if (window.__devChatProbeInstalled) return
  window.__devChatProbeInstalled = true

  const PROBE_ATTR = 'data-devchat-probe'
  const MAX_DEPTH = 24
  const MAX_STACK = 8

  // Wrapper names that tell you nothing about where the code lives. styled-components in particular
  // puts one of these between every pair of real components.
  const NOISE = /^(Styled\w*|StyledComponent|Context\.?(Provider|Consumer)|Provider|Consumer|Fragment|Anonymous|Unknown|ForwardRef|Memo|_?class)$/

  const fiberFor = (node) => {
    const key = Object.keys(node).find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
    )
    return key ? node[key] : null
  }

  // Every read below is of a page-supplied object, so the whole body is guarded: this is called on
  // every fiber of the stack walk *and* twice more from providerNameOf, and describe() has no
  // try/catch of its own. One component type with a throwing `displayName` getter — a hostile Proxy,
  // a lazy accessor gone wrong — used to escape all the way to the message handler and degrade the
  // entire capture to {available: false}, losing the stack, source, props, flags and every readable
  // provider along with it. A name nobody can read is worth exactly null, never the whole payload.
  function displayName(fiber) {
    try {
      return nameOfType(fiber.elementType || fiber.type)
    } catch {
      return null
    }
  }

  // How many wrapper layers to unwrap. `memo(forwardRef(X))` is two, and nothing in real use goes
  // deeper; the bound exists because these are page-supplied objects and a self-referential `type`
  // would otherwise recurse forever.
  const MAX_WRAPPERS = 3

  function nameOfType(type, depth = 0) {
    if (!type || depth > MAX_WRAPPERS) return null
    if (typeof type === 'string') return null // a host element: <div>, not a component
    if (typeof type === 'function') return type.displayName || type.name || null
    if (typeof type === 'object') {
      // The wrappers React nests, in order. `.render` is forwardRef, which was already handled;
      // `.type` is React.memo, which was not — and that omission did not merely lose a name. A
      // memo'd component resolved to null and then inherited its *parent's* name from the `.return`
      // fallback in providerNameOf. Since describeProvider matches any object-typed `value` prop by
      // design, a memo'd `<Select value={{ id, label }}>` was reported as whatever component
      // rendered it — a confident, plausible, wrong attribution, which is worse than no name at all.
      // The unwrap recurses because the wrappers compose: memo(forwardRef(Select)) hides the name
      // two levels down, and stopping at one would leave that common shape still lying.
      return (
        type.displayName ||
        nameOfType(type.render, depth + 1) ||
        nameOfType(type.type, depth + 1) ||
        null
      )
    }
    return null
  }

  // ---- props -----------------------------------------------------------------------------------
  //
  // Shallow by design. A prop is frequently the entire CMS payload for a page, and rendering
  // one of those whole would cost more context than the rest of the message put together — so nested
  // values are described by shape and the agent pulls what it needs.

  const MAX_PROP_TEXT = 200
  const MAX_PROPS = 30

  const clip = (value, max = MAX_PROP_TEXT) => {
    const s = String(value == null ? '' : value)
    return s.length > max ? `${s.slice(0, max)}…` : s
  }

  function summarise(value) {
    if (value === null || value === undefined) return value
    const t = typeof value
    if (t === 'string') return clip(value)
    if (t === 'number' || t === 'boolean') return value
    if (t === 'function') return '<fn>'
    if (Array.isArray(value)) return `<arr:${value.length}>`
    if (t === 'object') {
      // A React element is an object, but `<obj:5 keys>` would describe its internals rather than
      // what it is.
      if (value.$$typeof) return '<element>'
      try {
        return `<obj:${Object.keys(value).length} keys>`
      } catch {
        return '<obj>'
      }
    }
    return clip(value)
  }

  function serialiseProps(props) {
    if (!props || typeof props !== 'object') return undefined
    const out = {}
    let count = 0
    for (const key of Object.keys(props)) {
      // `children` is the whole subtree below this element. outerHTML already carries that shape,
      // and including it here would dwarf every other prop.
      if (key === 'children' || count >= MAX_PROPS) continue
      try {
        out[key] = summarise(props[key])
        count += 1
      } catch {
        // A getter that throws is the page's problem, not a reason to lose every other prop.
      }
    }
    return out
  }

  // How far up the fiber chain the walk goes: context providers and context values sit at the root,
  // far past MAX_DEPTH — see the two-budget note in describe().
  const MAX_WALK_FIBERS = 400

  // ---- context providers ------------------------------------------------------------------------
  //
  // This enumerates every provider above the picked element — "is this store populated or empty, and
  // does it hold what I expect" shouldn't require knowing a key name in advance. (Reading a known key
  // out of a provider's value is a project's job now: see contribute() below.)
  //
  // Shape, never content. Provider values hold user data — the user, their profile, their settings
  // often live in context. This reports the *shape* of each value, never the value itself:
  // personal data is almost always a string, so no string value is ever reported, only
  // its length. Booleans and numbers survive because "loading: false" is frequently the whole answer.
  const MAX_CONTEXTS = 25
  const MAX_CONTEXT_KEYS = 20

  function shapeOf(value) {
    if (value === null || value === undefined) return value
    const t = typeof value
    if (t === 'boolean' || t === 'number') return value
    if (t === 'string') return `<str:${value.length}>`
    if (t === 'function') return '<fn>'
    if (Array.isArray(value)) return `<arr:${value.length}>`
    if (t === 'object') {
      try {
        return `<obj:${Object.keys(value).length} keys>`
      } catch {
        return '<obj>'
      }
    }
    return '<?>'
  }

  // "Why is this empty" almost always lives in useState, not in props — "why is my todo list empty?"
  // is answered outright by `todosData: <arr:0>`. React keeps a
  // function component's hooks as a linked list on `memoizedState`, in declaration order, so hook 0
  // is the first useState in the file and the two can be lined up by reading the source.
  //
  // Same rule as contexts: shape, never content, because component state holds user and profile
  // data. Names are not available at all — React does not record them — so this is positional.
  const MAX_HOOKS = 25

  function hooksOf(fiber) {
    let node = fiber && fiber.memoizedState
    if (!node || typeof node !== 'object') return undefined
    const out = []
    // A class component's memoizedState is its state object, not a hook chain: it has no `next`, so
    // the walk stops after one entry rather than mis-reporting. `seen` covers the pathological case.
    const seen = new Set()
    while (node && out.length < MAX_HOOKS && !seen.has(node)) {
      seen.add(node)
      try {
        out.push(shapeOf(node.memoizedState))
      } catch {
        out.push('<unreadable>')
      }
      node = node.next
    }
    return out.length ? out : undefined
  }

  // The fiber holding `.value` is the raw `Context.Provider` element, and that fiber is usually
  // never named directly — most apps' contexts don't set `.displayName`, so `displayName(fiber)`
  // alone resolves to null for nearly all of them. The component a human actually wrote —
  // `AuthProvider`, `TodosProvider`, `ThemeProvider` — is one fiber further up: it's whatever rendered
  // the `<Context.Provider value={...}>` JSX, i.e. this fiber's `.return`. Some libraries (react-router's
  // internal history context, say) set `.displayName` directly on the context object
  // (`_context.displayName`), so that is the last thing tried before giving up. `(anonymous)` still
  // exists as a final fallback for whatever this doesn't cover, but it should be rare.
  function providerNameOf(fiber) {
    const own = displayName(fiber)
    if (own) return own
    const parent = fiber.return && displayName(fiber.return)
    if (parent) return parent
    const type = fiber.elementType || fiber.type
    return (type && type._context && type._context.displayName) || null
  }

  function describeProvider(fiber) {
    const value = fiber.memoizedProps && fiber.memoizedProps.value
    if (!value || typeof value !== 'object') return null
    let keys
    try {
      keys = Object.keys(value).slice(0, MAX_CONTEXT_KEYS)
    } catch {
      return null
    }
    if (!keys.length) return null
    const shapes = {}
    for (const key of keys) {
      try {
        shapes[key] = shapeOf(value[key])
      } catch {
        shapes[key] = '<unreadable>'
      }
    }
    return { provider: providerNameOf(fiber) || '(anonymous)', keys, shapes }
  }

  // ---- contributions ---------------------------------------------------------------------------
  //
  // What only the project knows how to read — its feature flags, its store — without the core knowing
  // about it (spec §5.5). The project's .sidekick/probes/*.js are listed after this file in the same
  // MAIN entry and call contribute() when they load. Each contributor runs in its own try, and what it
  // returns goes through plain() (plain.js, same entry): a DOM node or a cycle in a contributor's value
  // must never cost the pick its stack, source and props.
  const contributors = new Map()
  const MAX_CONTEXT_VALUES = 200
  const MAX_ERROR_TEXT = 200

  function contribute(name, { scope = 'element', redactKeys = true, collect } = {}) {
    if (typeof name !== 'string' || !/^[\w-]{1,40}$/.test(name)) throw new Error(`contribute: bad name ${JSON.stringify(name)}`)
    if (scope !== 'page' && scope !== 'element') throw new Error(`contribute(${name}): scope must be 'page' or 'element'`)
    if (typeof collect !== 'function') throw new Error(`contribute(${name}): collect must be a function`)
    contributors.set(name, { scope, redactKeys: redactKeys !== false, collect })
  }

  // What went wrong, as text — and never a second throw. A contributor may throw anything: an object
  // with no toString, or one whose message getter throws. Throwing again from a catch here would take
  // the whole pick down with it.
  function errorText(err) {
    try {
      return String((err && err.message) || err).slice(0, MAX_ERROR_TEXT)
    } catch {
      return '<unprintable error>'
    }
  }

  function runContributors(args) {
    const extra = {}
    for (const [name, { scope, redactKeys, collect }] of contributors) {
      try {
        const value = collect(args)
        if (value === undefined) continue
        if (value && typeof value.then === 'function') {
          // Settled quietly first: a rejection nobody handles would surface as an app error in the recorder.
          try { value.then(undefined, () => {}) } catch { /* a thenable that throws is its own business */ }
          throw new Error('collect returned a Promise — it must return its value synchronously')
        }
        extra[name] = { scope, redactKeys, value: window.DEV_CHAT_PLAIN.plain(value) }
      } catch (err) {
        extra[name] = { scope, redactKeys, error: errorText(err) }
      }
    }
    return Object.keys(extra).length ? extra : undefined
  }

  // ---- where the element came from: the source ladder (spec §8) ---------------------------------
  //
  // 1. data-source="file:line[:col]" on the node or an ancestor — an opt-in build plugin; works on any
  //    React version, deployed builds included.
  // 2. fiber._debugSource — React ≤ 18 dev builds (this file's original and only answer).
  // 3. fiber._debugStack — React 19 removed _debugSource; jsxDEV keeps Error("react-stack-top-frame")
  //    instead, whose first frame outside React is the JSX site. The bridge maps it through the dev
  //    server's source maps. Past 10,000 elements React swaps in a placeholder whose frames are all
  //    its own — which is why the bridge drops a frame that maps into node_modules.
  // 4. none — the component names alone.
  const DATA_SOURCE = /^(.+?):(\d+)(?::(\d+))?$/
  const MAX_ANCESTORS = 50

  function dataSourceOf(node) {
    let el = node
    for (let i = 0; el && i < MAX_ANCESTORS; i += 1, el = el.parentElement) {
      let value = null
      try {
        value = el.getAttribute ? el.getAttribute('data-source') : null
      } catch {
        value = null
      }
      const m = value && DATA_SOURCE.exec(value)
      if (m) return { via: 'data-source', fileName: m[1], lineNumber: Number(m[2]), ...(m[3] ? { columnNumber: Number(m[3]) } : {}) }
    }
    return null
  }

  // React's and Next's own frames, by name or by URL. Name first: a webpack dev build bundles React into the
  // same chunk as the app, so only the function name tells them apart there. UnknownOwner and
  // react_stack_bottom_frame (react-stack-bottom-frame before 19.2) are the placeholder's frames;
  // fakeJSXCallSite is the Flight client's, which React 19 puts on top of a Server Component's rebuilt stack
  // (spec §17.1 #5). Next ships React under next/dist/compiled/ — flattened by Turbopack into
  // node_modules_next_dist_… chunk names — and its own components under node_modules/next/.
  const REACT_FRAME = /\bjsxs?DEV\b|\bUnknownOwner\b|\bfakeJSXCallSite\b|react[_-]stack[_-]bottom[_-]frame|\bcreateElement\b|react[-_]jsx[-_]dev[-_]runtime|jsx-dev-runtime|react-dom[._-]|react-server-dom-|\/next\/dist\/compiled\/|node_modules_next_dist_|[\\/]node_modules[\\/](react|react-dom|scheduler|next)[\\/]|\/\.vite\/deps\/react/
  // A frame's location: an http(s) or file URL, a webpack-internal URL — whose Next.js layer,
  // `(app-pages-browser)/`, has the parentheses the other forms exclude — or a bare path.
  const FRAME_AT = /\(?((?:https?|file):\/\/[^\s()]+?|webpack-internal:\/\/\/(?:\([^\s()]*\)\/)?[^\s()]+?|\/[^\s():]+?):(\d+):(\d+)\)?\s*$/
  // React 19 dev rebuilds a Server Component's stack on the client, one frame per server frame:
  // `RootLayout (about://React/Server/<url>?<n>:<line>:<col>)`. The `?<n>` is React's, not the file's.
  const SERVER_FRAME = /\(about:\/\/React\/Server\/(.+?)(?:\?\d+)?:(\d+):(\d+)\)\s*$/

  function debugStackOf(fiber) {
    let stack
    try {
      stack = fiber._debugStack && fiber._debugStack.stack
    } catch {
      return null
    }
    if (typeof stack !== 'string') return null
    const frames = stack.split('\n').slice(1)
    // Past 10,000 elements React gives every element one shared stack, made by calling UnknownOwner. It
    // names no JSX site at all — whatever frames follow it are module initialisation — so it is rung 4.
    if (frames.length && /\bUnknownOwner\b/.test(frames[0])) return null
    for (const line of frames) {
      if (REACT_FRAME.test(line)) continue
      const text = line.trim()
      const server = SERVER_FRAME.exec(text)
      if (server) return { via: 'debugStack', fileName: server[1], lineNumber: Number(server[2]), columnNumber: Number(server[3]), server: true }
      // A server frame in a shape this does not know is skipped: read as a client frame, its inner URL would
      // keep React's ?<n> and lose the mark that says it is server code.
      if (text.includes('about://React/Server/')) continue
      const m = FRAME_AT.exec(text)
      if (m) return { via: 'debugStack', fileName: m[1], lineNumber: Number(m[2]), columnNumber: Number(m[3]) }
    }
    return null
  }

  // A pick with no fiber is either outside React's tree on a React page — <body> under the Pages Router, a
  // portal's host, a third-party widget — or on a page with no React at all, and only the second is news
  // about the page (spec §17.2 item 6). React marks its root containers, so those are what is looked for:
  // the document (hydrateRoot(document): the App Router), <html>, <body> and <body>'s first children
  // (#__next, #root). A root nested deeper reads as "no React" — today's answer, not a wrong one.
  const ROOT_MARK = /^(__reactContainer\$|__reactFiber\$|_reactRootContainer$)/
  const MAX_ROOT_CANDIDATES = 50

  function reactOnPage(doc) {
    try {
      const body = doc.body
      const children = Array.from((body && body.children) || []).slice(0, MAX_ROOT_CANDIDATES)
      return [doc, doc.documentElement, body, ...children]
        .some((n) => n && typeof n === 'object' && Object.keys(n).some((k) => ROOT_MARK.test(k)))
    } catch {
      return false
    }
  }

  // Which framework built the page, from the globals its client sets (spec §17.2 item 5). Next's client sets
  // `window.next` — `{ version, appDir: true }` on the App Router, `{ version, turbopack: true }` under
  // Turbopack, `{ version, router, emitter }` on the Pages Router (captured 2026-10-14) — and Turbopack's
  // runtime defines `TURBOPACK`. Next.js is claimed only on a version or `__NEXT_DATA__`; a piece nobody
  // set is left out, never guessed. `window`, not `globalThis`: in the page they are one object.
  function frameworkOf(win) {
    try {
      const next = win.next && typeof win.next === 'object' ? win.next : null
      const version = next && typeof next.version === 'string' && /^\d+\.\d+/.test(next.version) ? next.version.slice(0, 40) : ''
      const nextData = typeof win.__NEXT_DATA__ !== 'undefined'
      if (!version && !nextData) return null
      const out = { name: 'Next.js' }
      if (version) out.version = version
      if (next && next.appDir === true) out.router = 'App Router'
      else if (nextData) out.router = 'Pages Router'
      if ((next && next.turbopack === true) || typeof win.TURBOPACK !== 'undefined') out.bundler = 'Turbopack'
      return out
    } catch {
      return null
    }
  }

  // A Server Component has no fiber. React 19 dev keeps it on the elements it rendered instead: their
  // `_debugOwner` is `{ name, key, env, stack, props, debugTask, debugStack }` (captured from Next 16,
  // 2026-10-14), where a Client Component's owner is its fiber (spec §17.2 item 4). Named with its
  // environment, as React DevTools does: `RootLayout (Server)`.
  function serverOwnerOf(fiber) {
    try {
      const owner = fiber._debugOwner
      if (!owner || typeof owner !== 'object' || typeof owner.tag === 'number') return null
      if (typeof owner.name !== 'string' || !owner.name) return null
      const env = typeof owner.env === 'string' && owner.env ? owner.env : 'Server'
      return `${owner.name.slice(0, 80)} (${env.slice(0, 20)})`
    } catch {
      return null
    }
  }

  // Walk up the fiber tree collecting component names, and take the nearest _debugSource we find.
  // The nearest one is the JSX site that actually rendered the clicked node, which is the line a
  // human would want to open.
  function describe(node) {
    const framework = frameworkOf(window)
    let fiber = fiberFor(node)
    if (!fiber) {
      const extra = runContributors({ node, fiber: null, contextValues: [] })
      return {
        stack: [], source: dataSourceOf(node), available: false,
        ...(reactOnPage(document) ? { outside: true } : {}),
        ...(framework ? { framework } : {}),
        ...(extra ? { extra } : {})
      }
    }
    const leaf = fiber

    const stack = []
    let source = null
    let debugStack = null
    let debugStackSeen = false // React 19 dev, whether or not a rung found a source
    let props
    let hooks
    const contexts = []
    const contextValues = []
    const seenValues = new Set()
    // Identity only — this reference is compared, never read from and never emitted. See the de-dup
    // note at the push site below.
    let previousValue
    let depth = 0

    // Two budgets, because these are two different walks that happen to share a loop.
    //
    // The stack and the source want the *nearest* few fibers — MAX_DEPTH of 24 is generous for that.
    // The context providers are the opposite: they sit at the very top of the tree, and the chain
    // between a leaf and them is far longer than the component stack suggests, because every host
    // element, styled-components wrapper and loadable boundary is its own fiber. In a typical
    // app, a button eight named components deep sits well past 24 fibers from its providers — which
    // is why provider values came back empty while every unit test passed.
    while (fiber && depth < MAX_WALK_FIBERS) {
      const withinStackWalk = depth < MAX_DEPTH
      const name = displayName(fiber)

      if (withinStackWalk) {
        if (!source && fiber._debugSource && fiber._debugSource.fileName) source = fiber._debugSource
        if (fiber._debugStack) debugStackSeen = true
        if (!source && !debugStack && fiber._debugStack) debugStack = debugStackOf(fiber)

        // The nearest fiber that is a component rather than a host element — <div> has no props
        // worth reporting, the component that rendered it does.
        if (props === undefined && name && fiber.memoizedProps) {
          props = serialiseProps(fiber.memoizedProps)
          // Same fiber, deliberately: the component whose props are worth reporting is the component
          // whose state is worth reporting, and reading them from different fibers would put two
          // unrelated components' data side by side under one heading.
          hooks = hooksOf(fiber)
        }

        if (name && !NOISE.test(name) && stack[stack.length - 1] !== name && stack.length < MAX_STACK) {
          stack.push(name)
        }
        // After the fiber's own name: whoever rendered it sits above it in the chain. Consecutive elements
        // of one Server Component (<html>, <body>) name it once.
        const serverOwner = serverOwnerOf(fiber)
        if (serverOwner && stack[stack.length - 1] !== serverOwner && stack.length < MAX_STACK) stack.push(serverOwner)
      }

      // Collect every match now and bound the list once the walk is over, rather than stopping at
      // MAX_CONTEXTS while still walking. `describeProvider` matches *any* fiber with an object-typed
      // `value` prop — not only genuine context providers, since there is no cheap reliable way from
      // out here to tell `<Context.Provider value={x}>` apart from `<Select value={x}>` — and on a
      // real page the leaf-to-root walk meets dozens of the latter (Selects, controlled inputs) long
      // before it reaches the handful of app-wide providers sitting at the root. Stopping early once
      // full would let that near-leaf clutter silently evict `AppContext` / `AuthContext`
      // / `ThemeContext` — exactly the providers worth having — while the output still looked like
      // a complete enumeration. Same failure class as the walk-depth incident above:
      // wrong, but wrong silently. Keeping every candidate and truncating to the root-ward end below
      // means the outermost providers always win the budget instead of whichever happened to be
      // nearest.
      //
      // De-dup, because the `.return` fallback in providerNameOf has a side effect: a wrapper that
      // takes `value` as a prop and forwards it — a common `<XProvider value={...}>` pattern — makes
      // both the wrapper fiber and the `Context.Provider` fiber it renders match here, and both now
      // resolve to the same name. That is two byte-identical entries reading as two separate stores
      // holding the same state, for two of the 25 slots the outermost providers are competing for.
      //
      // The test is the *identical object reference*, not name equality and not deep equality: live
      // output legitimately contains `Router` twice — two genuine <Router> instances with their own
      // distinct values — and those must both survive. Same name plus same object is a forwarded
      // value; same name plus a different object is two real providers.
      //
      // Guarded because every read here is of a page-supplied property:
      // describeProvider's `fiber.memoizedProps.value`, and providerNameOf's `fiber.return` and
      // `type._context.displayName`. All are page-supplied, none are inside a try/catch of their
      // own, and describe() has none either — so one hostile fiber here cost the whole capture,
      // stack and source and every other provider included. One bad fiber is worth one skipped
      // entry.
      let described = null
      let value
      try {
        described = describeProvider(fiber)
        if (described) value = fiber.memoizedProps.value
      } catch {
        described = null
      }
      if (described) {
        const previous = contexts[contexts.length - 1]
        const forwarded = previous && previous.provider === described.provider && previousValue === value
        if (!forwarded) contexts.push(described)
        previousValue = value
      }

      // Every object-valued `value` prop above the pick, raw and by identity, for the contributors —
      // a context provider's value is where an app keeps its state. Raw on purpose: the contributor
      // decides what to read, and plain() bounds what it returns.
      if (contextValues.length < MAX_CONTEXT_VALUES) {
        let raw
        try {
          raw = fiber.memoizedProps && fiber.memoizedProps.value
        } catch {
          raw = undefined
        }
        if (raw && typeof raw === 'object' && !seenValues.has(raw)) {
          seenValues.add(raw)
          contextValues.push(raw)
        }
      }

      fiber = fiber.return
      depth += 1
    }

    // `contexts` was built leaf-to-root, so the entries most worth keeping — the outermost providers
    // — are at the *end* of the array. Slicing from the end keeps them; slicing from the start would
    // reproduce the crowd-out this comment is explaining.
    const boundedContexts = contexts.length > MAX_CONTEXTS ? contexts.slice(-MAX_CONTEXTS) : contexts
    const extra = runContributors({ node, fiber: leaf, contextValues })

    return {
      stack,
      source: dataSourceOf(node) ||
        (source ? { via: 'debugSource', fileName: source.fileName, lineNumber: source.lineNumber, ...(source.columnNumber ? { columnNumber: source.columnNumber } : {}) } : null) ||
        debugStack,
      // `available` distinguishes "React is here but no rung found a source" from "React was never
      // found" — two very different things to report.
      available: true,
      ...(props !== undefined ? { props } : {}),
      // Absent for host elements and for components with no hooks — an empty array would claim we
      // read a chain that was never there.
      ...(hooks !== undefined ? { hooks } : {}),
      // Absent, not `[]`, when no provider was found — a tree with no context is a fact worth
      // reporting as-is, not as an empty list that looks identical to "we looked and found nothing".
      ...(boundedContexts.length ? { contexts: boundedContexts } : {}),
      ...(extra ? { extra } : {}),
      ...(framework ? { framework } : {}),
      ...(debugStackSeen ? { debugStackSeen: true } : {})
    }
  }

  // Exposed so the pure fiber-reading logic can be tested without a browser. The message handler
  // below is the only caller in the page.
  window.DEV_CHAT_PROBE = { describe, serialiseProps, hooksOf, contribute }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const data = event.data
    if (!data || data.channel !== 'devchat' || data.type !== 'inspect' || !data.token) return

    let result = { stack: [], source: null, available: false }
    try {
      const node = document.querySelector(`[${PROBE_ATTR}="${CSS.escape(data.token)}"]`)
      if (node) result = describe(node)
    } catch {
      // A malformed token or an exotic fiber shape must not take the page down with it.
    }

    const post = (r) => window.postMessage({ channel: 'devchat', type: 'inspect-result', token: data.token, result: r }, '*')
    try {
      post(result)
    } catch (err) {
      // plain() should make this impossible; this is the belt to its braces. A contributor's value is
      // the only part of a result built from page objects, so the pick goes without it — and says so.
      const { extra, ...rest } = result
      try {
        post({ ...rest, extraDropped: errorText(err) })
      } catch { /* nothing more we can do from here */ }
    }
  })
})()
