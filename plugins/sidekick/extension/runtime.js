// plugins/sidekick/extension/runtime.js
// MAIN world, document_start. The recorder for everything the isolated world cannot reach.
//
// Why MAIN: each world holds its own wrapper objects. A `console.error` tap installed from the
// panel's isolated world sees the panel's console, not the page's, and a `fetch` wrapper there never
// observes a single request the app makes. Same constraint that put probe.js in MAIN for React
// fibers — this module is its runtime counterpart.
//
// Why document_start: hooks installed at document_idle miss the app's boot. A payment click happens
// long after idle and would be caught either way, but the SSR hydration errors that explain a blank
// page all happen before it.
//
// Everything here is a tap, never a replacement: the page's own console still prints, its own fetch
// still resolves the same value, and a throw inside our bookkeeping must never reach the app. The
// recorder is a debugging aid attached to someone else's running application, so the bar is that
// removing it changes nothing about how the page behaves.
;(function (root) {
  'use strict'

  // Ring buffer bounds. A session left open all afternoon must not grow these without bound, and the
  // bridge clamps again on render — these only bound memory in the page.
  const LIMITS = { console: 50, errors: 25, network: 50 }

  const MAX_TEXT = 300 // per console argument / URL / body snippet
  const MAX_BODY = 2000 // failure response bodies, which are the whole point of keeping any

  // One record per window. A soft navigation can re-inject the content script, and re-patching an
  // already-patched console would record every line twice.
  const INSTALLED = '__devChatRuntimeInstalled'
  const STORE = '__devChatRuntimeStore'

  const clip = (value, max = MAX_TEXT) => {
    const s = String(value == null ? '' : value)
    return s.length > max ? `${s.slice(0, max)}…` : s
  }

  // Console arguments are arbitrary values, and the interesting ones are usually objects. JSON is
  // best-effort: a circular structure or a getter that throws must not take the page's log call with
  // it, so anything unserialisable degrades to its String() form.
  function stringify(arg) {
    if (typeof arg === 'string') return clip(arg)
    if (arg instanceof Error) return clip(`${arg.message}`)
    try {
      return clip(JSON.stringify(arg))
    } catch {
      return clip(arg)
    }
  }

  function push(buffer, entry, cap) {
    buffer.push(entry)
    while (buffer.length > cap) buffer.shift()
  }

  function storeFor(win) {
    if (!win[STORE]) {
      win[STORE] = { console: [], errors: [], network: [], installErrors: [], late: false }
    }
    return win[STORE]
  }

  // ---- console ---------------------------------------------------------------------------------

  const LEVELS = ['log', 'warn', 'error', 'info', 'debug']

  // Our own frames are noise, and they are the only ones with a chrome-extension:// URL. Matching by
  // file name also hid app files named `*runtime.js`.
  function captureStack() {
    try {
      const raw = new Error().stack
      if (!raw) return undefined
      const lines = raw.split('\n').filter((line) => !/chrome-extension:\/\//.test(line) && !/^Error$/.test(line.trim()))
      return clip(lines.join('\n').trim(), MAX_BODY)
    } catch {
      return undefined
    }
  }

  function tapConsole(win, store) {
    const original = win.console
    if (!original) return
    LEVELS.forEach((level) => {
      const fn = original[level]
      if (typeof fn !== 'function') return
      original[level] = function (...args) {
        try {
          const entry = { level, text: args.map(stringify).join(' '), ts: Date.now() }
          // error and warn only: an Error allocation per call is free at the few dozen lines a typical page
          // produces, and is not free inside a render loop — and console.log is where loops live.
          if (level === 'error' || level === 'warn') {
            const stack = captureStack()
            if (stack) entry.stack = stack
          }
          push(store.console, entry, LIMITS.console)
        } catch {
          // Bookkeeping must never break the page's own logging.
        }
        return fn.apply(this, args)
      }
    })
  }

  // ---- uncaught errors -------------------------------------------------------------------------

  function tapErrors(win, store) {
    if (typeof win.addEventListener !== 'function') return

    win.addEventListener('error', (event) => {
      try {
        const err = event && event.error
        push(store.errors, {
          message: clip((event && event.message) || (err && err.message) || 'unknown error'),
          stack: clip((err && err.stack) || '', MAX_BODY),
          ts: Date.now()
        }, LIMITS.errors)
      } catch { /* never interfere with the page's own error handling */ }
    })

    win.addEventListener('unhandledrejection', (event) => {
      try {
        const reason = event && event.reason
        push(store.errors, {
          message: clip((reason && reason.message) || reason || 'unhandled rejection'),
          stack: clip((reason && reason.stack) || '', MAX_BODY),
          ts: Date.now()
        }, LIMITS.errors)
      } catch { /* as above */ }
    })
  }

  // ---- network ---------------------------------------------------------------------------------

  // A URL can arrive as a string, a URL, or a Request. Only the first is common, but a
  // recorder that throws on the other two would take the app's request with it.
  function urlOf(input) {
    try {
      if (typeof input === 'string') return clip(input)
      if (input && typeof input.url === 'string') return clip(input.url)
      return clip(String(input))
    } catch {
      return '(unreadable url)'
    }
  }

  // Failure bodies only. Success bodies are the bulk of the traffic and answer nothing, while the
  // failure body is the entire reason this buffer exists — it carries the server's own explanation,
  // which the app frequently maps to a generic banner and discards.
  async function bodyIfFailed(res) {
    if (!res || res.ok || typeof res.clone !== 'function') return undefined
    try {
      // clone() and not text(): the body is a single-use stream, so reading the original would steal
      // it from the application and turn a recorder into a bug.
      return clip(await res.clone().text(), MAX_BODY)
    } catch {
      return undefined
    }
  }

  // A request body arrives as whatever the caller passed. Only text-shaped bodies are worth
  // keeping; the rest are named rather than serialised, because a Blob has no useful string form
  // and `String(blob)` would record the useless "[object Blob]" as if it were content.
  function describeBody(body) {
    if (body === undefined || body === null) return undefined
    try {
      if (typeof body === 'string') return clip(body, MAX_BODY)
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        return clip(String(body), MAX_BODY)
      }
      const name = body.constructor && body.constructor.name
      if (typeof body.size === 'number') return `<${name || 'Blob'}:${body.size} bytes>`
      if (typeof body.byteLength === 'number') return `<${name || 'ArrayBuffer'}:${body.byteLength} bytes>`
      return `<${name || 'object'}>`
    } catch {
      return '<unreadable body>'
    }
  }

  // Headers arrive as a Headers instance, an array of pairs, or a plain object. Normalised to a
  // plain object so the bridge has one shape to redact and render.
  const MAX_HEADERS = 20

  function normaliseHeaders(headers) {
    if (!headers) return undefined
    const out = {}
    let count = 0
    const add = (key, value) => {
      if (count >= MAX_HEADERS || key == null) return
      out[String(key).toLowerCase()] = clip(value, MAX_TEXT)
      count += 1
    }
    try {
      if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
        // Headers.forEach yields (value, key) — the reverse of the usual order.
        headers.forEach((value, key) => add(key, value))
      } else if (Array.isArray(headers)) {
        headers.forEach((pair) => Array.isArray(pair) && add(pair[0], pair[1]))
      } else {
        Object.keys(headers).forEach((key) => add(key, headers[key]))
      }
    } catch {
      return undefined
    }
    return count ? out : undefined
  }

  // The bridge to observe.js. Kept behind one function so both taps record shapes identically and
  // neither depends on observe.js having loaded — it is a separate content script, and a manifest
  // ordering mistake must degrade to "no shapes", never to a broken recorder.
  function observeResponse(win, entry, ok, readText) {
    try {
      const observe = root.DEV_CHAT_OBSERVE
      if (!observe || !ok) return
      Promise.resolve()
        .then(readText)
        .then((text) => {
          observe.recordResponse(win, { method: entry.method, url: entry.url, status: entry.status, text })
        })
        .catch(() => {})
    } catch { /* recording must never block the request */ }
  }

  function tapFetch(win, store) {
    const original = win.fetch
    if (typeof original !== 'function') return
    win.fetch = function (input, init) {
      const started = Date.now()
      const reqBody = describeBody(init && init.body)
      const reqHeaders = normaliseHeaders(init && init.headers)
      const entry = {
        method: clip((init && init.method) || (input && input.method) || 'GET', 10).toUpperCase(),
        url: urlOf(input),
        ts: started,
        ...(reqBody !== undefined ? { reqBody } : {}),
        ...(reqHeaders !== undefined ? { reqHeaders } : {})
      }
      let result
      try {
        result = original.apply(this, arguments)
      } catch (err) {
        // Synchronous throw — rare, but it must still surface unchanged.
        entry.failed = true
        entry.error = clip(err && err.message)
        push(store.network, entry, LIMITS.network)
        throw err
      }
      if (!result || typeof result.then !== 'function') return result
      return result.then(
        async (res) => {
          entry.status = res && res.status
          entry.ms = Date.now() - started
          const body = await bodyIfFailed(res)
          if (body !== undefined) entry.body = body
          // Successes get a shape, failures get the body. Both, never neither — an empty array and a
          // missing key render identically in the UI and mean opposite things.
          observeResponse(win, entry, res && res.ok, () => res.clone().text())
          push(store.network, entry, LIMITS.network)
          return res
        },
        (err) => {
          entry.failed = true
          entry.error = clip(err && err.message ? err.message : err)
          entry.ms = Date.now() - started
          push(store.network, entry, LIMITS.network)
          throw err // the app must see its own rejection, not a wrapped one
        }
      )
    }
  }

  // A status of 0 is how XHR reports a network-level failure — DNS, CORS, connection refused — and
  // those are exactly the ones worth a body, so it counts as failed rather than as "no status yet".
  const isFailure = (status) => status === 0 || status >= 400

  // Axios uses XMLHttpRequest in the browser, and plenty of apps are Axios end to end. A fetch-only
  // recorder would capture none of their calls.
  //
  // The prototype's own methods are wrapped in place, keeping each one's descriptor (enumerable, as
  // WebIDL makes them), and the page keeps its own constructor. Not a subclass: monitoring agents build
  // on whatever XMLHttpRequest they find. An APM agent may copy the prototype's own descriptors onto its proxy
  // and wraps each method a for…in finds; a subclass's methods are non-enumerable, so it skipped them and
  // our `open` ran with its proxy as `this` — "Illegal invocation", and every XHR on the page failed.
  // The recorder listens through
  // `addEventListener` instead of assigning `onloadend`, which would displace the application's handler.
  function tapXHR(win, store) {
    const Original = win.XMLHttpRequest
    if (typeof Original !== 'function' || !Original.prototype) return
    const proto = Original.prototype
    const native = { open: proto.open, send: proto.send, setRequestHeader: proto.setRequestHeader }
    if (typeof native.open !== 'function' || typeof native.send !== 'function') return
    const wrap = (name, fn) => {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name) || { writable: true, enumerable: true, configurable: true }
      Object.defineProperty(proto, name, { ...descriptor, value: fn })
    }

    wrap('open', function open(method, url, ...rest) {
      try {
        this[STORE] = { method: clip(method || 'GET', 10).toUpperCase(), url: clip(url), ts: Date.now() }
      } catch { /* recording must never block the request */ }
      return native.open.call(this, method, url, ...rest)
    })

    if (typeof native.setRequestHeader === 'function') {
      wrap('setRequestHeader', function setRequestHeader(key, value) {
        try {
          const entry = this[STORE]
          if (entry) {
            entry.reqHeaders = entry.reqHeaders || {}
            if (Object.keys(entry.reqHeaders).length < 20) {
              entry.reqHeaders[String(key).toLowerCase()] = clip(value, MAX_TEXT)
            }
          }
        } catch { /* recording must never block the request */ }
        return native.setRequestHeader.call(this, key, value)
      })
    }

    wrap('send', function send(...args) {
      const entry = this[STORE]
      if (entry) {
        try {
          const reqBody = describeBody(args[0])
          if (reqBody !== undefined) entry.reqBody = reqBody
        } catch { /* as above */ }
        try {
          this.addEventListener('loadend', () => {
            try {
              entry.status = this.status
              entry.ms = Date.now() - entry.ts
              if (isFailure(this.status)) entry.body = clip(this.responseText, MAX_BODY)
              // Axios rides on XHR, so a fetch-only shape hook would miss every call an Axios app
              // makes. `responseText` is already read; no clone needed here.
              observeResponse(win, entry, !isFailure(this.status), () => this.responseText)
              push(store.network, entry, LIMITS.network)
            } catch { /* as above */ }
          })
        } catch { /* as above */ }
      }
      return native.send.apply(this, args)
    })
  }

  // ---- public surface --------------------------------------------------------------------------

  function install(win) {
    const target = win || root
    if (target[INSTALLED]) return storeFor(target)
    const store = storeFor(target)

    // The channel goes up FIRST, before any tap. A tap patches objects the page owns — a frozen
    // console, an exotic XMLHttpRequest — and if one of those throws, everything after it used to be
    // skipped, listen() included. The panel then waited out its timeout and shipped a message with no
    // runtime at all, which reads downstream as "the page made no requests". Answering with a partial
    // recording beats vanishing, so the answer path is established before anything can throw.
    listen(target)

    // Each tap is independent: a page that defeats one still gets the other three.
    for (const [name, tap] of [['console', tapConsole], ['errors', tapErrors], ['fetch', tapFetch], ['xhr', tapXHR]]) {
      try {
        tap(target, store)
      } catch (err) {
        store.installErrors.push({ tap: name, error: clip(err && err.message, 200) })
      }
    }

    // A document that has already finished loading cannot be one we were injected into at
    // document_start — so this is the recovery path, and the tails start here rather than at boot.
    // Saying so matters: the agent must not read an empty console as a quiet page when the truth is
    // the recorder arrived late and missed it.
    try {
      if (target.document && target.document.readyState !== 'loading') store.late = true
    } catch { /* no document to ask; assume the normal path */ }

    target[INSTALLED] = true
    return store
  }

  // ---- page globals ----------------------------------------------------------------------------
  //
  // Read on demand rather than buffered: unlike console and network there is nothing to miss by
  // waiting until the user actually sends a message.
  //
  // Every one of these returns undefined when the global is absent, and that distinction carries all
  // the way to the agent: "nothing captured for storage" must mean the page had none, not that we
  // handed back an empty shell that looks like we looked and found nothing.

  const MAX_STORAGE_KEYS = 40
  const MAX_ANALYTICS = 20

  // Whatever the page has is arbitrary and may contain getters that throw or structures that do not
  // survive a round trip. Anything unreadable is simply absent, which is a truthful answer.
  function safely(read) {
    try {
      const value = read()
      return value == null ? undefined : value
    } catch {
      return undefined
    }
  }

  // Page-owned values are flattened before they are posted — see plain.js, which the manifest loads
  // before this file in the same world. Resolved at call time, so the order two files are evaluated
  // in a test harness does not matter.
  const plain = (value) => root.DEV_CHAT_PLAIN.plain(value)

  function readStorage(area) {
    if (!area || typeof area.key !== 'function') return undefined
    const out = {}
    const count = Math.min(area.length || 0, MAX_STORAGE_KEYS)
    for (let i = 0; i < count; i += 1) {
      const key = area.key(i)
      if (key == null) continue
      out[key] = clip(area.getItem(key))
    }
    return out
  }

  function readAllStorage(win) {
    const local = safely(() => readStorage(win.localStorage))
    const session = safely(() => readStorage(win.sessionStorage))
    if (local === undefined && session === undefined) return undefined
    return { ...(local !== undefined ? { local } : {}), ...(session !== undefined ? { session } : {}) }
  }

  // Counts, never contents. Five primitives that cannot fail to clone, so the agent always learns
  // whether the recorder was alive even when the payload carrying its data does not arrive. Without
  // it a whole session can read as "no recorder" while console lines and requests sit in the
  // store; this is the line that says so in the first message.
  function heartbeatOf(win) {
    const target = win || root
    const store = storeFor(target)
    return {
      installed: Boolean(target[INSTALLED]),
      console: store.console.length,
      errors: store.errors.length,
      network: store.network.length,
      late: Boolean(store.late)
    }
  }

  // Each name read on its own, so one global that throws or fails to flatten costs only itself.
  function readGlobals(target, names, read) {
    const found = {}
    for (const name of names) {
      const value = safely(() => read(target[name]))
      if (value !== undefined) found[name] = value
    }
    const keys = Object.keys(found)
    if (!keys.length) return undefined
    return names.length === 1 ? found[keys[0]] : found
  }

  function snapshot(win) {
    const target = win || root
    const store = storeFor(target)
    // plain() on both: these are the fields that hold whatever the application put there, and
    // neither is ours to trust with a structured clone. See plain.js.
    // Which globals hold server data and analytics events is the project's call (.sidekick/config.js
    // → session-config.js). One name keeps today's shape; several are keyed by name.
    const config = root.DEV_CHAT_SESSION_CONFIG || {}
    const serverData = readGlobals(target, config.serverGlobals || [], (value) => plain(value))
    const analytics = readGlobals(target, config.dataLayers || ['dataLayer'],
      (layer) => (Array.isArray(layer) ? plain(layer.slice(-MAX_ANALYTICS)) : undefined))
    const storage = safely(() => readAllStorage(target))
    return {
      heartbeat: heartbeatOf(target),
      console: store.console.slice(),
      errors: store.errors.slice(),
      network: store.network.slice(),
      // Provenance, not content. Both default to the silent-and-correct case, so they only ever cost
      // bytes when something actually went wrong — and when it did, the agent finds out from the
      // payload rather than inferring "the page was quiet" from an empty array.
      ...(store.late ? { late: true } : {}),
      ...(store.installErrors && store.installErrors.length ? { installErrors: store.installErrors.slice() } : {}),
      ...(serverData !== undefined ? { serverData } : {}),
      ...(analytics !== undefined ? { analytics } : {}),
      ...(storage !== undefined ? { storage } : {}),
      // observe.js is a separate content script and may not have loaded. plain() anyway: the click
      // trail reads innerText off live nodes, and nothing the page owns is posted by reference.
      ...(safely(() => (root.DEV_CHAT_OBSERVE ? plain(root.DEV_CHAT_OBSERVE.snapshot(target)) : undefined)) || {})
    }
  }

  // ---- the channel out ---------------------------------------------------------------------------
  //
  // panel.js lives in the isolated world and cannot call into this module — the same boundary that
  // forces probe.js's handshake. postMessage is the only route, so this listener is the sole way
  // anything recorded here ever reaches the agent.
  function listen(win) {
    const target = win || root
    if (typeof target.addEventListener !== 'function') return
    target.addEventListener('message', (event) => {
      // A page can be framed, and any frame can postMessage at us. Only our own window may ask.
      if (!event || event.source !== target) return
      const data = event.data
      if (!data || data.channel !== 'devchat' || data.type !== 'runtime' || !data.token) return
      let payload = {}
      try {
        payload = snapshot(target)
      } catch {
        // A snapshot that throws must still produce an answer, or the panel waits out its timeout
        // and sends the message with no runtime at all.
      }
      answer(target, data.token, payload)
    })
  }

  // Answering is not optional, and a silent failure here is the most expensive thing this module can
  // do: the panel cannot tell a throw apart from a recorder that was never injected, so it waits out
  // its timeout and the agent is told console and network were not recorded at all. plain() is what
  // should stop this from ever throwing — this is the belt to its braces, because the cost of being
  // wrong is a whole session that reads as a quiet page.
  function answer(target, token, runtime) {
    const send = (payload) => target.postMessage(
      { channel: 'devchat', type: 'runtime-result', token, runtime: payload }, '*'
    )
    try {
      send(runtime)
      return
    } catch (err) {
      // Retry with the tails alone. They are built from clipped primitives and hold no reference to
      // anything the page owns, so they clone when nothing else will — and they are the half worth
      // saving. Saying which globals were lost matters as much as saving them: a payload that is
      // quietly missing serverData looks exactly like a page that never had one.
      const runtimeOrEmpty = runtime || {}
      const droppedGlobals = ['serverData', 'analytics', 'storage']
        .filter((key) => runtimeOrEmpty[key] !== undefined)
      // The heartbeat is five primitives and survives this path by construction — which is the whole
      // reason it exists separately from the data it counts.
      const heartbeat = runtimeOrEmpty.heartbeat || safely(() => heartbeatOf(target))
      try {
        send({
          ...(heartbeat ? { heartbeat } : {}),
          console: runtimeOrEmpty.console || [],
          errors: runtimeOrEmpty.errors || [],
          network: runtimeOrEmpty.network || [],
          ...(runtimeOrEmpty.late ? { late: true } : {}),
          droppedGlobals,
          postError: clip(err && err.message, 200)
        })
      } catch { /* nothing further we can do from here */ }
    }
  }

  root.DEV_CHAT_RUNTIME = { install, snapshot, listen, LIMITS }

  // Self-install when loaded as a content script. Guarded so the test harness, which loads this file
  // into a bare object with no window, does not trip over it.
  if (root && typeof root.addEventListener === 'function' && root.document) {
    install(root)
  }
})(globalThis)
