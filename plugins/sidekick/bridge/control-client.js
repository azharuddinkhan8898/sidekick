// plugins/sidekick/bridge/control-client.js
// The launcher's half of the control channel.
//
// This runs inside the `sidekick launch` process, which is already long-lived — it holds the
// Playwright context open for the whole session and exits when the browser window closes. So there
// is no new process here and no new lifecycle: just a loop that asks the bridge whether anything
// needs capturing.
//
// It reports *every* outcome, including failures. A silently missing screenshot leaves the agent
// unable to tell "the page moved" from "no launcher was running", and those need different answers
// from the human.
'use strict'
const fs = require('fs')
const path = require('path')
const shot = require('./shot')
const replayExec = require('./replay-exec')
const act = require('./act')
const runResponses = require('./run-responses')
const { createConsoleLog } = require('./console-log')
const { createFontCapture } = require('./font-capture')
const { pageContext } = require('./page-context')
const sessionOrigins = require('./session-origins')
const { createStore } = require('./shot-store')
const { PORT, HOST, ACTING_VERBS, MAX_RESULT_BYTES } = require('./constants')

const BASE_URL = `http://${HOST}:${PORT}`
const BACKOFF_MS = 1000

// How long a capture command stays worth running. The bridge releases a parked control poll the
// instant it queues one, so in a healthy session this is milliseconds. The gap only opens when the
// launcher was disconnected — a bridge restart, a network blip — and the command sat in the queue.
//
// Running it late is the failure this guards: the page has moved on, the marker is gone, and the
// capture reports "element re-rendered after selection". That is true of the DOM and a lie about the
// cause — it sends the user off to re-pick an element that was fine the whole time. Observed live.
const CAPTURE_STALE_MS = 2000

const SESSION_MAX_CALLS = 1000
const SESSION_MAX_BODY_BYTES = 32 * 1024 * 1024
const SESSION_MAX_NETWORK = 3000
// The API picker lists the newest of the calls kept, so the panel does not get slower as the log grows.
const MAX_PICKER_CALLS = 200

// Room for the fields report() wraps around the value (ids, ok, reason).
const RESULT_ENVELOPE_BYTES = 64 * 1024

// A result the bridge would refuse is trimmed here first (HAR spec §5.0): response bodies go, newest
// first, each marked, until it fits. A run then still finishes and reports, with its oldest bodies.
function fitResult(value, maxBytes) {
  if (!value || typeof value !== 'object') return value
  const size = (v) => Buffer.byteLength(JSON.stringify(v))
  let total = size(value)
  if (total <= maxBytes) return value
  const out = { ...value }
  const lists = []
  if (value.evidence && Array.isArray(value.evidence.responses)) {
    out.evidence = { ...value.evidence, responses: value.evidence.responses.map((entry) => ({ ...entry })) }
    lists.push(out.evidence.responses)
  }
  // A session HAR's entries (calls-har), Plan 13.
  if (Array.isArray(value.entries)) {
    out.entries = value.entries.map((entry) => ({ ...entry }))
    lists.push(out.entries)
  }
  const withBodies = lists.flat().filter((entry) => typeof entry.body === 'string').sort((a, b) => (b.ts || 0) - (a.ts || 0))
  for (const entry of withBodies) {
    if (total <= maxBytes) break
    const before = size(entry)
    delete entry.body
    entry.bodySkipped = 'result too large'
    total -= before - size(entry)
  }
  // Plan 14: console entries lose their arguments next, newest first; the text stays. export-data's
  // `console`, and a run's own `evidence.consoleLog` (final review M5).
  const consoleLists = []
  if (total > maxBytes && Array.isArray(value.console)) {
    out.console = value.console.map((entry) => ({ ...entry }))
    consoleLists.push(out.console)
  }
  const runLog = value.evidence && value.evidence.consoleLog
  if (total > maxBytes && runLog && Array.isArray(runLog.entries)) {
    out.evidence = { ...(out.evidence || value.evidence), consoleLog: { ...runLog, entries: runLog.entries.map((entry) => ({ ...entry })) } }
    consoleLists.push(out.evidence.consoleLog.entries)
  }
  if (consoleLists.length) {
    const withArgs = consoleLists.flat().filter((entry) => entry.args !== undefined).sort((a, b) => (b.at || 0) - (a.at || 0))
    for (const entry of withArgs) {
      if (total <= maxBytes) break
      const before = size(entry)
      delete entry.args
      entry.argsSkipped = 'result too large'
      total -= before - size(entry)
    }
  }
  return out
}

function attach({
  page,
  baseUrl = BASE_URL,
  fetchImpl = globalThis.fetch,
  captureImpl = shot.capture,
  storeImpl = createStore(),
  writeFileImpl = (file, buffer) => fs.writeFileSync(file, buffer, { mode: 0o600 }),
  // Injectable so the loop's dispatch and reporting can be tested without Playwright — the same reason
  // captureImpl is.
  replayImpl = replayExec.runProgram,
  // The account this session is signed in as, supplied by `sidekick launch` (the auth adapter's account). Declared on the control
  // poll so the bridge can stamp it onto a recording: the panel has no way to know it, and an exported
  // spec's header needs it to say which test user to use.
  account = '',
  // Test seam for act.js's budgets (a 5s resolve budget is a slow unit test, not a behaviour change).
  actOptions = {},
  // Plan 14: the page snapshot an export's context.json is made from; a seam so tests need no runtime.js.
  pageContextImpl = pageContext,
  // Plan 15b: this launch's screen-recording id, when it records. The page's fonts then go to the bridge's
  // replay store, so a replay shows the app's own type.
  replayRecId = '',
  log = () => {}
} = {}) {
  let running = true

  // The session's API calls, for the panel's API picker (spec §6): every app fetch/XHR since the browser
  // opened, newest kept, in memory only. Attached before the loop's first poll, so the start page's own
  // calls are in it — the user usually starts recording on a page that has already loaded its data.
  //
  // Plan 13 (HAR spec §3.4): 1000 calls / 32 MB of bodies, oldest dropped, and a bodiless list of the newest
  // 3000 documents, assets and failures, so a session HAR covers about an hour. The picker still lists 200.
  const sessionLog = runResponses.createResponseRecorder({
    rolling: true, maxEntries: SESSION_MAX_CALLS, maxTotal: SESSION_MAX_BODY_BYTES, maxNetwork: SESSION_MAX_NETWORK,
    isAppOrigin: (url) => sessionOrigins.isSessionOrigin(url), isAssetOrigin: (url) => sessionOrigins.isAssetOrigin(url)
  })
  sessionLog.attach(page)
  // Plan 14 (replay spec §6): the session's console for exports, 10 minutes or 5,000 entries.
  const sessionConsole = createConsoleLog()
  sessionConsole.attach(page)
  if (replayRecId) {
    const fonts = createFontCapture({
      post: (font) => fetchImpl(`${baseUrl}/api/replay/font`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recId: replayRecId, ...font })
      }),
      log
    })
    fonts.attach(page)
  }

  // One act context for the page's life: the network tracker, the console tap and the ref table all
  // have to be listening before an action starts, or its state report has nothing to report.
  const actCtx = act.createActContext(page, actOptions)

  const report = async (command, result) => {
    // The ids go in the query string too: a result over the bridge's ceiling is cut off unread, and the
    // bridge still has to know which run or drive to fail.
    const query = new URLSearchParams()
    if (command.runId) query.set('runId', command.runId)
    if (command.driveId) query.set('driveId', command.driveId)
    const qs = query.toString()
    try {
      await fetchImpl(`${baseUrl}/api/control/result${qs ? `?${qs}` : ''}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          pickId: command.pickId,
          messageId: command.messageId,
          el: command.el,
          driveId: command.driveId,
          runId: command.runId,
          value: fitResult(result.value, MAX_RESULT_BYTES - RESULT_ENVELOPE_BYTES),
          ok: Boolean(result.ok),
          reason: result.reason || ''
        })
      })
    } catch {
      // The bridge went away. The loop's own error handling will notice; nothing here should throw.
    }
  }

  // Take the picture now, give it a filename later. The two halves are separate commands because
  // they happen at different moments: capture while the user is still picking and the panel is out
  // of the way, persist once the message exists and the bytes finally have somewhere to go.
  async function runCapture(command) {
    const age = command.at ? Date.now() - command.at : 0
    if (age > CAPTURE_STALE_MS) {
      return {
        ok: false,
        reason: `capture was queued ${Math.round(age / 1000)}s ago while the launcher was offline — too stale to trust, ask the user to re-pick`
      }
    }
    const result = await captureImpl({ page, pickId: command.pickId })
    if (result.ok) storeImpl.hold(command.pickId, result.buffer)
    return result.ok ? { ok: true } : result
  }

  async function runPersist(command) {
    const buffer = storeImpl.take(command.pickId)
    if (!buffer) {
      return {
        ok: false,
        reason: 'no capture is being held for that pick — it expired, was already written, or was never taken'
      }
    }
    try {
      writeFileImpl(command.out, buffer)
      return { ok: true }
    } catch (err) {
      return { ok: false, reason: `could not write the screenshot: ${err.message}` }
    }
  }

  // The browser here may be signed in as a real account with saved payment details. Navigation is pinned
  // to the app's exact origin (act.toAppUrl); everything else is bounded by whatever page is open.
  //
  // Acting verbs reach this point only after the user allowed them in the panel, or under a live control
  // grant — the bridge holds the command back until then, so nothing here re-asks.
  async function runDrive(command) {
    try {
      const wantState = command.state !== false
      if (command.action === 'eval') {
        const refused = act.evalRefusal(page)
        if (refused) return { ok: false, reason: refused }
        const value = await page.evaluate(act.evalSource(command.expression))
        return { ok: true, value }
      }
      if (command.action === 'snapshot') {
        return { ok: true, value: { snapshot: await act.takeSnapshot(actCtx, { within: command.within || null }) } }
      }
      if (command.action === 'screenshot') {
        let locator = null
        if (command.target) {
          const hit = await act.resolveTarget(actCtx, command.target)
          if (!hit.ok) return { ok: false, reason: hit.reason }
          locator = hit.locator
        }
        const captured = await shot.captureForAgent({ page, locator })
        return captured.ok
          ? { ok: true, value: { mimeType: captured.mimeType, base64: captured.base64 } }
          : { ok: false, reason: captured.reason }
      }
      // The panel's API picker (Plan 10 ruling 7). Never an agent action: /api/drive doesn't accept
      // these, so raw bodies reach only the user's own panel.
      if (command.action === 'calls-list') return { ok: true, value: { calls: sessionLog.list().slice(0, MAX_PICKER_CALLS) } }
      if (command.action === 'calls-body') {
        const body = sessionLog.body(command.id)
        return body.ok ? { ok: true, value: { text: body.text, truncated: body.truncated } } : { ok: false, reason: body.reason }
      }
      // Plan 13: the session log's calls and network entries, bodies included, for a session HAR. The bridge
      // builds the HAR (it holds the action log); report() trims the newest bodies if it is too big.
      if (command.action === 'calls-har') {
        return { ok: true, value: { entries: sessionLog.harEntries({ sinceTs: Number(command.since) || 0 }) } }
      }
      // Plan 14: what an export needs from the launcher, in one round trip — the calls (as calls-har), the
      // console and a page snapshot. report() trims the newest bodies, then console args, if it's too big.
      if (command.action === 'export-data') {
        const since = Number(command.since) || 0
        return {
          ok: true,
          value: { entries: sessionLog.harEntries({ sinceTs: since }), console: sessionConsole.since(since), context: await pageContextImpl(page) }
        }
      }
      // Plan 11: the newest response to one call, for the bridge to pair the page's cards with an array.
      if (command.action === 'calls-latest') {
        const got = await sessionLog.latest(command.match || {}, { sinceTs: 0, timeoutMs: 0 })
        if (!got.ok) return { ok: false, reason: got.reason }
        const entry = got.entry
        return {
          ok: true,
          value: { text: entry.body == null ? '' : String(entry.body), truncated: Boolean(entry.truncated), ...(entry.bodySkipped ? { bodySkipped: entry.bodySkipped } : {}) }
        }
      }
      if (command.action === 'batch') {
        const result = await act.runBatch(actCtx, command.steps || [], { state: wantState })
        const failed = result.steps.find((s) => s.status === 'failed')
        return {
          ok: result.ok,
          value: result,
          reason: failed ? `step ${failed.n} (${failed.verb}) failed: ${failed.reason}` : ''
        }
      }
      if (ACTING_VERBS.includes(command.action)) {
        const step = {
          verb: command.action,
          target: command.target || command.selector,
          text: command.text,
          value: command.value,
          checked: command.checked,
          key: command.key,
          url: command.url
        }
        const result = await act.actWithState(actCtx, step, { state: wantState })
        return result.ok ? { ok: true, value: result } : { ok: false, value: result, reason: result.reason }
      }
      return { ok: false, reason: `unknown drive action "${command.action}"` }
    } catch (err) {
      return { ok: false, reason: String(err && err.message) }
    }
  }

  // A whole recording as one command. Deliberately not one command per step: a step-by-step protocol
  // would put a network round trip between every click, and the run would drift further from what an
  // exported Playwright spec does with each one.
  //
  // Progress is posted as it goes, because a 12-step run against a slow local build takes long enough
  // that a silent banner reads as a hang.
  //
  // Stop (Plan 19 ruling 9): the bridge answers a progress post with `stop: true` once the user pressed
  // Stop, and the run aborts at its next step. A failed or empty answer changes nothing.
  async function runReplay(command) {
    const shotDir = command.shotDir || ''
    let stopped = false
    const artifact = await replayImpl({
      page,
      program: command.program || { steps: [] },
      shotPath: (n) => path.join(shotDir, `${String(n).padStart(2, '0')}.png`),
      writeFile: writeFileImpl,
      // Fire and forget for the run: the executor doesn't wait on it, so a dropped post never holds it up.
      onProgress: ({ n, total }) => fetchImpl(`${baseUrl}/api/run/progress`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: command.runId, n, total })
      })
        .then((res) => res.json())
        .then((answer) => { if (answer && answer.stop === true) stopped = true })
        .catch(() => {}),
      isStopped: () => stopped
    })
    return { ok: true, value: artifact }
  }

  // Plan 17 ruling 16: Settings → Screen recording changed. The page now open is stopped or started by the
  // panel over the recorder's port; this flags every page the launcher's tab loads from here on.
  async function runReplaySetting(command) {
    const { REPLAY_FLAG } = require('../cli/launch/browser')
    await page.addInitScript(REPLAY_FLAG, command.enabled === false)
    return { ok: true }
  }

  async function run(command) {
    try {
      if (command.type === 'capture') return await runCapture(command)
      if (command.type === 'persist') return await runPersist(command)
      if (command.type === 'drive') return await runDrive(command)
      if (command.type === 'replay') return await runReplay(command)
      if (command.type === 'replay-setting') return await runReplaySetting(command)
      return { ok: false, reason: `unknown command type "${command.type}"` }
    } catch (err) {
      // A throw from deep inside Playwright must degrade to one failed command, never a dead loop
      // that silently stops answering for the rest of the session.
      return { ok: false, reason: `command threw: ${err.message}` }
    }
  }

  async function loop() {
    while (running) {
      let commands = []
      try {
        const res = await fetchImpl(`${baseUrl}/api/control${account ? `?account=${encodeURIComponent(account)}` : ''}`)
        const body = await res.json()
        commands = body.commands || []
      } catch (err) {
        if (!running) return
        log(`[sidekick] control poll failed (${err.message}) — retrying`)
        await new Promise((r) => setTimeout(r, BACKOFF_MS))
        continue
      }
      for (const command of commands) {
        if (!running) return
        const result = await run(command)
        if (!result.ok) log(`[sidekick] ${command.type} skipped: ${result.reason}`)
        await report(command, result)
      }
    }
  }

  loop()
  return { stop: () => { running = false } }
}

module.exports = { attach, fitResult, BASE_URL, BACKOFF_MS, CAPTURE_STALE_MS, MAX_RESULT_BYTES, MAX_PICKER_CALLS }
