// plugins/sidekick/extension/sw-passthrough.test.js
//
// The bridge does not talk to the panel. It talks to the service worker, which *rebuilds* the message
// from an explicit field list and forwards that — so a panel-facing field has to be wired in THREE
// places, and the middle one has no other test covering it:
//
//   bridge/server.js   puts the field on /api/state and /api/agent-events
//   extension/sw.js    copies it onto the `snapshot` / `events` message      ← the one that gets forgotten
//   extension/panel.js reads it off that message
//
// This is not hypothetical. `control` (the control-session grant) was added to the bridge and to
// panel.js, all 593 tests passed, and the feature was dead in the browser: the grant opened, the panel
// never collapsed, the banner never appeared. The service worker was silently dropping the field.
//
// These tests are structural — they read the sources rather than run a service worker, which cannot be
// instantiated outside Chrome. That makes them weaker than behavioural tests and still strong enough to
// catch the only failure this seam has ever had: a field wired in two layers out of three.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const vm = require('vm')
const fs = require('fs')
const path = require('path')

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8')

// Everything the bridge puts on a panel-facing payload. One list, deliberately hand-maintained: the
// point is that adding a field here is the step that makes the two assertions below fail until all
// three layers agree.
// `cursor` is deliberately absent: it is the service worker's own bookkeeping for the long-poll and
// the panel never reads it. Listing it here would assert a contract that does not exist.
const PANEL_FIELDS = [
  'status',
  'messages',
  'activity',
  'driving',
  'queue',
  'panelCollapsed',
  'control',
  // The in-flight recording's counts. It has to ride the events path as well as the snapshot: the
  // floating bar's step count climbs while the user works, and a recorded navigate reloads the tab —
  // so the bar is rebuilt from this on every event rather than remembered in the DOM.
  'recording',
  // The in-flight run's progress and the last finished report. Same reason as recording: progress
  // posts arrive as events, and the report has to survive a reload so the panel does not go blank.
  'run',
  // The project's name for the panel header, from the session config. Hydrate-only, like panelCollapsed.
  'project',
  // Plan 17: the composer's Auto/Ask. On both paths: another panel's switch (or a launch's reset to Ask)
  // has to reach this one without a reload.
  'permission',
  // Plan 17: Settings (screen recording). On both paths: another panel's toggle has to reach an open
  // Settings view, and this tab's recorder has to stop or start with it.
  'settings'
]

// Just the object literal each message is built from — a fixed window past the `type:` marker rather
// than the enclosing function. Slicing loosely gives false passes: an earlier version of this test cut
// from `async function loop` to end of file, which swept in the `control-stop` handler and made the
// missing `control:` forward look present.
function swMessageBlocks() {
  const src = read('sw.js')
  const at = (marker) => {
    const i = src.indexOf(marker)
    assert.notEqual(i, -1, `could not locate ${marker}`)
    // 1000, not 600: this codebase's comments are dense and causal, and the window has to give them
    // room rather than the reverse. 600 gave the snapshot block's `recording:` field, at offset 649
    // from the marker, no margin at all; 1000 leaves 350+ characters of slack past the current
    // longest distance, so the next rationale comment added to either block does not silently reopen
    // this same false failure. 1500 since Plan 2 added `project:`, at offset 1288 of the snapshot block;
    // the events block starts 2300 past the snapshot marker, so this still cannot sweep it in.
    return src.slice(i, i + 1500)
  }
  return { snapshot: at("type: 'snapshot'"), events: at("type: 'events'") }
}

describe('service worker forwards every panel-facing field', () => {
  test('the snapshot message carries all of them', () => {
    const { snapshot } = swMessageBlocks()
    for (const field of PANEL_FIELDS) {
      assert.ok(
        new RegExp(`\\b${field}\\b`).test(snapshot),
        `sw.js drops "${field}" from the snapshot — the bridge sends it and the panel never sees it`
      )
    }
  })

  test('the events message carries the fields that can change mid-session', () => {
    const { events } = swMessageBlocks()
    // `messages` and `panelCollapsed` are hydrate-only and deliberately absent from the events path:
    // events carry deltas, and panelCollapsed is applied once per page load behind a latch.
    for (const field of PANEL_FIELDS.filter((f) => !['messages', 'panelCollapsed', 'project'].includes(f))) {
      assert.ok(
        new RegExp(`\\b${field}\\b`).test(events),
        `sw.js drops "${field}" from the events message — the panel would only learn it on a reload`
      )
    }
  })

  test('the panel reads every field the worker forwards', () => {
    const panel = read('panel.js')
    for (const field of PANEL_FIELDS) {
      assert.ok(
        new RegExp(`msg\\.${field}\\b`).test(panel),
        `panel.js never reads "${field}" — the bridge and worker are carrying it for nothing`
      )
    }
  })
})

describe('the control grant specifically', () => {
  // Pinned on its own as well as by the loop above, because this is the field that proved the seam
  // exists and the regression would be silent: everything still works except the feature.
  test('control reaches the panel on both paths', () => {
    const { snapshot, events } = swMessageBlocks()
    assert.match(snapshot, /control:/)
    assert.match(events, /control:/)
  })

  test('the panel drives its collapse from control, not from driving', () => {
    const panel = read('panel.js')
    // `driving` is one in-flight action; a grant spans many of them and the gaps between. Keying the
    // collapse off `driving` would flap the panel open and shut on every click.
    assert.match(panel, /applyControlCollapse/)
    assert.match(panel, /state\.control\s*&&\s*state\.control\.active/)
  })
})

describe('the recording summary specifically', () => {
  test('recording reaches the panel on both paths', () => {
    const { snapshot, events } = swMessageBlocks()
    assert.match(snapshot, /recording:/)
    assert.match(events, /recording:/)
  })

  test('the bridge sends it from both payload sites', () => {
    const server = read('../bridge/server.js')
    const sites = server.match(/recording: stateImpl\.recordingSummary\(session\)/g) || []
    assert.ok(
      sites.length >= 2,
      'recordingSummary must be on /api/state and on the agent-events payload — the bar goes stale otherwise'
    )
  })

  test('the worker forwards the record routes rather than one handler per route', () => {
    const sw = read('sw.js')
    assert.match(sw, /RECORD_ROUTES/)
    // Every route the panel needs must be in the map, or the button silently does nothing.
    for (const type of [
      'record-start', 'record-step', 'record-checkpoint', 'record-step-delete', 'record-stop',
      'recordings-list', 'recording-rename', 'recording-delete', 'recording-runs',
      'record-calls', 'record-call', 'record-capture', 'record-pairing',
      // Plan 20: folders.
      'folder-create', 'folder-rename', 'folder-delete', 'recording-move', 'folder-order', 'folder-inputs'
    ]) {
      assert.ok(sw.includes(`'${type}'`), `sw.js has no route for "${type}"`)
    }
  })
})

describe('the run summary specifically', () => {
  test('run reaches the panel on both paths', () => {
    const { snapshot, events } = swMessageBlocks()
    assert.match(snapshot, /run:/)
    assert.match(events, /run:/)
  })

  test('the worker forwards the run routes too', () => {
    const sw = read('sw.js')
    for (const type of ['recording-run', 'run-fetch', 'run-shot', 'run-request-analysis']) {
      assert.ok(sw.includes(`'${type}'`), `sw.js has no route for "${type}"`)
    }
  })

  test('the worker handles the download button as its own message type, not a plain RECORD_ROUTES pass-through', () => {
    // Unlike run-shot/run-fetch, this one also has to call chrome.downloads.download — a plain
    // fetch-and-forward would leave the panel holding base64 bytes and back where the blob/anchor
    // approach failed (see panel.js's downloadRun comment), so it is deliberately its own branch.
    const sw = read('sw.js')
    assert.match(sw, /msg\.type === 'download-run'/)
    assert.match(sw, /chrome\.downloads\.download/)
    const panel = read('panel.js')
    assert.match(panel, /bridgeCall\('download-run'/)
  })

  test('sw: download-har fetches /api/har with panel=1 and saves the file so it keeps its .har name', () => {
    // Plan 13 Task 10: like download-run, its own branch — the bytes go to saveDownload and never back
    // to the panel, and panel=1 is what makes the bridge refuse a HAR too big for a data: URL.
    const sw = read('sw.js')
    const start = sw.indexOf("msg.type === 'download-har'")
    assert.ok(start >= 0, 'sw.js has no download-har branch')
    const branch = sw.slice(start, sw.indexOf('} else if', start + 1))
    assert.match(branch, /\/api\/har\?since=\$\{[^}]+\}&panel=1/)
    // Not application/json: Chromium swaps an extension it doesn't know (.har) for the type's own (.json).
    // octet-stream has none, so the file keeps its .har name (checked in a real browser, 2026-10-20).
    assert.match(branch, /saveDownload\(res\.body\.filename, res\.body\.base64, 'application\/octet-stream'\)/)
    assert.match(branch, /port\.postMessage\(\{ type: 'download-har-result', reqId: msg\.reqId/)
    assert.match(branch, /res\.body\.reason/, 'the bridge\'s reason (too large, a run in progress) reaches the panel')
    const panel = read('panel.js')
    assert.match(panel, /bridgeCall\('download-har', \{ since: sinceMs \? Date\.now\(\) - sinceMs : 0 \}/)
    assert.match(panel, /title: 'Could not download the HAR'/)
    for (const attr of ['data-har', 'data-rec-har', 'data-har-since', 'data-har-cancel']) {
      assert.ok(panel.includes(`[${attr}]`), `panel.js never handles ${attr}`)
    }
  })

  test('saveDownload hands chrome.downloads a data: URL with the filename — no URL.createObjectURL', async () => {
    // URL.createObjectURL does not exist in an MV3 service worker (Chromium 116 and on): the blob:
    // version threw "URL.createObjectURL is not a function" on every download button. The filename
    // loss once blamed on data: URLs was Playwright's download handling (cli/launch/browser.js
    // useChromiumDownloads); with Chromium handling downloads, a 33 MB data: URL keeps its name.
    // Run for real in a context shaped like the worker's: no createObjectURL on URL.
    const sw = read('sw.js')
    const start = sw.indexOf('async function saveDownload(')
    const end = sw.indexOf('\n}\n', start)
    assert.ok(start >= 0 && end > start, 'saveDownload is a top-level function in sw.js')
    const calls = []
    const chrome = {
      runtime: {},
      downloads: { download: (opts, cb) => { calls.push(opts); cb(7) } }
    }
    const ctx = vm.createContext({ chrome, URL: { }, atob, Uint8Array, Blob, Error, Promise, String })
    vm.runInContext(`${sw.slice(start, end + 2)}; globalThis.saveDownload = saveDownload`, ctx)
    await ctx.saveDownload('smoke-3b.recording.json', Buffer.from('{"a":1}').toString('base64'), 'application/json')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].filename, 'smoke-3b.recording.json')
    assert.equal(calls[0].url, `data:application/json;base64,${Buffer.from('{"a":1}').toString('base64')}`)
    assert.equal(calls[0].saveAs, false)
    assert.doesNotMatch(sw, /createObjectURL\(/, 'nothing in the worker may call it')
  })

  test('saveDownload rejects with Chrome\'s own reason when the download is refused', async () => {
    const sw = read('sw.js')
    const start = sw.indexOf('async function saveDownload(')
    const end = sw.indexOf('\n}\n', start)
    const chrome = { runtime: {}, downloads: { download: (opts, cb) => { chrome.runtime.lastError = { message: 'Invalid filename' }; cb(undefined) } } }
    const ctx = vm.createContext({ chrome, URL: { }, atob, Uint8Array, Blob, Error, Promise, String })
    vm.runInContext(`${sw.slice(start, end + 2)}; globalThis.saveDownload = saveDownload`, ctx)
    await assert.rejects(ctx.saveDownload('x.json', 'e30=', 'application/json'), /Invalid filename/)
  })

  test('a failed download names its reason — the panel reads `reason` as well as `error`', () => {
    // The panel's own 11 s timeout answers { reason }, and so does the bridge; reading only `error`
    // turned both into the generic "could not be packaged".
    const panel = read('panel.js')
    assert.match(panel, /title: 'Could not download this run', body: body\.error \|\| body\.reason \|\|/)
    assert.match(panel, /title: 'Could not download this recording', body: body\.error \|\| body\.reason \|\|/)
    const sw = read('sw.js')
    assert.match(sw, /res\.body && \(res\.body\.reason \|\| res\.body\.error\)\) \|\| 'the recording could not be packaged'/)
    assert.match(sw, /res\.body && \(res\.body\.reason \|\| res\.body\.error\)\) \|\| 'the run could not be packaged'/)
  })

  test('a GET route with a body builds a query string rather than dropping it', () => {
    // run-fetch and run-shot both need params on a GET — the generic RECORD_ROUTES handler has to
    // build one from msg.body, or the panel's runId/n silently never reach the bridge.
    const sw = read('sw.js')
    assert.match(sw, /URLSearchParams\(msg\.body\)/)
  })

  test('a RECORD_ROUTES reply echoes reqId, and bridgeCall matches on it', () => {
    // Regression: bridgeCall used to match a reply by `type` alone. That is fine for every call site
    // except the one the expanded run view added — fetching several screenshots at once fires several
    // concurrent run-shot calls, and with no reqId, whichever reply landed first satisfied every
    // pending listener for that type, so two different steps' screenshots ended up identical. reqId is
    // the fix; this pins that neither side of the wire has quietly lost it since.
    const sw = read('sw.js')
    const panel = read('panel.js')
    assert.match(sw, /reqId:\s*msg\.reqId/, 'sw.js must echo the request id back on a RECORD_ROUTES reply')
    assert.match(panel, /reqId/, 'panel.js must generate and check a reqId')
    assert.match(panel, /msg\.reqId === reqId/, 'bridgeCall must match the reply to its own request, not just its type')
  })

  test('every download goes through one saveDownload, export included', () => {
    const sw = read('sw.js')
    assert.match(sw, /function saveDownload\(/)
    assert.match(sw, /msg\.type === 'recording-export'/, 'export is its own branch: it may come back as a file to save')
    assert.doesNotMatch(sw, /'recording-export':\s*\{\s*path:/, 'and no longer a plain RECORD_ROUTES pass-through')
    assert.ok((sw.match(/saveDownload\(/g) || []).length >= 3, 'the definition plus download-run and recording-export')
  })

  test('a recording downloads through saveDownload in its own branch; import is a plain route', () => {
    const sw = read('sw.js')
    assert.match(sw, /msg\.type === 'download-recording'/)
    assert.match(sw, /'recording-import':\s*\{\s*path:\s*'\/api\/recordings\/import',\s*method:\s*'POST',\s*timeoutMs:\s*60000\s*\}/)
    assert.ok((sw.match(/saveDownload\(/g) || []).length >= 4, 'definition + run + export + recording')
    const panel = read('panel.js')
    assert.match(panel, /bridgeCall\('download-recording'/)
    assert.match(panel, /bridgeCall\('recording-import'/)
  })

  test('a folder downloads through saveDownload in its own branch, asking the bridge with panel=1 (Plan 20)', () => {
    const sw = read('sw.js')
    const branch = sw.slice(sw.indexOf("msg.type === 'download-folder'"), sw.indexOf("msg.type === 'recording-export'"))
    assert.match(branch, /\/api\/folders\/download\?id=\$\{encodeURIComponent\(id \|\| ''\)\}&panel=1/)
    assert.match(branch, /saveDownload\(/)
    assert.match(branch, /download-folder-result/)
    assert.match(branch, /over the 32 MB an import takes: someone importing it needs a smaller folder\./)
  })

  test('a folder run downloads in its own branch: base64 → saveDownload, savedTo → the shown path back to the panel (Plan 21)', () => {
    const sw = read('sw.js')
    const at = sw.indexOf("msg.type === 'download-folder-run'")
    assert.ok(at >= 0, 'sw.js has no download-folder-run branch')
    const branch = sw.slice(at, sw.indexOf('} else if', at + 1))
    assert.match(branch, /\/api\/folder-run\/download\?batchId=\$\{encodeURIComponent\(batchId \|\| ''\)\}&panel=1/)
    assert.match(branch, /timeoutMs: 300000/)
    assert.match(branch, /saveDownload\(res\.body\.filename, res\.body\.base64, 'application\/zip'\)/)
    assert.match(branch, /res\.body\.savedTo \? res\.body\.shown/)
    assert.match(branch, /download-folder-run-result/)
    assert.match(branch, /res\.body\.reason/)
  })
})

// D1: the panel's Stop (/api/turn/stop) and End (/api/end) are bodyless POSTs. A worker that sent them
// without a content type would be refused by the bridge, and the Stop button would silently do nothing.
test("the worker's call() sends every POST as JSON, body or not", () => {
  const sw = read('sw.js')
  const call = sw.slice(sw.indexOf('async function call('), sw.indexOf('async function pushSnapshot('))
  assert.match(call, /body \|\| method === 'POST'/)
  assert.match(call, /'content-type': 'application\/json'/)
  assert.match(call, /JSON\.stringify\(body \|\| \{\}\)/)
})

// Carried from Plan 3b's final review: the panel's import used the worker's 10 s default, so a large
// import could report failure, succeed anyway, and be duplicated by a retry.
test('the worker passes a route\'s own budget, and the panel waits longer than it', () => {
  const sw = read('sw.js')
  assert.match(sw, /timeoutMs: route\.timeoutMs/)
  const panel = read('panel.js')
  // Plan 20: the import is sent from sendImport (it resends with Replace / Keep both), same budget.
  assert.match(panel, /bridgeCall\('recording-import', \{ filename, base64, \.\.\.\(onConflict \? \{ onConflict \} : \{\}\) \}, \{ timeoutMs: 61000 \}\)/)
  // Plan 21 final review I1: ⤓ All waits past the worker's 300 s, or a slow build reads as a failure.
  const waits = /bridgeCall\('download-folder-run', \{ batchId \}, \{ timeoutMs: (\d+) \}\)/.exec(panel)
  assert.ok(waits, 'download-folder-run passes its own budget')
  const worker = /\/api\/folder-run\/download\?[^`]*`, \{ timeoutMs: (\d+) \}/.exec(sw)
  assert.ok(worker && Number(waits[1]) > Number(worker[1]), `panel ${waits && waits[1]} vs worker ${worker && worker[1]}`)
})

// Final review, Important: D4's resume must happen only in the tab that is recording. The worker is the
// one place that knows a port's tab, so it remembers the tab at record-start and tells each port.
test('the worker remembers the recording tab and tells each snapshot whether it is that tab', () => {
  const sw = read('sw.js')
  assert.match(sw, /msg\.type === 'record-start'[\s\S]{0,200}chrome\.storage\.session\.set\(\{ recordingTabId: tabOf\(port\) \}\)/)
  assert.match(sw, /msg\.type === 'record-stop'[\s\S]{0,200}chrome\.storage\.session\.remove\('recordingTabId'\)/)
  const push = sw.slice(sw.indexOf('async function pushSnapshot('), sw.indexOf('async function pushSnapshot(') + 2500)
  assert.match(push, /recordingHere: recTab != null && tabOf\(p\) === recTab/)
  assert.doesNotMatch(push, /else broadcast\(msg\)\n  \} catch/, 'a snapshot is per port, never one message for every tab')
})

test('the panel resumes only with the worker\'s yes, never while the save card is up, and never leaks a recorder', () => {
  const panel = read('panel.js')
  assert.match(panel, /shouldResume\(\{ recording: state\.recording, recorder, starting: recordingStarting, stopping: recordingStopping, here \}\)/)
  assert.match(panel, /resumeRecording\(msg\.recordingHere === true\)/)
  const install = panel.slice(panel.indexOf('function installRecorder('), panel.indexOf('async function startRecording('))
  assert.match(install, /if \(recorder\) recorder\.stop\(\)/)
  const stop = panel.slice(panel.indexOf('async function stopRecording('), panel.indexOf('async function finishRecording('))
  assert.match(stop, /recordingStopping = true/)
  const finish = panel.slice(panel.indexOf('async function finishRecording('), panel.indexOf('async function runRecording('))
  assert.match(finish, /recordingStopping = false/)
  assert.match(finish, /if \(recorder\) \{ recorder\.stop\(\); recorder = null \}/)
})

describe('session replay (Plan 14)', () => {
  const routes = () => {
    const sw = read('sw.js')
    const start = sw.indexOf('const RECORD_ROUTES = {')
    const end = sw.indexOf('\n}\n', start)
    const ctx = vm.createContext({})
    vm.runInContext(`${sw.slice(start, end + 2).replace('const RECORD_ROUTES', 'globalThis.RECORD_ROUTES')}`, ctx)
    return ctx.RECORD_ROUTES
  }

  test('replay-batch / replay-sheet / replay-sheets / replay-gap reach their routes', () => {
    const r = routes()
    assert.deepStrictEqual({ ...r['replay-batch'] }, { path: '/api/replay/batch', method: 'POST' })
    assert.deepStrictEqual({ ...r['replay-sheet'] }, { path: '/api/replay/sheet', method: 'POST', timeoutMs: 30000 })
    assert.deepStrictEqual({ ...r['replay-sheets'] }, { path: '/api/replay/sheets', method: 'GET' })
    assert.deepStrictEqual({ ...r['replay-gap'] }, { path: '/api/replay/gap', method: 'POST' })
  })

  test('inject-replay injects the four files in order, MAIN world, top frame only', () => {
    const sw = read('sw.js')
    const start = sw.indexOf("msg.type === 'inject-replay'")
    assert.ok(start >= 0, 'sw.js has no inject-replay branch')
    const branch = sw.slice(start, sw.indexOf('} else if (msg.type ===', start + 10))
    assert.match(branch, /world: 'MAIN'/)
    assert.match(branch, /allFrames: false/)
    assert.match(branch, /files: \['session-config\.js', 'vendor\/rrweb-record\.min\.js', 'replay-rules\.js', 'replay-record\.js'\]/)
    assert.match(branch, /port\.postMessage\(\{ type: 'replay-injected', ok \}\)/)
    assert.ok(sw.indexOf("msg.type === 'inject-runtime'") < start, 'inject-runtime stays first (manifest.test reads its files list)')
  })

  test('the panel links the recorder once per document, with the session\'s recId, through the worker', () => {
    const panel = read('panel.js')
    assert.match(panel, /DEV_CHAT_REPLAY_LINK\.connect\(\{/)
    assert.match(panel, /DEV_CHAT_SESSION_CONFIG\.replay/)
    assert.match(panel, /send: bridgeSend/)
    assert.match(panel, /call: bridgeCall/)
    assert.match(panel, /inject: injectReplay/)
    const onSnapshot = panel.slice(panel.indexOf("if (msg.type === 'snapshot') {"), panel.indexOf("} else if (msg.type === 'events') {"))
    assert.match(onSnapshot, /startReplayLink\(\)/)
  })
})

test('sw: download-session fetches with panel=1 and saves a zip (Plan 14)', () => {
  const sw = read('sw.js')
  const start = sw.indexOf("msg.type === 'download-session'")
  assert.ok(start >= 0, 'sw.js has no download-session branch')
  const branch = sw.slice(start, sw.indexOf('} else if (msg.type ===', start + 10))
  assert.match(branch, /call\('\/api\/session-export\?panel=1', \{ timeoutMs: 120000 \}\)/)
  assert.match(branch, /saveDownload\(res\.body\.filename, res\.body\.base64, 'application\/zip'\)/)
  assert.match(branch, /port\.postMessage\(\{ type: 'download-session-result', reqId: msg\.reqId/)
  const panel = read('panel.js')
  assert.match(panel, /bridgeCall\('download-session', \{\}, \{ timeoutMs: 125000 \}\)/)
  assert.match(panel, /Could not export the session/)
  assert.match(panel, /\[data-session-export\]/)
})
