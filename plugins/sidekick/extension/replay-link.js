// plugins/sidekick/extension/replay-link.js
// The panel's half of the screen recording (replay spec §5.4): it says hello to the MAIN-world recorder
// with a private MessagePort (ruling 3), and forwards what comes back through the worker to the bridge —
// batches, stylesheets (their gzip bytes as base64, since the extension port carries JSON) and gaps.
//
// The MAIN-world script is sometimes not injected at all (constraint 5, the runtime.js miss), so an
// unanswered hello asks the worker to inject the recorder and says hello again. A launcher page that
// still isn't recording becomes a gap in words, never a quiet stretch of replay.
;(function (root) {
  'use strict'

  const TIMEOUT_MS = 1500
  // A start runs rrweb's full snapshot before it answers, synchronously — seconds with a stylesheet of tens of MB.
  const START_TIMEOUT_MS = 15000
  // The worker gives a stylesheet's route 30 s (sw.js RECORD_ROUTES); the panel waits a little longer.
  const SHEET_TIMEOUT_MS = 35000
  const FINAL_EVENT = 'sidekick-replay-final'

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer)
    let text = ''
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
    return btoa(text)
  }

  async function connect({ win, send, call, inject, recId, timeoutMs = TIMEOUT_MS, startTimeoutMs = START_TIMEOUT_MS, MessageChannelImpl = root.MessageChannel }) {
    let known = []
    try {
      const res = await call('replay-sheets', { recId })
      if (res && res.ok && res.body && Array.isArray(res.body.known)) known = res.body.known
    } catch {
      // The bridge can't say: every sheet is sent, and it keeps the ones it already has.
    }

    // One at a time, each after the bridge answered the last (final review I1): the worker turns every
    // message into its own fetch, and two in flight can land in either order.
    let queue = Promise.resolve()
    const post = (type, body, opts) => {
      queue = queue.then(() => call(type, body, opts)).catch(() => {})
      return queue
    }

    function forward(msg) {
      if (msg.type === 'batch') {
        post('replay-batch', { recId, docId: msg.docId, seq: msg.seq, events: msg.events, sheets: msg.sheets || [] })
      } else if (msg.type === 'sheet') {
        post('replay-sheet', { recId, hash: msg.hash, base64: toBase64(msg.gz) }, { timeoutMs: SHEET_TIMEOUT_MS })
      } else if (msg.type === 'gap') {
        const { type, ...gap } = msg
        post('replay-gap', { recId, ...gap })
      }
    }

    // The page's last batch, handed over in pagehide as a DOM event (replay-record.js): sent through the
    // extension port at once, because nothing queued would run once the document is gone (final review I7).
    if (win.document && typeof win.document.addEventListener === 'function') {
      win.document.addEventListener(FINAL_EVENT, (event) => {
        let msg = null
        try { msg = JSON.parse(event && event.detail) } catch { return }
        if (!msg || msg.type !== 'batch' || typeof msg.docId !== 'string' || !Number.isInteger(msg.seq) || !Array.isArray(msg.events)) return
        send('replay-batch', { recId, docId: msg.docId, seq: msg.seq, events: msg.events, sheets: msg.sheets || [] })
      })
    }

    // The recorder's answers to starts (Plan 17), in order: an on/off/on inside one wait gets two answers.
    const startWaiters = []

    function hello() {
      return new Promise((resolve) => {
        const channel = new MessageChannelImpl()
        let answered = false
        // Unanswered in time is not closed (final review I3): a recorder busy at load answers late and
        // flushes everything it held into this port, so it keeps forwarding whatever arrives.
        const timer = setTimeout(() => {
          if (answered) return
          answered = true
          resolve(null)
        }, timeoutMs)
        channel.port1.onmessage = (event) => {
          const msg = event && event.data
          if (!msg || typeof msg !== 'object') return
          if (msg.type === 'hello') {
            if (answered) return
            answered = true
            clearTimeout(timer)
            resolve({ answer: msg, port: channel.port1 })
            return
          }
          if (msg.type === 'started') {
            const waiter = startWaiters.shift()
            if (waiter) waiter(msg)
            return
          }
          forward(msg)
        }
        win.postMessage({ channel: 'devchat', type: 'replay-hello', token: `r${Date.now().toString(36)}`, knownSheets: known }, '*', [channel.port2])
      })
    }

    // From page load when nothing recorded this document; from `from` when a start after a stop failed, so
    // the stretch it did record isn't marked as never started (final review I2).
    const missingGap = (from) => {
      const origin = win.performance && Number(win.performance.timeOrigin)
      const at = Number.isFinite(from) ? from : (origin > 0 ? Math.round(origin) : Date.now())
      post('replay-gap', { recId, docId: null, from: at, reason: 'recorder did not start' })
    }

    // The recorder's port while it can still be told to stop or start: recording, off, or answered but not
    // recording. Closed for a page that isn't the launcher's, or a project with replay.enabled false.
    let port = null

    // A hello (or its absence) to a state, as connect() has always read it; 'off' is Plan 17's.
    function stateOf(got) {
      const answer = got && got.answer
      if (answer && answer.launcherPage === false) {
        got.port.close()
        return 'not-launcher'
      }
      if (answer && answer.reason === 'replay.enabled is false' && answer.running !== true) {
        got.port.close()
        return 'disabled'
      }
      port = got ? got.port : null
      if (answer && answer.running === true) return 'recording'
      if (answer && answer.reason === 'off in Settings') return 'off'
      missingGap()
      return 'missing'
    }

    async function helloOrInject() {
      let got = await hello()
      if (!got) {
        let injected = false
        try { injected = await inject() } catch { /* the worker couldn't: a gap below */ }
        if (injected) got = await hello()
      }
      return got
    }

    let state = stateOf(await helloOrInject())

    // Plan 17 ruling 18: Settings → Screen recording, for the document already open.
    function stop() {
      if (!port) return
      try { port.postMessage({ type: 'stop' }) } catch { /* a closed port: nothing is recording through it */ }
      if (state === 'recording') state = 'off'
    }

    async function start() {
      if (state === 'not-launcher' || state === 'disabled') return state
      const asked = Date.now()
      if (!port) {
        // No recorder answered: the existing recovery, inject and say hello again.
        let injected = false
        try { injected = await inject() } catch { /* still missing */ }
        const got = injected ? await hello() : null
        if (!got) { missingGap(asked); state = 'missing'; return state }
        state = stateOf(got)
        if (state !== 'off') return state
      }
      const answer = await new Promise((resolve) => {
        let waiter = null
        const timer = setTimeout(() => {
          const at = startWaiters.indexOf(waiter)
          if (at >= 0) startWaiters.splice(at, 1)
          resolve(null)
        }, startTimeoutMs)
        waiter = (msg) => { clearTimeout(timer); resolve(msg) }
        startWaiters.push(waiter)
        try { port.postMessage({ type: 'start' }) } catch { clearTimeout(timer); startWaiters.splice(startWaiters.indexOf(waiter), 1); resolve(null) }
      })
      if (answer && answer.running === true) { state = 'recording'; return state }
      missingGap(asked)
      state = 'missing'
      return state
    }

    // `state` is read live: the panel reconciles the recorder with the setting from it (final review I1).
    return { get state () { return state }, stop, start }
  }

  root.DEV_CHAT_REPLAY_LINK = { connect, toBase64, TIMEOUT_MS }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DEV_CHAT_REPLAY_LINK
})(globalThis)
