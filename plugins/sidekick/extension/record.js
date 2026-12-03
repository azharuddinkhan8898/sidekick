// plugins/sidekick/extension/record.js
// What the user did, as six verbs.
//
// The important structural difference from the picker in panel.js: these listeners are **passive**.
// The picker uses capture-phase preventDefault + stopPropagation because while picking, a click
// belongs to the panel. While recording, the click belongs to the app and must land — the user is
// genuinely using the product, and a swallowed click would record a flow that never happened.
//
// The one exception is Alt+click, which is the annotation gesture and is handled in panel.js. Here it
// only has to be *not recorded*, which shouldRecord does.
//
// Steps go straight to the bridge rather than accumulating here, because a recorded navigate reloads
// the document and takes this script's memory with it.
;(function (root) {
  'use strict'

  // Non-printing keys only. A printing key is already represented by the `fill` that follows it, so
  // recording both would double every character the user types.
  const NAV_KEYS = [
    'Enter', 'Escape', 'Tab', 'Backspace', 'Delete',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'
  ]

  const FILL_INPUT_TYPES = ['text', 'email', 'tel', 'number', 'password', 'search', 'url', 'date', 'month']
  const CHECK_INPUT_TYPES = ['checkbox', 'radio']
  const INTERACTIVE_TAGS = ['button', 'a', 'input', 'select', 'textarea', 'label', 'summary']
  const MAX_ATTRIBUTION_HOPS = 4
  const NAV_POLL_MS = 500
  const MAX_TEXT = 120

  const tagOf = (el) => String(el && el.tagName ? el.tagName : '').toLowerCase()
  const attrOf = (el, name) => (el && el.getAttribute ? el.getAttribute(name) : null) || ''
  const clip = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)

  const selectors = () => root.DEV_CHAT_SELECTORS || { candidatesFor: () => [], fieldNameFor: () => '' }

  const isInteractive = (el) => {
    const tag = tagOf(el)
    if (INTERACTIVE_TAGS.includes(tag)) return true
    const role = attrOf(el, 'role')
    return role === 'button' || role === 'link' || role === 'tab' || role === 'checkbox'
  }

  // React puts labels, icons and spans inside controls constantly, and event.target is whichever leaf
  // was under the cursor. Recording the leaf produces a selector Playwright can click and the app
  // ignores, because the handler is on the ancestor. Bounded to four hops so a click on ordinary page
  // text cannot be attributed to some distant wrapper.
  function interactiveTarget(el) {
    let node = el
    let hops = 0
    while (node && hops <= MAX_ATTRIBUTION_HOPS) {
      if (isInteractive(node)) return node
      node = node.parentElement
      hops += 1
    }
    return el
  }

  // Which verb a `change` event on this element means. Buttons are absent deliberately: they are
  // clicks, and a click is recorded from the click event.
  function verbForElement(el) {
    const tag = tagOf(el)
    if (tag === 'textarea') return 'fill'
    if (tag === 'select') return 'select'
    if (tag !== 'input') return null
    const type = String(attrOf(el, 'type') || 'text').toLowerCase()
    if (CHECK_INPUT_TYPES.includes(type)) return 'check'
    if (FILL_INPUT_TYPES.includes(type)) return 'fill'
    return null // file, submit, range and the rest are out of scope by design
  }

  const isCheckControl = (el) => verbForElement(el) === 'check'

  // The checkbox or radio a click will toggle, or null. A label counts through `control` — the
  // browser's own association, covering both a wrapped input and `for=` — because the click on the
  // label is what toggles the input, and the `change` that follows is the step worth keeping.
  function toggledBy(el) {
    if (isCheckControl(el)) return el
    if (tagOf(el) === 'label' && el.control && isCheckControl(el.control)) return el.control
    return null
  }

  function targetOf(el, doc) {
    return {
      tag: tagOf(el),
      text: clip(el.innerText),
      candidates: selectors().candidatesFor(el, doc)
    }
  }

  // Plan 18: `hint(el, doc)` is the panel's list detector (DEV_CHAT_LIST.rowHint). Its answer rides with
  // the step as `listHint`, only when there is one, and a hint that throws never costs the step.
  function hintFor(hint, el, doc) {
    if (typeof hint !== 'function') return {}
    try {
      const listHint = hint(el, doc)
      return listHint ? { listHint } : {}
    } catch {
      return {}
    }
  }

  function clickStep(el, doc, at, hint) {
    if (!el) return null
    const target = interactiveTarget(el)
    return { verb: 'click', at, target: targetOf(target, doc), ...hintFor(hint, target, doc) }
  }

  function fillStep(el, doc, at, hint) {
    if (!el) return null
    return {
      verb: 'fill',
      at,
      field: selectors().fieldNameFor(el),
      // The literal value. Replay has to type exactly this; whether it is a secret is decided by the
      // bridge with redact.js's rules, so there is one home for that judgment rather than two.
      value: String(el.value == null ? '' : el.value),
      target: targetOf(el, doc),
      ...hintFor(hint, el, doc)
    }
  }

  function selectStep(el, doc, at, hint) {
    if (!el) return null
    return { verb: 'select', at, value: String(el.value == null ? '' : el.value), target: targetOf(el, doc), ...hintFor(hint, el, doc) }
  }

  // `via` is the label the user actually clicked, when there was one. The state comes from the input,
  // the target from the label: a styled toggle hides its input (display:none), which Playwright's
  // check()/uncheck() will wait on forever, while on a label it reads the control's state and clicks
  // the label — verified against a display:none input, and a no-op when already in that state.
  function checkStep(el, doc, at, via = null) {
    if (!el) return null
    return { verb: 'check', at, checked: Boolean(el.checked), target: targetOf(via || el, doc) }
  }

  function pressStep(key, el, doc, at) {
    if (!NAV_KEYS.includes(String(key))) return null
    return { verb: 'press', at, key: String(key), target: el ? targetOf(el, doc) : { candidates: [] } }
  }

  const navigateStep = (url, cause, at) => ({ verb: 'navigate', at, url: String(url), cause: cause || 'spa' })

  // D4 (spec §12). A full page load runs a fresh panel.js with no recorder while the bridge still holds
  // the recording, so the bar showed "recording" while nothing was captured. The panel asks this on
  // every snapshot: once per load, never while ⏺ Rec is starting (that path installs the recorder itself),
  // never twice (a worker reap reconnects the port and sends another snapshot), never between ⏹ and
  // Save (the bridge holds the recording until then), and only in the tab that is recording: the worker
  // says `here` for that tab's snapshots, and every other tab of the app gets a snapshot on a reap too.
  const shouldResume = ({ recording, recorder, starting, stopping, here } = {}) =>
    Boolean(recording && recording.active) && !recorder && !starting && !stopping && here === true

  // The load itself, as a step. `late` marks where the recorder was missing. The bridge stores it
  // origin-relative; replay waits for it rather than reloading (Plan 4 ruling 9).
  const resumeStep = (href) => ({ ...navigateStep(href, 'load', 0), late: true })

  function shouldRecord(event, { isOurs } = {}) {
    if (!event) return false
    // Alt is the annotation gesture. Recording it as well would put a click in the flow at the moment
    // the user was pointing at something to describe it.
    if (event.altKey) return false
    if (typeof isOurs === 'function' && isOurs(event)) return false
    const el = event.target
    return Boolean(el && el.tagName)
  }

  const pathOf = (win) => `${win.location.pathname}${win.location.search || ''}`

  // `intervalMs: 0` starts no timer and leaves `checkNavigation` to the caller — which is how the test
  // drives route changes deterministically instead of sleeping on a poll.
  //
  // Polled rather than hooked, for the reason panel.js's `trail` is: patching history from the isolated
  // world would never see the page's own pushState calls, because each world holds its own wrapper.
  // `defer` runs fn at the end of the current task and returns a cancel — setTimeout(fn, 0) by default,
  // injectable so a test decides when the task ends.
  const endOfTask = (fn) => {
    const timer = setTimeout(fn, 0)
    return () => clearTimeout(timer)
  }

  function install({ doc, win, send, isOurs, intervalMs = NAV_POLL_MS, defer = endOfTask, hint = null } = {}) {
    const startedAt = Date.now()
    const at = () => Date.now() - startedAt
    // Single slot: only the focused field can have an unflushed value, so a Map would be a Map of one.
    let pendingFill = null
    // What was last emitted for a fill. Enter and `change` both legitimately want to record the same
    // field, and on a submit both fire — so de-duplication is on the *value*, not on the event. Doing
    // it by suppressing `change` after an Enter would lose a genuine second edit before blurring.
    let lastFill = { el: null, value: null }
    let lastPath = pathOf(win)
    // A click that should toggle a checkbox or radio, held until we know whether it did. One physical
    // click on a label fires label click → the browser's activation click on the input → change, all
    // in the same task, and recording all three made a step replay could not perform (the input is
    // usually hidden) and that would have toggled the box back if it could. So the click is held: a
    // `change` on its control replaces it with one `check`; anything else — the end of the task, the
    // next click, stop — emits it as the click it was. Never just dropped: a UI kit's radio list may select
    // in its own click handler and its native radio never fires change, so a dropped click is a lost
    // answer and, on replay, a disabled Submit.
    let pendingToggle = null

    // `wallTs`: when the event happened, by the wall clock. The bridge dates the step by it (a click
    // reaches the bridge after the app's own request it caused has already started), so a variable
    // captured later knows which step its API call followed (Plan 10).
    const emit = (step) => { if (step) send({ ...step, wallTs: startedAt + (Number(step.at) || 0) }) }

    const clearPending = () => {
      if (pendingToggle) pendingToggle.cancel()
      pendingToggle = null
    }
    const flushPending = () => {
      if (!pendingToggle) return
      const { el, at: clickedAt } = pendingToggle
      clearPending()
      emit(clickStep(el, doc, clickedAt, hint))
    }

    const emitFill = (el) => {
      const value = String(el.value == null ? '' : el.value)
      pendingFill = null
      if (lastFill.el === el && lastFill.value === value) return // already recorded, exactly as it is
      lastFill = { el, value }
      emit(fillStep(el, doc, at(), hint))
    }

    // A click that toggles a checkbox or radio is held (see pendingToggle): the `change` it causes
    // becomes the one `check` step, which is idempotent on replay where a click is not.
    const onClick = (event) => {
      if (!shouldRecord(event, { isOurs })) return
      const target = interactiveTarget(event.target)
      const control = toggledBy(target)
      if (target === control && pendingToggle && pendingToggle.control === control) return // activation click
      flushPending()
      if (!control) return emit(clickStep(event.target, doc, at(), hint))
      pendingToggle = { el: event.target, label: target, control, at: at(), cancel: () => {} }
      pendingToggle.cancel = defer(flushPending)
    }

    const onInput = (event) => {
      if (!shouldRecord(event, { isOurs })) return
      if (verbForElement(event.target) === 'fill') pendingFill = event.target
    }

    const onChange = (event) => {
      if (!shouldRecord(event, { isOurs })) return
      const el = event.target
      const verb = verbForElement(el)
      if (!verb) return
      if (verb === 'fill') return emitFill(el)
      if (verb === 'select') return emit(selectStep(el, doc, at(), hint))
      const claimed = pendingToggle && pendingToggle.control === el ? pendingToggle : null
      if (claimed) clearPending()
      else flushPending()
      const via = claimed && claimed.label !== el ? claimed.label : null
      emit(checkStep(el, doc, at(), via))
    }

    const onKeyDown = (event) => {
      if (!shouldRecord(event, { isOurs })) return
      if (!NAV_KEYS.includes(String(event.key))) return
      // Enter usually submits without ever firing `change`, so the typed value would simply be missing
      // and the replay would submit an empty field. Flush it first, so the steps land in the order
      // they happened.
      if (event.key === 'Enter' && pendingFill === event.target) emitFill(event.target)
      emit(pressStep(event.key, event.target, doc, at()))
    }

    const checkNavigation = () => {
      const path = pathOf(win)
      if (path === lastPath) return false
      lastPath = path
      emit(navigateStep(path, 'spa', at()))
      return true
    }

    doc.addEventListener('click', onClick, true)
    doc.addEventListener('input', onInput, true)
    doc.addEventListener('change', onChange, true)
    doc.addEventListener('keydown', onKeyDown, true)
    const timer = intervalMs ? setInterval(checkNavigation, intervalMs) : null

    return {
      checkNavigation,
      stop() {
        flushPending()
        doc.removeEventListener('click', onClick, true)
        doc.removeEventListener('input', onInput, true)
        doc.removeEventListener('change', onChange, true)
        doc.removeEventListener('keydown', onKeyDown, true)
        if (timer) clearInterval(timer)
      }
    }
  }

  root.DEV_CHAT_RECORD = {
    clickStep, fillStep, selectStep, checkStep, pressStep, navigateStep,
    verbForElement, interactiveTarget, shouldRecord, install, shouldResume, resumeStep,
    NAV_KEYS, FILL_INPUT_TYPES, CHECK_INPUT_TYPES, NAV_POLL_MS
  }
})(globalThis)
