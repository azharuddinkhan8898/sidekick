// plugins/sidekick/extension/capture.js
// The per-element capture that needs no MAIN-world access: computed styles, the ancestor chain, and
// a visibility verdict. Isolated world is enough — all three are plain DOM.
//
// Split out of panel.js so it can be tested without a browser, the same way pick.js is. panel.js
// owns the UI; this owns what an element looks like once you have one.
//
// The division of labour with the bridge is deliberate and documented in render-policy.js: the panel
// captures generously and sends what it cheaply can, and the bridge decides what is worth rendering.
// So this file does not try to be clever about what matters — it collects, and render-policy trims.
;(function (root) {
  'use strict'

  // The union of render-policy's STYLE_FIELDS and both STYLE_GROUPS. Duplicated here rather than
  // imported because a content script cannot require() from the bridge — they are separate processes
  // in separate languages of loading. Erring wide is the safe direction: a property captured and not
  // rendered costs nothing, while one never captured cannot be pulled later at any price.
  const STYLE_FIELDS = [
    'display', 'position', 'top', 'right', 'bottom', 'left', 'z-index',
    'width', 'height', 'max-width', 'min-height',
    'margin', 'padding', 'box-sizing',
    'color', 'background-color', 'background-image', 'opacity', 'visibility',
    'font-size', 'font-weight', 'line-height', 'text-align', 'font-family',
    'border', 'border-radius', 'box-shadow',
    'overflow', 'overflow-x', 'overflow-y', 'white-space', 'text-overflow',
    'transform', 'transition', 'pointer-events', 'cursor', 'float',
    // Only meaningful under a matching display mode, but capturing them unconditionally is cheaper
    // than deciding here — render-policy already knows when to show them.
    'flex-direction', 'align-items', 'justify-content', 'flex-wrap', 'gap', 'flex',
    'grid-template-columns', 'grid-template-rows'
  ]

  const MAX_ANCESTORS = 12
  const MAX_STYLE_VALUE = 200

  const clip = (value, max = MAX_STYLE_VALUE) => {
    const s = String(value == null ? '' : value)
    return s.length > max ? `${s.slice(0, max)}…` : s
  }

  const tagOf = (node) => String(node && node.tagName ? node.tagName : '').toLowerCase()

  // `div.board-grid#app` — enough for a human to find the node in the elements panel without being a
  // selector that has to be correct.
  function label(node) {
    const classes = Array.from((node && node.classList) || []).slice(0, 3)
    return `${tagOf(node)}${node && node.id ? `#${node.id}` : ''}${classes.length ? `.${classes.join('.')}` : ''}`
  }

  // Returns undefined rather than {} when nothing could be read: "nothing captured for styles" has to
  // keep meaning what it says.
  function computedStylesOf(node, getStyle) {
    if (!node || typeof getStyle !== 'function') return undefined
    let declared
    try {
      declared = getStyle(node)
    } catch {
      // A detached node throws in some engines. Losing the styles must not lose the element.
      return undefined
    }
    if (!declared || typeof declared.getPropertyValue !== 'function') return undefined

    const out = {}
    let found = 0
    for (const prop of STYLE_FIELDS) {
      let value
      try {
        value = declared.getPropertyValue(prop)
      } catch {
        continue
      }
      // An empty string means the property did not resolve at all. Shipping it would turn a short
      // block into forty lines of nothing, and render-policy's noise filter only drops *default*
      // values — it has no way to tell an unset property from a set one.
      if (value === '' || value == null) continue
      out[prop] = clip(value)
      found += 1
    }
    return found ? out : undefined
  }

  function ancestorsOf(node, getStyle) {
    if (!node) return []
    const chain = []
    let current = node.parentElement
    let depth = 0
    while (current && depth < MAX_ANCESTORS) {
      const styles = (() => {
        try {
          const s = getStyle(current)
          return s && typeof s.getPropertyValue === 'function' ? s : null
        } catch {
          return null
        }
      })()
      chain.push({
        tag: tagOf(current),
        id: current.id || '',
        classes: Array.from(current.classList || []).slice(0, 6),
        ...(styles ? { display: clip(styles.getPropertyValue('display'), 40) } : {})
      })
      current = current.parentElement
      depth += 1
    }
    return chain
  }

  // "It is not showing" is a question about which node to go and look at, so the verdict names one.
  // Checked in the order a human would: the element's own styles, then upward, then the box — a
  // hiding ancestor explains a zero box, and reporting the box first would bury the actual cause.
  const HIDDEN_BY = [
    { prop: 'display', value: 'none' },
    { prop: 'visibility', value: 'hidden' },
    { prop: 'opacity', value: '0' }
  ]

  function hidingRule(node, getStyle) {
    let declared
    try {
      declared = getStyle(node)
    } catch {
      return null
    }
    if (!declared || typeof declared.getPropertyValue !== 'function') return null
    for (const { prop, value } of HIDDEN_BY) {
      let actual
      try {
        actual = declared.getPropertyValue(prop)
      } catch {
        continue
      }
      if (String(actual).trim() === value) return `${prop}: ${value}`
    }
    return null
  }

  function visibilityOf(node, getStyle) {
    if (!node || typeof getStyle !== 'function') return { visible: true }

    const own = hidingRule(node, getStyle)
    if (own) return { visible: false, reason: `this element has ${own}` }

    let current = node.parentElement
    let depth = 0
    while (current && depth < MAX_ANCESTORS) {
      const rule = hidingRule(current, getStyle)
      if (rule) return { visible: false, reason: `ancestor <${label(current)}> has ${rule}` }
      current = current.parentElement
      depth += 1
    }

    // No rule explains it, so fall back to the box. Worth reporting on its own: an element collapsed
    // to nothing by its layout is invisible for a reason no style lookup will name.
    try {
      const box = node.getBoundingClientRect()
      if (box && (box.width === 0 || box.height === 0)) {
        return { visible: false, reason: `zero size (${box.width}x${box.height}) — collapsed by layout, not hidden by a style` }
      }
    } catch { /* no box available; assume visible rather than invent a reason */ }

    return { visible: true }
  }

  // The picker cannot reach an iframe: the frame consumes pointer events, so the parent document
  // never sees the mousemove, and content scripts are all_frames:false by design. Enumerating them
  // from the parent document needs no cross-origin access at all and answers the question the picker
  // cannot — which is a better fix than documenting the limitation.
  //
  // Attributes only, never `contentWindow`: reading into a cross-origin frame would throw, and the
  // src is the thing anyone actually asks about ("which URL is rendering the bot?").
  const MAX_IFRAMES = 10

  function iframesOf(doc) {
    let nodes = []
    try {
      nodes = Array.from(doc.querySelectorAll('iframe')).slice(0, MAX_IFRAMES)
    } catch {
      return undefined
    }
    if (!nodes.length) return undefined
    return nodes.map((el) => {
      const box = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 }
      return {
        src: String(el.getAttribute('src') || ''),
        id: String(el.getAttribute('id') || ''),
        name: String(el.getAttribute('name') || ''),
        w: Math.round(box.width),
        h: Math.round(box.height)
      }
    })
  }

  // The project's test-id attribute (session-config.js); data-testid unless the project says otherwise.
  // A test id is stable across renders and greppable, which a positional path is not.
  function testIdOf(el, attr) {
    const value = el && el.getAttribute ? el.getAttribute(attr) : null
    return value || ''
  }

  function selectorFor(el, attr) {
    const testId = testIdOf(el, attr)
    if (testId) return `[${attr}="${testId}"]`
    if (el.id) return `#${el.id}`
    const parts = []
    let node = el
    while (node && node.nodeType === 1 && parts.length < 6 && node.tagName !== 'BODY') {
      const tag = node.tagName.toLowerCase()
      const parent = node.parentElement
      if (!parent) { parts.unshift(tag); break }
      const siblings = Array.from(parent.children).filter((c) => c.tagName === node.tagName)
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag)
      node = parent
    }
    return parts.join(' > ')
  }

  // <html lang> first — it is the page's own statement, and many apps keep the language out of the
  // path. A leading locale segment (/en/…, /de/…) is the fallback.
  function langOf({ docLang, pathname } = {}) {
    const declared = String(docLang || '').trim()
    if (declared) return declared
    return (String(pathname || '').match(/^\/(en|fr|de|es|it|pt|nl|ja|zh)(?:-[A-Za-z]{2})?(\/|$)/) || [])[1] || ''
  }

  // The probe result forwarded whole (spec §8, D3): an allow-list here used to drop `hooks`, so
  // `context --hooks` was always empty. Page-wide parts are not the element's: `contexts` and the
  // page-scope contributions are cached by the panel and sent with every message, and element-scope
  // contributions ride on the element, not inside `react`. `file` goes as found — an absolute build path
  // or a frame URL — and the bridge, which knows where the project lives, makes it openable.
  function reactOf(probe) {
    const { extra, contexts, source, framework, ...rest } = probe || {}
    return {
      ...rest,
      available: Boolean(rest.available),
      stack: rest.stack || [],
      source: source && source.fileName
        ? {
            file: source.fileName,
            line: source.lineNumber,
            ...(source.columnNumber ? { col: source.columnNumber } : {}),
            ...(source.via ? { via: source.via } : {}),
            ...(source.server === true ? { server: true } : {})
          }
        : null
    }
  }

  // What a pick says about the build, remembered for later messages. devStack: a React 19 dev build was
  // seen even though no rung reached this element — so it is never reported as production. framework: what
  // the page's globals say built it (probe.js, frameworkOf).
  function buildOf(probe) {
    const p = probe || {}
    return {
      react: Boolean(p.available),
      via: (p.source && p.source.via) || '',
      ...(p.debugStackSeen ? { devStack: true } : {}),
      ...(p.framework && typeof p.framework === 'object' ? { framework: p.framework } : {})
    }
  }

  // The page's build after a pick. A pick outside React's tree on a React page (probe.js, reactOnPage) says
  // nothing about the page, so the previous build stands (spec §17.2 item 6); every other pick replaces it.
  function nextBuild(previous, probe) {
    if (probe && probe.available !== true && probe.outside === true) return previous
    return buildOf(probe)
  }

  // Page-scope contributions are cached across messages. A pick whose contributions could not be posted
  // forgets them: the previous pick's values would otherwise go out as if they were current.
  function nextPageExtra(previous, probe) {
    if (probe && probe.extraDropped) return null
    const { page } = extrasOf(probe)
    return Object.keys(page).length ? { ...(previous || {}), ...page } : previous
  }

  function extrasOf(probe) {
    const page = {}
    const element = {}
    for (const [name, entry] of Object.entries((probe && probe.extra) || {})) {
      if (!entry || typeof entry !== 'object') continue
      ;(entry.scope === 'page' ? page : element)[name] = entry
    }
    return { page, element }
  }

  // A page CSP without 'unsafe-inline' in style-src refuses a <style> element, even inside a shadow root
  // (spec §15's strict-CSP fixture). A constructed stylesheet is not subject to style-src, so it goes
  // first; <style> stays for an engine without one, or one that refuses to adopt it.
  function applyStyles(shadowRoot, css, {
    Sheet = typeof CSSStyleSheet === 'function' ? CSSStyleSheet : null,
    doc = typeof document !== 'undefined' ? document : null
  } = {}) {
    if (Sheet && shadowRoot && 'adoptedStyleSheets' in shadowRoot) {
      try {
        const sheet = new Sheet()
        sheet.replaceSync(css)
        shadowRoot.adoptedStyleSheets = [...shadowRoot.adoptedStyleSheets, sheet]
        return 'adopted'
      } catch {
        // Fall through to <style>.
      }
    }
    const style = doc.createElement('style')
    style.textContent = css
    shadowRoot.appendChild(style)
    return 'style'
  }

  // The panel's host lives under <html>, outside anything the app renders — until a framework regenerates
  // the whole document. A hydration error under Next's App Router (hydrateRoot(document)) does exactly that,
  // ~220 ms after load, and the host never came back (spec §17.1 #2). This puts the *same* element back on
  // the next animation frame, so its shadow root, listeners and state survive. A page that keeps removing
  // it is not fought: past 5 re-attaches in 10 s this stops, and says so once. `document`'s own children
  // are watched too, so a replaced <html> is followed.
  const REATTACH_MAX = 5
  const REATTACH_WINDOW_MS = 10000
  const REATTACH_GAVE_UP = '[sidekick] the page keeps removing the panel — stopped re-attaching'

  function keepAttached(host, { doc, Observer, schedule, now = Date.now, warn = () => {}, onReattach = () => {} }) {
    const times = []
    let count = 0
    let pending = false
    let stopped = false
    let watched = null
    let observer = null

    const watch = () => {
      const html = doc.documentElement
      if (html && html !== watched) {
        watched = html
        observer.observe(html, { childList: true })
      }
    }
    const reattach = () => {
      pending = false
      if (stopped || host.isConnected) return
      const t = now()
      while (times.length && t - times[0] >= REATTACH_WINDOW_MS) times.shift()
      if (times.length >= REATTACH_MAX) {
        stopped = true
        observer.disconnect()
        warn(REATTACH_GAVE_UP)
        return
      }
      const html = doc.documentElement
      if (!html) return // the next mutation, when an <html> arrives, tries again
      times.push(t)
      html.appendChild(host)
      count += 1
      onReattach(count)
    }

    observer = new Observer(() => {
      if (stopped) return
      watch()
      if (pending || host.isConnected) return
      pending = true
      schedule(reattach)
    })
    observer.observe(doc, { childList: true })
    watch()
    return {
      stop: () => { stopped = true; observer.disconnect() },
      get count () { return count }
    }
  }

  root.DEV_CHAT_CAPTURE = {
    computedStylesOf, ancestorsOf, visibilityOf, label, iframesOf, testIdOf, selectorFor, langOf, reactOf, extrasOf, buildOf, nextBuild, nextPageExtra, keepAttached, applyStyles, STYLE_FIELDS, MAX_ANCESTORS, MAX_IFRAMES
  }
})(globalThis)
