// plugins/sidekick/bridge/state.js
// The session transcript, persisted so it survives both a page reload and a killed poll.
//
// Everything the browser and the agent disagree about is settled here. The important invariant:
// a user message is only removed from `queue` when a poll actually delivers it, so killing the
// poll process cannot lose feedback, which is what makes the poll loop safe to interrupt.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const STATE_DIR = require('./env').env('STATE_DIR') || path.join(os.homedir(), '.claude-sidekick')
const STATE_FILE = path.join(STATE_DIR, 'state.json')

// One session per repo, so two checkouts can each run their own chat without colliding.
const sessionKey = (repoRoot) => crypto.createHash('sha256').update(repoRoot).digest('hex').slice(0, 16)

function emptySession(repoRoot) {
  return {
    key: sessionKey(repoRoot),
    repoRoot,
    status: 'idle', // idle | working | ended
    seq: 0, // monotonic cursor for /api/agent-events
    messages: [], // { id, seq, role: user|agent|status|run-notice, text, elements?, ts }
    queue: [], // ids of user/run-notice messages not yet handed to a poll
    // Set by POST /api/turn/stop (the panel's Stop button) and read-and-cleared by the PreToolUse
    // hook (hooks/stop-hook.js) before every tool call. Cooperative only: it cannot interrupt a tool
    // call already running, only block the next one — see requestStop/consumeStop below.
    stopRequested: false,
    // How the panel opens on the next page load. Collapsed by default: the panel is docked over the
    // app it is meant to help you look at, so the resting state should be the 44px rail and expanding
    // should be the deliberate act. Set by `--collapsed`/`--expanded` on either skill, read once per
    // page load — never live, so it can't stomp a toggle the user just made by hand.
    panelCollapsed: true,
    // The recording being made right now, or null. It lives here rather than in the panel because a
    // recorded `navigate` reloads the document and destroys panel.js along with everything in its
    // memory — a recording that lost its first four steps at the first route change would be worse
    // than no feature. Small enough to belong in the transcript file: a step is a verb, a value and a
    // handful of selector candidates. Saved recordings live in recordings.js instead.
    recording: null
  }
}

function readFileSafe(file = STATE_FILE) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { sessions: {} } // absent or corrupt — a dev tool should not die over its own cache
  }
}

function load(repoRoot, { file = STATE_FILE } = {}) {
  const disk = readFileSafe(file)
  const existing = disk.sessions && disk.sessions[sessionKey(repoRoot)]
  return existing ? { ...emptySession(repoRoot), ...existing } : emptySession(repoRoot)
}

function save(session, { file = STATE_FILE, dir = STATE_DIR } = {}) {
  const disk = readFileSafe(file)
  disk.sessions = { ...(disk.sessions || {}), [session.key]: session }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Write-then-rename: a crash mid-write must not leave a truncated transcript behind.
  // 0600, matching evidence.js: an in-flight recording's raw fill values (see server.js's
  // /api/record/step) land here uncredacted by design, so the file holding them must not be
  // world-readable at the default umask.
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(disk, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
  return session
}

// The transcript keeps element *identity* only. Styles, props, markup and ancestors are an order of
// magnitude larger and live in the evidence bundle instead — one home each, never duplicated, so
// state.json stays a transcript rather than growing into an archive of everything ever captured.
const IDENTITY_FIELDS = ['tag', 'selector', 'testId', 'id', 'text', 'box', 'visibility', 'classes', 'pickId']

function trimElement(element) {
  const el = element || {}
  const out = {}
  for (const field of IDENTITY_FIELDS) {
    if (el[field] !== undefined) out[field] = el[field]
  }
  if (el.react) {
    // No props: they are the single largest field and the most likely to hold personal data.
    out.react = { available: el.react.available, source: el.react.source || null, stack: el.react.stack || [] }
  }
  return out
}

function appendMessage(session, { role, text, elements, images, exports, page, activity, report, batch, agentNote, queued, contextMode }) {
  const seq = session.seq + 1
  const message = {
    id: `${seq}-${crypto.randomBytes(4).toString('hex')}`,
    seq,
    role,
    text,
    ts: new Date().toISOString()
  }
  if (elements && elements.length) message.elements = elements.map(trimElement)
  // Identity only — {n, name, mime, ext} — the same rule elements follow: the bytes live on disk
  // under chat-images, keyed by message id, and are fetched by path rather than duplicated here.
  if (images && images.length) message.images = images.map((img) => ({ ...img }))
  // Plan 16a: attached exports, by identity — {id, filename, kind, title, bytes}; the zip is in chat-exports.
  if (exports && exports.length) message.exports = exports.map((x) => ({ ...x }))
  if (page) message.page = page
  // 'only' is the one value that changes rendering (renderPrompt skips the context block); the
  // default ('with', or omitted) needs no transcript entry at all.
  if (contextMode === 'only') message.contextMode = contextMode
  // The tool calls that produced this answer. Copied, not referenced: the caller goes on to reset
  // its live feed array, and sharing it would empty the record it just attached. Already redacted
  // and byte-capped by the bridge before it ever reaches here.
  if (activity && activity.length) message.activity = activity.map((a) => ({ ...a }))
  // A run-notice's own report, so the panel can render it where this message actually falls in the
  // transcript instead of in a single slot that only ever holds the last run.
  if (report) message.report = report
  // Plan 19: a batch's notice carries the batch report (a line per row) instead.
  if (batch) message.batch = batch
  // Instructions meant for the agent reading this over `poll` (which CLI commands to run next) —
  // never for the person reading the panel. Kept off `text` so the two audiences render differently
  // from the same message: renderPrompt() appends this to the agent's prompt, panel.js never reads it.
  if (agentNote) message.agentNote = agentNote
  session.seq = seq
  session.messages.push(message)
  // run-notice and analysis-request queue the same way a typed message does — the agent hears about
  // them through the ordinary poll, not a second transport. `queued` lets the caller override the
  // default: a run-notice with nothing needing judgment still has to reach the panel live (so it is
  // still appended and still rides the event feed), but must not wake a parked agent for a run nobody
  // asked about — see finishRun's `pending.length` check in server.js.
  const shouldQueue = queued !== undefined
    ? Boolean(queued)
    : (role === 'user' || role === 'run-notice' || role === 'analysis-request')
  if (shouldQueue) session.queue.push(message.id)
  return message
}

// Consent rides the ordinary message stream rather than a channel of its own. `eventsSince` already
// pushes every non-user message to the panel, so a consent card needs no new transport — and because
// the decision is written back onto the same message, a panel that reloads mid-prompt sees the
// answer instead of asking the user a second time.
// `decision` is 'pending' for a card the user answers, or 'auto' when the bridge answered it itself in
// Auto mode (Plan 17 ruling 11) — written already decided, so nothing waits on it.
function appendConsent(session, { driveId, action, description, decision = 'pending' }) {
  const seq = session.seq + 1
  const message = {
    id: `${seq}-${crypto.randomBytes(4).toString('hex')}`,
    seq,
    role: 'consent',
    driveId: String(driveId),
    action: String(action),
    description: String(description || ''),
    decision: decision === 'auto' ? 'auto' : 'pending',
    ts: new Date().toISOString()
  }
  session.seq = seq
  session.messages.push(message)
  return message
}

// A decision is final. Re-answering an already-decided card would let a reloaded panel, or a second
// window, run an action the user answered once — so only a `pending` card is findable.
function resolveConsent(session, driveId, allowed) {
  const message = session.messages.find(
    (m) => m.role === 'consent' && m.driveId === driveId && m.decision === 'pending'
  )
  if (!message) return { found: false, message: null }
  message.decision = allowed ? 'allowed' : 'denied'
  return { found: true, message }
}

// Drop the conversation, keep the identity. `seq` deliberately survives: the panel asks for events
// with `seq > cursor`, so restarting the counter would leave an already-open panel sitting ahead of
// every future event — stale history is untidy, a panel that silently stops receiving replies is broken.
// `panelCollapsed` survives for the same reason: it is a preference, not conversation, and a reset is
// about emptying the transcript rather than un-deciding how the panel opens.
function clearMessages(session) {
  session.messages = []
  session.queue = []
  session.status = 'idle'
  session.stopRequested = false
  return session
}

// The panel asked the agent to halt before its next action. Idempotent — clicking Stop twice sets
// the same flag twice, which `consumeStop` still only ever reads once.
function requestStop(session) {
  session.stopRequested = true
  return session
}

// Read-and-clear, not just read: a stop must block exactly the turn it was meant for. If the hook
// only read the flag, whichever tool call happened to run right after the user clicked Stop would
// see it forever — blocking every turn from then on, including ones that started well after the
// user moved on. Called defensively at both ends of a turn too (deliverToAgent and /api/reply), so a
// stop that never reaches a tool call — the turn simply finished first — cannot leak into the next one.
function consumeStop(session) {
  const wasRequested = Boolean(session.stopRequested)
  session.stopRequested = false
  return wasRequested
}

// Everything the panel has not seen yet. `role: 'user'` is excluded because the panel already
// rendered its own typed messages optimistically, and replaying them would duplicate the bubbles —
// that optimistic render never happens for a run-notice, which is why it keeps a role of its own
// rather than reusing 'user': it still needs to reach this feed live.
function eventsSince(session, cursor) {
  return session.messages.filter((m) => m.seq > cursor && m.role !== 'user')
}

// A recording is bounded so a forgotten session cannot grow state.json without limit. 200 steps is
// far past any flow anyone will record by hand; the bar reports the count as it climbs.
const MAX_RECORDING_STEPS = 200

function startRecording(session, { startUrl, startOrigin, viewport, lang, recordedAs } = {}) {
  session.recording = {
    startedAt: new Date().toISOString(),
    startUrl: startUrl || '',
    startOrigin: Number.isInteger(startOrigin) ? startOrigin : null,
    viewport: viewport || null,
    lang: lang || '',
    recordedAs: recordedAs || '',
    inputs: [],
    steps: []
  }
  return session.recording
}

// Plan 18: an input the save card or the bar's {x} Input named. Validated by the caller (inputs.js);
// a recording persisted before inputs existed gets the list on its first one.
function addInput(session, input) {
  const recording = session.recording
  if (!recording) return { ok: false, reason: 'not recording' }
  if (!Array.isArray(recording.inputs)) recording.inputs = []
  recording.inputs.push(input)
  return { ok: true, inputs: recording.inputs }
}

// Makes a step item-targeted or gives it a value from an input (Plan 18). Only those two fields: the
// step's verb, number and recorded target stay what was recorded.
function setStepTarget(session, n, { item, valueFrom } = {}) {
  const recording = session.recording
  if (!recording) return { ok: false, reason: 'not recording' }
  const step = recording.steps.find((s) => s.n === Number(n))
  if (!step) return { ok: false, reason: `no step ${n}` }
  if (item) step.item = item
  if (valueFrom) step.valueFrom = valueFrom
  return { ok: true, step }
}

// `n` is assigned here rather than by the caller, so the panel cannot invent a number and the run
// report's step ids are always dense and 1-based.
function appendStep(session, step) {
  const recording = session.recording
  if (!recording) return { ok: false, reason: 'not recording' }
  if (recording.steps.length >= MAX_RECORDING_STEPS) {
    return { ok: false, capped: true, reason: `a recording is capped at ${MAX_RECORDING_STEPS} steps` }
  }
  const next = { ...step, n: recording.steps.length + 1 }
  recording.steps.push(next)
  return { ok: true, step: next, count: recording.steps.length }
}

// Editing a checkpoint the panel opened from its chips — several checks can sit on one element, so
// the panel names the one it means. `n` and `verb` are not patchable: they are identity, not content.
function updateStep(session, n, patch) {
  const recording = session.recording
  if (!recording) return { ok: false, reason: 'not recording' }
  const index = recording.steps.findIndex((step) => step.n === Number(n))
  if (index === -1) return { ok: false, reason: `no step ${n}` }
  const { n: _n, verb: _verb, ...rest } = patch || {}
  recording.steps[index] = { ...recording.steps[index], ...rest }
  return { ok: true, step: recording.steps[index] }
}

// A rule checkpoint edited from the rule modal is replaced whole, not merged: a condition the user
// removed must be gone, not left behind by a merge (Plan 10). `n` stays, and so does `t`, the time the
// step was first recorded, which later captures' `after` was worked out from.
function replaceStep(session, n, step) {
  const recording = session.recording
  if (!recording) return { ok: false, reason: 'not recording' }
  const index = recording.steps.findIndex((s) => s.n === Number(n))
  if (index === -1) return { ok: false, reason: `no step ${n}` }
  const { n: _n, t: _t, ...rest } = step || {}
  const old = recording.steps[index]
  recording.steps[index] = { ...rest, n: old.n, ...(old.t !== undefined ? { t: old.t } : {}) }
  return { ok: true, step: recording.steps[index] }
}

// Renumbering is not cosmetic: the run report, the progress bar and the checkpoint screenshot
// filenames are all keyed by step number, so a gap would leave 07.png belonging to step 8. A capture's
// `after` names a step number too (Plan 10 ruling 13): one at or past the deleted step drops by one, so
// it still points at the step before its call — the deleted one's predecessor, when that was the one.
function deleteStep(session, n) {
  const recording = session.recording
  if (!recording) return { ok: false, reason: 'not recording' }
  const index = recording.steps.findIndex((step) => step.n === Number(n))
  if (index === -1) return { ok: false, reason: `no step ${n}` }
  const deleted = recording.steps[index].n
  recording.steps.splice(index, 1)
  recording.steps.forEach((step, i) => {
    step.n = i + 1
    if (step.verb === 'capture' && Number.isInteger(step.after) && step.after >= deleted) {
      step.after = Math.max(0, step.after - 1)
    }
  })
  return { ok: true, count: recording.steps.length }
}

function stopRecording(session) {
  const recording = session.recording || null
  session.recording = null
  return recording
}

// What the floating bar renders. Counts only — the panel never needs the step bodies while recording,
// and shipping them on every event would put the whole recording on the wire several times a second.
function recordingSummary(session) {
  const recording = session && session.recording
  if (!recording) return { active: false, steps: 0, checks: 0 }
  // `variables` only once there is one, so a recording without any reads exactly as it always did.
  const variables = recording.steps.filter((step) => step.verb === 'capture').length
  return {
    active: true,
    steps: recording.steps.length,
    checks: recording.steps.filter((step) => step.verb === 'checkpoint').length,
    ...(variables ? { variables } : {})
  }
}

module.exports = {
  STATE_DIR, STATE_FILE, sessionKey, emptySession, load, save, appendMessage, clearMessages,
  eventsSince, trimElement, IDENTITY_FIELDS, appendConsent, resolveConsent,
  startRecording, addInput, setStepTarget, appendStep, updateStep, replaceStep, deleteStep, stopRecording, recordingSummary,
  MAX_RECORDING_STEPS, requestStop, consumeStop
}
