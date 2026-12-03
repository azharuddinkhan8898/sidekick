// extension/sw.js — the service worker owns every byte of traffic to the bridge.
//
// Why not fetch straight from the content script: since Chrome 85 a content script's fetch is
// CORS-checked against the *page's* origin, so panel.js calling 127.0.0.1:4599 would be blocked.
// The worker has the extension origin plus host_permissions and is exempt. The panel therefore
// never fetches — it talks over a chrome.runtime port and we fan results back to it.
//
// Why long-poll instead of SSE: EventSource does not exist in a service worker. A bounded poll
// (25s server-side, 30s abort here) also keeps this worker from being reaped, because an in-flight
// fetch resets its idle timer while staying clear of the 30s limit.
'use strict'

importScripts('session.js')
const session = globalThis.SIDEKICK_SESSION.createSessionLoader({
  fetchImpl: (url) => fetch(url),
  url: chrome.runtime.getURL('session.json')
})
// For the panel's "bridge unreachable" banner: which port this session's bridge is on.
const bridgeLabel = () => session.load().then((s) => s.base.replace(/^http:\/\//, '')).catch(() => '')
const ABORT_MS = 30000
const BACKOFF_MS = 1000

// The panel's record and replay calls. A map rather than one handler each: there are eleven of them,
// they differ only in path and method, and the panel already knows which it wants. The allowlist is
// the guard — a message type that is not a key here reaches no route at all.
const RECORD_ROUTES = {
  'recording-import': { path: '/api/recordings/import', method: 'POST', timeoutMs: 60000 },
  'record-start': { path: '/api/record/start', method: 'POST' },
  'record-step': { path: '/api/record/step', method: 'POST' },
  // Plan 13: the session action log — what the user did, recording or not, for the session's HAR.
  'session-action': { path: '/api/session/action', method: 'POST' },
  'record-checkpoint': { path: '/api/record/checkpoint', method: 'POST' },
  // Plan 10: a variable, and the API picker's call list and one call's body (read through the launcher).
  'record-capture': { path: '/api/record/capture', method: 'POST' },
  'record-calls': { path: '/api/record/calls', method: 'GET' },
  'record-call': { path: '/api/record/call', method: 'GET' },
  // Plan 11: how the page's cards pair with an array variable (counts and field names only).
  'record-pairing': { path: '/api/record/pairing', method: 'POST' },
  // Plan 18: a step made item-targeted or given a value from an input, and the forms' live check.
  'record-step-target': { path: '/api/record/target', method: 'POST' },
  'record-match': { path: '/api/record/match', method: 'POST' },
  'record-step-delete': { path: '/api/record/step/delete', method: 'POST' },
  'record-stop': { path: '/api/record/stop', method: 'POST' },
  'recordings-list': { path: '/api/recordings', method: 'GET' },
  'recording-rename': { path: '/api/recordings/rename', method: 'POST' },
  'recording-delete': { path: '/api/recordings/delete', method: 'POST' },
  // Plan 20: folders.
  'folder-create': { path: '/api/folders/create', method: 'POST' },
  'folder-rename': { path: '/api/folders/rename', method: 'POST' },
  'folder-delete': { path: '/api/folders/delete', method: 'POST' },
  'recording-move': { path: '/api/recordings/move', method: 'POST' },
  'folder-order': { path: '/api/folders/order', method: 'POST' },
  'folder-inputs': { path: '/api/folders/inputs', method: 'GET' },
  // Plan 21: a folder's ▸ History.
  'folder-runs': { path: '/api/folders/runs', method: 'GET' },
  // The recordings list's history dropdown — every past run of one recording.
  'recording-runs': { path: '/api/recordings/runs', method: 'GET' },
  'recording-run': { path: '/api/run', method: 'POST' },
  // Plan 19: the Run table's inputs and saved rows.
  'recording-inputs': { path: '/api/recordings/inputs', method: 'GET' },
  // GET routes below take a query built from the panel's msg.body (see the RECORD_ROUTES handler) —
  // `run-fetch` with no runId still means "the latest run", the same default /api/run itself uses.
  'run-fetch': { path: '/api/run', method: 'GET' },
  // The expanded view's screenshots — see bridge/server.js's /api/run/shot for why this is base64
  // over the ordinary port rather than a bare <img src>.
  'run-shot': { path: '/api/run/shot', method: 'GET' },
  // The "Why did it fail?" button.
  'run-request-analysis': { path: '/api/run/request-analysis', method: 'POST' },
  // Re-fetching a chat-attached image's bytes after a reload — same base64-over-the-port reasoning
  // as run-shot, since the panel only has the raw bytes locally at the moment it was pasted/dropped.
  'chat-image': { path: '/api/chat-image', method: 'GET' },
  // Plan 16a: a Sidekick export attached in the composer, up to 32 MB (base64 a third more).
  'chat-export': { path: '/api/chat-export', method: 'POST', timeoutMs: 60000 },
  // Plan 17: the composer's Auto/Ask select.
  'permission-set': { path: '/api/permission', method: 'POST' },
  // Plan 17: the Settings view.
  'settings-get': { path: '/api/settings', method: 'GET' },
  'settings-set': { path: '/api/settings', method: 'POST' },
  // Plan 14: the screen recording (replay-link.js) — batches, a stylesheet once, what the bridge already
  // has, and gaps. A gzipped stylesheet can be 16 MB, hence its longer budget.
  'replay-batch': { path: '/api/replay/batch', method: 'POST' },
  'replay-sheet': { path: '/api/replay/sheet', method: 'POST', timeoutMs: 30000 },
  'replay-sheets': { path: '/api/replay/sheets', method: 'GET' },
  'replay-gap': { path: '/api/replay/gap', method: 'POST' }
}

const ports = new Set()
let cursor = 0
let looping = false

const broadcast = (msg) => {
  for (const port of ports) {
    try {
      port.postMessage(msg)
    } catch {
      ports.delete(port) // the tab went away mid-send
    }
  }
}

// Every download the panel asks for (a run, a recording, a spec with no export.dir) lands here, in the
// worker, through chrome.downloads — not a throwaway <a download> in the content script, which loses
// its user activation after the fetch's await.
//
// A data: URL, not a blob: one: URL.createObjectURL does not exist in an MV3 service worker, so the
// blob: version threw "URL.createObjectURL is not a function" on every button. The "UUID name, no
// extension" files that were once blamed on data: URLs came from Playwright: by default it takes over
// every download and saves it under a UUID in a temp folder it deletes on close. The launcher hands
// downloads back to Chromium (cli/launch/browser.js useChromiumDownloads), and then a data: URL keeps
// its filename and lands in the Downloads folder — checked with a 33 MB file, past the 32 MB import cap.
async function saveDownload(filename, base64, type) {
  const url = `data:${type || 'application/octet-stream'};base64,${base64}`
  await new Promise((resolve, reject) => {
    chrome.downloads.download({ url, filename, saveAs: false }, (downloadId) => {
      if (chrome.runtime.lastError || downloadId == null) {
        reject(new Error((chrome.runtime.lastError && chrome.runtime.lastError.message) || 'the download was refused'))
        return
      }
      resolve(downloadId)
    })
  })
}

async function call(pathname, { method = 'GET', body, timeoutMs = 10000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const { base } = await session.load()
    const res = await fetch(`${base}${pathname}`, {
      method,
      signal: controller.signal,
      // Every POST is JSON, body or not: the bridge refuses anything else (D1). Stop and End have no body.
      ...(body || method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) } : {})
    })
    const text = await res.text()
    return { ok: res.ok, status: res.status, body: text ? JSON.parse(text) : {} }
  } finally {
    clearTimeout(timer)
  }
}

// D4: which tab is recording, kept where a reaped worker finds it again. The panel re-attaches its
// recorder after a page load only in that tab, never in another tab of the app.
const tabOf = (port) => (port && port.sender && port.sender.tab ? port.sender.tab.id : null)
async function recordingTabId() {
  try {
    const { recordingTabId: id } = await chrome.storage.session.get('recordingTabId')
    return id == null ? null : id
  } catch {
    return null
  }
}

async function pushSnapshot(port) {
  try {
    const { body } = await call('/api/state')
    cursor = Math.max(cursor, body.cursor || 0)
    const msg = {
      type: 'snapshot', status: body.status, messages: body.messages,
      cursor: body.cursor, activity: body.activity || [], driving: body.driving || null,
      queue: body.queue || [],
      // The live control grant. Defaulted here, unlike panelCollapsed below: an older bridge that does
      // not send it means "no grant", and the panel must not be left thinking one is open.
      control: body.control || { active: false, why: '' },
      // Plan 17: Auto/Ask. An older bridge has no Auto, so absent is Ask.
      permission: body.permission || 'ask',
      // Plan 17: Settings. An older bridge has none: recording is on.
      settings: body.settings || { screenRecording: true },
      // Defaulted like `control` and for the same reason: an older bridge that does not send it means
      // "not recording", and the panel must not be left showing a bar for a recording that is over.
      recording: body.recording || { active: false, steps: 0, checks: 0 },
      // Defaulted the same way: an older bridge with no `run` field means no run is in flight and no
      // report exists yet.
      run: body.run || { active: false, runId: '', name: '', n: 0, total: 0, report: null },
      // Passed through as-is, NOT defaulted: the panel only applies it when it is a boolean, so an
      // older bridge that does not send the field must leave the panel's own default standing.
      panelCollapsed: body.panelCollapsed,
      // Hydrate-only, like panelCollapsed: the project name for the header, from the session config.
      project: body.project
    }
    // Per port, never one message for every tab: only the recording tab's panel may resume (D4).
    const recTab = await recordingTabId()
    const forPort = (p) => ({ ...msg, recordingHere: recTab != null && tabOf(p) === recTab })
    if (port) port.postMessage(forPort(port))
    else {
      for (const p of ports) {
        try { p.postMessage(forPort(p)) } catch { ports.delete(p) }
      }
    }
  } catch (err) {
    const msg = { type: 'bridge-down', error: String(err && err.message), bridge: await bridgeLabel() }
    if (port) port.postMessage(msg)
    else broadcast(msg)
  }
}

// One loop for all connected tabs. It exits when the last panel disconnects, so a browser sitting
// on an unrelated page is not holding a socket open.
async function loop() {
  if (looping) return
  looping = true
  try {
    while (ports.size) {
      try {
        const { body } = await call(`/api/agent-events?cursor=${cursor}`, { timeoutMs: ABORT_MS })
        if (typeof body.cursor === 'number') cursor = body.cursor
        broadcast({
          // `body.activity` is passed through as-is, NOT defaulted to []. The panel only replaces its
          // feed when it receives an array, so an absent field has to stay absent to mean "unchanged".
          // Coercing it here defeated that guard and turned any response without activity into a wipe.
          type: 'events', status: body.status, events: body.events || [],
          cursor, activity: body.activity, driving: body.driving || null,
          // As-is here, so an absent field means "unchanged" — the panel guards on `if (msg.control)`.
          // This path is what makes a grant survive the `navigate` that reloads the tab mid-session.
          control: body.control,
          // Plan 17: as-is, absent means unchanged.
          permission: body.permission,
          settings: body.settings,
          // As-is here, NOT defaulted — absent has to keep meaning "unchanged", the same rule `activity`
          // and `queue` follow directly above. The panel guards on `if (msg.recording)`.
          recording: body.recording,
          // As-is, for the same reason: a run's progress arrives as events, and an absent field must
          // not wipe the panel's copy of an in-flight run or its last report. Guarded on `if (msg.run)`.
          run: body.run,
          // As-is, for the same reason as `activity` directly above: absent has to keep meaning
          // "unchanged", or a response without it wipes the panel's copy.
          queue: body.queue
        })
      } catch (err) {
        broadcast({ type: 'bridge-down', error: String(err && err.message), bridge: await bridgeLabel() })
        await new Promise((r) => setTimeout(r, BACKOFF_MS))
      }
    }
  } finally {
    looping = false
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dev-chat') return
  ports.add(port)
  port.onDisconnect.addListener(() => ports.delete(port))

  port.onMessage.addListener(async (msg) => {
    try {
      if (msg.type === 'send') {
        const res = await call('/api/msg', {
          method: 'POST',
          body: {
            text: msg.text,
            elements: msg.elements || [],
            // Pasted/dropped images the user attached to the composer. Already base64 by the time
            // they get here — panel.js reads them client-side with FileReader before this call.
            images: msg.images || [],
            // Plan 16a: attached exports, by the ids /api/chat-export gave them.
            exports: msg.exports || [],
            // Page state and runtime tails travel with the message. Forwarded rather than
            // interpreted: the bridge owns every decision about what is worth rendering.
            page: msg.page || null,
            runtime: msg.runtime || {},
            dropped: msg.dropped || [],
            // Forwarded the same way page/runtime are: the bridge decides what 'only' means for
            // rendering, this is purely a relay.
            contextMode: msg.contextMode || 'with'
          }
        })
        port.postMessage({
          type: 'sent', ok: res.ok, id: res.body.id, seq: res.body.seq, error: res.body.error,
          // The backstop behind panel.js's own size/count check — a client-side bypass (devtools, a
          // stale build) still gets a truthful answer rather than an image that silently never showed up.
          droppedImages: res.body.droppedImages || 0,
          // Plan 16a: an attached export the bridge no longer has (the chat was cleared since).
          droppedExports: res.body.droppedExports || 0
        })
        // The status flip to `working` arrives through the event loop, not from here.
      } else if (msg.type === 'inject-runtime') {
        // The panel asked for the recorder because nothing answered its handshake — see injectRuntime
        // in panel.js. Only the worker can put a script into the MAIN world, and it injects what
        // runtime.js needs, in manifest order: session-config.js, plain.js, then runtime.js itself.
        // runtime.js guards itself against double-install, so injecting over a recorder that is merely
        // slow is harmless.
        let ok = false
        try {
          const tabId = port.sender && port.sender.tab && port.sender.tab.id
          if (tabId != null) {
            await chrome.scripting.executeScript({
              target: { tabId, allFrames: false },
              world: 'MAIN',
              files: ['session-config.js', 'plain.js', 'runtime.js']
            })
            ok = true
          }
        } catch {
          // Injection can be refused (no host permission, a tab that navigated away). The panel
          // treats that as "unavailable" and says so in the payload rather than sending a message
          // that looks like the page recorded nothing.
        }
        port.postMessage({ type: 'runtime-injected', ok })
      } else if (msg.type === 'inject-replay') {
        // Plan 14: the same recovery for the screen recorder (replay-link.js asks when its hello goes
        // unanswered), in its manifest order. replay-record.js starts once per document, so injecting
        // over a recorder that is merely slow is harmless.
        let ok = false
        try {
          const tabId = port.sender && port.sender.tab && port.sender.tab.id
          if (tabId != null) {
            await chrome.scripting.executeScript({
              target: { tabId, allFrames: false },
              world: 'MAIN',
              files: ['session-config.js', 'vendor/rrweb-record.min.js', 'replay-rules.js', 'replay-record.js']
            })
            ok = true
          }
        } catch {
          // Refused (no host permission, a tab that navigated away): the panel states a gap.
        }
        port.postMessage({ type: 'replay-injected', ok })
      } else if (msg.type === 'precapture') {
        // Fire and forget. The panel is holding itself hidden on a timer, not on this response —
        // the launcher guarantees correctness independently, so a slow bridge must not stall a click.
        await call('/api/precapture', { method: 'POST', body: { pickId: msg.pickId }, timeoutMs: 2000 })
      } else if (msg.type === 'drive-consent') {
        // The user answered a consent card. The bridge is holding the agent's request open on this,
        // so it goes out immediately rather than riding the next snapshot.
        await call('/api/drive/consent', {
          method: 'POST',
          body: { driveId: msg.driveId, allowed: Boolean(msg.allowed) }
        })
        await pushSnapshot(port) // redraw the card as Allowed/Declined
      } else if (msg.type === 'stop-turn') {
        // The panel's own Stop button, not to be confused with control-stop below (which revokes a
        // browser-driving grant). Same urgency as a consent answer: it goes out immediately rather
        // than riding the next poll, since the whole point is to interrupt work already in flight.
        await call('/api/turn/stop', { method: 'POST' })
        await pushSnapshot(port) // input re-enabled and Send restored without waiting for the sweep
      } else if (msg.type === 'control-stop') {
        // The Stop button on the drive banner. Same urgency as a consent answer and then some — the
        // user is revoking permission for a run that may be mid-flight, so it must not wait for a poll.
        await call('/api/control-session', { method: 'POST', body: { end: true } })
        await pushSnapshot(port) // banner down and panel re-expanded without waiting for the sweep
      } else if (msg.type === 'refresh') {
        await pushSnapshot(port)
      } else if (msg.type === 'download-run') {
        // The expanded view's download button. Its own branch, not a RECORD_ROUTES pass-through: the
        // bytes go to saveDownload here and never back to the panel.
        const runId = msg.body && msg.body.runId
        const res = await call(`/api/run/download${runId ? `?runId=${encodeURIComponent(runId)}` : ''}`)
        let ok = Boolean(res.ok && res.body && res.body.base64)
        let error = ok ? '' : ((res.body && (res.body.reason || res.body.error)) || 'the run could not be packaged')
        if (ok) {
          try {
            await saveDownload(res.body.filename, res.body.base64, 'application/zip')
          } catch (err) {
            ok = false
            error = String(err && err.message)
          }
        }
        port.postMessage({ type: 'download-run-result', reqId: msg.reqId, ok, body: { error } })
      } else if (msg.type === 'download-har') {
        // Plan 13: the session's calls as HAR. Its own branch like download-run: the bytes go to
        // saveDownload and never back to the panel. panel=1 makes the bridge refuse one too big to save.
        const since = Math.max(0, Number(msg.body && msg.body.since) || 0)
        const res = await call(`/api/har?since=${since}&panel=1`, { timeoutMs: 120000 })
        let ok = Boolean(res.ok && res.body && res.body.ok !== false && res.body.base64)
        let error = ok ? '' : ((res.body && (res.body.reason || res.body.error)) || 'the HAR could not be built')
        if (ok) {
          try {
            // octet-stream, not application/json: Chromium replaces an extension it doesn't know (.har)
            // with the MIME type's own (.json). A type with no extension of its own leaves the name alone.
            await saveDownload(res.body.filename, res.body.base64, 'application/octet-stream')
          } catch (err) {
            ok = false
            error = String(err && err.message)
          }
        }
        port.postMessage({ type: 'download-har-result', reqId: msg.reqId, ok, body: { error } })
      } else if (msg.type === 'download-session') {
        // Plan 14: the last 5 minutes as one export zip. Its own branch like download-har: the bytes go to
        // saveDownload and never back to the panel. panel=1 makes the bridge refuse one too big to save.
        const res = await call('/api/session-export?panel=1', { timeoutMs: 120000 })
        let ok = Boolean(res.ok && res.body && res.body.ok !== false && res.body.base64)
        let error = ok ? '' : ((res.body && (res.body.reason || res.body.error)) || 'the session export could not be built')
        if (ok) {
          try {
            await saveDownload(res.body.filename, res.body.base64, 'application/zip')
          } catch (err) {
            ok = false
            error = String(err && err.message)
          }
        }
        port.postMessage({ type: 'download-session-result', reqId: msg.reqId, ok, body: { error } })
      } else if (msg.type === 'download-recording') {
        // A recording file to share (raw — see bridge/recording-file.js): .json, or .zip with its images.
        const id = msg.body && msg.body.id
        const res = await call(`/api/recordings/download?id=${encodeURIComponent(id || '')}`)
        let ok = Boolean(res.ok && res.body && res.body.base64)
        let error = ok ? '' : ((res.body && (res.body.reason || res.body.error)) || 'the recording could not be packaged')
        if (ok) {
          try {
            await saveDownload(res.body.filename, res.body.base64, res.body.type)
          } catch (err) {
            ok = false
            error = String(err && err.message)
          }
        }
        port.postMessage({ type: 'download-recording-result', reqId: msg.reqId, ok, body: { error } })
      } else if (msg.type === 'download-folder') {
        // Plan 20: a folder as one zip of its recordings. `warning` when someone importing it would need a
        // smaller folder (over the 32 MB an import takes).
        const id = msg.body && msg.body.id
        const res = await call(`/api/folders/download?id=${encodeURIComponent(id || '')}&panel=1`)
        let ok = Boolean(res.ok && res.body && res.body.base64)
        let error = ok ? '' : ((res.body && (res.body.reason || res.body.error)) || 'the folder could not be packaged')
        let warning = ''
        if (ok) {
          try {
            await saveDownload(res.body.filename, res.body.base64, res.body.type)
            if (res.body.importable === false) {
              warning = `${res.body.filename} is ${(res.body.bytes / 1024 / 1024).toFixed(1)} MB, over the 32 MB an import takes: someone importing it needs a smaller folder.`
            }
          } catch (err) {
            ok = false
            error = String(err && err.message)
          }
        }
        port.postMessage({ type: 'download-folder-result', reqId: msg.reqId, ok, body: { error, warning } })
      } else if (msg.type === 'download-folder-run') {
        // Plan 21: a folder run as one zip. Too large for the panel, the bridge writes it into ~/Downloads
        // itself (F22) and answers where; the panel says so.
        const batchId = msg.body && msg.body.batchId
        const res = await call(`/api/folder-run/download?batchId=${encodeURIComponent(batchId || '')}&panel=1`, { timeoutMs: 300000 })
        let ok = Boolean(res.ok && res.body && res.body.ok !== false && (res.body.base64 || res.body.savedTo))
        let error = ok ? '' : ((res.body && (res.body.reason || res.body.error)) || 'the folder run could not be packaged')
        const savedTo = ok && res.body.savedTo ? res.body.shown || res.body.savedTo : ''
        if (ok && !savedTo) {
          try {
            await saveDownload(res.body.filename, res.body.base64, 'application/zip')
          } catch (err) {
            ok = false
            error = String(err && err.message)
          }
        }
        port.postMessage({ type: 'download-folder-run-result', reqId: msg.reqId, ok, body: { error, ...(savedTo ? { savedTo } : {}) } })
      } else if (msg.type === 'recording-export') {
        // Its own branch: with no export.dir the bridge hands the spec back as a file to save.
        const res = await call('/api/export', { method: 'POST', body: msg.body || {} })
        let body = res.body || {}
        if (res.ok && body.download) {
          try {
            await saveDownload(body.download.filename, body.download.base64, body.download.type)
            body = { ...body, download: { filename: body.download.filename } } // the bytes stay here
          } catch (err) {
            body = { ok: false, reason: `the spec could not be saved: ${String(err && err.message)}` }
          }
        }
        port.postMessage({ type: 'recording-export-result', reqId: msg.reqId, ok: res.ok && body.ok !== false, status: res.status, body })
      } else if (RECORD_ROUTES[msg.type]) {
        const route = RECORD_ROUTES[msg.type]
        // A GET route's params travel as a query string, same body the panel would have sent a POST
        // — `run-fetch`'s runId and `run-shot`'s runId+n both go through this rather than each route
        // hand-building its own URL.
        const query = route.method === 'GET' && msg.body && Object.keys(msg.body).length
          ? `?${new URLSearchParams(msg.body).toString()}`
          : ''
        const res = await call(`${route.path}${query}`, {
          method: route.method,
          ...(route.method === 'POST' ? { body: msg.body || {} } : {}),
          ...(route.timeoutMs ? { timeoutMs: route.timeoutMs } : {})
        })
        // D4: remember which tab started the recording, and forget it once the recording is over.
        try {
          if (msg.type === 'record-start' && res.ok) await chrome.storage.session.set({ recordingTabId: tabOf(port) })
          if (msg.type === 'record-stop' && res.ok && res.body && res.body.ok !== false) await chrome.storage.session.remove('recordingTabId')
        } catch {
          // No session storage: no tab resumes after a page load, the safe side.
        }
        // Replied to by name AND by reqId, so the panel can await a specific call — a step being
        // recorded and a recording being saved must not resolve each other's promises, and neither
        // may two concurrent calls of the SAME type (the expanded run view fetching several
        // screenshots at once): reqId is what lets panel.js's bridgeCall tell those apart, since
        // type alone does not survive more than one in-flight call of the same kind.
        port.postMessage({
          type: `${msg.type}-result`, reqId: msg.reqId, ok: res.ok, status: res.status, body: res.body
        })
      } else if (msg.type === 'end') {
        await call('/api/end', { method: 'POST' })
        await pushSnapshot()
      }
    } catch (err) {
      port.postMessage({ type: 'bridge-down', error: String(err && err.message), bridge: await bridgeLabel() })
    }
  })

  pushSnapshot(port).then(loop)
})

// activeTab gives us access to just this tab on click — no broad host permissions needed.
chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.id != null) chrome.tabs.sendMessage(tab.id, { type: 'devchat:toggle' }).catch(() => {})
})
