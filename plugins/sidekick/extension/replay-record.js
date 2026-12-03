// plugins/sidekick/extension/replay-record.js
// The screen recorder (replay spec §5.2–5.4). It runs in the page's MAIN world, because rrweb sees a
// React-set input value and an insertRule only by wrapping the page's own prototypes (probe, Plan 14
// Task 1), and only in the launcher's own page (the init-script mark, ruling 2).
//
// Before anything leaves the page, a stylesheet over 8 KB becomes `@sheet:<hash>` and its text is gzipped
// and sent once. Events then go in 2 s / 256 KB batches over a private MessagePort the panel hands over in
// its hello (ruling 3), so the page's own `message` listeners never see them. Until that hello, batches
// are held (8 MB at most); what had to be dropped is stated as a gap, never left looking like a quiet page.
;(function (root) {
  'use strict'

  const HOLD_BYTES = 8 * 1024 * 1024
  const MAX_SHEET_GZ_BYTES = 16 * 1024 * 1024
  const MEMO_MAX = 32
  const FINAL_EVENT = 'sidekick-replay-final'

  const hex4 = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')

  function start(deps) {
    const { win, record, rules, config = {}, digest, gzip, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = deps
    const docId = `d${now().toString(36)}${hex4()}`
    const memo = new Map() // stylesheet text → hash, this document only (ruling 5)
    const known = new Set() // hashes the bridge has (from the hello)
    const sent = new Set() // hashes this document has posted
    const sizeOf = new WeakMap()
    const refsOf = new WeakMap()
    let port = null
    let held = [] // { msg, transfer, bytes, batch } in post order
    let heldBytes = 0
    let dropped = null // { from, to, lastSeq } of the batches let go before any hello
    let running = false
    let reason = ''
    let stopRecording = null // rrweb's stop function while it runs
    let chain = Promise.resolve()

    const launcherPage = () => win.__SIDEKICK_LAUNCHER_PAGE__ === true
    const enabled = () => !config || config.enabled !== false
    // Plan 17: Settings → Screen recording off, set by the launcher's init script before this page's scripts.
    const pageOff = () => win.__SIDEKICK_REPLAY_OFF__ === true
    const OFF = 'off in Settings'

    let leaving = false // in pagehide: the last batch goes to the document, not the port (final review I7)

    function post(msg, transfer = [], batch = null) {
      if (leaving && batch) {
        // A port message is delivered in a later task, which dies with this document. A DOM event is
        // dispatched now, in every world, and the panel sends it through the extension port at once.
        try {
          const CustomEventImpl = win.CustomEvent || root.CustomEvent
          win.document.dispatchEvent(new CustomEventImpl(FINAL_EVENT, { detail: JSON.stringify(msg) }))
        } catch { /* nothing more can be done while the page goes away */ }
        return
      }
      if (port) {
        try { port.postMessage(msg, transfer) } catch { /* a closed port: the next hello brings a new one */ }
        return
      }
      const bytes = batch ? batch.bytes : 0
      held.push({ msg, transfer, bytes, batch })
      heldBytes += bytes
      while (heldBytes > HOLD_BYTES) {
        const at = held.findIndex((h) => h.batch)
        if (at === -1) break
        const [gone] = held.splice(at, 1)
        heldBytes -= gone.bytes
        const events = gone.msg.events
        dropped = {
          from: dropped ? dropped.from : events[0].timestamp,
          to: events[events.length - 1].timestamp,
          lastSeq: gone.msg.seq
        }
      }
    }

    const batcher = rules.createBatcher({
      now, setTimer, clearTimer,
      send: ({ seq, events }) => {
        const sheets = new Set()
        let bytes = 0
        for (const e of events) {
          for (const h of refsOf.get(e) || []) sheets.add(h)
          bytes += sizeOf.get(e) || 0
        }
        post({ type: 'batch', docId, seq, events, sheets: [...sheets] }, [], { bytes })
      }
    })

    async function hashOf(text) {
      const hit = memo.get(text)
      if (hit) return hit
      const hash = await digest(text)
      memo.set(text, hash)
      if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value)
      return hash
    }

    // rrweb's mirror maps its node ids to the page's nodes: how a text change is known to sit in a <style>.
    const nodeOf = (id) => {
      try { return (record && record.mirror && record.mirror.getNode(id)) || null } catch { return null }
    }
    const styleHelpers = {
      isStyleElement: (id) => { const n = nodeOf(id); return Boolean(n && n.nodeName === 'STYLE') },
      isTextInStyle: (id) => { const n = nodeOf(id); return Boolean(n && n.parentNode && n.parentNode.nodeName === 'STYLE') }
    }

    async function handle(event) {
      const refs = []
      for (const slot of rules.sheetSlots(event, rules.MIN_SHEET_BYTES, styleHelpers)) {
        const text = slot.text
        const hash = await hashOf(text)
        slot.replace(hash)
        refs.push(hash)
        if (known.has(hash) || sent.has(hash)) continue
        sent.add(hash)
        const gz = await gzip(text)
        if (gz.byteLength > MAX_SHEET_GZ_BYTES) {
          post({ type: 'gap', reason: 'stylesheet too large', from: event.timestamp, to: event.timestamp, docId })
          continue
        }
        post({ type: 'sheet', hash, gz, bytes: text.length }, [gz])
      }
      refsOf.set(event, refs)
      let size = 0
      try { size = JSON.stringify(event).length } catch { /* rrweb events are plain data */ }
      sizeOf.set(event, size)
      batcher.push(event, size)
    }

    function emit(event) {
      chain = chain.then(() => handle(event)).catch(() => {})
    }

    // `force` is the panel's start (ruling 17): the user turned recording back on, so the page flag no
    // longer speaks for them. The launcher mark and config's replay.enabled still do.
    function begin({ force = false } = {}) {
      if (!launcherPage()) return
      if (!enabled()) { reason = 'replay.enabled is false'; return }
      if (!force && pageOff()) { reason = OFF; return }
      try {
        const stop = record(rules.recordOptions(config, { emit }))
        running = typeof stop === 'function'
        stopRecording = running ? stop : null
        reason = running ? '' : 'rrweb did not start'
      } catch (err) {
        reason = `rrweb failed to start: ${(err && err.message) || err}`
      }
    }

    // The user turned recording off: rrweb stops observing at once, and what it already saw goes out.
    function halt() {
      if (stopRecording) {
        try { stopRecording() } catch { /* rrweb's own teardown: nothing more to stop */ }
      }
      stopRecording = null
      running = false
      reason = OFF
      chain = chain.then(() => batcher.flush()).catch(() => {})
    }

    // The panel's half of the port (Plan 17 ruling 17): stop and start, each answered with where it stands.
    function onPanel(data) {
      if (!data || typeof data !== 'object') return
      if (data.type === 'stop') { halt(); return }
      if (data.type === 'start') {
        if (!running) begin({ force: true })
        post({ type: 'started', running, ...(running || !reason ? {} : { reason }) })
      }
    }

    win.addEventListener('message', (event) => {
      if (!event || event.source !== win) return
      const data = event.data
      if (!data || data.channel !== 'devchat' || data.type !== 'replay-hello') return
      if (!event.ports || event.ports.length !== 1) return
      port = event.ports[0]
      port.onmessage = (e) => onPanel(e && e.data)
      for (const h of Array.isArray(data.knownSheets) ? data.knownSheets : []) known.add(h)
      const isLauncher = launcherPage()
      const answer = { type: 'hello', launcherPage: isLauncher, running }
      if (isLauncher && !running && reason) answer.reason = reason
      post(answer)
      if (dropped) {
        post({ type: 'gap', reason: 'panel never connected', from: dropped.from, to: dropped.to, docId, lastSeq: dropped.lastSeq })
        dropped = null
      }
      const waiting = held
      held = []
      heldBytes = 0
      for (const h of waiting) post(h.msg, h.transfer)
    })

    // A full page load loses at most the batch that hasn't gone yet (spec §5.4).
    win.addEventListener('pagehide', () => {
      leaving = true
      try { batcher.flush() } finally { leaving = false }
    })

    if (win.document && win.document.readyState === 'loading') win.document.addEventListener('DOMContentLoaded', () => begin())
    else begin()

    return { docId, flush: () => batcher.flush(), idle: () => chain }
  }

  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ])

  const YIELD_EVERY = 1 << 20 // bytes hashed between yields to the page

  // SHA-256 for a page with no crypto.subtle: it exists only in a secure context, and a dev app on plain
  // http (a local dev app) is not one. Once per distinct stylesheet per document, thanks to the memo; a stylesheet
  // of tens of MB takes most of a second, so it yields every 1 MB rather than holding the page in one long task.
  async function sha256(bytes, pause = () => new Promise((r) => setTimeout(r, 0))) {
    const len = bytes.length
    const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6)
    padded.set(bytes)
    padded[len] = 0x80
    const view = new DataView(padded.buffer)
    view.setUint32(padded.length - 8, Math.floor(len / 0x20000000))
    view.setUint32(padded.length - 4, (len << 3) >>> 0)
    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
    const w = new Uint32Array(64)
    for (let off = 0; off < padded.length; off += 64) {
      if (off && off % YIELD_EVERY === 0) await pause()
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
      for (let i = 16; i < 64; i++) {
        const a = w[i - 15]
        const b = w[i - 2]
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)
        const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
      }
      let [a, b, c, d, e, f, g, hh] = h
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
        const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
        const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0
        hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh
    }
    return Array.from(h, (x) => x.toString(16).padStart(8, '0')).join('')
  }

  // Ruling 5: SHA-256 of the UTF-8 text, hex, first 32 characters; the bridge checks it the same way.
  async function digestText(text, { subtle = root.crypto && root.crypto.subtle } = {}) {
    const bytes = new TextEncoder().encode(text)
    if (!subtle) return (await sha256(bytes)).slice(0, 32)
    const buf = await subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
  }

  function gzipText(text) {
    return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
  }

  root.DEV_CHAT_REPLAY_RECORD = { start, digestText, HOLD_BYTES, MAX_SHEET_GZ_BYTES, FINAL_EVENT }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DEV_CHAT_REPLAY_RECORD

  // Self-start as a content script, once per document: the worker may inject this file again when the
  // panel's hello goes unanswered, and a second recorder would double every event.
  if (root && typeof root.addEventListener === 'function' && root.document && root.rrwebRecord && root.DEV_CHAT_REPLAY_RULES &&
      !root.__SIDEKICK_REPLAY_STARTED__) {
    root.__SIDEKICK_REPLAY_STARTED__ = true
    start({
      win: root,
      record: root.rrwebRecord.record,
      rules: root.DEV_CHAT_REPLAY_RULES,
      config: (root.DEV_CHAT_SESSION_CONFIG && root.DEV_CHAT_SESSION_CONFIG.replay) || {},
      digest: digestText,
      gzip: gzipText
    })
  }
})(globalThis)
