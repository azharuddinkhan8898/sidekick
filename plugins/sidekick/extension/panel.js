// extension/panel.js — the chat UI and the element picker. Runs in the default ISOLATED world.
//
// Isolation is deliberate: it is what keeps the app's Tailwind, styled-components and global event
// handlers from reaching our DOM, and it is what gives us `chrome.runtime`. The cost is that we
// cannot see React fibers from here at all (see probe.js), so anything React-related is asked for
// over window.postMessage and merged in when it comes back.
(() => {
  'use strict'
  if (window.__devChatPanelInstalled) return
  window.__devChatPanelInstalled = true

  const PROBE_ATTR = 'data-devchat-probe'
  const PROBE_TIMEOUT_MS = 400
  // The recorder answers in single-digit milliseconds when it is present, so this budget is not for
  // the round trip — it is headroom for a main thread mid-render, where a 400ms window was tight
  // enough to lose the whole tail and leave no trace that it had.
  const RUNTIME_TIMEOUT_MS = 1200
  const INJECT_TIMEOUT_MS = 1500 // service worker wake-up plus one scripting.executeScript
  const CAPTURE_HEADSTART_MS = 350 // enough for a local round trip; short enough to read as the click landing
  const MAX_TEXT = 400
  const MAX_HTML = 800
  // The project's test-id attribute (session-config.js, which leads this entry); data-testid by default.
  const testIdAttr = () => (globalThis.DEV_CHAT_SESSION_CONFIG && globalThis.DEV_CHAT_SESSION_CONFIG.testIdAttribute) || 'data-testid'
  // Mirrors bridge/chat-images.js's own caps. Enforced here too so a rejection is instant and local
  // rather than a round trip to the bridge for something the user can already see is too big.
  const MAX_IMAGES_PER_MESSAGE = 4
  const MAX_IMPORT_FILE_BYTES = 32 * 1024 * 1024 // bridge/recording-file.js's cap, checked here first
  const MAX_CHAT_IMAGE_BYTES = 6 * 1024 * 1024
  const IMAGE_TYPE_RE = /^image\/(png|jpeg|gif|webp)$/
  // Plan 16a: a Sidekick export attached for Claude to investigate — Import's cap (ruling 11), 4 a message.
  // Plan 17: any other file goes up the same way and counts against the same 4 (ruling 1).
  const MAX_ATTACHED_EXPORT_BYTES = 32 * 1024 * 1024
  const MAX_EXPORTS_PER_MESSAGE = 4

  const state = {
    status: 'idle',
    messages: [],
    notes: [], // interim notes for the turn currently in flight — Claude's own words
    activity: [], // tool calls from the PostToolUse hook, ephemeral and never persisted
    // Ids of user messages the bridge is still holding — nothing has polled them yet. Mirrors
    // session.queue, and is what the "pending" tag is rendered from.
    queue: [],
    // Which activity rows and past-turn logs the user has opened. Kept here rather than in the DOM
    // because the body's innerHTML is replaced on every bridge event — several times a second during
    // a busy turn — so anything stored in the markup would snap shut under the reader.
    expanded: new Set(),
    driving: null, // the drive action the launcher is running right now, or null — see renderDrivebar
    // The live control grant: { active, why }. Distinct from `driving`, which is one in-flight action.
    // A grant spans many of them and the gaps in between, which is exactly why the banner keys off
    // this rather than off `driving`.
    control: { active: false, why: '' },
    // The in-flight recording's counts, straight from the bridge. Deliberately not a local tally: a
    // recorded navigate reloads this page, and a count kept here would restart at zero mid-recording.
    recording: { active: false, steps: 0, checks: 0 },
    // The in-flight run's progress, and the last finished report once one exists. Also straight from
    // the bridge — a replay reloads the tab on its own `navigate` steps, same reasoning as recording.
    run: { active: false, runId: '', name: '', n: 0, total: 0, report: null },
    attachments: [],
    // Pasted or dropped images waiting to go out with the next message. Separate from `attachments`
    // (picked elements) rather than one polymorphic array: the two chip rows render completely
    // differently (a name/source label versus a thumbnail), and mixing kinds into one list would mean
    // every consumer of `attachments` re-learning to skip the kind it does not handle.
    images: [],
    // Plan 16a: Sidekick exports attached to the next message — { name, status: 'uploading' | 'ready', id,
    // kind, bytes }. Uploaded the moment they're added (the bridge checks them), so a message carries ids.
    exports: [],
    // Chat-image bytes fetched back from the bridge after a reload, keyed by `${messageId}:${n}`.
    // Populated lazily by renderMessages the first time a historical message with images is drawn —
    // the bridge only sends {n, name, mime, ext} on hydrate, not the bytes themselves.
    imageCache: new Map(),
    // Set for exactly one render, by the act of sending: see renderMessages.
    forceBottomOnce: false,
    picking: false,
    // Collapsed is the resting state: the panel is docked over the app you opened it to look at, so
    // taking 420px of it should be the deliberate act rather than the default. Overridden per launch
    // by `--expanded` on either skill, which arrives on the first /api/state — see applyPanelPref.
    collapsed: true,
    bridgeDown: false,
    bridgeAddr: '', // which port the bridge is on, from the worker's bridge-down message
    // 'with' (default) sends the page/element context block on every message, same as before this
    // field existed. 'only' sends just the typed text — see the composer's contextMode <select>.
    contextMode: 'with',
    // Plan 17 ruling 9: the bridge's Auto/Ask, mirrored. Never stored here: it follows the bridge, which
    // goes back to Ask on every launch.
    permission: 'ask',
    // Plan 17: Settings, as the bridge last said ({ screenRecording }), and what the open view shows.
    settings: { screenRecording: true },
    settingsLocked: {},
    settingsSaving: false
  }

  // ---- shadow root ---------------------------------------------------------------------------

  const host = document.createElement('div')
  host.id = 'dev-chat-host'
  // documentElement, not body: apps re-render body subtrees and we must not be swept away.
  document.documentElement.appendChild(host)
  // A framework that hydrates the whole document (Next's App Router) regenerates <html>'s children on a
  // hydration error and takes this host with them (spec §17.1 #2). The same element goes back, so the shadow
  // root, its listeners and the panel's state survive; data-devchat-reattached counts it for the live checks.
  globalThis.DEV_CHAT_CAPTURE.keepAttached(host, {
    doc: document,
    Observer: MutationObserver,
    schedule: (fn) => requestAnimationFrame(fn),
    warn: (message) => console.warn(message),
    onReattach: (count) => { host.dataset.devchatReattached = String(count) }
  })
  // `open`, not `closed`. Style encapsulation is identical either way — that is what actually keeps
  // the app's Tailwind and styled-components out. `closed` would additionally hide the panel from
  // DevTools and from Playwright's selectors, which for a developer tool costs more than it buys:
  // it would make the panel un-inspectable and its own live check unwritable.
  const root = host.attachShadow({ mode: 'open' })

  // Constructed stylesheet first: a strict page CSP refuses a <style> element (see capture.js).
  host.dataset.devchatStyles = globalThis.DEV_CHAT_CAPTURE.applyStyles(root, globalThis.DEV_CHAT_CSS)

  const wrap = document.createElement('div')
  wrap.className = 'wrap'
  wrap.innerHTML = `
    <div class="grip"></div>
    <header>
      <span class="dot" data-el="dot"></span>
      <span class="title">Sidekick<span class="project" data-el="project"></span></span>
      <button data-el="pick" title="Select an element on the page">⌖ Pick</button>
      <button class="icon" data-el="railpick" title="Select an element on the page">⌖</button>
      <button data-el="rec" title="Record a session">⏺</button>
      <button data-el="reclist" title="Saved recordings">▤</button>
      <button data-el="settings" title="Settings">⚙</button>
      <button class="icon" data-el="collapse" title="Collapse">›</button>
    </header>
    <div class="body" data-el="body"></div>
    <div class="composer">
      <div class="chips" data-el="chips"></div>
      <div class="img-chips" data-el="imgChips"></div>
      <div class="chips export-chips" data-el="exportChips"></div>
      <textarea data-el="input" placeholder="Ask about the page, or describe a change… (paste or drop an image or any file)" rows="3"></textarea>
      <div class="row">
        <button data-el="attach" title="Attach a file — an export .zip, a screenshot, a PDF, anything">📎</button>
        <span class="hint" title="Enter to send · Shift+Enter for a newline">⏎ send · ⇧⏎ newline</span>
        <select data-el="permission" title="Ask: Claude asks before it clicks, types or navigates. Auto: it just does.">
          <option value="ask">Ask</option>
          <option value="auto">Auto</option>
        </select>
        <select data-el="contextMode" title="Whether page context rides along with your message">
          <option value="with">With context</option>
          <option value="only">Only message</option>
        </select>
        <button data-el="send">Send</button>
      </div>
    </div>`
  root.appendChild(wrap)

  const $ = (name) => root.querySelector(`[data-el="${name}"]`)
  const els = {
    dot: $('dot'), body: $('body'), chips: $('chips'), imgChips: $('imgChips'), exportChips: $('exportChips'), input: $('input'),
    send: $('send'), pick: $('pick'), attach: $('attach'), railpick: $('railpick'), collapse: $('collapse'),
    rec: $('rec'), reclist: $('reclist'), settings: $('settings'), contextMode: $('contextMode'), permission: $('permission'),
    project: $('project')
  }
  const composerEl = root.querySelector('.composer')

  // ---- highlight overlay (lives in the shadow root so the app never sees it) -------------------

  const overlay = document.createElement('div')
  Object.assign(overlay.style, {
    position: 'fixed', pointerEvents: 'none', zIndex: '2147482999', display: 'none',
    border: '2px solid #3d6be5', background: 'rgba(61,107,229,.14)', borderRadius: '2px'
  })
  const label = document.createElement('div')
  Object.assign(label.style, {
    position: 'fixed', pointerEvents: 'none', zIndex: '2147483001', display: 'none',
    background: '#3d6be5', color: '#fff', font: '11px/1.4 -apple-system, sans-serif',
    padding: '2px 6px', borderRadius: '3px', whiteSpace: 'nowrap'
  })
  root.append(overlay, label)

  // While picking, the panel hides itself so the whole viewport is selectable — which means the
  // header's own `⌖ Pick` toggle is gone too. This pill is then the only affordance left for
  // getting back without choosing an element, so it is required, not decorative.
  const pickbar = document.createElement('div')
  pickbar.className = 'pickbar'
  pickbar.innerHTML = `
    <span>⌖ Click any element to attach it</span>
    <button data-el="cancelpick">Cancel · Esc</button>`
  root.appendChild(pickbar)

  // Sits at the bottom of the viewport rather than the top, where the pickbar already lives — the
  // two can never be up at once today, but a banner about losing control of your own browser is a
  // bad thing to have race a pill about picking elements.
  const drivebar = document.createElement('div')
  drivebar.className = 'drivebar'
  root.appendChild(drivebar)

  // ---- recording ------------------------------------------------------------------------------
  //
  // Three pieces of chrome live in the page rather than in the panel, because the panel is hidden for
  // the whole recording: the bar, the gear on an Alt-selected element, and a host for the save card and
  // the checkpoint modal. All three are in the shadow root, so the app's CSS cannot reach them and
  // `isOurs` recognises their events — which is what stops the Stop button being recorded as a step.

  const recbar = document.createElement('div')
  recbar.className = 'recbar'
  const recgear = document.createElement('button')
  recgear.className = 'recgear'
  recgear.textContent = '⚙'
  recgear.title = 'Add a check on this element'
  const modalhost = document.createElement('div')
  modalhost.className = 'modalhost'
  root.append(recbar, recgear, modalhost)

  let recorder = null // the install() handle while recording
  let recordingStarting = false // between ⏺ Rec and the recorder being installed — see resumeRecording
  let recordingStopping = false // between ⏹ and Save/Discard: the bridge still holds the recording
  // { el, target } — the Alt-selected element showing its gear. Whether it already has a checkpoint
  // is not stored here: the gear's own click handler asks the bridge fresh every time, below, so a
  // checkpoint added elsewhere in the meantime is never missed.
  let annotated = null
  let listOpen = false
  // Plan 17 ruling 19: the Settings view takes over the body the same way; at most one of the two is open.
  let settingsOpen = false
  let recordingsCache = [] // last recordings-list fetch, re-rendered locally when history toggles
  // Plan 20: this project's folders from the same fetch, and which ones this viewer has closed (kept in
  // chrome.storage.local, like the panel's width: it means nothing to anyone else).
  let foldersCache = []
  let closedFolders = []
  let pendingFolderDelete = null // the folder the delete dialog is about
  let pendingMove = null // the recording the Move to… menu is about
  let lastSaveFolderId = null // the folder this panel last saved a recording into (ruling 14)
  let dragging = null // the recording id being dragged in the list (ruling 13)
  let launcherAttached = false
  const expandedHistory = new Set() // recording ids currently showing their run-history dropdown
  const historyById = {} // recording id -> 'loading' | the runs array once fetched
  // Plan 21 (ruling 11): a folder's ▸ History, kept the same way, and which of its runs show their card.
  const expandedFolderHistory = new Set()
  const folderHistoryById = {}
  const expandedFolderRuns = new Set()
  // The continuation for whichever prompt/confirm modal is currently open. This session runs inside
  // a Playwright-driven browser with no `page.on('dialog')` handler, and Playwright's default for an
  // unhandled dialog is to auto-dismiss it instantly — a native window.prompt/confirm/alert here would
  // flash and vanish before a human ever saw it. These stand in for them, backed by the same
  // `.modalhost` the save card and checkpoint modal already use.
  let pendingPrompt = null // called with the typed value; dropped on cancel
  let pendingConfirm = null // called with no value; dropped on cancel

  // Fire and forget, for steps. A step's result is a count the bar gets from the bridge's own event
  // anyway, and awaiting each one would serialise a fast clicker's input behind round trips.
  const bridgeSend = (type, body) => {
    try {
      if (port) port.postMessage({ type, body })
    } catch {
      state.bridgeDown = true
    }
  }

  // Awaited, for the calls whose answer changes what happens next: stop (saved or a name clash), list,
  // rename, delete, export, run. Keyed by `<type>-result` AND a per-call reqId, which sw.js echoes
  // back — matching on type alone let two concurrent calls of the same type (the expanded run view
  // fetching several screenshots at once, the first place this codebase ever did that) each answer
  // whichever response landed first, since port.onMessage fires every registered listener for every
  // message rather than routing one reply to the one caller that asked for it.
  let bridgeCallSeq = 0
  // `failOnBridgeDown`: the worker answers a call it couldn't make with a bridge-down, never a `-result`, so a
  // call the user is waiting on (an attached export) ends there instead of at the timeout.
  function setPermission(mode) {
    state.permission = mode === 'auto' ? 'auto' : 'ask'
    els.permission.value = state.permission
  }

  function bridgeCall(type, body, { timeoutMs = 11000, failOnBridgeDown = false } = {}) {
    return new Promise((resolve) => {
      if (!port) return resolve({ ok: false, body: {} })
      bridgeCallSeq += 1
      const reqId = bridgeCallSeq
      const want = `${type}-result`
      let done = false
      const finish = (result) => {
        if (done) return
        done = true
        port.onMessage.removeListener(onMessage)
        resolve(result)
      }
      const onMessage = (msg) => {
        if (msg && msg.type === want && msg.reqId === reqId) finish(msg)
        else if (failOnBridgeDown && msg && msg.type === 'bridge-down') finish({ ok: false, body: { reason: 'the bridge is not running' } })
      }
      port.onMessage.addListener(onMessage)
      try {
        port.postMessage({ type, body, reqId })
      } catch {
        return finish({ ok: false, body: {} })
      }
      // Must exceed sw.js's own per-request ceiling (10000ms default in call(), used for every
      // RECORD_ROUTES entry) — otherwise a round trip landing between the two budgets gives up here
      // and shows "Bridge unreachable" while the worker's fetch is still patiently in flight and the
      // bridge may go on to genuinely start the action server-side, with nothing on this side to show
      // for it. A route with its own budget in sw.js passes a longer one.
      setTimeout(() => finish({ ok: false, body: { reason: 'the bridge did not answer' } }), timeoutMs)
    })
  }

  function renderRecbar() {
    const on = Boolean(state.recording && state.recording.active)
    recbar.classList.toggle('on', on)
    if (on) recbar.innerHTML = globalThis.DEV_CHAT_RECORD_UI.renderRecordBar({ ...state.recording, armed: Boolean(inputArm) })
  }

  const closeModal = () => { modalhost.classList.remove('on'); modalhost.innerHTML = '' }

  const openModal = (html) => { modalhost.innerHTML = html; modalhost.classList.add('on') }

  // The thumbnail is already the full image, just cropped to a 44px square (see img-chip's
  // object-fit: cover in panel-css.js) — so expanding it is just displaying the same `src` larger,
  // no separate full-size asset to fetch.
  function openImageModal(src, label) {
    openModal('<div class="imgmodal"><div class="imgmodal-card">' +
      '<button class="imgmodal-close" data-imgmodal-close="1" title="Close">✕</button>' +
      `<img src="${escape(src)}" alt="${escape(label || 'image')}">` +
      '</div></div>')
  }

  // Plan 13 (HAR spec §3.5): what the user does is logged for the session's HAR whether or not they are
  // recording — a second recorder of its own, started once per document, with the first snapshot (the port
  // is up by then). Recording installs and stops its own recorder; this one is never touched by it.
  let sessionActions = null
  function startSessionActions() {
    if (sessionActions || !globalThis.DEV_CHAT_SESSION_ACTIONS) return
    sessionActions = globalThis.DEV_CHAT_SESSION_ACTIONS.start({
      install: globalThis.DEV_CHAT_RECORD.install,
      navigateStep: globalThis.DEV_CHAT_RECORD.navigateStep,
      doc: document,
      win: window,
      isOurs,
      send: (step) => bridgeSend('session-action', step),
      href: location.href
    })
  }

  // Plan 14 (replay spec §5.4): the screen recording rides the same port. Once per document, on the
  // first snapshot; the link checks that the MAIN-world recorder answered and asks for it if not.
  let replayLink = null
  function startReplayLink() {
    const config = globalThis.DEV_CHAT_SESSION_CONFIG && globalThis.DEV_CHAT_SESSION_CONFIG.replay
    if (replayLink || !globalThis.DEV_CHAT_REPLAY_LINK || !config || !config.recId) return
    replayLink = globalThis.DEV_CHAT_REPLAY_LINK.connect({
      win: window, send: bridgeSend, call: bridgeCall, inject: injectReplay, recId: config.recId
    })
    reconcileRecorder() // Plan 17: the page may have loaded before the launcher's flag caught up
  }

  function injectReplay() {
    return new Promise((resolve) => {
      if (!port) return resolve(false)
      let done = false
      const finish = (ok) => { if (!done) { done = true; port.onMessage.removeListener(onMessage); resolve(ok) } }
      const onMessage = (msg) => { if (msg && msg.type === 'replay-injected') finish(Boolean(msg.ok)) }
      port.onMessage.addListener(onMessage)
      try {
        port.postMessage({ type: 'inject-replay' })
      } catch {
        return finish(false)
      }
      setTimeout(() => finish(false), INJECT_TIMEOUT_MS)
    })
  }

  function installRecorder() {
    // Hidden outright, not collapsed: a 44px rail still covers the right edge of the page, and the
    // whole point is that the user works normally for the duration.
    wrap.classList.add('hidden')
    // Never two at once: a second recorder would capture every click and fill twice.
    if (recorder) recorder.stop()
    recorder = globalThis.DEV_CHAT_RECORD.install({
      doc: document,
      win: window,
      isOurs,
      // Plan 18: where in a repeated list each click, fill or select happened, for the item form.
      hint: globalThis.DEV_CHAT_LIST.rowHint,
      send: onRecordedStep
    })
  }

  // ---- Plan 18: inputs (spec §5.1, §5.2, §5.3) ---------------------------------------------------------

  const IN_UI = () => globalThis.DEV_CHAT_INPUT_UI
  // {x} Input on the bar arms the next click, fill or select (C); the save card's {x} which …? opens the
  // same form for a step already recorded (B). `inputForm` is the open form: its step, draft and check.
  let inputArm = null
  let inputForm = null
  let inFlightInputs = []

  function onRecordedStep(step) {
    if (!inputArm || !['click', 'fill', 'select'].includes(step.verb)) return bridgeSend('record-step', step)
    inputArm = null
    renderRecbar()
    // Awaited this once, for the step's number (ruling 7): the form saves against it.
    bridgeCall('record-step', step).then((res) => {
      const n = res.ok && res.body && res.body.n
      if (n) openInputForm(n, 'bar')
    })
  }

  function toggleInputArm(on = !inputArm) {
    inputArm = on ? { at: Date.now() } : null
    renderRecbar()
  }

  async function openInputForm(n, from) {
    const listed = await bridgeCall('recordings-list', {})
    const steps = (listed.body && listed.body.inFlight) || []
    inFlightInputs = (listed.body && listed.body.inFlightInputs) || []
    const step = steps.find((s) => s.n === Number(n))
    if (!step) return
    const taken = [...inFlightInputs.map((i) => i.name), ...steps.filter((s) => s.verb === 'capture').map((s) => s.name)]
    const variables = CP_UI().variablesOf(steps, step.n)
    const isValue = step.verb === 'fill' || step.verb === 'select'
    if (!isValue && !step.listHint) {
      inputForm = null
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title: 'Not in a list', body: 'That click wasn\'t inside a list — it stays a normal step.' }))
      return
    }
    const draft = isValue ? IN_UI().defaultValueDraft(step, { taken }) : IN_UI().defaultItemDraft(step, { taken })
    inputForm = { kind: isValue ? 'value' : 'item', step, draft, check: null, from, variables, timer: null, seq: 0 }
    renderInputForm()
    if (!isValue) requestInputCheck(0)
  }

  // Re-rendered whole on every change, with the field being typed in kept focused where the caret was.
  function renderInputForm(error) {
    if (!inputForm) return
    const f = inputForm
    const focused = modalhost.querySelector('[data-input]:focus')
    const keep = focused ? { path: focused.getAttribute('data-input'), at: focused.selectionStart } : null
    const html = f.kind === 'item'
      ? IN_UI().renderItemForm({ step: f.step, level: f.step.listHint.levels[f.draft.level], draft: f.draft, check: f.check, inputs: inFlightInputs, variables: f.variables })
      : IN_UI().renderValueForm({ step: f.step, draft: f.draft, inputs: inFlightInputs, variables: f.variables })
    openModal(html)
    drawOutlines()
    if (error) {
      const slot = modalhost.querySelector('.if-actions')
      if (slot) slot.insertAdjacentHTML('beforebegin', `<div class="if-check if-bad">${IN_UI().escape(error)}</div>`)
    }
    if (keep) {
      const again = modalhost.querySelector(`[data-input="${keep.path}"]`)
      if (again) {
        again.focus()
        if (typeof keep.at === 'number' && again.setSelectionRange) again.setSelectionRange(keep.at, keep.at)
      }
    }
  }

  // The live check, debounced: only the newest answer is shown.
  function requestInputCheck(delayMs = 250) {
    if (!inputForm || inputForm.kind !== 'item') return
    const f = inputForm
    clearTimeout(f.timer)
    f.timer = setTimeout(async () => {
      f.seq += 1
      const seq = f.seq
      const res = await bridgeCall('record-match', IN_UI().matchBody(f.step, f.draft, inFlightInputs))
      if (inputForm !== f || seq !== f.seq) return
      f.check = res.ok ? res.body : { ok: false, count: 0, total: 0, verified: true, reason: (res.body && res.body.reason) || 'the check could not run' }
      renderInputForm()
    }, delayMs)
  }

  function changeInputForm(path, value) {
    if (!inputForm) return
    inputForm.draft = IN_UI().applyItemInput(inputForm.draft, path, value, inputForm.step)
    if (inputForm.kind === 'item') inputForm.check = null
    renderInputForm()
    requestInputCheck()
  }

  function closeInputForm() {
    const f = inputForm
    inputForm = null
    if (f) clearTimeout(f.timer)
    closeModal()
    drawOutlines()
    // From the save card, back to it, re-read from the bridge.
    if (f && f.from === 'card') stopRecording()
  }

  async function saveInputForm() {
    const f = inputForm
    if (!f) return
    const body = f.kind === 'item' ? IN_UI().targetBody(f.step, f.draft, f.check) : IN_UI().valueBody(f.step, f.draft)
    const res = await bridgeCall('record-step-target', body)
    if (inputForm !== f) return
    if (!res.ok) return renderInputForm((res.body && res.body.reason) || 'the step could not be changed')
    closeInputForm()
  }

  // The form's own clicks, from the modalhost's delegated listener; true when handled.
  function onInputFormClick(t) {
    if (!inputForm) return false
    if (t.closest('[data-input-save]')) { saveInputForm(); return true }
    if (t.closest('[data-input-cancel]')) { closeInputForm(); return true }
    const level = t.closest('[data-input-level]')
    if (level) {
      changeInputForm('level', inputForm.draft.level + (level.getAttribute('data-input-level') === 'wider' ? 1 : -1))
      return true
    }
    if (t.closest('[data-input-add-where]')) { changeInputForm('add-where', ''); return true }
    const remove = t.closest('[data-input-remove-where]')
    if (remove) { changeInputForm('remove-where', remove.getAttribute('data-input-remove-where')); return true }
    return Boolean(t.closest('.inputform'))
  }

  async function startRecording() {
    recordingStarting = true
    try {
      const started = await bridgeCall('record-start', {
        startUrl: location.href,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        lang: globalThis.DEV_CHAT_CAPTURE.langOf({ docLang: document.documentElement.lang, pathname: location.pathname })
      })
      if (!started.ok) { state.bridgeDown = true; render(); return }
      installRecorder()
      state.recording = { active: true, steps: 0, checks: 0 }
      renderRecbar()
    } finally {
      recordingStarting = false
    }
  }

  // D4 (spec §12). After a full page load this script starts fresh, with no recorder, while the bridge
  // still holds the recording. The first snapshot says so: attach again, and record the load itself.
  // An off-origin hop (an SSO login page) gets no panel and is not recorded; the page it comes back to
  // is this load, so the hop is one step, not a gap.
  function resumeRecording(here) {
    if (!globalThis.DEV_CHAT_RECORD.shouldResume({ recording: state.recording, recorder, starting: recordingStarting, stopping: recordingStopping, here })) return
    installRecorder()
    bridgeSend('record-step', globalThis.DEV_CHAT_RECORD.resumeStep(location.href))
  }

  async function stopRecording() {
    recordingStopping = true
    if (recorder) { recorder.stop(); recorder = null }
    hideGear()
    recbar.classList.remove('on')
    // The steps are in the bridge, not here — this is the one place the panel needs them back, so the
    // save card can show them for review.
    const listed = await bridgeCall('recordings-list', {})
    const steps = (listed.body && listed.body.inFlight) || []
    const folders = (listed.body && listed.body.folders) || []
    openModal(globalThis.DEV_CHAT_RECORD_UI.renderSaveCard({
      steps,
      suggestedName: globalThis.DEV_CHAT_RECORD_UI.suggestName({
        startUrl: location.href, steps: steps.length, now: new Date()
      }),
      // Plan 20 (ruling 14): the folder last saved into from this panel, while it still exists.
      folders,
      folderId: folders.some((f) => f.id === lastSaveFolderId) ? lastSaveFolderId : ''
    }))
  }

  // Plan 20: "＋ New folder…" in the save card's select shows a name field under it; anything else hides it.
  function onSaveFolderChange(select) {
    const existing = modalhost.querySelector('[data-el="rec-new-folder"]')
    if (select.value !== '__new__') { if (existing) existing.remove(); return }
    if (existing) return
    const input = document.createElement('input')
    input.className = 'savecard-name'
    input.setAttribute('data-el', 'rec-new-folder')
    input.placeholder = 'Folder name'
    input.spellcheck = false
    select.closest('.savecard-folder').insertAdjacentElement('afterend', input)
    input.focus()
  }

  // The folder a save goes into: '' for the top level; a new one is made first, and a refusal (a taken
  // name) is said in the card's head with nothing saved. Once made, the select holds it, so a save that
  // then fails on its own name doesn't make the folder twice.
  async function saveFolderId() {
    const select = modalhost.querySelector('[data-el="rec-folder"]')
    if (!select || select.value !== '__new__') return { ok: true, folderId: select ? select.value : '' }
    const name = ((modalhost.querySelector('[data-el="rec-new-folder"]') || {}).value || '').trim()
    const made = await bridgeCall('folder-create', { name })
    if (!made.ok || !made.body || made.body.ok === false) return { ok: false, reason: (made.body && made.body.reason) || 'the folder could not be made' }
    const option = document.createElement('option')
    option.value = made.body.id
    option.textContent = `📁 ${made.body.name}`
    select.insertBefore(option, select.querySelector('option[value="__new__"]'))
    select.value = made.body.id
    onSaveFolderChange(select)
    return { ok: true, folderId: made.body.id }
  }

  async function finishRecording(save) {
    const name = save
      ? (modalhost.querySelector('[data-el="rec-name"]') || {}).value || ''
      : ''
    const note = modalhost.querySelector('.savecard-head')
    let folderId = ''
    if (save) {
      const target = await saveFolderId()
      if (!target.ok) { if (note) note.textContent = target.reason; return }
      folderId = target.folderId
    }
    const stopped = await bridgeCall('record-stop', { save, name, ...(folderId ? { folderId } : {}) })
    if (save && !stopped.ok) {
      // A name clash must not cost the recording: the bridge keeps it in flight, so the card stays up
      // with the message and the user types a different name.
      if (note) note.textContent = (stopped.body && stopped.body.reason) || 'could not save'
      return
    }
    if (save) lastSaveFolderId = folderId || null
    closeModal()
    recordingStopping = false
    if (recorder) { recorder.stop(); recorder = null }
    state.recording = { active: false, steps: 0, checks: 0 }
    if (state.collapsed) setCollapsed(false)
    wrap.classList.remove('hidden')
    render()
  }

  // Pressing Run *is* the consent — the bridge opens the grant without a card. What it is not is a
  // blanket yes to spending money, so a flow the planner recognises as a purchase is confirmed once,
  // here, with the reasons it found.
  // `rows` (Plan 19): the Run table's rows, saved with the recording as they are sent.
  async function runRecording(id, confirmed, rows) {
    const started = await bridgeCall('recording-run', {
      id, ...(rows ? { rows, saveRows: true } : {}), ...(confirmed ? { confirmed: true } : {})
    })
    const body = started.body || {}
    if (body.needsConfirmation) {
      const reasons = (body.reasons || []).join('\n')
      // One confirmation for a whole batch (§7.4); one row keeps today's text.
      const size = body.rows > 1 ? `${body.rows} rows of ${body.steps} steps` : `${body.steps} steps`
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderConfirmModal({
        title: 'Run this against a live account?',
        body: `${size}, including what looks like a payment or an account change:\n\n${reasons}`,
        confirmLabel: 'Run it'
      }))
      pendingConfirm = () => runRecording(id, true, rows)
      return
    }
    if (!started.ok) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not start',
        body: body.reason || 'the run could not be started'
      }))
      return
    }
    // The grant collapses the panel and raises the banner; progress arrives on bridge events.
    closeList()
  }

  // ---- the Run table (Plan 19, spec §7.1) ----------------------------------------------------------

  // The draft while the table is open: { id, name, steps, inputs, secrets, rows, gate, paste, error }. A
  // typed cell updates it without a re-render (the caret stays put); the buttons re-render the modal.
  let runTable = null
  let runTableGateSeq = 0
  const RT_UI = () => globalThis.DEV_CHAT_RUN_TABLE

  async function openRunTable(id) {
    const got = await bridgeCall('recording-inputs', { id })
    const body = got.body || {}
    if (!got.ok) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title: 'Could not open', body: body.reason || 'the recording could not be read' }))
      return
    }
    runTable = {
      id, name: body.name || '', steps: body.steps || 0, inputs: body.inputs || [], secrets: body.secrets || [],
      rows: JSON.parse(JSON.stringify(Array.isArray(body.rows) && body.rows.length ? body.rows : [{}])),
      gate: null, paste: { open: false, text: '', error: '' }, error: ''
    }
    renderRunTableModal()
    requestRunGate()
  }

  function renderRunTableModal() {
    if (!runTable) return
    if (folderRun) {
      // Plan 20 (ruling 16): this form's place among the folder's forms, and the folder's own gate.
      const at = folderRun.index
      const last = at === folderRun.forms.length - 1
      runTable.step = { index: at + 1, of: folderRun.forms.length, recording: runTable.name }
      runTable.back = at > 0
      runTable.error = folderRun.error
      runTable.primaryLabel = last ? RT_UI().folderRunLabel(folderRun.gate ? folderRun.gate.tests : folderTests(), folderRun.gate) : 'Next'
    }
    openModal(RT_UI().renderRunTable(runTable))
  }

  // ---- ▶ Run folder (Plan 20, ruling 16) ----------------------------------------------------------
  //
  // The draft: { id, name, forms, index, gate, error } — one Plan 19 Run table per recording that has
  // inputs, in run order; `runTable` points at the form on screen, so ＋ Row, ✕, Reset and Paste work as
  // they do for one recording. Every change asks the bridge for a dry run of the whole folder.
  let folderRun = null
  const folderInputs = () => Object.fromEntries(folderRun.forms.map((f) => [f.id, f.rows]))
  // Before the first dry run answers: the forms' rows plus one test per recording without inputs.
  const folderTests = () => folderRun.forms.reduce((n, f) => n + f.rows.length, 0) + folderRun.plain

  async function openFolderRun(folderId) {
    const got = await bridgeCall('folder-inputs', { id: folderId })
    const body = got.body || {}
    if (!got.ok) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title: 'Could not open', body: body.reason || 'the folder could not be read' }))
      return
    }
    const recordings = body.recordings || []
    const forms = recordings.filter((r) => (r.inputs || []).length > 0).map((r) => ({
      id: r.id, name: r.name || '', steps: r.steps || 0, inputs: r.inputs || [], secrets: r.secrets || [],
      rows: JSON.parse(JSON.stringify(Array.isArray(r.rows) && r.rows.length ? r.rows : [{}])),
      gate: null, paste: { open: false, text: '', error: '' }, error: ''
    }))
    // Nothing to ask: the folder runs straight away (F7).
    if (!forms.length) return runFolder(folderId)
    folderRun = { id: folderId, name: body.name || '', forms, index: 0, gate: null, error: '', plain: recordings.length - forms.length }
    runTable = forms[0]
    renderRunTableModal()
    requestRunGate()
  }

  function showFolderForm(index) {
    folderRun.index = index
    runTable = folderRun.forms[index]
    renderRunTableModal()
  }

  async function runFolder(folderId, inputs, confirmed) {
    const started = await bridgeCall('recording-run', {
      folder: folderId, ...(inputs ? { inputs, saveRows: true } : {}), ...(confirmed ? { confirmed: true } : {})
    })
    const body = started.body || {}
    if (body.needsConfirmation) {
      const k = Number(body.changing) || 0
      const what = body.kind === 'change' ? `account change${k === 1 ? '' : 's'}` : `real purchase${k === 1 ? '' : 's'}`
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderConfirmModal({
        title: 'Run this folder against a live account?',
        body: `This folder run includes ${k} ${what}:\n\n${(body.reasons || []).join('\n')}`,
        confirmLabel: 'Run it'
      }))
      pendingConfirm = () => runFolder(folderId, inputs, true)
      return
    }
    if (!started.ok) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not start', body: (body.problems || []).join('\n') || body.reason || 'the folder run could not be started'
      }))
      return
    }
    // The grant collapses the panel and raises the banner; progress arrives on bridge events.
    closeList()
  }

  // The bridge's dry run: the same checks and confirmation count a real Run gets, nothing started. Only
  // the button and the error line change, so a re-render never takes the caret out of a cell.
  async function requestRunGate() {
    if (!runTable) return
    if (folderRun) return requestFolderGate()
    const seq = ++runTableGateSeq
    const { id, rows } = runTable
    const res = await bridgeCall('recording-run', { id, rows, dryRun: true })
    if (!runTable || seq !== runTableGateSeq) return
    const body = res.body || {}
    runTable.gate = res.ok ? body : null
    runTable.error = res.ok ? '' : (body.reason || 'these rows cannot run')
    const button = modalhost.querySelector('[data-rt-run]')
    if (button) {
      button.textContent = RT_UI().runLabel(runTable.rows.length, runTable.gate)
      button.disabled = Boolean(runTable.error)
    }
    const error = modalhost.querySelector('[data-rt-error]')
    if (error) error.textContent = runTable.error
  }

  // Plan 20: the whole folder's dry run. Its problems (every recording's) show under whichever form is up,
  // and keep Next and Run disabled until they're fixed.
  async function requestFolderGate() {
    const seq = ++runTableGateSeq
    const res = await bridgeCall('recording-run', { folder: folderRun.id, inputs: folderInputs(), dryRun: true })
    if (!folderRun || !runTable || seq !== runTableGateSeq) return
    const body = res.body || {}
    folderRun.gate = res.ok ? body : null
    folderRun.error = res.ok ? '' : ((body.problems || []).join('\n') || body.reason || 'this folder cannot run')
    runTable.error = folderRun.error
    const button = modalhost.querySelector('[data-rt-run], [data-rt-next]')
    if (button) {
      if (button.hasAttribute('data-rt-run')) button.textContent = RT_UI().folderRunLabel(folderRun.gate ? folderRun.gate.tests : folderTests(), folderRun.gate)
      button.disabled = Boolean(folderRun.error)
    }
    const error = modalhost.querySelector('[data-rt-error]')
    if (error) error.textContent = folderRun.error
  }

  // A pasted header is checked against the inputs here, in the bridge's words, so a wrong name never
  // replaces the table (ruling 15).
  function usePastedRows() {
    const text = (modalhost.querySelector('[data-rt-paste-text]') || {}).value || ''
    runTable.paste.text = text
    const parsed = globalThis.DEV_CHAT_ROWS_TEXT.parseRowsText(text)
    let problem = parsed.ok ? '' : parsed.reason
    if (!problem) {
      const plain = runTable.inputs.map((input) => input.name)
      const all = [...plain, ...runTable.secrets]
      for (const name of parsed.names) {
        if (runTable.secrets.includes(name)) { problem = `row 1: ${name} is a secret input; its value comes from the recording`; break }
        if (!plain.includes(name)) { problem = `row 1: no input called "${name}" — this recording has: ${all.join(', ')}`; break }
      }
    }
    if (problem) {
      runTable.paste.error = problem
      renderRunTableModal()
      return
    }
    runTable.rows = parsed.rows
    runTable.paste = { open: false, text: '', error: '' }
    renderRunTableModal()
    requestRunGate()
  }

  function onRunTableClick(t) {
    if (!runTable) return false
    if (folderRun) {
      if (t.closest('[data-rt-cancel]')) { folderRun = null; runTable = null; closeModal(); return true }
      if (t.closest('[data-rt-next]')) { showFolderForm(folderRun.index + 1); return true }
      if (t.closest('[data-rt-back]')) { showFolderForm(folderRun.index - 1); return true }
      if (t.closest('[data-rt-run]')) {
        const folderId = folderRun.id
        const inputs = folderInputs()
        folderRun = null
        runTable = null
        closeModal()
        runFolder(folderId, inputs)
        return true
      }
    }
    if (t.closest('[data-rt-cancel]')) { runTable = null; closeModal(); return true }
    if (t.closest('[data-rt-run]')) {
      const { id, rows } = runTable
      runTable = null
      closeModal()
      runRecording(id, false, rows)
      return true
    }
    const structural = (change) => { change(); renderRunTableModal(); requestRunGate(); return true }
    if (t.closest('[data-rt-add]')) return runTable.rows.length < RT_UI().MAX_ROWS ? structural(() => runTable.rows.push({})) : true
    const remove = t.closest('[data-rt-remove]')
    if (remove) return structural(() => runTable.rows.splice(Number(remove.getAttribute('data-rt-remove')), 1))
    if (t.closest('[data-rt-reset]')) return structural(() => { runTable.rows = [{}] })
    if (t.closest('[data-rt-paste-use]')) { usePastedRows(); return true }
    if (t.closest('[data-rt-paste-cancel]')) { runTable.paste = { open: false, text: '', error: '' }; renderRunTableModal(); return true }
    if (t.closest('[data-rt-paste]')) { runTable.paste = { open: true, text: '', error: '' }; renderRunTableModal(); return true }
    return false
  }

  // "<row>:<name>" — the row's index, then the input's name (which can't hold a colon).
  function cellOf(el) {
    const [r, name] = String(el.getAttribute('data-rt-cell')).split(/:(.*)/)
    return { r: Number(r), name }
  }

  // ---- the expanded run view ---------------------------------------------------------------------

  // Screenshots are fetched one call per step rather than bundled into run-fetch's response: most
  // runs only have a handful of checkpoints with a screenshot at all, and the bytes are already
  // base64 (see bridge/server.js's /api/run/shot) — no reason to inflate every run-fetch by that much
  // for steps nobody may ever open the modal to look at.
  async function openRunModal(runId) {
    const fetched = await bridgeCall('run-fetch', { runId })
    const body = fetched.body || {}
    if (!fetched.ok || !body.report) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not open this run', body: (body && body.error) || 'the run could not be read'
      }))
      return
    }
    const shotSteps = (body.report.rows || []).filter((row) => row.screenshot).map((row) => row.n)
    const shots = {}
    await Promise.all(shotSteps.map(async (n) => {
      const res = await bridgeCall('run-shot', { runId, n })
      if (res.ok && res.body && res.body.dataUrl) shots[String(n)] = res.body.dataUrl
    }))
    openModal(globalThis.DEV_CHAT_RECORD_UI.renderRunModal({ report: body.report, evidence: body.evidence, shots }))
  }

  // Fire-and-forget: the queued request itself lands in the transcript as its own message within a
  // moment (see bridge/server.js's /api/run/request-analysis), which is the visual confirmation —
  // no local button state to manage here that the normal render loop does not already cover.
  function requestAnalysis(runId) {
    bridgeCall('run-request-analysis', { runId })
  }

  // Plan 21 (F23): Why did these fail? — one request for the whole folder run.
  function requestBatchAnalysis(batchId) {
    bridgeCall('run-request-analysis', { batchId })
  }

  // Plan 21 (F22): the folder run as one zip. Too large for the panel, the bridge saved it itself.
  async function downloadFolderRun(batchId) {
    // Final review I1: past the worker's own 300 s, so a slow build isn't read as a failure.
    const res = await bridgeCall('download-folder-run', { batchId }, { timeoutMs: 305000 })
    const body = res.body || {}
    if (!res.ok) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not download this folder run', body: body.error || body.reason || 'the folder run could not be packaged'
      }))
      return
    }
    if (body.savedTo) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Folder run saved', body: `Saved to ${body.savedTo} — too large to download through the panel.`
      }))
    }
  }

  // The download button on both the inline card and the expanded modal. The worker does the whole
  // thing — fetches the zip from the bridge and hands it to chrome.downloads.download() (see sw.js's
  // saveDownload) — rather than this panel clicking a throwaway <a download>, which loses its user
  // activation after the await.
  async function downloadRun(runId) {
    const res = await bridgeCall('download-run', { runId })
    if (!res.ok) {
      const body = res.body || {}
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not download this run', body: body.error || body.reason || 'the run could not be packaged'
      }))
    }
  }

  // Plan 13: the session's calls as a HAR file, from the recordings list or the record bar. The worker
  // fetches it from the bridge and saves it, as with a run's zip.
  async function downloadHar(sinceMs) {
    const res = await bridgeCall('download-har', { since: sinceMs ? Date.now() - sinceMs : 0 }, { timeoutMs: 125000 })
    if (!res.ok) {
      const body = res.body || {}
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not download the HAR', body: body.error || body.reason || 'the HAR could not be built'
      }))
    }
  }

  // Plan 14: the last 5 minutes as one export zip, in one click from the recordings list or the record bar.
  // The worker fetches it from the bridge and saves it, as with Download HAR.
  async function exportSession() {
    const res = await bridgeCall('download-session', {}, { timeoutMs: 125000 })
    if (!res.ok) {
      const body = res.body || {}
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not export the session', body: body.error || body.reason || 'the session export could not be built'
      }))
    }
  }

  // A recording file someone shared. Read in the panel (it holds the user's click, so the file picker may
  // open) and sent whole to the bridge, which validates every step before anything is stored.
  function importRecording() {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,.zip,application/json,application/zip'
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0]
      if (!file) return
      const notice = (title, body) => openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title, body }))
      if (file.size > MAX_IMPORT_FILE_BYTES) return notice('Import failed', `${file.name} is larger than 32 MB.`)
      let base64
      try {
        base64 = String(await readFileAsDataURL(file)).replace(/^data:[^,]*,/, '')
      } catch (err) {
        return notice('Import failed', `${file.name} could not be read (${err && err.message}).`)
      }
      sendImport(file.name, base64)
    })
    input.click()
  }

  // Plan 20 (F27): what already exists comes back as a 409 listing it; the popup's Replace or Keep both
  // resends the same file with the choice, Cancel sends nothing more.
  let pendingImport = null
  async function sendImport(filename, base64, onConflict) {
    const notice = (title, body) => openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title, body }))
    const res = await bridgeCall('recording-import', { filename, base64, ...(onConflict ? { onConflict } : {}) }, { timeoutMs: 61000 })
    const b = res.body || {}
    if (!onConflict && b.conflict) {
      pendingImport = { filename, base64 }
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderImportConflictModal({ conflict: b.conflict }))
      return
    }
    if (!res.ok || !b.ok) return notice('Import failed', b.reason || 'the file could not be imported')
    await openList() // refetch, so the new row is there
    notice('Imported', b.notice || `Imported as "${b.name}" (${b.steps} step${b.steps === 1 ? '' : 's'}).`)
  }

  // Plan 20: a folder as one zip; one too big for someone else to import says so.
  async function downloadFolder(id) {
    const res = await bridgeCall('download-folder', { id })
    const body = res.body || {}
    if (!res.ok) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not download this folder', body: body.error || body.reason || 'the folder could not be packaged'
      }))
      return
    }
    if (body.warning) openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title: 'Downloaded', body: body.warning }))
  }

  async function downloadRecording(id) {
    const res = await bridgeCall('download-recording', { id })
    if (!res.ok) {
      const body = res.body || {}
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Could not download this recording', body: body.error || body.reason || 'the recording could not be packaged'
      }))
    }
  }

  // ---- Alt+click annotation --------------------------------------------------------------------
  //
  // Alt is a modifier the app does not use, so holding it turns the picker's existing highlight back on
  // without a mode to enter or leave. The click is prevented — unlike every other click while recording
  // — because this gesture is ours.

  const targetOf = (el) => ({ tag: el.tagName.toLowerCase(), text: clip(el.innerText, 120),
    candidates: globalThis.DEV_CHAT_SELECTORS.candidatesFor(el, document) })

  function showGear(el) {
    const box = el.getBoundingClientRect()
    annotated = { el, target: targetOf(el) }
    Object.assign(recgear.style, {
      top: `${Math.max(2, box.top - 4)}px`,
      left: `${Math.max(2, Math.min(box.right - 22, window.innerWidth - 24))}px`
    })
    recgear.classList.add('on')
  }

  function hideGear() {
    recgear.classList.remove('on')
    annotated = null
    hideOverlay()
  }

  const onRecordMove = (e) => {
    if (!recorder || !e.altKey) return
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (!el || el === host || isOurs(e)) return
    showOverlay(el)
  }

  const onRecordClick = (e) => {
    if (!recorder || !e.altKey) return
    if (isOurs(e)) return
    // Ours, so it does not reach the app — the only click while recording that is prevented.
    e.preventDefault()
    e.stopPropagation()
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (!el || el === host) return
    // A pick the rule modal or the variable chooser asked for comes first (Plan 10).
    if (pickPurpose) return finishPick(el)
    showGear(el)
  }

  // Re-opening the gear on an element that already has a checkpoint adds a *second* check rather than
  // reloading the first: one element checked at two moments in a flow (a total before and after
  // adding a todo) is two steps, because a checkpoint's position among the steps is what fixes when it runs.
  // Editing an earlier check is still possible and is what the chips in the modal are for — `editN`.
  //
  // Which checks exist is the one thing only the bridge can answer: the in-flight steps are what the
  // /api/record routes hold, not the panel, so a fresh recordings-list call is made every time the
  // modal opens rather than trusting anything cached from when the element was first annotated.
  async function openCheckpointModal(editN) {
    if (!annotated) return
    const el = annotated.el
    const target = annotated.target
    const listed = await bridgeCall('recordings-list', {})
    // The user may have dismissed the gear (Esc, or Alt+clicking elsewhere) while this was in
    // flight — in which case there is nothing left to open the modal against.
    if (!annotated || annotated.el !== el) return
    const steps = (listed.body && listed.body.inFlight) || []
    const existingList = globalThis.DEV_CHAT_SELECTORS.checkpointsOn(steps, target.candidates || [])
    // A step the user asked to edit that is no longer there (dropped from the save card, or the
    // recording restarted) falls back to add mode rather than opening a modal keyed to nothing.
    const existing = editN ? existingList.find((step) => step.n === Number(editN)) : null
    openModal(globalThis.DEV_CHAT_RECORD_UI.renderCheckpointModal({ target, existing, existingList }))
  }

  // Every new check is a rule checkpoint (Plan 10 ruling 1): the gear opens the rule modal with the
  // element as the first check's subject, and lists the checks already on it as chips.
  recgear.addEventListener('click', (e) => {
    e.stopPropagation()
    openRuleForElement()
  })

  // ---- Plan 10: rule checkpoints ----------------------------------------------------------------
  //
  // The modal renders from `ruleDraft`; every input is read back into it (syncRuleDraft) before the
  // modal re-renders or hides for a pick, so nothing typed is lost. `pickPurpose` is what an Alt+click
  // means while it is set: the subject of one check, or a page variable.

  const CP_UI = () => globalThis.DEV_CHAT_CHECKPOINT_UI
  const VAR_UI = () => globalThis.DEV_CHAT_VARIABLE_UI
  let pickPurpose = null // null | { kind: 'variable' } | { kind: 'check', path }
  let ruleDraft = null
  let ruleEditN = null
  let ruleVariables = []
  let ruleChips = ''
  let ruleImageFile = null
  let varFlow = null
  // Plan 11, for each: the detector's levels for the picked card (DOM nodes, so never in the draft) and
  // which one is chosen; the bridge's pairing answer for the chosen array; and whether the user chose the
  // pairing field themselves, so a later answer doesn't override it.
  let listPick = null
  let rulePairing = null
  let pairByChosen = false
  const outlineLayer = document.createElement('div')
  outlineLayer.className = 'listoutlines'
  root.insertBefore(outlineLayer, modalhost)
  const listLevel = () => (listPick ? listPick.levels[listPick.index] : null)
  const listOf = (level) => ({ candidates: level.candidates, count: level.count, tag: level.tag })

  // The input form's level (Plan 18), found on the page by its own selectors: the first that finds visible
  // rows. The row the live check matched is the one to emphasise. Nothing when the list isn't on this page.
  function inputFormRows() {
    if (!inputForm || inputForm.kind !== 'item') return null
    const level = inputForm.step.listHint.levels[inputForm.draft.level]
    for (const c of (level && level.candidates) || []) {
      let found = []
      try { found = Array.from(document.querySelectorAll(c.css)).filter(globalThis.DEV_CHAT_LIST.isVisible) } catch { /* a selector this page can't parse */ }
      if (found.length) return { items: found, hit: inputForm.check && inputForm.check.count === 1 ? inputForm.check.index : null }
    }
    return null
  }

  // Every card of the chosen level, outlined while the rule modal holds a for-each (teal); every row of the
  // input form's level while it is open (violet, the matched row solid).
  function drawOutlines() {
    outlineLayer.innerHTML = ''
    const forEach = ruleDraft && ruleDraft.forEach ? listLevel() : null
    const rows = forEach ? { items: forEach.items, hit: null, kind: '' } : { ...(inputFormRows() || { items: [] }), kind: ' input' }
    rows.items.forEach((el, i) => {
      const b = el.getBoundingClientRect()
      const box = document.createElement('div')
      box.className = `listoutline${rows.kind}${i === rows.hit ? ' hit' : ''}`
      Object.assign(box.style, { top: `${b.top}px`, left: `${b.left}px`, width: `${b.width}px`, height: `${b.height}px` })
      outlineLayer.append(box)
    })
  }

  function endListPick() {
    listPick = null
    rulePairing = null
    pairByChosen = false
    outlineLayer.innerHTML = ''
  }
  window.addEventListener('scroll', () => { if (outlineLayer.firstChild) drawOutlines() }, true)
  window.addEventListener('resize', () => { if (outlineLayer.firstChild) drawOutlines() })

  async function inFlightSteps() {
    const listed = await bridgeCall('recordings-list', {})
    // Plan 18: the inputs named so far ride along, for the rule modal's variable lists (I16).
    inFlightInputs = (listed.body && listed.body.inFlightInputs) || []
    return (listed.body && listed.body.inFlight) || []
  }

  function renderRule(error) {
    const level = ruleDraft && ruleDraft.forEach ? listLevel() : null
    openModal(CP_UI().renderRuleModal(ruleDraft, {
      variables: ruleVariables, editingN: ruleEditN, chips: ruleChips, imageName: ruleImageFile ? ruleImageFile.name : '',
      list: level ? { count: level.count, canWider: listPick.index < listPick.levels.length - 1, canNarrower: listPick.index > 0 } : null,
      pairing: rulePairing && rulePairing.result, pairingError: rulePairing && rulePairing.error,
      // A capture saved while editing would come after this checkpoint, out of its scope (ruling 13).
      allowNewArray: !ruleEditN
    }))
    drawOutlines()
    const slot = modalhost.querySelector('[data-rule-error]')
    if (slot && error) slot.textContent = error
  }

  // Subjects last: a subject change resets a kind the new subject can't take, which the kind select
  // (still showing the old kind) would otherwise undo.
  function syncRuleDraft() {
    if (!ruleDraft) return
    const inputs = [...modalhost.querySelectorAll('[data-draft]')]
    const isSubject = (el) => /\.subject$/.test(el.getAttribute('data-draft'))
    for (const el of [...inputs.filter((i) => !isSubject(i)), ...inputs.filter(isSubject)]) {
      ruleDraft = CP_UI().applyInput(ruleDraft, {
        path: el.getAttribute('data-draft'), value: el.value, checked: el.checked, type: el.type
      })
    }
  }

  async function openRuleModal({ draft, editN = null, chips = '', steps } = {}) {
    const known = steps || await inFlightSteps()
    ruleDraft = draft || CP_UI().emptyDraft()
    endListPick()
    ruleImageFile = null
    ruleEditN = editN
    ruleChips = chips
    ruleVariables = CP_UI().variablesOf(known, editN || known.length + 1, inFlightInputs)
    pickPurpose = null
    renderRule()
  }

  async function openRuleForElement() {
    if (!annotated) return
    const { el, target } = annotated
    const steps = await inFlightSteps()
    if (!annotated || annotated.el !== el) return
    const existingList = globalThis.DEV_CHAT_SELECTORS.checkpointsOn(steps, target.candidates || [], { el, doc: document })
    await openRuleModal({
      draft: CP_UI().emptyDraft({ kind: 'element', target }),
      chips: globalThis.DEV_CHAT_RECORD_UI.renderCheckpointChips({ existingList }),
      steps
    })
  }

  // A chip names a check to edit. A rule checkpoint opens in the rule modal; a legacy one in the modal it
  // was made in, so its replay and export stay exactly as they were (ruling 1).
  async function openEditStep(n) {
    const steps = await inFlightSteps()
    const step = steps.find((s) => s.n === Number(n))
    if (step && Array.isArray(step.then)) {
      const target = annotated && annotated.target
      const existingList = target
        ? globalThis.DEV_CHAT_SELECTORS.checkpointsOn(steps, target.candidates || [], { el: annotated.el, doc: document })
        : []
      return openRuleModal({
        draft: CP_UI().draftFromStep(step),
        editN: step.n,
        chips: globalThis.DEV_CHAT_RECORD_UI.renderCheckpointChips({ existingList, existing: step }),
        steps
      })
    }
    return openCheckpointModal(n)
  }

  function startCheckPick(path) {
    syncRuleDraft()
    const inCard = Boolean(ruleDraft && ruleDraft.forEach)
    // An element in a card is stored relative to its card, so the cards have to be known (a reload, or
    // editing a saved for-each, leaves only the stored list).
    if (inCard && !listLevel()) return renderRule('pick the list again (✕, then ＋ For each) — the cards aren\'t known on this page any more')
    pickPurpose = { kind: 'check', path, ...(inCard ? { inCard: true } : {}) }
    closeModal()
    hideGear()
  }

  function startListPick() {
    syncRuleDraft()
    pickPurpose = { kind: 'list' }
    closeModal()
    hideGear()
  }

  // How the cards pair with the chosen array: the bridge reads the array from the session's responses and
  // answers with counts and field names (ruling 14). The card texts are the user's own page.
  async function requestPairing() {
    const level = listLevel()
    if (!ruleDraft || !ruleDraft.forEach || !ruleDraft.forEach.array || !level) return
    const name = ruleDraft.forEach.array
    const cardAttrs = level.items.map((el) => globalThis.DEV_CHAT_LIST.pairAttrs(el))
    const res = await bridgeCall('record-pairing', { name, cardTexts: level.items.map((el) => el.innerText || ''), cardAttrs })
    if (!ruleDraft || !ruleDraft.forEach || ruleDraft.forEach.array !== name) return // changed meanwhile
    syncRuleDraft()
    if (!res.ok || !res.body || res.body.ok === false) {
      rulePairing = { error: (res.body && res.body.reason) || 'the cards could not be paired' }
      return renderRule()
    }
    rulePairing = { result: res.body }
    const best = res.body.best
    if (!pairByChosen && best) {
      const value = best.by === 'position' ? 'position' : best.by === 'attr' ? `attr:${best.attr}:${best.field}` : `field:${best.field}`
      ruleDraft = CP_UI().applyInput(ruleDraft, { path: 'forEach.pairBy', value })
    }
    renderRule()
  }

  function moveListLevel(step) {
    syncRuleDraft()
    if (!listLevel()) return renderRule('pick the list again (✕, then ＋ For each) — the cards aren\'t known on this page any more')
    const index = listPick.index + step
    if (index < 0 || index >= listPick.levels.length) return renderRule()
    listPick.index = index
    ruleDraft = CP_UI().setForEachList(ruleDraft, listOf(listLevel()))
    rulePairing = null
    renderRule()
    requestPairing()
  }

  async function finishPick(el) {
    const purpose = pickPurpose
    pickPurpose = null
    hideOverlay()
    if (purpose.kind === 'list' && ruleDraft) {
      const found = globalThis.DEV_CHAT_LIST.detect(el, document)
      if (!found.levels.length) return renderRule('no repeated list around that element — pick one card of the list')
      listPick = found
      ruleDraft = CP_UI().setForEach(ruleDraft, { list: listOf(listLevel()) })
      rulePairing = null
      pairByChosen = false
      return renderRule()
    }
    if (purpose.kind === 'check' && purpose.inCard && ruleDraft) {
      const level = listLevel()
      const card = level && level.items.find((item) => item === el || item.contains(el))
      if (!card) return renderRule('pick an element inside one of the cards')
      const subject = card === el
        ? { kind: 'card' }
        : { kind: 'element', target: { tag: el.tagName.toLowerCase(), text: clip(el.innerText, 120), candidates: globalThis.DEV_CHAT_LIST.candidatesWithin(el, card) } }
      ruleDraft = CP_UI().setAt(ruleDraft, `${purpose.path}.subject`, subject)
      const kind = CP_UI().getAt(ruleDraft, `${purpose.path}.kind`)
      const vocab = subject.kind === 'card' ? CP_UI().CARD_KINDS : CP_UI().ELEMENT_KINDS
      if (!Object.prototype.hasOwnProperty.call(vocab, kind)) {
        ruleDraft = CP_UI().setAt(ruleDraft, `${purpose.path}.kind`, subject.kind === 'card' ? 'containsText' : 'visible')
      }
      return renderRule()
    }
    const target = targetOf(el)
    if (purpose.kind === 'check' && ruleDraft) {
      ruleDraft = CP_UI().setAt(ruleDraft, `${purpose.path}.subject`, { kind: 'element', target })
      const kind = CP_UI().getAt(ruleDraft, `${purpose.path}.kind`)
      if (!Object.prototype.hasOwnProperty.call(CP_UI().ELEMENT_KINDS, kind)) {
        ruleDraft = CP_UI().setAt(ruleDraft, `${purpose.path}.kind`, 'visible')
      }
      return renderRule()
    }
    if (purpose.kind === 'variable') {
      const taken = await takenNames()
      varFlow = {
        pending: { source: { kind: 'page', target }, sample: target.text },
        form: { source: 'page', value: target.text, suggestedName: VAR_UI().suggestName(target.text, taken) }
      }
      renderCapture()
    }
  }

  async function saveRule() {
    syncRuleDraft()
    // A new file wins over "remove", as in the legacy modal.
    const remove = modalhost.querySelector('[data-rule-image-remove]')
    const body = {
      ...CP_UI().toBody(ruleDraft),
      ...(ruleEditN ? { n: ruleEditN } : {}),
      ...(ruleImageFile ? { referenceImage: await readFileAsDataURL(ruleImageFile) } : {}),
      ...(!ruleImageFile && remove && remove.checked ? { removeReferenceImage: true } : {})
    }
    const res = await bridgeCall('record-checkpoint', body)
    if (!res.ok || (res.body && res.body.ok === false)) {
      return renderRule((res.body && res.body.reason) || 'the check could not be saved')
    }
    ruleDraft = null
    ruleEditN = null
    ruleImageFile = null
    endListPick()
    closeModal()
    hideGear()
  }

  function onRuleClick(t) {
    if (t.closest('[data-rule-save]')) { saveRule(); return true }
    if (t.closest('[data-rule-cancel]')) { ruleDraft = null; endListPick(); closeModal(); hideGear(); return true }
    if (t.closest('[data-remove-foreach]')) {
      syncRuleDraft()
      ruleDraft = CP_UI().clearForEach(ruleDraft)
      endListPick()
      renderRule()
      return true
    }
    const level = t.closest('[data-list]')
    if (level) { moveListLevel(level.getAttribute('data-list') === 'wider' ? 1 : -1); return true }
    const add = t.closest('[data-add]')
    if (add && add.getAttribute('data-add') === 'foreach') { startListPick(); return true }
    if (add && add.getAttribute('data-add') === 'foreach-array-new') { syncRuleDraft(); loadCalls({ forList: true }); return true }
    if (add) {
      syncRuleDraft()
      const what = add.getAttribute('data-add')
      const group = add.hasAttribute('data-group') ? Number(add.getAttribute('data-group')) : undefined
      if (what === 'condition') ruleDraft = CP_UI().addCondition(ruleDraft, group)
      else if (what === 'array') ruleDraft = CP_UI().addArrayTest(ruleDraft, group)
      else if (what === 'group') ruleDraft = CP_UI().addGroup(ruleDraft)
      else if (what === 'where') ruleDraft = CP_UI().addWhere(ruleDraft, add.getAttribute('data-entry'))
      else if (what === 'check-then') ruleDraft = CP_UI().addCheck(ruleDraft, 'then')
      else if (what === 'check-otherwise') ruleDraft = CP_UI().addCheck(ruleDraft, 'otherwise')
      renderRule()
      return true
    }
    const remove = t.closest('[data-remove]')
    if (remove) {
      syncRuleDraft()
      ruleDraft = CP_UI().removeAt(ruleDraft, remove.getAttribute('data-remove'))
      renderRule()
      return true
    }
    const pick = t.closest('[data-pick]')
    if (pick) { startCheckPick(pick.getAttribute('data-pick')); return true }
    return false
  }

  // ---- Plan 10: variables -----------------------------------------------------------------------

  async function takenNames() {
    const steps = await inFlightSteps()
    return new Set(steps.filter((s) => s.verb === 'capture' && s.name).map((s) => s.name))
  }

  function openVariableChooser(error) {
    varFlow = {}
    pickPurpose = null
    openModal(VAR_UI().renderVariableChooser({ error }))
  }

  // The session's calls, read through the launcher. Busy (a run) and absent (no launcher) come back
  // as a reason, shown in the chooser rather than as a toast.
  // `forList` (Plan 11): picking the array of a for-each from the rule modal, which it returns to.
  async function loadCalls({ forList = false } = {}) {
    const res = await bridgeCall('record-calls', {})
    if (!res.ok || !res.body || res.body.ok === false) {
      const reason = (res.body && res.body.reason) || 'the call list could not be read'
      if (forList && ruleDraft) {
        rulePairing = { error: reason }
        return renderRule()
      }
      return openVariableChooser(reason)
    }
    varFlow = { calls: res.body.calls || [], filter: '', ...(forList ? { forList: true } : {}) }
    renderCalls()
  }

  function renderCalls() {
    openModal('<div class="cpmodal"><div class="cpmodal-card vpick">' +
      '<div class="cpmodal-head">Which call does the value come from?</div>' +
      (varFlow.error ? `<div class="vpick-error">${escape(varFlow.error)}</div>` : '') +
      VAR_UI().renderCallList(varFlow.calls, { filter: varFlow.filter }) +
      '<div class="cpmodal-actions"><button class="cpmodal-cancel" data-var-cancel="1">Cancel</button></div>' +
      '</div></div>')
  }

  async function openCall(id) {
    const call = (varFlow.calls || []).find((c) => c.id === id)
    if (!call) return
    const res = await bridgeCall('record-call', { id })
    if (!res.ok || !res.body || res.body.ok === false) {
      varFlow.error = (res.body && res.body.reason) || 'that response could not be read'
      return renderCalls()
    }
    let json
    try {
      json = JSON.parse(res.body.text)
    } catch {
      json = undefined
    }
    Object.assign(varFlow, { call, json, truncated: Boolean(res.body.truncated), expanded: new Set(), error: '' })
    renderTree()
  }

  function renderTree() {
    const { call, json } = varFlow
    openModal('<div class="cpmodal"><div class="cpmodal-card vpick">' +
      `<div class="cpmodal-head">${escape(call.label)}</div>` +
      '<div class="rm-hint">Click a value (or a list) to save it as a variable.</div>' +
      `<div class="rm-row"><span class="jt-pick" data-json-path="$status">HTTP status: ${escape(call.status)}</span></div>` +
      (varFlow.truncated ? '<div class="vpick-error">This response was too large to keep whole; replay can only read its status.</div>' : '') +
      (json === undefined
        ? '<div class="vpick-error">This response is not JSON; only its status can be a variable.</div>'
        : VAR_UI().renderJsonTree(json, { expanded: varFlow.expanded, arraysOnly: Boolean(varFlow.forList) })) +
      '<div class="cpmodal-actions"><button class="cpmodal-cancel" data-var-back="1">Back</button>' +
      '<button class="cpmodal-cancel" data-var-cancel="1">Cancel</button></div>' +
      '</div></div>')
  }

  async function pickField(path) {
    const { call, json } = varFlow
    const value = path === '$status' ? call.status : VAR_UI().valueAt(json, path)
    const params = (call.params || []).map((p) => ({ name: p.name, value: p.value, on: Boolean(p.on) }))
    const taken = await takenNames()
    varFlow.pending = {
      source: { kind: 'api', match: { method: call.method, path: call.path, operation: call.operation || null, params }, field: path },
      requestTs: call.requestTs,
      sample: value
    }
    varFlow.form = { source: 'api', path, value, params, suggestedName: VAR_UI().suggestName(path, taken) }
    renderCapture()
  }

  function renderCapture() {
    openModal(VAR_UI().renderCaptureForm(varFlow.form))
  }

  async function saveCapture() {
    const card = modalhost.querySelector('.vcap')
    if (!card || !varFlow || !varFlow.pending) return
    const name = (card.querySelector('[data-capture-name]') || {}).value || ''
    const pending = varFlow.pending
    const source = { ...pending.source }
    if (source.kind === 'api') {
      source.match = {
        ...source.match,
        params: source.match.params.map((p) => {
          const box = [...card.querySelectorAll('[data-param]')].find((el) => el.getAttribute('data-param') === p.name)
          return { ...p, on: box ? box.checked : p.on }
        })
      }
    }
    const number = card.querySelector('[data-capture-number]')
    if (source.kind === 'page' && number && number.checked) source.asNumber = true
    const body = { name, source, ...(source.kind === 'api' ? { requestTs: pending.requestTs } : {}), sample: pending.sample }
    const res = await bridgeCall('record-capture', body)
    if (!res.ok || (res.body && res.body.ok === false)) {
      // Shown in the form with what was typed kept, so a refused name is corrected, not retyped.
      varFlow.form = {
        ...varFlow.form, suggestedName: name, asNumber: Boolean(source.asNumber),
        params: source.match ? source.match.params : varFlow.form.params,
        error: (res.body && res.body.reason) || 'the variable could not be saved'
      }
      varFlow.pending = { ...pending, source: { ...pending.source, ...(source.match ? { match: source.match } : {}) } }
      return renderCapture()
    }
    const forList = Boolean(varFlow.forList)
    varFlow = null
    if (forList && ruleDraft) {
      // Back to the for-each with the new array chosen, in scope because it was captured just now.
      const steps = await inFlightSteps()
      ruleVariables = CP_UI().variablesOf(steps, steps.length + 1, inFlightInputs)
      ruleDraft = CP_UI().applyInput(ruleDraft, { path: 'forEach.array', value: name })
      pairByChosen = false
      rulePairing = null
      renderRule()
      return requestPairing()
    }
    closeModal()
  }

  function onVariableClick(t) {
    if (t.closest('[data-var-cancel]') || t.closest('[data-capture-cancel]')) {
      const forList = Boolean(varFlow && varFlow.forList)
      varFlow = null
      if (forList && ruleDraft) renderRule()
      else closeModal()
      return true
    }
    const source = t.closest('[data-var-source]')
    if (source) {
      if (source.getAttribute('data-var-source') === 'page') { pickPurpose = { kind: 'variable' }; closeModal() } else loadCalls()
      return true
    }
    if (t.closest('[data-var-back]')) { varFlow.error = ''; renderCalls(); return true }
    const call = t.closest('[data-call-id]')
    if (call) { openCall(call.getAttribute('data-call-id')); return true }
    const toggle = t.closest('[data-json-toggle]')
    if (toggle && varFlow && varFlow.expanded) {
      const p = toggle.getAttribute('data-json-toggle')
      if (varFlow.expanded.has(p)) varFlow.expanded.delete(p)
      else varFlow.expanded.add(p)
      renderTree()
      return true
    }
    const field = t.closest('[data-json-path]')
    if (field && varFlow && varFlow.call) { pickField(field.getAttribute('data-json-path')); return true }
    if (t.closest('[data-capture-save]')) { saveCapture(); return true }
    return false
  }

  // Read once at save time rather than on file selection: the field can sit chosen-but-unsaved for
  // as long as the user leaves the modal open, and there is nothing to do with the bytes until then.
  function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file)
    })
  }

  async function saveCheckpoint() {
    const card = modalhost.querySelector('.cpmodal-card')
    if (!card || !annotated) return closeModal()
    const value = (name) => {
      const el = card.querySelector(`[data-el="${name}"]`)
      return el ? el.value : ''
    }
    const checked = (name) => {
      const el = card.querySelector(`[data-el="${name}"]`)
      return Boolean(el && el.checked)
    }
    const kind = value('cp-assert-kind')
    const chosen = Number(value('cp-selector')) || 0
    const candidates = annotated.target.candidates || []
    // A new file always wins over "remove" — choosing one is stronger intent than a leftover checked
    // box would be, and there is no UI path that offers both meaningfully at once.
    const imageInput = card.querySelector('[data-el="cp-image"]')
    const imageFile = imageInput && imageInput.files && imageInput.files[0]
    const removeImage = !imageFile && checked('cp-image-remove')
    await bridgeCall('record-checkpoint', {
      ...(card.getAttribute('data-cp-n') ? { n: Number(card.getAttribute('data-cp-n')) } : {}),
      label: value('cp-label'),
      note: value('cp-note'),
      asserts: globalThis.DEV_CHAT_RECORD_UI.checkpointAsserts({
        kind, value: value('cp-assert-value'), caseSensitive: checked('cp-assert-case')
      }),
      screenshot: value('cp-shot'),
      severity: value('cp-severity'),
      ...(value('cp-wait')
        ? {
            waitFor: {
              mode: value('cp-wait'),
              state: 'visible',
              timeoutMs: Number(value('cp-waitms')) || 10000,
              ...(value('cp-wait') === 'networkIdle' ? { origin: value('cp-wait-origin') } : {})
            }
          }
        : {}),
      ...(imageFile ? { referenceImage: await readFileAsDataURL(imageFile) } : {}),
      ...(removeImage ? { removeReferenceImage: true } : {}),
      recorded: { text: annotated.target.text },
      // The user's promotion, if they opened the Selector details and picked a different one. Moving it
      // to the front is enough: selector-rank preserves order within a rank, and the executor tries in
      // the order it is given.
      target: {
        ...annotated.target,
        candidates: chosen > 0 && candidates[chosen]
          ? [candidates[chosen], ...candidates.filter((_, i) => i !== chosen)]
          : candidates
      }
    })
    closeModal()
    hideGear()
  }

  // ---- the recordings list ---------------------------------------------------------------------

  function renderList() {
    els.body.innerHTML = globalThis.DEV_CHAT_RECORD_UI.renderRecordingsList(recordingsCache, {
      launcher: launcherAttached,
      expandedHistory: [...expandedHistory],
      history: historyById,
      folders: foldersCache,
      closedFolders,
      expandedFolderHistory: [...expandedFolderHistory],
      folderHistory: folderHistoryById,
      expandedFolderRuns: [...expandedFolderRuns]
    })
  }

  // Plan 21: a folder's past runs, fetched each time its History opens.
  async function toggleFolderHistory(id) {
    if (expandedFolderHistory.has(id)) {
      expandedFolderHistory.delete(id)
      delete folderHistoryById[id]
      renderList()
      return
    }
    expandedFolderHistory.add(id)
    folderHistoryById[id] = 'loading'
    renderList()
    const res = await bridgeCall('folder-runs', { id })
    if (!expandedFolderHistory.has(id)) { delete folderHistoryById[id]; return }
    folderHistoryById[id] = (res.ok && res.body && Array.isArray(res.body.runs)) ? res.body.runs : []
    renderList()
  }

  function toggleFolderRun(batchId) {
    if (expandedFolderRuns.has(batchId)) expandedFolderRuns.delete(batchId)
    else expandedFolderRuns.add(batchId)
    renderList()
  }

  // Plan 20: a folder change, then the list again; a refusal (a name taken, a legacy recording) says why.
  async function folderChange(type, body) {
    const res = await bridgeCall(type, body)
    if (!res.ok || (res.body && res.body.ok === false)) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title: 'Not done', body: (res.body && res.body.reason) || 'the bridge refused it' }))
      return
    }
    await openList()
  }

  function toggleFolder(id) {
    closedFolders = closedFolders.includes(id) ? closedFolders.filter((f) => f !== id) : [...closedFolders, id]
    try { chrome.storage.local.set({ closedFolders }) } catch { /* a viewer convenience: the list still works */ }
    renderList()
  }

  // ↑ ↓ inside a folder: one place, in the order the list shows (recordings that still exist).
  function moveInFolder(recordingId, by) {
    const folder = foldersCache.find((f) => (f.recordingIds || []).includes(recordingId))
    if (!folder) return
    const ids = [...folder.recordingIds]
    const at = ids.indexOf(recordingId)
    const to = at + by
    if (to < 0 || to >= ids.length) return
    ;[ids[at], ids[to]] = [ids[to], ids[at]]
    folderChange('folder-order', { id: folder.id, recordingIds: ids })
  }

  async function openList() {
    const listed = await bridgeCall('recordings-list', {})
    settingsOpen = false
    listOpen = true
    recordingsCache = (listed.body && listed.body.recordings) || []
    foldersCache = (listed.body && listed.body.folders) || []
    launcherAttached = Boolean(listed.body && listed.body.launcher)
    // Cached history is dropped on every open, not carried across — a run finished while the list
    // was closed (the normal case: starting a run closes the list, see runRecording below) must not
    // leave a stale dropdown showing yesterday's runs. Which rows were left expanded is kept, so a
    // previously-opened row shows "Loading…" and refetches immediately rather than needing a click.
    for (const id of Object.keys(historyById)) delete historyById[id]
    for (const id of Object.keys(folderHistoryById)) delete folderHistoryById[id]
    expandedFolderHistory.clear()
    renderList()
    // Newest is at the bottom now (see renderRecordingsList), so open there, like the chat. Only on open:
    // renderList also runs on History toggles and renames, which must not jump the reader's position.
    els.body.scrollTop = els.body.scrollHeight
    for (const id of expandedHistory) refreshHistory(id)
  }

  // Fetches (or re-fetches) one row's history and renders both ends of the wait. Shared by opening a
  // row for the first time and by openList's refresh of rows left expanded from before — either way
  // the row is already in `expandedHistory`; this only ever touches `historyById`.
  async function refreshHistory(id) {
    historyById[id] = 'loading'
    renderList()
    const res = await bridgeCall('recording-runs', { id })
    // The user may have collapsed the row, or closed the whole list, while this was in flight.
    // Dropping back to "never fetched" (not leaving 'loading' behind) is what lets a later re-expand
    // actually try again instead of showing a permanent spinner.
    if (!expandedHistory.has(id)) { delete historyById[id]; return }
    historyById[id] = (res.ok && res.body && Array.isArray(res.body.runs)) ? res.body.runs : []
    renderList()
  }

  // Collapsing never drops the fetched history — re-expanding the same row a moment later should not
  // cost a second round trip. Only openList's refresh (a run finishing while the list was closed) or
  // this being the first expand ever can make a fetch necessary.
  function toggleHistory(id) {
    if (expandedHistory.has(id)) {
      expandedHistory.delete(id)
      renderList()
      return
    }
    expandedHistory.add(id)
    if (id in historyById) { renderList(); return }
    refreshHistory(id)
  }

  const closeList = () => { listOpen = false; renderMessages() }

  // ---- Settings (Plan 17) ---------------------------------------------------------------------

  function renderSettingsView() {
    if (!settingsOpen) return
    els.body.innerHTML = globalThis.DEV_CHAT_SETTINGS_UI.renderSettings({
      settings: state.settings, locked: state.settingsLocked, saving: state.settingsSaving
    })
  }

  async function openSettings() {
    listOpen = false
    settingsOpen = true
    renderSettingsView()
    const res = await bridgeCall('settings-get', {})
    const b = res.body || {}
    if (res.ok && b.ok) {
      if (b.settings) setSettings(b.settings)
      state.settingsLocked = b.locked || {}
    }
    renderSettingsView()
  }

  const closeSettings = () => { settingsOpen = false; renderMessages() }

  async function toggleScreenRecording() {
    if (state.settingsSaving) return
    const next = !state.settings.screenRecording
    state.settingsSaving = true
    renderSettingsView()
    const res = await bridgeCall('settings-set', { screenRecording: next })
    const b = res.body || {}
    state.settingsSaving = false
    if (!res.ok || !b.ok) {
      renderSettingsView()
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Setting not changed',
        body: b.reason || 'the bridge did not answer'
      }))
      return
    }
    if (b.locked) state.settingsLocked = b.locked
    setSettings(b.settings || { screenRecording: next })
    renderSettingsView()
  }

  function setSettings(settings) {
    state.settings = { screenRecording: settings.screenRecording !== false }
    reconcileRecorder()
  }

  // Brings this document's recorder in line with the setting, from the state the link reports rather than
  // an assumption (final review I1): the launcher's page flag can land after a load when its queue is busy
  // (a run, a long batch), so a page can come up recording while Settings says Off, or the other way round.
  // Serialised, and idempotent because the link's state moves with each stop/start, so the POST answer and
  // the flushed event both arriving acts once. Nothing to do outside the launcher's page or in tests.
  let reconciling = Promise.resolve()
  function reconcileRecorder() {
    if (!replayLink) return
    const link = replayLink
    reconciling = reconciling.then(async () => {
      let l = null
      try { l = await link } catch { return }
      if (!l || typeof l.stop !== 'function') return
      const on = state.settings.screenRecording
      if (!on && l.state === 'recording') l.stop()
      else if (on && l.state === 'off') await l.start()
    }).catch(() => {})
  }

  // ---- element capture ------------------------------------------------------------------------

  // Tag the node, ask the MAIN world about it, untag. DOM nodes are not structured-cloneable, so an
  // attribute on the shared DOM is the only way to name an element across the world boundary.
  function askProbe(el) {
    return new Promise((resolve) => {
      const token = `t${Date.now()}${Math.random().toString(16).slice(2, 8)}`
      let done = false
      const finish = (result) => {
        if (done) return
        done = true
        window.removeEventListener('message', onMessage)
        el.removeAttribute(PROBE_ATTR)
        resolve(result)
      }
      const onMessage = (event) => {
        if (event.source !== window) return
        const d = event.data
        if (d && d.channel === 'devchat' && d.type === 'inspect-result' && d.token === token) finish(d.result)
      }
      window.addEventListener('message', onMessage)
      el.setAttribute(PROBE_ATTR, token)
      window.postMessage({ channel: 'devchat', type: 'inspect', token }, '*')
      // If probe.js never loaded, fail soft — an element without React data is still useful.
      setTimeout(() => finish({ stack: [], source: null, available: false }), PROBE_TIMEOUT_MS)
    })
  }

  const clip = (str, max) => {
    const s = String(str || '').replace(/\s+/g, ' ').trim()
    return s.length > max ? `${s.slice(0, max)}…` : s
  }

  // Same one-shot token handshake as askProbe, for the same reason: runtime.js records in the page's
  // MAIN world, and nothing in there is reachable from here except through postMessage.
  //
  // Resolves null when nobody answers, rather than `{}` — the caller has to be able to tell "the page
  // recorded nothing" apart from "the recorder was not there", because those two produce identical
  // empty arrays and only one of them means the page was quiet.
  function runtimeHandshake(timeoutMs) {
    return new Promise((resolve) => {
      const token = `r${Date.now()}${Math.random().toString(16).slice(2, 8)}`
      let done = false
      const finish = (runtime) => {
        if (done) return
        done = true
        window.removeEventListener('message', onMessage)
        resolve(runtime)
      }
      const onMessage = (event) => {
        if (event.source !== window) return
        const d = event.data
        if (d && d.channel === 'devchat' && d.type === 'runtime-result' && d.token === token) finish(d.runtime || {})
      }
      window.addEventListener('message', onMessage)
      window.postMessage({ channel: 'devchat', type: 'runtime', token }, '*')
      setTimeout(() => finish(null), timeoutMs)
    })
  }

  // Recovery. A MAIN-world content script declared at document_start is occasionally not injected
  // into a document at all — observed with panel.js, probe.js and capture.js all present
  // and only runtime.js missing, which is exactly the set that distinguishes document_start from
  // document_idle. The isolated world cannot run code in MAIN, but the service worker can, so it gets
  // asked to inject the file. The recorder then installs late and says so (`late: true`).
  function injectRuntime() {
    return new Promise((resolve) => {
      if (!port) return resolve(false)
      let done = false
      const finish = (ok) => { if (!done) { done = true; port.onMessage.removeListener(onMessage); resolve(ok) } }
      const onMessage = (msg) => { if (msg && msg.type === 'runtime-injected') finish(Boolean(msg.ok)) }
      port.onMessage.addListener(onMessage)
      try {
        port.postMessage({ type: 'inject-runtime' })
      } catch {
        return finish(false)
      }
      setTimeout(() => finish(false), INJECT_TIMEOUT_MS)
    })
  }

  // Always resolves, and always says which of the three things happened. A send must never hang on
  // this — a thinner payload beats a panel that swallows the user's message — but it must also never
  // pretend a lost recording is an empty one.
  async function askRuntime() {
    const first = await runtimeHandshake(RUNTIME_TIMEOUT_MS)
    if (first) return { ...first, status: 'ok' }

    if (await injectRuntime()) {
      const second = await runtimeHandshake(RUNTIME_TIMEOUT_MS)
      if (second) return { ...second, status: 'recovered' }
    }
    return { status: 'unavailable' }
  }

  async function capture(el) {
    const probe = await askProbe(el)
    const box = el.getBoundingClientRect()
    // A probe result is the only evidence available out here about what kind of build is running.
    // Remembering it means later messages can report it even with nothing picked.
    lastBuild = globalThis.DEV_CHAT_CAPTURE.nextBuild(lastBuild, probe)
    // Context providers are page-wide too, for the same reason: they live above whatever element
    // happened to be picked, so the pick is remembered rather than the element it came from.
    if (probe.contexts) lastContexts = probe.contexts
    const extras = globalThis.DEV_CHAT_CAPTURE.extrasOf(probe)
    // Page-scope contributions are page-wide, like contexts: the fiber walk is the only time they can
    // be read, so the latest of each goes out with every message (forgotten when a pick drops them).
    lastPageExtra = globalThis.DEV_CHAT_CAPTURE.nextPageExtra(lastPageExtra, probe)

    // Styles, ancestors and the visibility verdict need nothing from the MAIN world: the isolated
    // world shares the DOM, and getComputedStyle resolves against the same tree.
    const cap = globalThis.DEV_CHAT_CAPTURE || {}
    const getStyle = (node) => window.getComputedStyle(node)
    const styles = cap.computedStylesOf ? cap.computedStylesOf(el, getStyle) : undefined
    const ancestors = cap.ancestorsOf ? cap.ancestorsOf(el, getStyle) : undefined
    const visibility = cap.visibilityOf ? cap.visibilityOf(el, getStyle) : undefined

    const captured = {
      selector: globalThis.DEV_CHAT_CAPTURE.selectorFor(el, testIdAttr()),
      testId: globalThis.DEV_CHAT_CAPTURE.testIdOf(el, testIdAttr()),
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: Array.from(el.classList || []).slice(0, 12),
      text: clip(el.innerText || el.textContent, MAX_TEXT),
      outerHTML: clip(el.outerHTML, MAX_HTML),
      react: globalThis.DEV_CHAT_CAPTURE.reactOf(probe),
      ...(Object.keys(extras.element).length ? { extra: extras.element } : {}),
      ...(styles ? { styles } : {}),
      ...(ancestors && ancestors.length ? { ancestors } : {}),
      ...(visibility ? { visibility } : {}),
      box: { x: box.x, y: box.y, w: box.width, h: box.height },
      url: location.href
    }
    // Stamped *after* outerHTML is read, so our own marker never appears in what the agent sees as
    // page content. The launcher screenshots this id; nothing else can identify the node reliably.
    captured.pickId = globalThis.DEV_CHAT_PICK.stamp(el)
    return captured
  }

  // ---- page context ---------------------------------------------------------------------------
  //
  // Everything here is readable from the isolated world, which is what keeps it cheap: no probe
  // round trip, no MAIN-world access, nothing to fail. Probe contributions and the runtime tails
  // need the page's own globals and are captured separately.

  // Tailwind's default breakpoints. "Broken on mobile" is unanswerable without knowing which side of
  // one of these the viewport was on.
  const BREAKPOINTS = [['2xl', 1536], ['xl', 1280], ['lg', 1024], ['md', 768], ['sm', 640]]
  const breakpointFor = (w) => (BREAKPOINTS.find(([, min]) => w >= min) || ['xs'])[0]

  // Where the user has been in this SPA session. Polled rather than hooked: patching history from
  // the isolated world would not see the page's own pushState calls, since each world holds its own
  // wrapper. A string compare once a second is cheaper than being wrong.
  const trail = [location.pathname]
  let lastBuild = null // learned from probe results; there is no way to detect React from out here
  let lastPageExtra = null // page-scope probe contributions, learned at pick time like contexts — see capture()
  let lastContexts = null // every provider above the last pick, learned the same way — see capture()

  setInterval(() => {
    if (trail[trail.length - 1] !== location.pathname) {
      trail.push(location.pathname)
      if (trail.length > 8) trail.shift()
      lastBuild = null // a new route may well be a different build story
    }
  }, 1000)

  function queryObject() {
    const out = {}
    for (const [k, v] of new URLSearchParams(location.search)) out[k] = v
    return out
  }

  function pageContext() {
    const doc = document.documentElement
    const scrollTop = window.scrollY || doc.scrollTop || 0
    const scrollable = Math.max(1, (doc.scrollHeight || 0) - window.innerHeight)
    return {
      url: location.href,
      path: location.pathname,
      query: queryObject(),
      hash: location.hash || '',
      title: document.title || '',
      // <html lang> first, then a locale path segment (/en/..., /de/...) — a multilingual app's
      // locale-only bugs are a category of their own.
      lang: globalThis.DEV_CHAT_CAPTURE.langOf({ docLang: doc.lang, pathname: location.pathname }),
      viewport: {
        w: window.innerWidth,
        h: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
        breakpoint: breakpointFor(window.innerWidth)
      },
      scroll: { y: Math.round(scrollTop), pct: Math.round((scrollTop / scrollable) * 100) },
      ...(globalThis.DEV_CHAT_ROUTER && globalThis.DEV_CHAT_ROUTER.read(window)
        ? { router: globalThis.DEV_CHAT_ROUTER.read(window) }
        : {}),
      ...(lastBuild ? { build: lastBuild } : {}),
      // What the picker cannot reach. Plain attribute reads off the parent document, so no
      // cross-origin access is involved and a frame that refuses inspection still gets listed.
      ...(globalThis.DEV_CHAT_CAPTURE.iframesOf(document)
        ? { iframes: globalThis.DEV_CHAT_CAPTURE.iframesOf(document) }
        : {}),
      trail: trail.slice(-5)
    }
  }

  // ---- picker ---------------------------------------------------------------------------------

  let hovered = null
  let lastSentPickIds = []

  const hideOverlay = () => { overlay.style.display = 'none'; label.style.display = 'none' }

  function showOverlay(el) {
    const b = el.getBoundingClientRect()
    Object.assign(overlay.style, {
      display: 'block', top: `${b.top}px`, left: `${b.left}px`,
      width: `${b.width}px`, height: `${b.height}px`
    })
    const tid = globalThis.DEV_CHAT_CAPTURE.testIdOf(el, testIdAttr())
    label.textContent = `<${el.tagName.toLowerCase()}>${tid ? ` · ${tid}` : ''}`
    Object.assign(label.style, {
      display: 'block',
      top: `${Math.max(2, b.top - 20)}px`,
      left: `${Math.max(2, b.left)}px`
    })
  }

  // Anything inside our shadow root — the pill especially. document.elementFromPoint reports the
  // shadow *host* for such points, so the composed path is what actually tells us.
  const isOurs = (e) => typeof e.composedPath === 'function' && e.composedPath().includes(host)

  const onMove = (e) => {
    if (!state.picking) return
    const el = document.elementFromPoint(e.clientX, e.clientY)
    if (!el || el === host || el.id === 'dev-chat-host') {
      // Over our own pill: nothing here is selectable, so drop the highlight rather than leaving a
      // stale rectangle sitting on the last thing hovered.
      hideOverlay()
      hovered = null
      return
    }
    hovered = el
    showOverlay(el)
  }

  // Capture phase with both preventDefault and stopPropagation: while picking, a click belongs to
  // us. Letting it through would navigate the app or submit a form under the user.
  const onClick = async (e) => {
    if (!state.picking) return
    e.preventDefault()
    e.stopPropagation()
    // A click on our own chrome means "stop picking" — never "select this".
    if (isOurs(e)) { setPicking(false); return }
    const el = hovered || document.elementFromPoint(e.clientX, e.clientY)
    if (!el || el === host) { setPicking(false); return }

    const attachment = await capture(el)
    state.attachments.push(attachment)

    // The panel is still hidden here, because picking hid it. Asking for the screenshot *now* means
    // the launcher can take it without touching the page — which is the entire reason the flicker
    // existed. Staying hidden a beat longer is the head start; it is an optimisation, not a
    // guarantee, because shot.js hides the panel itself if it finds it visible.
    if (attachment.pickId) {
      hideOverlay()
      pickbar.classList.add('capturing')
      port.postMessage({ type: 'precapture', pickId: attachment.pickId })
      await new Promise((r) => setTimeout(r, CAPTURE_HEADSTART_MS))
      pickbar.classList.remove('capturing')
    }

    setPicking(false)
    // An element was actually attached, so the composer is now the only thing that can do anything
    // with it — and collapsed, both the chip and the textarea are display:none. Expanding here is
    // what makes the rail's ⌖ button a real affordance rather than a dead end. Deliberately *not*
    // in setPicking: cancelling out of picking must still leave a collapsed panel collapsed, which
    // panel-collapse.test.js pins.
    if (state.collapsed) setCollapsed(false)
    renderChips()
    els.input.focus()
  }

  const onKey = (e) => {
    if (e.key === 'Escape' && state.picking) { e.preventDefault(); setPicking(false) }
  }

  function setPicking(on) {
    state.picking = on
    els.pick.classList.toggle('on', on)
    els.railpick.classList.toggle('on', on)
    document.documentElement.style.cursor = on ? 'crosshair' : ''
    // Hide the panel outright instead of collapsing it. Collapsed it is still a 44px strip pinned
    // to the right edge, and anything behind it stays unreachable — the picker can only see what
    // document.elementFromPoint can return. Deliberately does not touch the .collapsed class, so
    // the user's own expanded/collapsed choice is what comes back afterwards.
    wrap.classList.toggle('hidden', on)
    pickbar.classList.toggle('on', on)
    if (!on) { hideOverlay(); hovered = null }
  }

  document.addEventListener('mousemove', onMove, true)
  document.addEventListener('click', onClick, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('scroll', () => { if (state.picking && hovered) showOverlay(hovered) }, true)

  // ---- render ---------------------------------------------------------------------------------

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  function chipLabel(el) {
    // A stack entry is a bare component name today and an object with a file:line later; render both
    // rather than leaving a future "[object Object]" in the user's chip.
    const top = el.react && el.react.stack && el.react.stack[0]
    const name = (typeof top === 'string' ? top : top && top.name) || `<${el.tag}>`
    const src = el.react && el.react.source
    return { name, where: src ? `${src.file.split('/').pop().split('?')[0]}:${src.line}` : el.testId || el.selector }
  }

  // The just-sent optimistic bubble already has `dataUrl` (it was read client-side to build the
  // upload); a historical message hydrated from /api/state only has {n, name, mime, ext} and has to
  // fetch the bytes back — once per message+n, cached so scrolling past it again is free. Returns
  // null while a fetch is outstanding; renderMessages shows a placeholder chip for that render.
  const imageFetchInFlight = new Set()
  function imageSrcFor(message, img) {
    if (img.dataUrl) return img.dataUrl
    if (!message.id) return null // the pre-ack bubble always has dataUrl; nothing to fetch for this one
    const key = `${message.id}:${img.n}`
    if (state.imageCache.has(key)) return state.imageCache.get(key)
    if (!imageFetchInFlight.has(key)) {
      imageFetchInFlight.add(key)
      bridgeCall('chat-image', { messageId: message.id, n: img.n }).then((res) => {
        imageFetchInFlight.delete(key)
        if (res.ok && res.body && res.body.dataUrl) {
          state.imageCache.set(key, res.body.dataUrl)
          renderMessages()
        }
        // A failed fetch (pruned, or the bridge restarted) is left unset rather than cached as a
        // miss — the loading chip just stays a loading chip, which is honest: retrying costs nothing
        // and a transient bridge hiccup should not permanently blank an image the user actually sent.
      })
    }
    return null
  }

  function renderChips() {
    els.chips.innerHTML = state.attachments.map((el, i) => {
      const { name, where } = chipLabel(el)
      const src = el.react && el.react.source
      const title = src ? `source via ${src.via || 'debugSource'}` : 'no source found'
      return `<span class="chip" title="${escape(title)}">⌖ ${escape(name)} <code>${escape(where)}</code>` +
             `<button data-remove="${i}" title="Remove">✕</button></span>`
    }).join('')
    els.chips.querySelectorAll('[data-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.attachments.splice(Number(btn.dataset.remove), 1)
        renderChips()
      })
    })
  }

  function renderImageChips() {
    els.imgChips.innerHTML = state.images.map((img, i) =>
      `<span class="img-chip"><img data-view-img="${i}" src="${img.dataUrl}" alt="${escape(img.name)}" title="${escape(img.name)}">` +
      `<button data-remove-img="${i}" title="Remove">✕</button></span>`
    ).join('')
    els.imgChips.querySelectorAll('[data-remove-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.images.splice(Number(btn.dataset.removeImg), 1)
        renderImageChips()
      })
    })
    els.imgChips.querySelectorAll('[data-view-img]').forEach((el) => {
      el.addEventListener('click', () => {
        const img = state.images[Number(el.dataset.viewImg)]
        if (img) openImageModal(img.dataUrl, img.name)
      })
    })
  }

  // Read once at drop/paste time — the file has to become a data URL before it can go anywhere, the
  // same discipline saveCheckpoint's reference-image upload uses (see readFileAsDataURL below).
  // Mime is sniffed from the File object here for the count/size gate; the bytes are re-sniffed
  // server-side in chat-images.js because a client can be asked to lie about a file's type.
  async function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => IMAGE_TYPE_RE.test(f.type))
    if (!files.length) return
    const oversized = []
    let skippedForRoom = 0
    for (const file of files) {
      if (state.images.length >= MAX_IMAGES_PER_MESSAGE) { skippedForRoom += 1; continue }
      if (file.size > MAX_CHAT_IMAGE_BYTES) { oversized.push(file.name || 'image'); continue }
      try {
        const dataUrl = await readFileAsDataURL(file)
        state.images.push({ name: file.name || 'image', mime: file.type, dataUrl })
      } catch {
        oversized.push(file.name || 'image') // unreadable — same user-facing bucket as "could not attach"
      }
    }
    renderImageChips()
    if (skippedForRoom > 0) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Too many images',
        body: `Up to ${MAX_IMAGES_PER_MESSAGE} images per message — ${skippedForRoom} skipped.`
      }))
    } else if (oversized.length) {
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: oversized.length > 1 ? 'Some images were too large' : 'Image too large',
        body: `${oversized.join(', ')} — over the ${Math.round(MAX_CHAT_IMAGE_BYTES / 1024 / 1024)}MB limit per image.`
      }))
    }
  }

  // Plan 16a: an attached export's chip; Plan 17: a plain file's (ruling 5). `removable` is the composer's;
  // a sent bubble's has no ✕.
  // Plan 21: a folder-run zip's kind, in words.
  const EXPORT_KIND_LABEL = { 'folder-run': 'folder run' }
  const exportMb = (bytes) => `${(Number(bytes || 0) / 1024 / 1024).toFixed(1)} MB`
  function exportChip(x, i, removable) {
    const isFile = x.kind === 'file'
    const label = x.status === 'uploading'
      ? `📎 ${escape(x.name)} · uploading…`
      : isFile ? `📄 ${escape(x.name)} · ${exportMb(x.bytes)}` : `📦 ${escape(x.name)} · ${escape(EXPORT_KIND_LABEL[x.kind] || x.kind || 'export')} · ${exportMb(x.bytes)}`
    return `<span class="chip ${isFile ? 'file-chip' : 'export-chip'}" title="${escape(x.title || x.name)}">${label}` +
      (removable && x.status !== 'uploading' ? `<button data-remove-export="${i}" title="Remove">✕</button>` : '') + '</span>'
  }

  function renderExportChips() {
    els.exportChips.innerHTML = state.exports.map((x, i) => exportChip(x, i, true)).join('')
    els.exportChips.querySelectorAll('[data-remove-export]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.exports.splice(Number(btn.dataset.removeExport), 1)
        renderExportChips()
      })
    })
  }

  // Each file goes up on its own route as soon as it's added: the bridge keeps it until the chat is
  // cleared, as an export when it is one and as a plain file otherwise (Plan 17 ruling 2). A refusal (too
  // big, the bridge down) is a notice, and no chip stays behind (Review Focus 5).
  async function addAttachedFiles(fileList) {
    const notice = (body) => openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({ title: 'File not attached', body }))
    for (const file of Array.from(fileList || [])) {
      const name = file.name || 'file'
      if (state.exports.length >= MAX_EXPORTS_PER_MESSAGE) { notice(`Up to ${MAX_EXPORTS_PER_MESSAGE} files per message — ${name} skipped.`); continue }
      if (file.size > MAX_ATTACHED_EXPORT_BYTES) { notice(`${name} is larger than 32 MB — give Claude its path in the terminal instead.`); continue }
      const chip = { name, status: 'uploading' }
      state.exports.push(chip)
      renderExportChips()
      let base64 = ''
      try {
        base64 = String(await readFileAsDataURL(file)).replace(/^data:[^,]*,/, '')
      } catch (err) {
        state.exports.splice(state.exports.indexOf(chip), 1)
        renderExportChips()
        notice(`${name} could not be read (${err && err.message}).`)
        continue
      }
      const res = await bridgeCall('chat-export', { filename: name, base64 }, { timeoutMs: 61000, failOnBridgeDown: true })
      const b = res.body || {}
      const at = state.exports.indexOf(chip)
      if (!res.ok || !b.ok) {
        if (at >= 0) state.exports.splice(at, 1)
        renderExportChips()
        notice(`${name} wasn't attached: ${b.reason || 'the bridge did not answer'}`)
        continue
      }
      // Removed while it was uploading: nothing to show.
      if (at >= 0) Object.assign(chip, { status: 'ready', id: b.id, kind: b.kind, title: b.title, bytes: b.bytes, ext: b.ext })
      renderExportChips()
    }
  }

  // Ruling 4: no `accept` — 📎 takes any file, images included (they get a name chip, not a thumbnail).
  function pickAttachFile() {
    const input = document.createElement('input')
    input.type = 'file'
    input.addEventListener('change', () => addAttachedFiles(input.files))
    input.click()
  }

  // Ruling 4: a pasted or dropped image the thumbnail path takes stays a thumbnail; anything else uploads.
  function routeFiles(files) {
    addImageFiles(files.filter((f) => IMAGE_TYPE_RE.test(f.type)))
    addAttachedFiles(files.filter((f) => !IMAGE_TYPE_RE.test(f.type)))
  }

  // A run-notice's colour follows where the run actually stands, not a fixed hue: a note nobody has
  // judged yet outranks a failure that already happened (the tally is still moving), and a failure
  // outranks calling anything green. Only a report with no failures and nothing left to review earns
  // the passed colour. No report at all (an older notice, or the launcher never reported back) gets
  // no modifier and falls back to the neutral base in panel-css.js.
  // Plan 19: a batch is pending when any row waits for review, failed when any row failed.
  function noticeStatusClass(report, batch) {
    if (batch) {
      const rows = batch.rows || []
      if (rows.some((row) => Number(row.summary && row.summary.review) > 0)) return 'status-pending'
      return Number(batch.failed) > 0 ? 'status-failed' : 'status-passed'
    }
    const s = report && report.summary
    if (!s) return ''
    if (Number(s.review) > 0) return 'status-pending'
    if (Number(s.failed) > 0) return 'status-failed'
    return 'status-passed'
  }

  function renderMessages() {
    els.dot.className = `dot ${state.bridgeDown ? 'down' : state.status}`
    // The list view owns the body while it is open. Without this, any bridge event — and there is one
    // every few seconds — would replace the list with the transcript under the user's cursor. So does
    // the Settings view (Plan 17).
    if (listOpen || settingsOpen) return

    if (!state.messages.length && !state.bridgeDown) {
      els.body.innerHTML = '<div class="empty">Pick an element, or just ask a question.<br>' +
        'Claude edits the codebase and answers here.</div>'
      return
    }

    const parts = []
    if (state.bridgeDown) {
      parts.push(`<div class="banner">Bridge unreachable${state.bridgeAddr ? ` on ${state.bridgeAddr}` : ''}. ` +
        'Start it with <code>sidekick serve</code>, or relaunch the session.</div>')
    }

    // Sorted by the server's true seq, not by push order: a message sent while an earlier turn is
    // still working is pushed to state.messages the instant it is sent, but that turn's own status
    // notes and reply arrive later over the long-poll relay and would otherwise land after it. See
    // message-order.js for why sorting here — rather than keeping state.messages itself sorted — is
    // what stampSentId's newest-first scan and collectLiveNotes' backward scan both still rely on.
    // Plan 17 ruling 12: a card still waiting for an answer goes below the live turn (or last), where the
    // eye already is; the process list kept growing above it and pushed it out of view. Once answered it
    // takes its place in seq order.
    const waiting = []
    for (const m of globalThis.DEV_CHAT_ORDER.sortMessages(state.messages)) {
      if (m.role === 'status') continue // rendered under the live turn, not as its own bubble
      if (m.role === 'consent') {
        if (m.decision === 'pending') waiting.push(globalThis.DEV_CHAT_CONSENT.renderConsent(m))
        else parts.push(globalThis.DEV_CHAT_CONSENT.renderConsent(m))
      } else if (m.role === 'user') {
        const chips = (m.elements || []).map((el) => {
          const { name, where } = chipLabel(el)
          return `<span class="chip">⌖ ${escape(name)} <code>${escape(where)}</code></span>`
        }).join('')
        const imgThumbs = (m.images || []).map((img) => {
          const src = imageSrcFor(m, img)
          const label = escape(img.name || 'image')
          return src
            ? `<span class="img-chip"><img data-view-img-src="${escape(src)}" data-view-img-label="${label}" src="${src}" alt="${label}" title="${label}"></span>`
            : `<span class="img-chip img-loading" title="${label}">…</span>`
        }).join('')
        // "pending" rather than "sent": what the user wants to know is not whether it left the
        // browser but whether anyone has read it, and a message can sit unread for minutes when
        // nothing is polling. The tag is the difference between that and an agent reading it in
        // silence, which used to look identical.
        const tag = isPending(m) ? '<span class="tag pending" title="Queued on the bridge — no agent has read it yet">pending</span>' : ''
        parts.push(`<div class="msg user"><div class="who">You${tag}</div>` +
          `<div class="bubble">${escape(m.text).replace(/\n/g, '<br>')}</div>` +
          (chips ? `<div class="chips">${chips}</div>` : '') +
          (imgThumbs ? `<div class="img-chips">${imgThumbs}</div>` : '') +
          ((m.exports || []).length ? `<div class="chips">${m.exports.map((x, i) => exportChip({ ...x, name: x.filename, status: 'ready' }, i, false)).join('')}</div>` : '') + '</div>')
      } else if (m.role === 'run-notice') {
        // Neither typed by the person nor authored by Claude — the bridge posts this the instant a
        // run finishes, before any agent has read it. Its own label and colour keep it from being
        // misread as either side of the conversation.
        const tag = isPending(m) ? '<span class="tag pending" title="Queued on the bridge — no agent has read it yet">pending</span>' : ''
        // The detailed report rides on this same message now, so it renders where the run actually
        // fell in the transcript — a second run used to silently replace the first's report in a
        // single slot pinned to the very bottom, behind whatever the agent said afterwards. A notice
        // from before this existed has no `.report` and still degrades to the summary line alone.
        const report = m.batch
          ? globalThis.DEV_CHAT_RECORD_UI.renderBatchReport(m.batch)
          : m.report ? globalThis.DEV_CHAT_RECORD_UI.renderRunReport(m.report) : ''
        const statusClass = noticeStatusClass(m.report, m.batch)
        parts.push(`<div class="msg notice ${statusClass}"><div class="who">Run finished${tag}</div>` +
          `<div class="bubble">${globalThis.devChatRenderMarkdown(m.text)}${report}</div></div>`)
      } else {
        // A finished turn keeps the tool calls that produced it, collapsed under the reply. They used
        // to be discarded at turn end, which meant the record was gone exactly when you had the
        // answer and wanted to check how it was reached.
        const past = globalThis.DEV_CHAT_ACTIVITY.renderPastActivity(m.activity, {
          scope: m.id || `seq${m.seq}`,
          expanded: state.expanded
        })
        parts.push(`<div class="msg agent"><div class="who">Claude</div>` +
          `<div class="bubble">${globalThis.devChatRenderMarkdown(m.text)}${past}</div></div>`)
      }
    }

    // The loader is driven by the bridge's real status, not by a local timer — so it cannot lie
    // about whether anything is actually happening.
    if (state.status === 'working') {
      // Two separate feeds, deliberately. `notes` is Claude saying what it is trying to do;
      // `activity` is the hook reporting which tools actually ran. Interleaving them would make the
      // intent lines indistinguishable from the log.
      const notes = state.notes.length
        ? `<ul class="notes">${state.notes.map((n) => `<li>${escape(n)}</li>`).join('')}</ul>` : ''
      const acts = globalThis.DEV_CHAT_ACTIVITY.renderActivity(state.activity, {
        scope: 'live',
        expanded: state.expanded
      })
      // Read bottom-up from the dots: they sit last because they mean "still going", the intent
      // notes sit directly above them because they are the closest thing to a current answer, and
      // the raw tool log sits furthest away as backing detail. Everything grows downwards, so the
      // newest and most interpreted signal ends up nearest the loader.
      parts.push('<div class="msg agent"><div class="who">Claude</div><div class="bubble">' +
        acts + notes + '<span class="typing"><i></i><i></i><i></i></span></div></div>')
    }
    parts.push(...waiting)

    // Read before the replacement, applied after it: innerHTML resets scrollTop to 0, so staying
    // put is something that has to be actively restored, not merely left alone.
    const before = {
      scrollTop: els.body.scrollTop,
      scrollHeight: els.body.scrollHeight,
      clientHeight: els.body.clientHeight
    }
    els.body.innerHTML = parts.join('')
    // Sending is the one render the user themselves caused, so it overrides having scrolled up —
    // nobody types a message and then expects to be left looking at something else.
    if (state.forceBottomOnce) {
      state.forceBottomOnce = false
      els.body.scrollTop = els.body.scrollHeight
      return
    }
    els.body.scrollTop = globalThis.DEV_CHAT_SCROLL.scrollTopAfterRender(before, els.body.scrollHeight)
  }

  // Plan 20 (ruling 13): drag and drop in the recordings list, HTML5 drag events inside the shadow root.
  // Only a recording being dragged counts (its own type on the dataTransfer): a file dragged in from the
  // desktop marks nothing and moves nothing. folder-dnd.js decides where it would land; a drop that changes
  // nothing is null, so it is never marked and never sent.
  const DRAG_TYPE = 'text/x-sidekick-recording'
  const DROP_MARKS = ['drop-into', 'drop-before', 'drop-after', 'drop-top']
  const isOurDrag = (e) => Boolean(e.dataTransfer && [...(e.dataTransfer.types || [])].includes(DRAG_TYPE))
  const clearDropMarks = () => {
    for (const el of els.body.querySelectorAll(DROP_MARKS.map((m) => `.${m}`).join(','))) el.classList.remove(...DROP_MARKS)
  }
  // Where the pointer is, and the element that shows the mark if the drop would do something.
  function dropAt(e) {
    const t = e.target
    if (!t || !t.closest) return null
    const head = t.closest('.recfolder-head')
    if (head) return { over: { type: 'folder', id: head.closest('[data-folder-id]').getAttribute('data-folder-id') }, mark: head, cls: 'drop-into' }
    const row = t.closest('.reclist-row[data-recording-id]')
    if (row) {
      const box = row.getBoundingClientRect()
      const half = e.clientY > box.top + box.height / 2 ? 'after' : 'before'
      const inFolder = row.classList.contains('in-folder')
      const top = els.body.querySelector('.reclist-top')
      return {
        over: { type: 'row', id: row.getAttribute('data-recording-id') }, half,
        mark: inFolder ? row : top, cls: inFolder ? `drop-${half}` : 'drop-top'
      }
    }
    const top = t.closest('.reclist-top')
    if (top) return { over: { type: 'top' }, mark: top, cls: 'drop-top' }
    return null
  }
  function intentOf(e) {
    const at = dropAt(e)
    if (!at || !dragging) return null
    const folderOf = (id) => { const f = foldersCache.find((folder) => (folder.recordingIds || []).includes(id)); return f ? f.id : null }
    const intent = globalThis.DEV_CHAT_FOLDER_DND.dropIntent({ dragged: dragging, over: at.over, half: at.half, folders: foldersCache, folderOf })
    return intent ? { intent, at } : null
  }
  els.body.addEventListener('dragstart', (e) => {
    const row = listOpen && e.target && e.target.closest && e.target.closest('.reclist-row[draggable="true"]')
    if (!row) return
    dragging = row.getAttribute('data-recording-id')
    e.dataTransfer.setData(DRAG_TYPE, dragging)
    e.dataTransfer.effectAllowed = 'move'
  })
  els.body.addEventListener('dragover', (e) => {
    if (!listOpen || !isOurDrag(e)) return
    clearDropMarks()
    const found = intentOf(e)
    if (!found) { e.dataTransfer.dropEffect = 'none'; return }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (found.at.mark) found.at.mark.classList.add(found.at.cls)
  })
  els.body.addEventListener('dragleave', () => clearDropMarks())
  els.body.addEventListener('drop', (e) => {
    clearDropMarks()
    if (!listOpen || !isOurDrag(e)) return
    e.preventDefault()
    const found = intentOf(e)
    const id = dragging
    dragging = null
    if (!found || !id) return
    const { folderId, index } = found.intent
    folderChange('recording-move', { id, folderId, ...(index === undefined ? {} : { index }) })
  })
  els.body.addEventListener('dragend', () => { clearDropMarks(); dragging = null })

  // Delegated rather than bound per card: renderMessages replaces the whole body on every event, so
  // per-button listeners would be rebound constantly and leak the ones on replaced nodes.
  els.body.addEventListener('click', (e) => {
    if (settingsOpen) {
      const t = e.target
      if (t.closest && t.closest('[data-settings-close]')) return closeSettings()
      const sw = t.closest && t.closest('[data-setting="screenRecording"]')
      if (sw && !sw.disabled) toggleScreenRecording()
      return
    }
    if (listOpen) {
      const t = e.target
      const id = (attr) => {
        const el = t.closest && t.closest(`[${attr}]`)
        return el ? el.getAttribute(attr) : null
      }
      if (id('data-list-close') !== null) return closeList()
      if (id('data-import') !== null) return importRecording()
      // Plan 20 (ruling 12): folders.
      if (id('data-new-folder') !== null) {
        openModal(globalThis.DEV_CHAT_RECORD_UI.renderPromptModal({ title: 'New folder', label: 'Folder name', value: '', confirmLabel: 'Make it' }))
        pendingPrompt = (name) => folderChange('folder-create', { name })
        return
      }
      const folderToggle = id('data-folder-toggle')
      if (folderToggle) return toggleFolder(folderToggle)
      const folderRename = id('data-folder-rename')
      if (folderRename) {
        const folder = foldersCache.find((f) => f.id === folderRename)
        openModal(globalThis.DEV_CHAT_RECORD_UI.renderPromptModal({ title: 'Rename this folder', label: 'New name', value: folder ? folder.name : '', confirmLabel: 'Save' }))
        pendingPrompt = (name) => folderChange('folder-rename', { id: folderRename, name })
        return
      }
      const folderDelete = id('data-folder-delete')
      if (folderDelete) {
        const folder = foldersCache.find((f) => f.id === folderDelete)
        const held = folder ? (folder.recordingIds || []).length : 0
        // Final review M1: the recordings the dialog counts are the ones a delete may take.
        pendingFolderDelete = { id: folderDelete, recordingIds: folder ? [...(folder.recordingIds || [])] : [] }
        openModal(globalThis.DEV_CHAT_RECORD_UI.renderFolderDeleteModal({ name: folder ? folder.name : '', count: held }))
        return
      }
      const moveMenu = id('data-move-menu')
      if (moveMenu) {
        const row = recordingsCache.find((r) => r.id === moveMenu)
        const current = foldersCache.find((f) => (f.recordingIds || []).includes(moveMenu))
        pendingMove = moveMenu
        openModal(globalThis.DEV_CHAT_RECORD_UI.renderMoveMenu({ name: row ? row.name : '', folders: foldersCache, currentFolderId: current ? current.id : null }))
        return
      }
      const runFolderId = id('data-run-folder')
      if (runFolderId) {
        const button = t.closest('[data-run-folder]')
        if (button && !button.disabled) openFolderRun(runFolderId)
        return
      }
      const folderDownload = id('data-folder-download')
      if (folderDownload) return downloadFolder(folderDownload)
      // Plan 21: a folder's History, its runs' cards, and their buttons (the list swallows every click).
      const folderHistory = id('data-folder-history')
      if (folderHistory) return toggleFolderHistory(folderHistory)
      const folderRunExpand = id('data-folder-run-expand')
      if (folderRunExpand) return toggleFolderRun(folderRunExpand)
      const folderRunDownload = id('data-folder-run-download')
      if (folderRunDownload) return downloadFolderRun(folderRunDownload)
      const batchAnalyze = id('data-batch-analyze')
      if (batchAnalyze) return requestBatchAnalysis(batchAnalyze)
      const listAnalyze = id('data-run-analyze')
      if (listAnalyze) return requestAnalysis(listAnalyze)
      const listRunDownload = id('data-run-download')
      if (listRunDownload) return downloadRun(listRunDownload)
      const moveUp = id('data-move-up')
      if (moveUp) return moveInFolder(moveUp, -1)
      const moveDown = id('data-move-down')
      if (moveDown) return moveInFolder(moveDown, 1)
      if (t.closest && t.closest('[data-har]')) return openModal(globalThis.DEV_CHAT_RECORD_UI.renderHarModal())
      if (t.closest && t.closest('[data-session-export]')) return exportSession()
      const download = id('data-download')
      if (download) return downloadRecording(download)
      const rename = id('data-rename')
      if (rename) {
        const row = t.closest('.reclist-row')
        const current = row ? ((row.querySelector('.reclist-name') || {}).textContent || '') : ''
        openModal(globalThis.DEV_CHAT_RECORD_UI.renderPromptModal({
          title: 'Rename this recording',
          label: 'New name',
          value: current,
          confirmLabel: 'Save'
        }))
        pendingPrompt = (next) => bridgeCall('recording-rename', { id: rename, name: next }).then(openList)
        return
      }
      const remove = id('data-delete')
      if (remove) {
        openModal(globalThis.DEV_CHAT_RECORD_UI.renderConfirmModal({
          title: 'Delete this recording?',
          body: 'This cannot be undone.',
          confirmLabel: 'Delete',
          danger: true
        }))
        pendingConfirm = () => bridgeCall('recording-delete', { id: remove }).then(openList)
        return
      }
      const runId = id('data-run')
      if (runId) {
        const button = t.closest('[data-run]')
        if (button && button.hasAttribute('data-run-inputs')) openRunTable(runId)
        else runRecording(runId)
        return
      }
      const exportId = id('data-export')
      if (exportId) {
        bridgeCall('recording-export', { id: exportId }).then((res) => {
          const b = res.body || {}
          openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal(b.ok
            ? {
                title: 'Exported',
                body: `${b.saved === false ? `Downloaded ${b.download.filename} to your browser's downloads folder.` : `Exported to ${b.relative}`}` +
                  `${b.runCommand ? `\n\nRun it with:\n${b.runCommand}` : ''}`
              }
            : { title: 'Export failed', body: b.reason || 'export failed' }))
        })
        return
      }
      const historyId = id('data-history-toggle')
      if (historyId) { toggleHistory(historyId); return }
      // A history row's own expand button — same attribute and same modal `renderRunReport`'s does,
      // reached here rather than falling through to the copy below because that copy only fires for
      // clicks OUTSIDE the recordings list (see the blanket `return` this whole branch ends with).
      const historyRunId = id('data-run-expand')
      if (historyRunId) { openRunModal(historyRunId); return }
      return
    }
    // A run report's own buttons, on the inline card — the same two also appear inside the expanded
    // view's modal, wired separately in the modalhost handler below since that markup lives outside
    // els.body.
    const viewImg = e.target.closest && e.target.closest('[data-view-img-src]')
    if (viewImg) {
      openImageModal(viewImg.getAttribute('data-view-img-src'), viewImg.getAttribute('data-view-img-label'))
      return
    }
    const expandRun = e.target.closest && e.target.closest('[data-run-expand]')
    if (expandRun) { openRunModal(expandRun.getAttribute('data-run-expand')); return }
    const analyzeRun = e.target.closest && e.target.closest('[data-run-analyze]')
    if (analyzeRun) { requestAnalysis(analyzeRun.getAttribute('data-run-analyze')); return }
    const downloadRunBtn = e.target.closest && e.target.closest('[data-run-download]')
    if (downloadRunBtn) { downloadRun(downloadRunBtn.getAttribute('data-run-download')); return }
    // Plan 21 (ruling 9): a folder run's card.
    const folderRunBtn = e.target.closest && e.target.closest('[data-folder-run-download]')
    if (folderRunBtn) { downloadFolderRun(folderRunBtn.getAttribute('data-folder-run-download')); return }
    const batchAnalyzeBtn = e.target.closest && e.target.closest('[data-batch-analyze]')
    if (batchAnalyzeBtn) { requestBatchAnalysis(batchAnalyzeBtn.getAttribute('data-batch-analyze')); return }
    // Expanding an activity row or a past turn's log. Checked first and returned on, so a click
    // inside the log can never fall through to the consent handler below.
    const toggler = e.target.closest && e.target.closest('[data-toggle]')
    if (toggler) {
      globalThis.DEV_CHAT_ACTIVITY.toggle(state.expanded, toggler.getAttribute('data-toggle'))
      renderMessages()
      return
    }
    const allow = e.target.closest && e.target.closest('[data-consent-allow]')
    const deny = e.target.closest && e.target.closest('[data-consent-deny]')
    if (!allow && !deny) return
    const driveId = (allow || deny).getAttribute(allow ? 'data-consent-allow' : 'data-consent-deny')
    sendConsent(driveId, Boolean(allow))
  })

  // `port` is null between a service-worker reap and the 500ms reconnect, and postMessage on an
  // already-disconnected port throws. Either one used to swallow a consent decision in total
  // silence: the user pressed Allow, the card stayed pending, no banner said why, and the agent
  // sat waiting on a decision that had in fact been made. A decision is the one message in this
  // panel that must never be lost quietly — the bridge is holding an agent request open on it.
  function sendConsent(driveId, allowed, retried) {
    try {
      if (!port) throw new Error('port is not connected')
      port.postMessage({ type: 'drive-consent', driveId, allowed })
    } catch {
      // onDisconnect already re-arms connect() after 500ms, so waiting it out is enough. Calling
      // connect() here would race that timer and leave two ports live, and two service-worker poll
      // loops behind them.
      if (retried) { state.bridgeDown = true; render(); return }
      setTimeout(() => sendConsent(driveId, allowed, true), 700)
    }
  }

  // The panel's own Stop button — not to be confused with sendControlStop below, which revokes a
  // browser-driving grant. This one interrupts whatever the agent itself is doing. Best-effort, and
  // asymmetric with send(): there is no optimistic bubble, because this ends a turn rather than
  // starting one — the input re-enabling and the button reverting to Send both wait on the bridge's
  // response (via the snapshot sw.js pushes right after), not on anything rendered here.
  //
  // Same retry shape as sendConsent/sendControlStop, and for the same reason: a Stop the user clicked
  // and the bridge never heard is the worst failure this button can have.
  function sendStop(retried) {
    try {
      if (!port) throw new Error('port is not connected')
      port.postMessage({ type: 'stop-turn' })
    } catch {
      if (retried) { state.bridgeDown = true; render(); return }
      setTimeout(() => sendStop(true), 700)
    }
  }

  // Revoking a grant. Same retry shape as sendConsent and for a stronger reason: a Stop the user
  // pressed and the bridge never heard is the worst failure this feature has, because the panel is
  // collapsed and they have no other way to say no.
  function sendControlStop(retried) {
    try {
      if (!port) throw new Error('port is not connected')
      port.postMessage({ type: 'control-stop' })
    } catch {
      if (retried) { state.bridgeDown = true; render(); return }
      setTimeout(() => sendControlStop(true), 700)
    }
  }

  // Delegated on the banner rather than bound to the button, because renderDrivebar replaces its
  // innerHTML on every bridge event — a listener bound to the node would be dropped seconds later.
  drivebar.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('[data-control-stop]')) sendControlStop()
  })

  // The banner is driven by the bridge's real drive state, like the loader — but unlike the loader
  // it is guarding against a specific failure: a click that resolves in 300ms would paint and clear
  // the banner inside a single frame, telling the user nothing while technically never lying. So it
  // is held for a floor of MIN_DRIVE_BANNER_MS from the moment it appears. The hold only ever makes
  // the banner outlast the control, never the reverse — erring towards "you might still be being
  // driven", which is the safe direction for this particular claim.
  const MIN_DRIVE_BANNER_MS = 1200
  let driveShownAt = 0
  let driveClearTimer = null

  // Plan 19: `row 2 of 3 · `; Plan 20 (ruling 7): a folder run's `3 of 7 · todos · row 1 of 2 · `.
  function bannerBatch(batch) {
    if (!batch) return ''
    if (!batch.folder) return `row ${batch.row} of ${batch.of} · `
    return `${batch.row} of ${batch.of} · ${batch.recording} · ${Number(batch.recordingRows) > 1 ? `row ${batch.recordingRow} of ${batch.recordingRows} · ` : ''}`
  }

  function renderDrivebar() {
    const control = state.control && state.control.active ? state.control : null
    // A grant keeps the banner up through the gaps between its actions. Re-rendering it on every
    // event is what keeps the Stop button attached to a live grant id rather than a stale one.
    if (control) {
      if (driveClearTimer) { clearTimeout(driveClearTimer); driveClearTimer = null }
      if (!drivebar.classList.contains('on')) driveShownAt = Date.now()
      // A run advertises its own progress on the banner — a 12-step run against a local build takes
      // long enough that a banner with no progress reads as a hang, and the panel is collapsed for
      // the duration, so there is nowhere else to say it.
      const progress = state.run && state.run.active && state.run.total
        ? `${bannerBatch(state.run.batch)}step ${state.run.n || 0} of ${state.run.total}`
        : ''
      drivebar.innerHTML = globalThis.DEV_CHAT_CONSENT.renderDriveBanner(state.driving || null, control, progress)
      drivebar.classList.add('on')
      return
    }
    const wanted = state.driving || null
    if (wanted) {
      if (driveClearTimer) { clearTimeout(driveClearTimer); driveClearTimer = null }
      if (!drivebar.classList.contains('on')) driveShownAt = Date.now()
      drivebar.innerHTML = globalThis.DEV_CHAT_CONSENT.renderDriveBanner(wanted, null)
      drivebar.classList.add('on')
      return
    }
    if (!drivebar.classList.contains('on') || driveClearTimer) return
    const remaining = Math.max(0, MIN_DRIVE_BANNER_MS - (Date.now() - driveShownAt))
    driveClearTimer = setTimeout(() => {
      driveClearTimer = null
      drivebar.classList.remove('on')
      drivebar.innerHTML = ''
    }, remaining)
  }

  // The panel is docked over the page the agent is about to drive, so it collapses for the duration of
  // a grant and re-opens when it ends. The *decision* lives in consent.js as a pure function — see
  // there for why "restore what you had" was wrong and had to become "always re-open".
  //
  // It is deliberately NOT applyPanelPref, whose one-shot latch exists so a *launch* flag cannot
  // re-collapse a hand-opened panel. This is a live signal with a different lifetime; sharing the latch
  // would break whichever of the two arrived second.
  let sawGrant = false

  function applyControlCollapse() {
    const active = Boolean(state.control && state.control.active)
    const action = globalThis.DEV_CHAT_CONSENT.controlCollapseAction(
      { sawGrant, collapsed: state.collapsed }, { active }
    )
    // Recorded even when the panel was already collapsed and the collapse is a no-op: it is what lets
    // the end of the grant know it has something to re-open.
    if (active) sawGrant = true
    if (action === 'collapse' && !state.collapsed) setCollapsed(true)
    if (action === 'expand') {
      sawGrant = false
      if (state.collapsed) setCollapsed(false)
    }
  }

  // While a turn is in flight there is nothing useful to type — the bridge already has this turn's
  // message and a second one would only race it, which is the whole ordering bug message-order.js
  // exists to paper over. Disabling the input and swapping Send for Stop removes the race instead of
  // reconciling it after the fact. `state.status` is the only thing this reads, same as the loader.
  function renderSendStop() {
    const working = state.status === 'working'
    els.input.disabled = working
    els.send.textContent = working ? 'Stop' : 'Send'
    els.send.classList.toggle('stop', working)
  }

  const render = () => {
    applyControlCollapse(); renderMessages(); renderChips(); renderImageChips(); renderExportChips(); renderDrivebar(); renderRecbar()
    renderSendStop()
  }

  // ---- bridge port ----------------------------------------------------------------------------

  let port = null

  function connect() {
    port = chrome.runtime.connect({ name: 'dev-chat' })
    port.onMessage.addListener((msg) => {
      if (msg.type === 'snapshot') {
        state.bridgeDown = false
        state.status = msg.status
        state.messages = msg.messages || []
        state.notes = collectLiveNotes(state.messages, msg.status)
        state.activity = msg.activity || []
        state.driving = msg.driving || null
        state.control = msg.control || { active: false, why: '' }
        setPermission(msg.permission || 'ask')
        if (msg.settings) setSettings(msg.settings)
        state.recording = msg.recording || { active: false, steps: 0, checks: 0 }
        resumeRecording(msg.recordingHere === true)
        startSessionActions()
        startReplayLink()
        state.run = msg.run || { active: false, runId: '', name: '', n: 0, total: 0, report: null }
        state.queue = msg.queue || []
        applyPanelPref(msg.panelCollapsed)
        els.project.textContent = msg.project ? ` · ${msg.project}` : ''
      } else if (msg.type === 'events') {
        state.bridgeDown = false
        const previous = state.status
        state.status = msg.status
        // A drive that is still running when the tab reloads — which is every `navigate` — has to
        // be recoverable from the bridge, so this rides every event rather than only the ones that
        // start or stop it.
        state.driving = msg.driving || null
        // Same reason, more so: the grant outlives any single action, and a navigate reloads the tab
        // mid-grant — so the panel has to be able to rebuild "am I in a control session" from any event.
        if (msg.control) state.control = msg.control
        if (msg.permission) setPermission(msg.permission)
        if (msg.settings) { setSettings(msg.settings); renderSettingsView() }
        if (msg.recording) state.recording = msg.recording
        if (msg.run) state.run = msg.run
        // The bridge sends the whole current feed rather than a delta — it is capped and rebuilt on
        // every turn, so replacing is simpler than reconciling and cannot drift.
        if (Array.isArray(msg.activity)) state.activity = msg.activity
        // Same guard, same reason: absent means unchanged, an array means replace. A delivery is
        // exactly a queue change with no event of its own, so this is what clears a pending tag.
        if (Array.isArray(msg.queue)) state.queue = msg.queue
        for (const ev of msg.events || []) {
          if (ev.role === 'status') state.notes.push(ev.text)
          else { state.messages.push(ev); state.notes = [] }
        }
        if (previous === 'working' && msg.status !== 'working') { state.notes = []; state.activity = [] }
      } else if (msg.type === 'bridge-down') {
        state.bridgeDown = true
        if (msg.bridge) state.bridgeAddr = msg.bridge
      } else if (msg.type === 'sent') {
        if (!msg.ok) state.bridgeDown = true
        // The optimistic bubble was rendered before the bridge had ever seen the message, so it has
        // no id to match against the queue. This is the only moment that id exists on this side —
        // without stamping it, the bubble could never stop being pending.
        else stampSentId(msg.id, msg.seq)
        // The backstop behind this panel's own size/count check on paste/drop — should be rare, but
        // a silently-dropped image would otherwise just look like it never sent.
        if (msg.droppedImages) {
          openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
            title: 'An image could not be attached',
            body: `${msg.droppedImages} image(s) were rejected by the bridge and not sent.`
          }))
        } else if (msg.droppedExports) {
          // Final review M2: the bubble shows the chip, so a dropped export has to be said.
          openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
            title: 'Export not sent',
            body: `${msg.droppedExports} attached export${msg.droppedExports === 1 ? " wasn't" : "s weren't"} sent — it was cleared with the chat. Attach it again.`
          }))
        }
      }
      // `state.run` rides every snapshot and events response even when nothing queued a new message —
      // that is how a review verdict posted after a run-notice already rendered reaches the panel at
      // all. Patch it onto the message it belongs to so the inline report the user is looking at
      // updates instead of the otherwise-unused `state.run.report` slot updating on its own.
      const freshReport = state.run && state.run.report
      if (freshReport && freshReport.runId) {
        const notice = state.messages.find(
          (m) => m.role === 'run-notice' && m.report && m.report.runId === freshReport.runId
        )
        if (notice) notice.report = freshReport
        // Plan 19: a batch row's verdicts land on its line in the batch card.
        const batchNotice = state.messages.find(
          (m) => m.role === 'run-notice' && m.batch && (m.batch.rows || []).some((row) => row.runId === freshReport.runId)
        )
        if (batchNotice) {
          const row = batchNotice.batch.rows.find((r) => r.runId === freshReport.runId)
          row.summary = freshReport.summary
        }
      }
      render()
    })
    // The service worker can be reaped between turns; reconnecting also re-arms its poll loop.
    port.onDisconnect.addListener(() => { port = null; setTimeout(connect, 500) })
  }

  // Both live in pending.js — pure functions, so they are unit-tested rather than only ever exercised
  // by hand in a browser. See that file for why the id has to be stamped at all.
  const stampSentId = (id, seq) => globalThis.DEV_CHAT_PENDING.stampSentId(state.messages, id, seq)
  const isPending = (m) => globalThis.DEV_CHAT_PENDING.isPending(m, state.queue)

  // After a full page load the transcript is replayed from the bridge, so any interim notes for a
  // turn still in flight have to be recovered from it rather than lost.
  function collectLiveNotes(messages, status) {
    if (status !== 'working') return []
    const notes = []
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'status') notes.unshift(messages[i].text)
      else if (messages[i].role === 'agent') break
    }
    return notes
  }

  async function send() {
    // Belt and suspenders: the input is disabled while working (see renderSendStop), but a render
    // that hasn't caught up yet must not let a second turn's message through underneath the first.
    if (state.status === 'working') return
    // An export still uploading has no id yet; sending now would lose it, so the click waits for it.
    if (state.exports.some((x) => x.status !== 'ready')) return
    // Plan 16a ruling 13: an attached export alone is a whole request; Plan 17 ruling 7: so is a file.
    const text = els.input.value.trim() ||
      (!state.exports.length ? '' : state.exports.every((x) => x.kind !== 'file') ? 'Investigate this export.' : 'Look at the attached file(s).')
    if (!text || !port) return
    // Taken before the first await. Everything below runs after a round trip to the MAIN world, and
    // a second send in that window would otherwise ship this message's attachments twice.
    const attachments = state.attachments
    state.attachments = []
    const images = state.images
    state.images = []
    const attachedExports = state.exports
    state.exports = []
    els.input.value = ''
    // `n` is assigned client-side, 1-based, matching the order the bridge will assign to
    // message.images — the bytes travel by index (see the postMessage below), not by name.
    const imagesForBubble = images.map((img, i) => ({ n: i + 1, name: img.name, mime: img.mime, dataUrl: img.dataUrl }))
    // Render optimistically: the bridge deliberately does not echo user messages back.
    // `id: null` is load-bearing, not decoration: isPending reads it, and until /api/msg answers with
    // the real id this bubble is pending by definition.
    const exportsForBubble = attachedExports.map((x) => ({ id: x.id, filename: x.name, kind: x.kind, title: x.title, bytes: x.bytes, ext: x.ext }))
    state.messages.push({ role: 'user', text, elements: attachments.slice(), images: imagesForBubble, exports: exportsForBubble, seq: -1, id: null })
    state.forceBottomOnce = true
    render()

    // Release the *previous* message's markers, not this one's. The marker is only load-bearing
    // between the stamp and the capture a few hundred milliseconds later — after that the bytes are
    // keyed by pickId in the launcher's store and the attribute has done its job. Releasing on the
    // next send is a simpler bound than a timer, with at most one message's worth ever live.
    globalThis.DEV_CHAT_PICK.release(lastSentPickIds)
    lastSentPickIds = attachments.map((a) => a.pickId).filter(Boolean)

    // The console and network tails are recorded continuously in the MAIN world; this is the moment
    // they get read. Page-scope contributions and contexts come from the last pick rather than from
    // here — they live in React context, so only a fiber walk can reach them.
    const runtime = await askRuntime()
    if (lastPageExtra) runtime.extra = lastPageExtra
    if (lastContexts) runtime.contexts = lastContexts

    // Page context rides on every message, picked element or not, unless the user chose 'only
    // message' from the composer's select — see contextMode below. Either way page/runtime are
    // still sent and still captured to disk: the toggle controls what the agent is shown up front,
    // not what exists for it to pull with `sidekick context` later.
    port.postMessage({
      type: 'send',
      text,
      elements: attachments,
      // Base64 without the data: prefix would save a few bytes; kept as a full data URL instead
      // because decodeChatImage strips that prefix anyway and it is one fewer thing for this and
      // readFileAsDataURL to agree on.
      images: images.map((img) => ({ name: img.name, mime: img.mime, dataBase64: img.dataUrl })),
      // Ruling 12: ids the bridge resolves in its own store, never paths.
      ...(attachedExports.length ? { exports: attachedExports.map((x) => x.id) } : {}),
      page: pageContext(),
      runtime,
      contextMode: state.contextMode
    })
  }

  // ---- wiring ---------------------------------------------------------------------------------

  // One button, two behaviours, picked at click time rather than by rebinding the listener: `state`
  // is always current by the time a click happens, and swapping listeners in and out of sync with
  // renderSendStop would be one more place for the two to drift.
  els.send.addEventListener('click', () => { if (state.status === 'working') sendStop(); else send() })
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
  })
  // Only an image paste is ours to intercept — anything else (plain text, a table copied from a
  // spreadsheet) has to reach the textarea exactly as it always did.
  els.input.addEventListener('paste', (e) => {
    const items = Array.from((e.clipboardData && e.clipboardData.items) || [])
    const files = items.filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter(Boolean)
    if (!files.length) return
    e.preventDefault()
    routeFiles(files)
  })
  // Drag-and-drop over the whole composer, not just the textarea — a screenshot dropped onto the
  // chip row or the Send button should still attach rather than silently doing nothing.
  composerEl.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return
    e.preventDefault()
    composerEl.classList.add('drag-over')
  })
  composerEl.addEventListener('dragleave', (e) => {
    // Only clear on leaving the composer itself — a dragleave firing on the way between two of its
    // children (the chip row, the textarea) is not the drag actually ending.
    if (e.target === composerEl) composerEl.classList.remove('drag-over')
  })
  composerEl.addEventListener('drop', (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return
    e.preventDefault()
    composerEl.classList.remove('drag-over')
    routeFiles(Array.from(e.dataTransfer.files))
  })
  els.pick.addEventListener('click', () => setPicking(!state.picking))
  els.attach.addEventListener('click', (e) => { e.stopPropagation(); pickAttachFile() })
  // The rail's own picker. Collapsed, the header's `⌖ Pick` is hidden — its ~62px min-content width
  // is what used to burst the 44px rail — so this icon-only twin is what makes picking reachable
  // without expanding first. stopPropagation because the whole rail is a re-open target: without it
  // the click would expand the panel on its way to starting a pick.
  els.railpick.addEventListener('click', (e) => {
    e.stopPropagation()
    setPicking(!state.picking)
  })
  // Explicit as well as via the document handler above — the pill must work even if a future change
  // to the capture-phase listener stops treating our own clicks as a cancel.
  pickbar.querySelector('[data-el="cancelpick"]').addEventListener('click', () => setPicking(false))

  els.rec.addEventListener('click', (e) => {
    e.stopPropagation()
    if (recorder) return stopRecording()
    startRecording()
  })
  els.reclist.addEventListener('click', (e) => {
    e.stopPropagation()
    if (listOpen) return closeList()
    openList()
  })
  els.settings.addEventListener('click', (e) => {
    e.stopPropagation()
    if (settingsOpen) return closeSettings()
    openSettings()
  })

  // Delegated on the two page-level hosts, because both replace their innerHTML wholesale.
  recbar.addEventListener('click', (e) => {
    if (!e.target.closest) return
    if (e.target.closest('[data-record-stop]')) { inputArm = null; return stopRecording() }
    if (e.target.closest('[data-record-input]')) return toggleInputArm()
    if (e.target.closest('[data-record-variable]')) return openVariableChooser()
    if (e.target.closest('[data-record-checkpoint]')) { hideGear(); return openRuleModal({ draft: CP_UI().emptyDraft() }) }
    if (e.target.closest('[data-rec-har]')) return openModal(globalThis.DEV_CHAT_RECORD_UI.renderHarModal())
    if (e.target.closest('[data-session-export]')) return exportSession()
  })
  modalhost.addEventListener('click', (e) => {
    const t = e.target
    if (!t.closest) return
    if (onInputFormClick(t)) return
    if (onRunTableClick(t)) return
    if (t.closest('[data-record-save]')) return finishRecording(true)
    if (t.closest('[data-record-discard]')) return finishRecording(false)
    const target = t.closest('[data-record-target]')
    if (target) return openInputForm(target.getAttribute('data-record-target'), 'card')
    if (t.closest('[data-cp-save]')) return saveCheckpoint()
    if (t.closest('[data-cp-cancel]')) { closeModal(); return hideGear() }
    // The chips swap the modal between editing an existing check and adding a new one. Both re-render
    // from the bridge, so a check added or dropped in another tab cannot leave a stale row on screen.
    // A rule checkpoint opens in the rule modal, a legacy one in its own (Plan 10 ruling 1).
    const edit = t.closest('[data-cp-edit]')
    if (edit) return openEditStep(edit.getAttribute('data-cp-edit'))
    if (t.closest('[data-cp-new]')) return openRuleForElement()
    if (ruleDraft && onRuleClick(t)) return
    if (onVariableClick(t)) return
    if (t.closest('[data-prompt-ok]')) {
      const val = (modalhost.querySelector('[data-el="prompt-value"]') || {}).value || ''
      const cb = pendingPrompt
      pendingPrompt = null
      closeModal()
      if (cb && val) cb(val)
      return
    }
    if (t.closest('[data-prompt-cancel]')) { pendingPrompt = null; closeModal(); return }
    if (t.closest('[data-confirm-ok]')) {
      const cb = pendingConfirm
      pendingConfirm = null
      closeModal()
      if (cb) cb()
      return
    }
    if (t.closest('[data-confirm-cancel]')) { pendingConfirm = null; pendingFolderDelete = null; pendingMove = null; pendingImport = null; closeModal(); return }
    const importChoice = t.closest('[data-import-replace]') ? 'replace' : t.closest('[data-import-keep]') ? 'keep-both' : null
    if (importChoice) {
      const again = pendingImport
      pendingImport = null
      closeModal()
      if (again) sendImport(again.filename, again.base64, importChoice)
      return
    }
    // Plan 20: the folder delete dialog's two deletes, and a Move to… destination.
    const deleteOnly = t.closest('[data-folder-delete-only]')
    const deleteAll = t.closest('[data-folder-delete-all]')
    if (deleteOnly || deleteAll) {
      const target = pendingFolderDelete
      pendingFolderDelete = null
      closeModal()
      if (target) folderChange('folder-delete', { id: target.id, withRecordings: Boolean(deleteAll), ...(deleteAll ? { recordingIds: target.recordingIds } : {}) })
      return
    }
    const moveTo = t.closest('[data-move-to]')
    if (moveTo) {
      const recordingId = pendingMove
      pendingMove = null
      closeModal()
      if (recordingId) folderChange('recording-move', { id: recordingId, folderId: moveTo.getAttribute('data-move-to') || null })
      return
    }
    if (t.closest('[data-notice-ok]')) { closeModal(); return }
    const harSince = t.closest('[data-har-since]')
    if (harSince) { closeModal(); downloadHar(Number(harSince.getAttribute('data-har-since')) || 0); return }
    if (t.closest('[data-har-cancel]')) { closeModal(); return }
    if (t.closest('[data-runmodal-close]')) { closeModal(); return }
    if (t.closest('[data-imgmodal-close]')) { closeModal(); return }
    // Clicking the dimmed backdrop closes it too — there is nothing to fill in, unlike the other
    // modals, so the same click-outside affordance a lightbox is expected to have applies here.
    if (t === modalhost && modalhost.querySelector('.imgmodal')) { closeModal(); return }
    // The same "Why did it fail?" / "Re-analyze" button as the inline card — this is the copy that
    // renders inside the expanded view instead.
    const analyzeInModal = t.closest('[data-run-analyze]')
    if (analyzeInModal) { requestAnalysis(analyzeInModal.getAttribute('data-run-analyze')); return }
    // Same download button, this time the modal's own copy in its header.
    const downloadInModal = t.closest('[data-run-download]')
    if (downloadInModal) { downloadRun(downloadInModal.getAttribute('data-run-download')); return }
    const drop = t.closest('[data-record-drop]')
    if (drop) {
      bridgeCall('record-step-delete', { n: Number(drop.getAttribute('data-record-drop')) })
        .then(() => stopRecording()) // re-render the card from the bridge's new step list
    }
  })

  // A select or a checkbox in the rule modal can change what the modal shows (an op that takes a value, a
  // variable whose items have fields, a subject with other kinds): read it into the draft and re-render.
  modalhost.addEventListener('change', (e) => {
    const el = e.target
    if (el.matches && el.matches('[data-el="rec-folder"]')) return onSaveFolderChange(el)
    // Plan 19: a cell the user left asks the bridge again what the rows would do.
    if (runTable && el.matches && el.matches('[data-rt-cell]')) return requestRunGate()
    if (inputForm && el.matches && el.matches('[data-input]') && el.tagName === 'SELECT') return changeInputForm(el.getAttribute('data-input'), el.value)
    if (ruleDraft && el.matches && el.matches('[data-rule-image]')) {
      ruleImageFile = (el.files && el.files[0]) || null
      return
    }
    if (!ruleDraft || !el.closest || !el.closest('[data-draft]')) return
    if (el.tagName !== 'SELECT' && el.type !== 'checkbox') return
    const arrayBefore = ruleDraft.forEach && ruleDraft.forEach.array
    if (el.getAttribute('data-draft') === 'forEach.pairBy') pairByChosen = true
    syncRuleDraft()
    const arrayNow = ruleDraft.forEach && ruleDraft.forEach.array
    if (arrayNow !== arrayBefore) {
      // Another array: pair again, and let the new answer choose the field.
      pairByChosen = false
      rulePairing = null
    }
    renderRule()
    if (arrayNow && arrayNow !== arrayBefore) requestPairing()
  })
  // The call list's filter re-renders the list, keeping the caret where the user is typing.
  modalhost.addEventListener('input', (e) => {
    const el = e.target
    if (runTable && el.matches && el.matches('[data-rt-cell]')) {
      const { r, name } = cellOf(el)
      if (runTable.rows[r]) runTable.rows[r][name] = el.value
      return
    }
    // A typed name, default or field-test value: kept in the draft without a re-render, then checked.
    if (inputForm && el.matches && el.matches('input[data-input]')) {
      inputForm.draft = IN_UI().applyItemInput(inputForm.draft, el.getAttribute('data-input'), el.value)
      // Final review I3: the last answer was about the old value, so Save waits for the new one's.
      if (inputForm.kind === 'item') {
        inputForm.check = null
        const save = modalhost.querySelector('[data-input-save]')
        if (save) save.disabled = true
      }
      if (inputForm.kind === 'value') {
        const save = modalhost.querySelector('[data-input-save]')
        if (save) save.disabled = !/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(String(inputForm.draft.name || '').trim())
      }
      return requestInputCheck()
    }
    if (!varFlow || !el.matches || !el.matches('[data-call-filter]')) return
    varFlow.filter = el.value
    renderCalls()
    const again = modalhost.querySelector('[data-call-filter]')
    if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length) }
  })

  document.addEventListener('mousemove', onRecordMove, true)
  document.addEventListener('click', onRecordClick, true)
  // Esc dismisses the gear without leaving the recording, matching the picker's Esc. During a pick the
  // rule modal asked for, it brings the modal back as it was.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || modalhost.classList.contains('on')) return
    if (inputArm) { toggleInputArm(false); return }
    if (pickPurpose) {
      const purpose = pickPurpose
      pickPurpose = null
      hideOverlay()
      if ((purpose.kind === 'check' || purpose.kind === 'list') && ruleDraft) renderRule()
      return
    }
    if (annotated) hideGear()
  }, true)

  // Put the reader on the newest message. Called on expand rather than only after a render because a
  // collapsed body is `display: none`, and a hidden element cannot scroll — renderMessages' own
  // scrollTop write is silently dropped, so a panel that hydrated while collapsed opened at message
  // one. Reported from use after a mid-session reload. This is the only moment the write can land.
  function scrollToNewest() {
    els.body.scrollTop = els.body.scrollHeight
  }

  function setCollapsed(on) {
    state.collapsed = on
    wrap.classList.toggle('collapsed', on)
    els.collapse.textContent = on ? '‹' : '›'
    // Without this the tooltip still says "Collapse" on a panel that is already collapsed.
    els.collapse.title = on ? 'Expand' : 'Collapse'
    // After the class change, so the body is laid out and has a real scrollHeight to move to.
    if (!on) scrollToNewest()
  }

  els.collapse.addEventListener('click', (e) => {
    e.stopPropagation() // else the rail handler below toggles it straight back
    setCollapsed(!state.collapsed)
  })

  // Collapsed, the panel is a 44px rail holding a couple of small buttons. Make the whole rail
  // re-open it so there is no hunting for the affordance — the reason collapsing felt like a one-way
  // door. Both rail buttons stopPropagation, so they act rather than merely expanding.
  wrap.addEventListener('click', () => { if (state.collapsed) setCollapsed(false) })

  // The launch preference, applied exactly once per page load. The panel reconnects whenever the
  // service worker is reaped, and every reconnect re-hydrates from /api/state — so without this
  // latch a `--collapsed` launch would keep re-collapsing a panel the user had opened by hand.
  let panelPrefApplied = false
  function applyPanelPref(collapsed) {
    if (panelPrefApplied || typeof collapsed !== 'boolean') return
    panelPrefApplied = true
    if (collapsed !== state.collapsed) setCollapsed(collapsed)
  }

  // Drag-to-resize, persisted so the panel keeps the width you chose.
  const grip = root.querySelector('.grip')
  grip.addEventListener('mousedown', (e) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = wrap.getBoundingClientRect().width
    const onDrag = (ev) => {
      const w = Math.min(Math.max(300, startW + (startX - ev.clientX)), window.innerWidth * 0.9)
      wrap.style.setProperty('--w', `${w}px`)
    }
    const stop = () => {
      document.removeEventListener('mousemove', onDrag)
      document.removeEventListener('mouseup', stop)
      chrome.storage.local.set({ width: wrap.style.getPropertyValue('--w') })
    }
    document.addEventListener('mousemove', onDrag)
    document.addEventListener('mouseup', stop)
  })

  chrome.storage.local.get(['width'], ({ width }) => {
    if (width) wrap.style.setProperty('--w', width)
  })

  // Plan 20: the folders this viewer closed. A failed read leaves every folder open.
  try {
    chrome.storage.local.get(['closedFolders'], (got) => {
      if (got && Array.isArray(got.closedFolders)) closedFolders = got.closedFolders.filter((id) => typeof id === 'string')
    })
  } catch { /* every folder open */ }

  // Per-viewer send preference, same storage as width: it is meaningless to anyone but the person
  // sitting at this browser, so it never touches the bridge. Defaults to 'with' — the one existing
  // sessions and a fresh profile both get — so nobody's context silently stops flowing because of
  // this feature landing.
  chrome.storage.local.get(['contextMode'], ({ contextMode }) => {
    if (contextMode === 'only') { state.contextMode = 'only'; els.contextMode.value = 'only' }
  })
  // Plan 17: the bridge holds the mode; the select shows what it last said, and a refusal puts it back.
  els.permission.addEventListener('change', async () => {
    const previous = state.permission
    const mode = els.permission.value === 'auto' ? 'auto' : 'ask'
    const res = await bridgeCall('permission-set', { mode })
    const b = res.body || {}
    if (!res.ok || !b.ok) {
      setPermission(previous)
      openModal(globalThis.DEV_CHAT_RECORD_UI.renderNoticeModal({
        title: 'Permission mode not changed',
        body: b.reason || 'the bridge did not answer'
      }))
      return
    }
    setPermission(b.permission || mode)
  })
  els.contextMode.addEventListener('change', () => {
    state.contextMode = els.contextMode.value === 'only' ? 'only' : 'with'
    chrome.storage.local.set({ contextMode: state.contextMode })
  })

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'devchat:toggle') els.collapse.click()
  })

  // Paint the default before the first frame rather than waiting for the bridge. The preference is a
  // network round trip away, and collapsing an already-drawn 420px panel reads as a glitch; expanding
  // a rail once /api/state answers reads as the panel opening.
  setCollapsed(state.collapsed)
  render()
  connect()
})()
