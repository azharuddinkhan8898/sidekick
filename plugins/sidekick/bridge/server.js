// plugins/sidekick/bridge/server.js
// The only thing the browser and the agent can both see.
//
// Two long-polls run against it, in opposite directions:
//   GET /api/poll          — the agent, parked until the human sends something
//   GET /api/agent-events  — the extension's service worker, parked until the agent says something
//
// Both are plain HTTP with a parked response. No SSE: EventSource does not exist in an MV3 service
// worker, and a bounded long-poll keeps that worker alive without tripping its 30s idle kill.
//
// Deliberately built on node:http with no dependencies. Adding express to a dev tool that ships
// inside a plugin would be a poor trade.
'use strict'
const http = require('http')
const path = require('path')
const fs = require('fs')
const os = require('os')
const state = require('./state')
const evidenceStore = require('./evidence')
const chatImagesStore = require('./chat-images')
const chatExportsStore = require('./chat-exports')
const settingsStore = require('./settings')
const { shellArg } = require('./investigate')
const { formatMessage, formatSection } = require('./element-context')
const { createDriveRegistry, NEEDS_CONSENT } = require('./drive')
const { mapStack } = require('./sourcemap')
const { resolveElementSources } = require('./source-resolve')
const { redactText, looksSecret, redact, configureRedaction } = require('./redact')
const { createRecordings } = require('./recordings')
const { createFolders } = require('./folders')
const folderFile = require('./folder-file')
const { createRuns } = require('./runs')
const replayPlanner = require('./replay')
const exporter = require('./export')
const recordingFile = require('./recording-file')
const assertVocab = require('./asserts')
const rules = require('./rules')
const inputsLib = require('./inputs')
const { skMatchRow } = require('./row-match')
const conditions = require('./conditions')
const callMatch = require('./call-match')
const pairing = require('./pairing')
const { readPath } = require('./values')
const batch = require('./batch')
const { buildZip } = require('./zip')
const har = require('./har')
const { createReplayStore, MAX_FONT_BYTES } = require('./replay-store')
const { buildBundle, bundleParts, scrubEntry } = require('./bundle')
const folderRunZip = require('./folder-run-zip')
const { appGit } = require('./app-git')
const { mapStacks, consoleFromPage } = require('./console-log')
const {
  EXTENSION_ORIGIN, PORT, HOST, REPO_ROOT, AGENT_POLL_TIMEOUT_MS, EVENT_POLL_TIMEOUT_MS, MAX_RESULT_BYTES
} = require('./constants')
const sessionOrigins = require('./session-origins')
const { validateSessionConfig, hashOf } = require('./session-config')
const { isInside } = require('./project-root')
const { VERSION, PLUGIN_ROOT } = require('./version')

const MAX_BODY_BYTES = 2 * 1024 * 1024 // element outerHTML is capped, but be explicit

// Two missed heartbeats. A launcher re-issues its control poll the instant the previous one is
// answered, so a full grace period of silence means the process is gone, not busy.
const LAUNCHER_GRACE_MS = EVENT_POLL_TIMEOUT_MS * 2
// A capture is ~100ms and a persist is a file write. Past this, the launcher is not "about to
// answer" — it has stopped answering, and saying "retry in a moment" forever is a lie.
const SHOT_PENDING_GRACE_MS = 15000
const SHOT_RESULTS_MAX = 100 // bounded: bundles are pruned at 20, so this is already generous
// No count cap. A turn's tool calls are now the record of how the answer was reached, kept and
// scrollable after the turn ends, so dropping the first N is dropping the beginning of the story —
// which is usually the part explaining *why*. The bound is on bytes instead, because that is the
// resource actually at risk (state.json is rewritten on every persist), and it is generous enough
// that a normal turn never reaches it.
const ACTIVITY_BYTES_MAX = 256 * 1024
const ACTIVITY_DETAIL_MAX = 2000 // per entry, after redaction — a runaway tool cannot eat the budget alone
const ACTIVITY_FLUSH_MS = 400 // coalesce bursts into at most one panel update per window
// A drive action parks the agent's HTTP request until the browser answers. A click waits on a human
// reading a consent card, so this is generous — but finite, because an unanswered card must not hold
// the agent forever.
const DRIVE_TTL_MS = 120000
const DRIVE_SWEEP_MS = 10000

// A batch waits on the card like any action, then runs for up to 60s — so it gets its own ttl, or the
// sweep would expire a long batch as "no launcher answered" while the launcher is busy running it.
const BATCH_DRIVE_TTL_MS = 180000
const DRIVE_ACTIONS = ['eval', 'snapshot', 'screenshot', 'click', 'type', 'select', 'check', 'press', 'navigate', 'batch']
const DRIVE_STRING_FIELDS = ['expression', 'selector', 'url', 'target', 'text', 'value', 'key', 'within']

// The card text. A batch's card lists its steps under the agent's why; a single action keeps the old
// behaviour — the agent's words, or a mechanical fallback when it gave none.
// A run of 13–19 digits, optionally grouped by spaces or dashes: card-number shaped. redactText works
// by key name and token shape, so a bare card number typed through `type` / `do` reached the activity
// feed (and state.json) in the clear while the consent card beside it showed ••••••. Phone numbers (10
// digits) and shorter ids are left alone.
const CARD_RUN = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g
const maskCards = (text) => (typeof text === 'string' ? text.replace(CARD_RUN, '••••••') : text)

function consentText(action, payload, description) {
  const why = String(description || '').trim()
  if (action === 'batch') return batch.describeSteps(payload.steps, why)
  return why || `${action} ${payload.target || payload.selector || payload.url || payload.key || ''}`.trim()
}

// D1 (spec §12). Requests carrying no Origin are the CLI, the MCP server and the hooks (Node sends none).
// Anything that declares one has to be our pinned extension. `null` is refused: no client of ours sends
// it, and a sandboxed iframe on any page the Sidekick browser visits does.
const originAllowed = (origin) => !origin || origin === EXTENSION_ORIGIN

// Every POST is JSON. A web page can POST text/plain or a form cross-origin without a preflight; JSON
// forces one, which every origin but the extension's fails. Bodyless POSTs (stop, reset, shutdown)
// declare it too.
const isJsonRequest = (req) => /^application\/json\s*(?:;|$)/i.test(String(req.headers['content-type'] || ''))

// One spelling per place: the bridge's project root is real-pathed, a caller's may not be.
const realOr = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(String(p)) } }

function readBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('body is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

// Spec §6 step 5. One sentence for every refusal, so the agent learns one way out.
const NO_SESSION = 'no session config — start a session with `sidekick launch`'
// How far before its arrival a recorded step's own event time is still believed (Plan 10). A click takes
// milliseconds to arrive; a minute means a wrong clock or a replayed body, and arrival time is used.
const STEP_CLOCK_SLACK_MS = 60000
// When a step or a session action happened: the page's own event time when plausible, else its arrival.
function stepTime(wallTs, received) {
  return Number.isFinite(wallTs) && wallTs <= received && received - wallTs <= STEP_CLOCK_SLACK_MS ? wallTs : received
}
// The session action log (Plan 13, HAR spec §3.5): the newest actions, in memory for the bridge's life.
const SESSION_ACTIONS_MAX = 2000
// The largest HAR (as base64) the panel downloads (ruling 10): the worker's data: URL saved 40 MB of base64
// in the Plan 13 probe, so 48 MB. Past it, `sidekick har` has no limit.
const MAX_PANEL_HAR_BYTES = 48 * 1024 * 1024
// The screen recording's routes (Plan 14, replay spec §5.3–5.4). A batch is at most 256 KB unless one
// event is bigger on its own (a large page's full copy), hence 8 MB. A stylesheet's gzip may be 16 MB; it
// travels as base64, so the body read allows a third more before the 16 MB check speaks for itself.
const MAX_REPLAY_BATCH_BYTES = 8 * 1024 * 1024
const MAX_REPLAY_SHEET_GZ_BYTES = 16 * 1024 * 1024
const MAX_REPLAY_SHEET_BODY_BYTES = Math.ceil((MAX_REPLAY_SHEET_GZ_BYTES * 4) / 3) + 64 * 1024
// Plan 15b ruling 5: one font, base64 in JSON.
const MAX_REPLAY_FONT_BODY_BYTES = Math.ceil((MAX_FONT_BYTES * 4) / 3) + 64 * 1024
const REPLAY_OFF = 'screen recording is off for this session'
// A session export (replay spec §7.2): the last 5 minutes, kept as the newest 20 files in <state>/exports,
// beside exported specs, which are never touched. The panel's cap is the HAR's (ruling 16).
const SESSION_EXPORT_WINDOW_MS = 5 * 60000
const SESSION_EXPORT_KEEP = 20
const SESSION_EXPORT_FILE = /^session-\d{8}-\d{6}\.zip$/
const MAX_PANEL_EXPORT_BYTES = MAX_PANEL_HAR_BYTES
// Plan 21 ruling 6: a folder run's zip from the CLI goes to <state>/exports, the newest five kept there.
const FOLDER_RUN_EXPORT_KEEP = 5
const FOLDER_RUN_EXPORT_FILE = /-run-\d{8}-\d{6}\.zip$/
const REPLAY_COPY_WAIT_MS = 4000
// Plan 20 (ruling 8): an origin id is a store id; anything else in a file is ignored.
const ORIGIN_ID = /^r_[0-9a-f]{8}$/
// Plan 16a ruling 7: run bundles kept in memory for `investigate --run`'s follow-up calls.
const RUN_BUNDLE_CACHE = 2

// The six verbs a recording may contain. A closed list, because each one has to have a Playwright
// counterpart in replay-exec.js and an emitter in export.js; an unknown verb reaching disk would be a
// recording that cannot be replayed.
const RECORD_VERBS = ['click', 'fill', 'select', 'check', 'navigate', 'press']
// The checkpoint field vocabularies and the target/wait normalisers live in rules.js, shared with the
// rule checkpoints and capture steps Plan 10 added.
const {
  SCREENSHOT_MODES, SEVERITIES, MAX_STEP_TEXT, MAX_LABEL, MAX_NOTE, clipText, oneOf, normaliseTarget, normaliseWaitFor
} = rules
// A design comp or a full-page reference screenshot is comfortably a few MB — well past what any
// other field on a checkpoint needs, so it gets its own ceiling rather than raising MAX_BODY_BYTES
// for every route. Base64 costs ~33% over the raw bytes, plus room for the rest of the JSON body.
const MAX_REFERENCE_IMAGE_BYTES = 6 * 1024 * 1024
// Deliberately much bigger than MAX_REFERENCE_IMAGE_BYTES's base64 size, not just barely over it: an
// upload that overshoots the limit still needs to reach decodeReferenceImage() to get a friendly
// "too large" reason. Set this too tight and readBody's own cap fires first instead, which destroys
// the connection outright (a bare `fetch failed`, not a 400) — see the httpBodyCap test.
const MAX_RECORD_CHECKPOINT_BODY_BYTES = Math.ceil(MAX_REFERENCE_IMAGE_BYTES * 2 * 1.4) + 8192
// A whole recording file, base64 inside JSON (see recording-file.js for the 32 MB file cap).
const MAX_IMPORT_BODY_BYTES = Math.ceil(recordingFile.MAX_FILE_BYTES * 1.4) + 8192

function normaliseStep(body) {
  const verb = String((body && body.verb) || '')
  if (!RECORD_VERBS.includes(verb)) return null
  const step = { verb, at: Math.max(0, Math.round(Number(body.at) || 0)) }
  if (body.url !== undefined) step.url = String(body.url)
  if (verb !== 'navigate') step.target = normaliseTarget(body.target)

  if (verb === 'fill') {
    step.field = clipText(body.field, 40)
    // Not clipped and not redacted: replay has to type exactly what the user typed. What the *agent*
    // sees is redacted on the way out, and `secret` is what tells the exporter to parameterise it.
    step.value = String(body.value == null ? '' : body.value)
    if (looksSecret(step.field, step.value)) step.secret = true
  }
  if (verb === 'select') step.value = String(body.value == null ? '' : body.value)
  if (verb === 'check') step.checked = Boolean(body.checked)
  if (verb === 'press') step.key = clipText(body.key, 20)
  if (verb === 'navigate') step.cause = oneOf(body.cause, ['spa', 'load'], 'spa')
  if (verb === 'navigate' && body.late === true) step.late = true
  return step
}

// A reference image for design-fidelity comparison. Decoded and sanity-checked here rather than
// left for the launcher to discover at replay time — a bad upload should fail the save, not a run
// five minutes later. Only the magic bytes are checked, not a full decode: this process has no image
// library, by design (see replay-exec.js's diffImages, which leans on the browser's own decoder).
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff])
function decodeReferenceImage(raw) {
  const base64 = String(raw || '').replace(/^data:image\/\w+;base64,/, '')
  let buffer
  try {
    buffer = Buffer.from(base64, 'base64')
  } catch {
    throw new Error('reference image is not valid base64')
  }
  if (!buffer.length) throw new Error('reference image is empty')
  if (buffer.length > MAX_REFERENCE_IMAGE_BYTES) {
    throw new Error(`reference image is too large (${Math.round(buffer.length / 1024 / 1024)}MB, max ${MAX_REFERENCE_IMAGE_BYTES / 1024 / 1024}MB)`)
  }
  const looksPng = buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
  const looksJpeg = buffer.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)
  if (!looksPng && !looksJpeg) throw new Error('reference image must be a PNG or JPEG')
  return buffer
}

// A checkpoint is a step with verb 'checkpoint', so ordering is intrinsic — see the spec. It is
// normalised separately because none of the six verbs' fields apply to it.
function normaliseCheckpoint(body) {
  const source = body || {}
  const checkpoint = {
    verb: 'checkpoint',
    label: clipText(source.label, MAX_LABEL),
    note: clipText(source.note, MAX_NOTE),
    asserts: assertVocab.normaliseAll(source.asserts),
    screenshot: oneOf(source.screenshot, SCREENSHOT_MODES, 'element'),
    severity: oneOf(source.severity, SEVERITIES, 'blocking'),
    target: normaliseTarget(source.target)
  }
  if (source.waitFor) checkpoint.waitFor = normaliseWaitFor(source.waitFor)
  // What the element said when the user annotated it, so the report can say "was X, now Y".
  if (source.recorded) checkpoint.recorded = { text: clipText(source.recorded.text, MAX_STEP_TEXT) }
  return checkpoint
}

function createBridge({
  repoRoot = REPO_ROOT, stateImpl = state, evidence = evidenceStore, evidenceOpts = {},
  // Injectable for the same reason evidence is: a test suite must never write into the user's real
  // chat-images under the state folder and clear someone's actual pasted screenshots.
  chatImages = chatImagesStore, chatImagesOpts = {},
  // And chat-exports (Plan 16a): the zips a user attached in the composer.
  chatExports = chatExportsStore, chatExportsOpts = {}, log = () => {},
  // Plan 17: the panel's Settings file. Injectable so a test never turns the user's recording off.
  settingsFile = settingsStore.SETTINGS_FILE,
  now = Date.now, // injectable so liveness and expiry can be tested without sleeping
  // Injectable for the same reason: the parked-timeout branch is real behaviour the panel depends
  // on, and a test that had to wait the production 25s for it would simply never be written.
  eventPollTimeoutMs = EVENT_POLL_TIMEOUT_MS,
  // Injectable for the same reason evidence is: a test suite must never write into the user's real
  // recordings directory, and recordings are the one thing here that is never pruned.
  recordingsImpl = createRecordings(),
  // Injectable for the same reason: a test suite must never write into the user's real runs
  // directory either. Unlike recordings, runs are disposable and pruned — see runs.js.
  runsImpl = createRuns(),
  // Plan 20: the recording folders, beside the recordings. Injectable for the same reason they are.
  foldersImpl = createFolders(),
  // What `sidekick launch` posted (see /api/session-config). Injectable so the suite can describe a
  // launched session without a launch; it does not configure session-origins (the caller does).
  sessionConfig: initialSessionConfig = null,
  // Injectable so the over-the-ceiling path can be tested without posting 64 MB.
  maxResultBytes = MAX_RESULT_BYTES,
  // Injectable for the same reason: the panel's HAR cap.
  maxPanelHarBytes = MAX_PANEL_HAR_BYTES,
  // Injectable for the same reason recordings are: a test's launch must never delete the user's live
  // screen recording under <state>/replay.
  replayImpl = createReplayStore(),
  // Where session exports are written (and the newest 20 kept); a test's own folder, never the user's.
  exportsDir = path.join(state.STATE_DIR, 'exports'),
  maxPanelExportBytes = MAX_PANEL_EXPORT_BYTES,
  // How long a finished run waits for the page's last batch before copying its window (the batcher holds 2 s).
  replayCopyWaitMs = REPLAY_COPY_WAIT_MS,
  // Plan 21 (F22): where a folder run's zip too big for the panel is written. A test passes its own.
  downloadsDir = path.join(os.homedir(), 'Downloads'),
  // Injectable so the too-large path can be tested without writing 4 GB (zip.js createZipWriter limits).
  folderRunZipLimits = null
} = {}) {
  let session = stateImpl.load(repoRoot)
  // Plan 20: a folder of this project, or null (another project's is "no such folder", ruling 2).
  const projectFolder = (id) => {
    const folder = typeof id === 'string' && id ? foldersImpl.get(id) : null
    return folder && folder.projectRoot === session.repoRoot ? folder : null
  }
  // This project's folders as the list shows them: only recordings that still exist, in order.
  const folderViews = (existing) => foldersImpl.list({ projectRoot: session.repoRoot }).map((f) => ({
    id: f.id, name: f.name, recordingIds: f.recordingIds.filter((id) => existing.has(id)), lastRun: f.lastRun || null
  }))
  // An imported recording, checked whole (Plan 20 ruling 11: lifted from the import route as it was, so its
  // refusals keep their words). The file is untrusted input: every step goes through the same normaliser a
  // recorded step does, and anything that can't is a refusal, never a partial import. Returns what
  // recordingsImpl.create takes (but the name's clash and the project, which the caller settles), and the
  // decoded reference images by their new step number.
  function prepareImport(source, sourceImages) {
    // A path or an http(s) URL, one line: an import's URLs end up in exported specs and in page.goto.
    const urlProblem = (value) => {
      const text = String(value == null ? '' : value)
      if (/[\u0000-\u001f\u007f]/.test(text)) return 'has a control character'
      if (text.startsWith('/')) return ''
      try {
        return ['http:', 'https:'].includes(new URL(text).protocol) ? '' : 'is neither a path nor an http(s) URL'
      } catch {
        return 'is neither a path nor an http(s) URL'
      }
    }
    if (source.startUrl && urlProblem(source.startUrl)) {
      return { ok: false, reason: `startUrl ${urlProblem(source.startUrl)}` }
    }
    // Plan 18: the inputs first, so every step after can name them (one namespace with the captures).
    const rawInputs = source.inputs === undefined || source.inputs === null ? [] : source.inputs
    if (!Array.isArray(rawInputs)) return { ok: false, reason: 'inputs must be a list' }
    const inputs = []
    for (let i = 0; i < rawInputs.length; i += 1) {
      const made = inputsLib.normaliseInput(rawInputs[i], { taken: new Set(inputs.map((input) => input.name)), inputs })
      if (!made.ok) return { ok: false, reason: `input ${i + 1}: ${made.reason}` }
      inputs.push(made.input)
    }
    // Plan 19: the file's rows, checked against those inputs the same way a run's are.
    let rows = null
    if (source.rows !== undefined && source.rows !== null) {
      const checked = inputsLib.normaliseRows(inputs, source.rows)
      if (!checked.ok) return { ok: false, reason: checked.reason }
      rows = inputsLib.storableRows(inputs, checked.rows)
    }
    const inputNames = new Set(inputs.map((input) => input.name))
    const secretNames = new Set(inputs.filter((input) => input.secret).map((input) => input.name))
    const fromRun = (source.lastRun && source.lastRun.usedCandidates) || {}
    const steps = []
    const images = new Map()
    const usedCandidates = {}
    for (let i = 0; i < source.steps.length; i += 1) {
      const raw = source.steps[i] && typeof source.steps[i] === 'object' ? source.steps[i] : {}
      const n = i + 1
      // A candidate that is not an object would be dropped quietly by normaliseTarget — an import is whole or
      // refused, so it is a refusal here.
      const candidates = raw.target && raw.target.candidates
      if (candidates !== undefined && !(Array.isArray(candidates) && candidates.every((c) => c && typeof c === 'object'))) {
        return { ok: false, reason: `step ${n}: malformed target (candidates must be a list of objects)` }
      }
      let step
      try {
        if (raw.verb === 'capture' || (raw.verb === 'checkpoint' && Array.isArray(raw.then))) {
          // Plan 10's shapes, validated against the steps imported so far, as the panel's were.
          const ruled = raw.verb === 'capture'
            ? rules.normaliseCapture(raw, { steps, fromFile: true, inputs })
            : rules.normaliseRuleCheckpoint(raw, { steps, n, inputs })
          if (!ruled.ok) return { ok: false, reason: `step ${n}: ${ruled.reason}` }
          step = ruled.step
        } else {
          step = raw.verb === 'checkpoint' ? normaliseCheckpoint(raw) : normaliseStep(raw)
        }
      } catch (err) {
        return { ok: false, reason: `step ${n}: malformed (${err.message})` }
      }
      if (!step) return { ok: false, reason: `step ${n}: unknown verb "${raw.verb}"` }
      if (step.url !== undefined && urlProblem(step.url)) {
        return { ok: false, reason: `step ${n}: its url ${urlProblem(step.url)}` }
      }
      if (step.verb === 'navigate' && Number.isInteger(raw.originIndex) && raw.originIndex >= 0) step.originIndex = raw.originIndex
      // Plan 18: an item-targeted step, or a value from an input, validated as the panel's were. A
      // recorder's list hint never travels (normaliseStep doesn't copy it).
      if (raw.item !== undefined && raw.item !== null) {
        if (!['click', 'fill', 'select'].includes(step.verb)) return { ok: false, reason: `step ${n}: a ${step.verb} can't act on a row` }
        const r = rules.normaliseItemTarget(raw.item, { steps, n, inputNames, secretNames })
        if (r.reason) return { ok: false, reason: `step ${n}: ${r.reason}` }
        step.item = r.out
      }
      if (raw.valueFrom !== undefined && raw.valueFrom !== null) {
        if (!['fill', 'select'].includes(step.verb)) return { ok: false, reason: `step ${n}: only a fill or a select takes its value from an input` }
        const r = rules.normaliseValueMatch(raw.valueFrom, { steps, n, inputNames, secretNames, allowSecret: step.verb === 'fill' })
        if (r.reason) return { ok: false, reason: `step ${n}: ${r.reason}` }
        step.valueFrom = r.out
      }
      if (raw.verb === 'checkpoint') {
        // The recorder's own origin position wins over a lookup in this session's origins.
        if (step.waitFor && Number.isInteger(raw.waitFor && raw.waitFor.originIndex) && raw.waitFor.originIndex >= 0) {
          step.waitFor.originIndex = raw.waitFor.originIndex
        }
        const image = raw.referenceImage ? sourceImages.get(Number(raw.n)) : null
        if (image) {
          try {
            images.set(n, decodeReferenceImage(image.toString('base64')))
          } catch (err) {
            return { ok: false, reason: `step ${n}: ${err.message}` }
          }
          step.referenceImage = true
        }
      }
      const proven = fromRun[raw.n]
      if (proven) {
        const [candidate] = normaliseTarget({ candidates: [proven] }).candidates
        if (candidate) usedCandidates[n] = candidate
      }
      // A rule checkpoint's per-check proofs (`<n>.<branch>.<i>`), a for-each's list (`<n>.list`, Plan 11),
      // and an item step's control (`<n>.control`, Plan 18), renumbered with the step.
      for (const [key, value] of Object.entries(fromRun)) {
        const m = new RegExp(`^${Number(raw.n)}\\.((?:then|otherwise)\\.\\d+|list|control)$`).exec(key)
        if (!m || !value || typeof value !== 'object') continue
        const [candidate] = normaliseTarget({ candidates: [value] }).candidates
        if (candidate) usedCandidates[`${n}.${m[1]}`] = candidate
      }
      steps.push({ ...step, n })
    }
    return {
      ok: true,
      images,
      fields: {
        name: clipText(source.name, MAX_LABEL),
        startUrl: String(source.startUrl || ''),
        startOrigin: Number.isInteger(source.startOrigin) ? source.startOrigin : null,
        viewport: source.viewport && Number(source.viewport.w) && Number(source.viewport.h)
          ? { w: Math.round(Number(source.viewport.w)), h: Math.round(Number(source.viewport.h)) }
          : null,
        lang: clipText(source.lang, 10),
        recordedAs: clipText(source.recordedAs, 200),
        env: clipText(source.env, 40),
        inputs,
        rows,
        steps,
        // Plan 20 (ruling 8): the recording it came from, so importing it again is a Replace.
        originId: ORIGIN_ID.test(String(source.originId || '')) ? source.originId : undefined,
        // Its proven selectors, so replay resolves the way it did for the recorder; its pass/fail counts
        // are another machine's history and stay behind.
        lastRun: Object.keys(usedCandidates).length ? { runId: '', imported: true, usedCandidates } : null
      }
    }
  }

  const notFoldable = (recording) => `"${recording.name}" was recorded before recordings were kept per project, so it can't go in a folder — import it again to make it this project's.`
  const bridgeStartedAt = now()
  const sessionActions = []
  let sessionActionSeq = 0
  const sessionActionsSince = (ts) => sessionActions.filter((action) => action.at >= ts).map((action) => ({ ...action }))

  // A run's HAR (spec §5.2), built on download from what the artifact already holds: its calls with bodies
  // (`responses`), its documents, assets and failures (`requests`), attributed to its steps.
  function runHar(artifact) {
    const evidence = artifact.evidence || {}
    const responses = (evidence.responses || []).map((entry, i) => ({ id: `c${i + 1}`, ...entry }))
    const requests = Array.isArray(evidence.requests) ? evidence.requests : []
    let comment = ''
    if (!Array.isArray(evidence.requests)) comment = 'saved before HAR capture: no headers, timing or failed requests'
    else if (evidence.requestsDropped) comment = `${evidence.requestsDropped} later requests were not kept (the run keeps 1000)`
    return har.toHar([...responses, ...requests], {
      version: VERSION, title: artifact.name || artifact.runId, actions: har.actionsFromRun(artifact.steps), comment
    })
  }
  let sessionConfig = initialSessionConfig // set by `sidekick launch`; see /api/session-config
  // Plan 17 ruling 9: the composer's Auto/Ask. In memory only, and back to 'ask' on every launch: Auto
  // lets the agent press Pay without asking, so it never outlives the launch it was chosen in.
  let permissionMode = 'ask'
  // Plan 17: Settings → Screen recording. Read at start and again at each launch (another bridge may
  // have written the machine-wide file since); changed by POST /api/settings.
  let screenRecording = settingsStore.read({ file: settingsFile }).screenRecording
  const settingsState = () => ({ screenRecording })
  // Ruling 14: config's replay.enabled false wins; the switch can't turn on what the project turned off.
  const settingsLocked = () => ({
    screenRecording: sessionConfig && sessionConfig.replay && sessionConfig.replay.enabled === false
      ? 'off in .sidekick/config.js (replay.enabled: false)'
      : null
  })
  // The off stretch, as a gap in this launch's recording (ruling 15). The store keeps one open at a time.
  const openOffGap = () => {
    const recId = sessionConfig && sessionConfig.replay && sessionConfig.replay.enabled ? sessionConfig.replay.recId : null
    if (recId && replayImpl.current() === recId) replayImpl.addGap({ recId, from: now(), reason: 'off in Settings' })
  }

  // Plan 14: whether this session's screen recording is the one the store holds. Plan 17: and the user
  // hasn't turned it off in Settings — nothing is recorded then, so nothing goes in a run or an export.
  const replayOn = () => Boolean(screenRecording && sessionConfig && sessionConfig.replay && sessionConfig.replay.enabled && replayImpl.current() === sessionConfig.replay.recId)
  const replayReasonOf = () => (!screenRecording
    ? 'screen recording off in Settings'
    : sessionConfig && sessionConfig.replay && sessionConfig.replay.enabled === false
      ? 'replay.enabled is false'
      : (replayOn() ? '' : 'no screen recording for this session'))

  // Ruling 9: the newest chat pick inside the window — what the user pointed at, with the page's router,
  // React contexts, probe extras, and each element's props and hooks. Redacted with the rest of context.json.
  function lastPickSince(fromTs) {
    for (const entry of evidence.list(session.key, evidenceOpts)) {
      const bundle = evidence.read(session.key, entry.messageId, evidenceOpts)
      if (!bundle) continue
      const at = Date.parse(bundle.ts)
      if (!(at >= fromTs)) return null
      const runtime = bundle.runtime || {}
      return {
        messageId: entry.messageId, at, page: bundle.page || null,
        ...(runtime.contexts ? { contexts: runtime.contexts } : {}),
        ...(runtime.extra ? { extra: runtime.extra } : {}),
        elements: (bundle.elements || []).map((el) => ({
          ...(el && el.selector ? { selector: el.selector } : {}),
          ...(el && el.react && el.react.props ? { props: el.react.props } : {}),
          ...(el && el.react && el.react.hooks ? { hooks: el.react.hooks } : {})
        }))
      }
    }
    return null
  }

  // Asks the launcher for what an export needs from it (control-client.js export-data), waiting like the HAR.
  async function exportDataSince(since, { waitMs = 0 } = {}) {
    const { driveId, command } = drives.open('export-data', { since })
    enqueueControl(command)
    flushEvents()
    if (!waitMs) return drives.pending(driveId)
    let timer
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: 'the launcher did not answer in time' }), waitMs) })
    const result = await Promise.race([drives.pending(driveId), timedOut])
    clearTimeout(timer)
    if (!result.ok) drives.resolve(driveId, result)
    return result
  }

  const envOf = () => ({
    env: sessionConfig ? sessionConfig.envName : '',
    origin: sessionConfig && sessionConfig.url ? (() => { try { return new URL(sessionConfig.url).origin } catch { return '' } })() : '',
    user: session.account || '',
    app: sessionConfig && sessionConfig.local ? appGit(session.repoRoot) : null
  })
  const mappedConsole = (entries) => mapStacks(entries || [], { mapStackImpl: mapStack, origins: sessionOrigins.settleOrigins(), projectRoot: session.repoRoot })

  // What recording-file.pack puts in a recording zip: the JSON without the store id and projectRoot, and
  // its reference images — as zip entries under recording/.
  function recordingFiles(recording) {
    const { id, projectRoot, ...portable } = recording
    const out = [{ name: 'recording/recording.json', data: `${JSON.stringify({ format: recordingFile.FORMAT, version: recordingFile.versionFor(portable), ...portable }, null, 2)}\n` }]
    for (const step of recording.steps || []) {
      if (!step || !step.referenceImage) continue
      const bytes = recordingsImpl.readReferenceImage(id, step.n)
      if (bytes) out.push({ name: `recording/images/${step.n}.${bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg' : 'png'}`, data: bytes })
    }
    return out
  }

  function copyRecordingInto(dir, recording) {
    for (const file of recordingFiles(recording)) {
      const target = path.join(dir, file.name.slice('recording/'.length))
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
      fs.writeFileSync(target, file.data, { mode: 0o600 })
    }
  }

  // Every file under dir, as zip entries named prefix + its path inside dir.
  function filesUnder(dir, prefix) {
    const out = []
    const walk = (at, rel) => {
      let names = []
      try { names = fs.readdirSync(at).sort() } catch { return }
      for (const name of names) {
        const full = path.join(at, name)
        if (fs.statSync(full).isDirectory()) walk(full, `${rel}${name}/`)
        else out.push({ name: `${prefix}${rel}${name}`, data: fs.readFileSync(full) })
      }
    }
    walk(dir, '')
    return out
  }

  function writeExport(filename, buffer) {
    fs.mkdirSync(exportsDir, { recursive: true, mode: 0o700 })
    const file = path.join(exportsDir, filename)
    fs.writeFileSync(file, buffer, { mode: 0o600 })
    fs.chmodSync(file, 0o600)
    return file
  }

  const pendingRunCopies = new Map()
  async function copyRunWindow(runId, fromTs, toTs) {
    const deadline = now() + replayCopyWaitMs
    while (replayImpl.lastEventAt() < toTs && now() < deadline) {
      await new Promise((resolve) => { const t = setTimeout(resolve, 100); if (t.unref) t.unref() })
    }
    try {
      replayImpl.copyWindow(path.join(runsImpl.dir, runId), { fromTs, toTs })
    } catch (err) {
      log(`[bridge] the run's screen recording was not kept: ${err.message}`)
      const artifact = runsImpl.get(runId)
      if (artifact) runsImpl.save({ ...artifact, replayReason: `the screen recording could not be copied: ${err.message}` })
    }
    try { replayImpl.unpin(`run:${runId}`) } catch { /* nothing pinned */ }
    pendingRunCopies.delete(runId)
  }

  // Plan 14 (ruling 12): a run's zip is the export layout — the raw artifact and its screenshots under
  // run/, the recording it ran under recording/, the HAR at the root. A run from before Plan 14 still
  // downloads: no replay, no console list, no recording copy.
  // Plan 16a: `replay: false` leaves replay/ out (what `investigate --run` reads: no stylesheet to inflate).
  // A run from before Plan 14 has no launcher console, so it gets the page's tail, labelled (ruling 9).
  // Plan 21: the entries before zipping, so a folder run's zip takes each test's as they are.
  async function runBundleParts(artifact, { replay: withReplay = true } = {}) {
    if (pendingRunCopies.has(artifact.runId)) {
      await pendingRunCopies.get(artifact.runId)
      artifact = runsImpl.get(artifact.runId) || artifact
    }
    const runDir = path.join(runsImpl.dir, artifact.runId)
    const evidenceOf = artifact.evidence || {}
    const fromPage = !evidenceOf.consoleLog && Array.isArray(evidenceOf.console)
    const consoleLog = evidenceOf.consoleLog || { entries: fromPage ? consoleFromPage(evidenceOf.console) : [] }
    let shots = []
    try { shots = fs.readdirSync(runDir).filter((f) => f.endsWith('.png')).sort() } catch { /* none */ }
    let replay = null
    if (withReplay) {
      try { replay = replayImpl.readCopy(runDir) } catch { /* unreadable: said below */ }
    }
    return bundleParts({
      ...(fromPage ? { consoleSource: 'page' } : {}),
      kind: 'run', name: artifact.runId, title: artifact.name || artifact.runId, ...envOf(),
      startedAt: Date.parse(artifact.startedAt), endedAt: Date.parse(artifact.finishedAt) || now(), version: VERSION,
      har: runHar(artifact), steps: artifact.steps || [],
      console: { ...consoleLog, entries: await mappedConsole(consoleLog.entries) },
      context: evidenceOf.context || null,
      replay, replayReason: withReplay ? (artifact.replayReason || 'saved before screen recording') : 'left out: investigate --run reads the run without its replay',
      extra: [
        { name: 'run/artifact.json', data: `${JSON.stringify(artifact, null, 2)}\n` },
        ...shots.map((file) => ({ name: `run/${file}`, data: fs.readFileSync(path.join(runDir, file)) })),
        ...filesUnder(path.join(runDir, 'recording'), 'recording/')
      ]
    })
  }

  async function runBundle(artifact, opts) {
    const { entries, manifest, filename } = await runBundleParts(artifact, opts)
    return { buffer: buildZip(entries), manifest, filename }
  }

  // Plan 21 ruling 6: a folder run, or the one-line refusal every folder-run route shares.
  function folderRunOf(batchId) {
    const artifacts = batchId ? runsImpl.forBatch(batchId) : []
    if (!artifacts.length) return { status: 404, reason: 'no such folder run' }
    const head = artifacts[0].batch
    if (!head.folder) {
      return { status: 409, reason: `${batchId} is a batch of rows, not a folder run — use one row's run id (sidekick run --report ${batchId} lists them)` }
    }
    if (activeBatch && activeBatch.id === batchId) return { status: 409, reason: 'this folder run is still going — try again when it ends' }
    const report = replayPlanner.buildBatchReport({ batchId, name: head.folder.name, of: head.of, artifacts })
    const { env, origin, user, app } = envOf()
    const manifest = folderRunZip.folderRunManifest({ report, artifacts, env, origin, user, version: VERSION, app })
    return { artifacts, report, manifest }
  }

  // F22: a free name in `dir` (<name>.zip, <name> (1).zip, …), written 0600, never over another file.
  function writeFree(dir, filename, buffer) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const ext = path.extname(filename)
    const stem = filename.slice(0, filename.length - ext.length)
    for (let i = 0; ; i += 1) {
      const file = path.join(dir, i ? `${stem} (${i})${ext}` : filename)
      try {
        fs.writeFileSync(file, buffer, { mode: 0o600, flag: 'wx' })
      } catch (err) {
        if (err.code === 'EEXIST') continue
        throw err
      }
      fs.chmodSync(file, 0o600)
      return file
    }
  }
  const isDir = (dir) => { try { return fs.statSync(dir).isDirectory() } catch { return false } }
  const homeShown = (file) => (file.startsWith(`${os.homedir()}${path.sep}`) ? `~${file.slice(os.homedir().length)}` : file)
  // Only the newest FOLDER_RUN_EXPORT_KEEP folder-run zips stay in exportsDir; session exports and specs are not theirs.
  function pruneFolderRunExports(keep) {
    const listed = fs.readdirSync(exportsDir).filter((name) => FOLDER_RUN_EXPORT_FILE.test(name)).map((name) => {
      let mtime = 0
      try { mtime = fs.statSync(path.join(exportsDir, name)).mtimeMs } catch { /* gone */ }
      return { name, mtime }
    }).sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1))
    const others = listed.filter((f) => f.name !== keep)
    for (const f of others.slice(Math.max(0, FOLDER_RUN_EXPORT_KEEP - 1))) fs.rmSync(path.join(exportsDir, f.name), { force: true })
  }

  // Plan 16a ruling 7: the last two bundles built, so `investigate --run`'s follow-up calls skip the rebuild
  // (mostly the stack mapping). Keyed by the artifact file's mtime too, so an analysis or a review attached
  // since is never served stale; nothing is kept while the run's replay copy is still being made.
  const runBundleCache = new Map()
  async function cachedRunBundle(artifact, { replay }) {
    let mtime = 0
    try { mtime = fs.statSync(path.join(runsImpl.dir, artifact.runId, 'artifact.json')).mtimeMs } catch { /* not on disk */ }
    const key = `${artifact.runId}:${replay ? 1 : 0}`
    const hit = runBundleCache.get(key)
    if (hit && hit.mtime === mtime) return hit.bundle
    const pending = pendingRunCopies.has(artifact.runId)
    const bundle = await runBundle(artifact, { replay })
    if (pending) return bundle
    runBundleCache.delete(key)
    runBundleCache.set(key, { mtime, bundle })
    while (runBundleCache.size > RUN_BUNDLE_CACHE) runBundleCache.delete(runBundleCache.keys().next().value)
    return bundle
  }

  async function sessionExport() {
    const toTs = now()
    const fromTs = toTs - SESSION_EXPORT_WINDOW_MS
    const replay = replayOn() ? replayImpl.readWindow({ fromTs, toTs }) : null
    // The replay starts at its last full copy, which can be before the window: the calls, console and
    // actions start there too, so the timelines line up.
    const since = replay && Number.isFinite(replay.startedAt) && replay.startedAt < fromTs ? replay.startedAt : fromTs
    const result = await exportDataSince(since)
    if (!result.ok) return { status: 200, body: { ok: false, reason: result.reason || 'the launcher could not gather the session' } }
    const value = result.value || {}
    const built = har.toHar(value.entries || [], { version: VERSION, title: 'Sidekick session', actions: har.actionsFromSession(sessionActionsSince(since)) })
    const lastPick = lastPickSince(since)
    const context = value.context ? { ...value.context, ...(lastPick ? { lastPick } : {}) } : (lastPick ? { takenAt: toTs, lastPick } : null)
    const bundle = buildBundle({
      kind: 'session', title: 'Sidekick session', ...envOf(), startedAt: since, endedAt: toTs, version: VERSION,
      har: built, console: { entries: await mappedConsole(value.console) }, context,
      replay, replayReason: replayReasonOf()
    })
    const file = writeExport(bundle.filename, bundle.buffer)
    const kept = fs.readdirSync(exportsDir).filter((name) => SESSION_EXPORT_FILE.test(name)).sort()
    for (const name of kept.slice(0, Math.max(0, kept.length - SESSION_EXPORT_KEEP))) {
      if (name !== bundle.filename) fs.rmSync(path.join(exportsDir, name), { force: true })
    }
    return { bundle, file }
  }
  // A previous run may have died mid-task. `working` with nobody working is a stuck spinner, so
  // reset it — the queue itself is what actually carries pending work forward.
  if (session.status === 'working') session.status = 'idle'

  const parkedPolls = [] // agent side: { res, timer }
  const parkedEvents = [] // extension side: { res, cursor, timer }

  // The launcher side: `sidekick launch` holds a live Playwright page for the whole session and
  // long-polls here for work. Same parked-response shape as the other two channels, and the same
  // reason — the bridge is the only thing the browser, the agent and the launcher can all see.
  const controlQueue = []
  const parkedControls = []
  let launcherSeenAt = 0

  // The drive channel: the control queue is fire-and-forget, and an action whose answer IS the point
  // needs a correlation id and somewhere for the HTTP handler to park. Per-bridge rather than module
  // scope, so two bridges in one process (the restart tests do exactly that) cannot resolve each
  // other's actions.
  const drives = createDriveRegistry()
  const pendingCommands = new Map() // driveId -> command, held only while consent is outstanding
  // A grant does not time out — but it cannot outlive the browser it applies to either, and the end has
  // to reach the panel or a reopened one would inherit a grant nobody is watching. Named and exported
  // rather than inlined in the interval so a test can drive the transition instead of waiting 10s for
  // the sweep, which is the difference between this being tested and not.
  const endStaleGrant = () => {
    if (!drives.endIfLauncherGone(launcherAlive())) return false
    flushEvents()
    return true
  }

  // An expired drive takes its unanswered card with it. Leaving the card live meant a late Allow ran
  // an action the agent had already been told failed — and, after a retry, ran it twice.
  const sweepDrives = () => {
    const reasonFor = (driveId) => {
      const command = pendingCommands.get(driveId)
      if (!command) return undefined
      const ttl = command.action === 'batch' ? BATCH_DRIVE_TTL_MS : DRIVE_TTL_MS
      return `the user did not answer the consent card within ${ttl / 1000}s`
    }
    let retired = false
    for (const driveId of drives.expire(now(), DRIVE_TTL_MS, { reasonFor })) {
      if (!pendingCommands.has(driveId)) continue
      pendingCommands.delete(driveId)
      const card = session.messages.find((m) => m.role === 'consent' && m.driveId === driveId && m.decision === 'pending')
      if (card) card.decision = 'expired'
      retired = true
    }
    if (retired) {
      persist()
      flushEvents()
    }
    endStaleGrant()
  }
  const driveSweep = setInterval(sweepDrives, DRIVE_SWEEP_MS)
  driveSweep.unref()

  // What the panel needs to know about the grant: whether to be collapsed, and what the user
  // allowed. `why` is repeated from the card rather than re-authored, so the banner cannot drift
  // from the thing that was actually agreed to.
  // The run in flight, or null. In memory only, like the control grant and for the same reason: a run
  // cannot outlive the bridge that is driving it, and a `running` artifact reloaded from disk after a
  // restart would describe a run nobody is executing.
  let activeRun = null
  // The finished report, so a panel that reloads still shows the last run rather than an empty body.
  // Declared before runState reads it — same scope, but ordering it this way keeps the dependency
  // obvious rather than relying on when the closure happens to be called.
  let lastReport = null
  // Plan 19 (ruling 7): the batch in flight, or null — its frozen recording and rows, which row comes next,
  // the runs so far, and whether Stop was pressed. In memory only, like activeRun. Plan 20 (ruling 6): its
  // `entries` are [{ recording, values, recordingRow, recordingRows }], one per test, so a folder run (each
  // entry naming its recording, `folder` set) and a recording's rows (one recording, `folder` null) share it.
  let activeBatch = null

  // Plan 20 (ruling 7): a folder run's banner also names the folder, the recording and its row.
  const batchState = ({ batch, name }) => ({
    id: batch.id, row: batch.row, of: batch.of,
    ...(batch.folder ? { folder: batch.folder.name, recording: name, recordingRow: batch.recordingRow, recordingRows: batch.recordingRows } : {})
  })

  const runState = () => (activeRun
    ? {
        active: true, runId: activeRun.runId, name: activeRun.name,
        n: activeRun.n, total: activeRun.total, report: null,
        batch: activeRun.batch ? batchState(activeRun) : null
      }
    : { active: false, runId: '', name: '', n: 0, total: 0, report: lastReport, batch: null })

  const controlState = () => {
    const grant = drives.grant()
    if (!grant || !drives.grantLive()) return { active: false, why: '', id: null }
    return { active: true, why: grant.why, id: grant.id }
  }

  // Is a launcher actually there *now*, rather than "was one ever"?
  //
  // A healthy launcher long-polls continuously: the bridge parks the request for EVENT_POLL_TIMEOUT_MS,
  // answers, and it re-issues immediately. So one is nearly always parked here, and the timestamp
  // covers only the milliseconds between a poll being answered and the next arriving.
  //
  // This has to be derived rather than latched. Closing the browser kills the launcher but leaves
  // the bridge running on purpose — so a flag that can only go true would keep offering screenshots
  // nobody will ever take, and the agent would learn to distrust the `more:` line entirely.
  const launcherAlive = () =>
    parkedControls.length > 0 || (launcherSeenAt > 0 && now() - launcherSeenAt < LAUNCHER_GRACE_MS)

  // Why a capture failed, keyed `${messageId}#${el}`. In memory only: a bridge restart losing these
  // costs a precise error message, not correctness, and persisting them would put a growing map of
  // dead messages into state.json.
  const shotResults = new Map()

  // A checkpoint's uploaded reference image, keyed by step `n`, while the recording is still in
  // flight. In memory only, same reasoning as evidence bundles versus state.json: the bytes are
  // heavy and belong nowhere near the transcript, and here there is nowhere to persist them at all
  // yet — the recording has no id (and so nowhere on disk to live) until it is saved. Flushed to
  // disk via recordingsImpl.writeReferenceImage() on save, discarded on a stop-without-save. A
  // bridge restart mid-recording loses these along with the rest of session.recording, which is the
  // existing, accepted trade-off for anything held only in flight.
  const pendingReferenceImages = new Map()

  // deleteStep renumbers every step after the one removed, so a map keyed by step number has to
  // shift the same way or an image ends up attached to the wrong checkpoint.
  function shiftPendingImagesAfterDelete(deletedN) {
    const next = new Map()
    for (const [n, buffer] of pendingReferenceImages) {
      if (n === deletedN) continue
      next.set(n > deletedN ? n - 1 : n, buffer)
    }
    pendingReferenceImages.clear()
    for (const [n, buffer] of next) pendingReferenceImages.set(n, buffer)
  }

  // Insertion-ordered, so trimming the front drops the oldest. Nothing else ever removed entries,
  // and a long session picks a lot of elements.
  function rememberOutcome(key, outcome) {
    shotResults.delete(key)
    shotResults.set(key, outcome)
    while (shotResults.size > SHOT_RESULTS_MAX) shotResults.delete(shotResults.keys().next().value)
  }

  // Rewrites bundle URLs in `console` and `errors` stacks into repo paths, in place. Entirely
  // best-effort: an unmappable frame keeps its URL, and a dev server that has gone away costs one
  // failed request per chunk rather than a failed pull.
  async function mapStacksIn(picked) {
    if (picked.key !== 'console' && picked.key !== 'errors') return
    if (!Array.isArray(picked.value)) return
    for (const entry of picked.value) {
      if (!entry || typeof entry.stack !== 'string') continue
      try {
        entry.stack = await mapStack(entry.stack, { origins: sessionOrigins.settleOrigins(), projectRoot: session.repoRoot })
      } catch {
        // Leave the frame exactly as it was. A wrong file:line is worse than a bundle URL.
      }
    }
  }

  function enqueueControl(command) {
    const at = now()
    controlQueue.push({ id: `c${at.toString(36)}${controlQueue.length}`, at, ...command })
    // Marked in flight the moment it is queued. The prompt advertises the screenshot before the
    // pixels exist, so a pull can land in the window before the launcher reports back — and without
    // this, that pull cannot tell "still being taken" from "never happened" and would tell the agent
    // to give up on a picture that is 100ms away. `at` is what stops that marker outliving its truth.
    if (command.messageId) rememberOutcome(`${command.messageId}#${command.el}`, { pending: true, at })
    const parked = parkedControls.shift()
    if (!parked) return
    clearTimeout(parked.timer)
    send(parked.res, 200, { commands: controlQueue.splice(0) })
  }

  // Raw tool activity for the turn in flight, fed by the PostToolUse hook.
  //
  // Deliberately NOT part of `session.messages` and never persisted: a single task can be fifty
  // tool calls, which would bloat state.json and then replay as noise in the transcript forever.
  // It is progress, not conversation — it exists only while a turn is in flight and is dropped when
  // that turn ends.
  let activity = []
  let activityFlushTimer = null
  let lastActivityFlush = 0

  const persist = () => stateImpl.save(session)
  // Spec §4.5: the hooks run in every project where the plugin is enabled. A tool call from a Claude
  // session whose cwd is outside this bridge's project is another project's work: it is not this
  // panel's activity, and this panel's Stop is not for it. No cwd (a hand-run curl) keeps the old behaviour.
  const fromThisProject = (cwd) => !cwd || isInside(String(cwd), session.repoRoot, { real: true })

  const send = (res, status, payload) => {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': EXTENSION_ORIGIN,
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS'
    })
    res.end(body)
  }

  // ---- long-poll plumbing -------------------------------------------------------------------

  // A parked response outlives its request handler, so the socket closing is the only signal that
  // the client is gone. Nothing else notices: `res.end()` on a destroyed response does not throw,
  // so a dead entry left in the list looks exactly like a healthy one.
  //
  // For `/api/poll` that is a silent, total failure. `deliverToAgent` shifts the *oldest* parked
  // poll, so a dead one at the head takes the next human message, marks the session `working`, and
  // writes the payload into a closed socket. The transcript shows the message, the queue is empty,
  // the panel spins forever, and the live poll behind it goes on waiting. The message is simply
  // gone. `reset`/`end`/`shutdown` were the only things that ever cleared these, and none of them
  // run mid-session.
  function park(list, entry) {
    list.push(entry)
    // Also fires on normal completion, after the entry has already been shifted out — indexOf
    // returns -1 then, so delivery is untouched and only genuine abandonment is cleaned up.
    entry.res.on('close', () => {
      const idx = list.indexOf(entry)
      if (idx === -1) return
      list.splice(idx, 1)
      clearTimeout(entry.timer)
    })
  }

  function deliverToAgent() {
    if (!session.queue.length || !parkedPolls.length) return false
    const parked = parkedPolls.shift()
    clearTimeout(parked.timer)

    const id = session.queue.shift()
    const message = session.messages.find((m) => m.id === id)
    session.status = 'working' // the panel's typing indicator is driven by this, not by a timer
    activity = [] // a new turn starts with a clean feed, not the previous turn's tool calls
    // A stop from the *previous* turn that no tool call ever consumed — it finished on its own before
    // the hook got a chance to see it — must not leak into blocking this brand new one.
    stateImpl.consumeStop(session)
    persist()
    flushEvents()

    send(parked.res, 200, {
      key: session.key,
      message: { id: message.id, text: message.text, elements: message.elements || [], ts: message.ts },
      prompt: renderPrompt(message),
      pending: session.queue.length
    })
    return true
  }

  // Delivery can happen long after the message arrived — a later poll, or a whole new bridge
  // process — so the prompt is rendered from the bundle on disk rather than from anything held in
  // memory. A pruned bundle degrades to the transcript's identity fields, which is why the transcript
  // keeps them.
  // Chat-attached images are not page evidence and do not go through formatMessage's element/page
  // budget — they are appended afterwards, unfenced, the same way an evidencePath line is: a path is
  // not user-influenced content, so it needs none of the defanging that page context gets.
  function appendImageNote(prompt, message) {
    const images = message.images || []
    if (!images.length) return prompt
    const lines = images.map((img) =>
      `  #${img.n}${img.name ? ` (${img.name})` : ''}: ${chatImages.pathFor(session.key, message.id, img.n, img.ext, chatImagesOpts)}`
    )
    return `${prompt}\n\n[sidekick] ${images.length} image(s) attached to this message — pasted or ` +
      'dropped into the composer by the user, not a page screenshot. Read each with the Read tool; ' +
      `they are images, not text.\n${lines.join('\n')}`
  }

  // Plan 16a: an attached export is a path and the command to start from — like an image, a path we chose
  // (the store's own), so it needs no fencing. Plan 17: any other file gets its own note, for the Read tool.
  function appendExportNote(prompt, message) {
    const attached = message.exports || []
    if (!attached.length) return prompt
    const pathOf = (x) => chatExports.pathFor(session.key, x.id, { ...chatExportsOpts, ext: x.ext === undefined ? '.zip' : x.ext })
    const mb = (x) => (x.bytes / 1024 / 1024).toFixed(1)
    const exportsOnly = attached.filter((x) => x.kind !== 'file')
    const files = attached.filter((x) => x.kind === 'file')
    let out = prompt
    if (exportsOnly.length) {
      const paths = exportsOnly.map(pathOf)
      const lines = exportsOnly.map((x, i) => `  ${x.filename} (${x.kind}, ${mb(x)} MB): ${paths[i]}`)
      out = `${out}\n\n[sidekick] ${exportsOnly.length} Sidekick export(s) attached by the user — a zip of a run, a folder run, a recording or a session, not page context:\n` +
        `${lines.join('\n')}\nStart with \`sidekick investigate ${shellArg(paths[0])}\`, then pull details with its --problem / --call / --console flags.`
    }
    if (files.length) {
      const lines = files.map((x) => `  ${x.filename} (${mb(x)} MB): ${pathOf(x)}`)
      out = `${out}\n\n[sidekick] ${files.length} file(s) attached by the user — not page context:\n` +
        `${lines.join('\n')}\nRead each with the Read tool (it reads images and PDFs); use the shell for other types.`
    }
    return out
  }

  // The counterpart to appendImageNote, for the mode that skips the fence instead of having
  // nothing to add to it. Told apart from a message that simply had no page block at all (an
  // agent-authored run-notice, say) by `omitContext`, not by the prompt's shape.
  function appendContextNote(prompt, message, omitContext) {
    if (!omitContext) return prompt
    return `${prompt}\n\n[sidekick] context withheld — sent in "only message" mode. The capture ` +
      `still happened; pull it with: sidekick context --msg ${message.id}`
  }

  function renderPrompt(message) {
    // Whether anything is running that could take a screenshot. Passed on both paths: the `more:`
    // line advertises the pull before the pixels exist, so with no launcher attached it would be
    // promising a file nobody will ever write.
    const launcher = launcherAlive()
    // agentNote (e.g. a run-notice's "read it with…" follow-up) is for whoever polls, never for the
    // panel — it rides the prompt text here rather than living in `message.text`, which the panel
    // renders as-is.
    const promptText = message.agentNote ? `${message.text}\n\n${message.agentNote}` : message.text
    const omitContext = message.contextMode === 'only'
    const bundle = evidence.read(session.key, message.id, evidenceOpts)
    if (!bundle) {
      const prompt = formatMessage({ ...message, text: promptText }, { launcher, omitContext })
      return appendExportNote(appendImageNote(appendContextNote(prompt, message, omitContext), message), message)
    }
    const captured = [...new Set(evidence.index(bundle).map((row) => row.key))]
    const prompt = formatMessage(
      {
        ...message,
        text: promptText,
        elements: bundle.elements || message.elements,
        page: bundle.page || message.page
      },
      {
        evidence: bundle,
        evidencePath: evidence.fileFor(session.key, message.id, evidenceOpts),
        captured,
        launcher,
        omitContext
      }
    )
    return appendExportNote(appendImageNote(appendContextNote(prompt, message, omitContext), message), message)
  }

  function flushEvents() {
    if (activityFlushTimer) { clearTimeout(activityFlushTimer); activityFlushTimer = null }
    lastActivityFlush = Date.now()
    for (const parked of parkedEvents.splice(0)) {
      clearTimeout(parked.timer)
      send(parked.res, 200, {
        status: session.status,
        cursor: session.seq,
        events: stateImpl.eventsSince(session, parked.cursor),
        activity,
        driving: drives.activeAction(),
        control: controlState(),
        permission: permissionMode,
        settings: settingsState(),
        run: runState(),
        recording: stateImpl.recordingSummary(session),
        // This is the flush a delivery triggers, so it is the one that *clears* a pending tag.
        // eventsSince never returns user messages, so the queue is the only thing that can tell the
        // panel a message it is showing has just been read.
        queue: session.queue.slice()
      })
    }
  }

  // Per-entry ceiling, applied after redaction so the cap is on what actually gets stored.
  const clampField = (s) => {
    const t = String(s == null ? '' : s)
    return t.length > ACTIVITY_DETAIL_MAX ? `${t.slice(0, ACTIVITY_DETAIL_MAX)}…` : t
  }

  // The count cap is gone, so something has to stop a pathological turn from growing state.json
  // without bound. Dropping from the front is the least-bad eviction: by the time a turn is this
  // long the recent calls are the ones being watched live, and the marker makes the loss visible
  // rather than silently rewriting history.
  function trimActivity() {
    let bytes = Buffer.byteLength(JSON.stringify(activity))
    if (bytes <= ACTIVITY_BYTES_MAX) return
    while (activity.length > 1 && bytes > ACTIVITY_BYTES_MAX) {
      activity.shift()
      bytes = Buffer.byteLength(JSON.stringify(activity))
    }
    if (!activity.length || activity[0].tool !== '…') {
      activity.unshift({ tool: '…', target: 'earlier steps dropped (activity budget reached)', count: 1 })
    }
  }

  // A tight loop of Read/Grep calls can fire activity many times a second. Releasing the panel's
  // long-poll on every one would mean a service-worker round trip per tool call for no visible
  // benefit, so coalesce into at most one flush per window with a trailing edge — the last state
  // always gets delivered.
  function scheduleActivityFlush() {
    if (activityFlushTimer) return
    const wait = Math.max(0, ACTIVITY_FLUSH_MS - (Date.now() - lastActivityFlush))
    activityFlushTimer = setTimeout(() => { activityFlushTimer = null; flushEvents() }, wait)
  }

  // The run-notice message carries its own frozen copy of the report, since the panel renders it
  // inline at that message's place in the transcript rather than from a single shared slot. Without
  // this, a verdict or an analysis posted after the notice already rendered would update the shared
  // `lastReport` and never reach the message itself — the panel would keep showing stale state on a
  // card that has since changed. Shared by /api/run/review and /api/run/analysis; both mutate the
  // artifact and need the message that first announced it to catch up.
  function refreshNoticeReport(artifact) {
    const report = replayPlanner.buildReport(artifact)
    const notice = session.messages.find(
      (m) => m.role === 'run-notice' && m.report && m.report.runId === artifact.runId
    )
    if (notice) notice.report = report
    // Plan 19: a batch's notice holds a line per row; that row's line is rebuilt with the rest.
    const batchNotice = artifact.batch && session.messages.find(
      (m) => m.role === 'run-notice' && m.batch && m.batch.rows.some((r) => r.runId === artifact.runId)
    )
    if (batchNotice) {
      batchNotice.batch = replayPlanner.buildBatchReport({
        batchId: batchNotice.batch.batchId, name: batchNotice.batch.name, of: batchNotice.batch.of,
        artifacts: runsImpl.forBatch(batchNotice.batch.batchId)
      })
    }
    return report
  }

  // Everything that has to happen exactly once when a run ends, whichever way it ended.
  function finishRun(runId, result) {
    const artifact = runsImpl.get(runId)
    if (!artifact) return false
    const reported = (result && result.value) || {}
    artifact.finishedAt = new Date().toISOString()
    if (result && result.ok === false) {
      // The launcher could not run it at all — a closed browser, a throw from inside Playwright. Left at
      // `running` it would look like a run still in progress forever.
      artifact.outcome = 'failed'
      artifact.reason = String((result && result.reason) || 'the launcher could not run this recording')
    } else {
      artifact.outcome = reported.outcome || 'failed'
      artifact.steps = reported.steps || []
      artifact.evidence = reported.evidence || {}
      if (reported.abortReason) artifact.abortReason = reported.abortReason
    }
    // Plan 14 (replay spec §5.5): the run's window of the screen recording goes into its own folder, then
    // the pin is released, whichever way it ended. The page holds up to 2 s of events before sending them,
    // so the copy waits for a batch that reaches the run's end, briefly (final review I4); a download waits
    // for it. A copy that fails never fails the run; the export says so.
    if (replayOn()) {
      pendingRunCopies.set(runId, copyRunWindow(runId, Date.parse(artifact.startedAt), Date.parse(artifact.finishedAt)))
    } else {
      artifact.replayReason = replayReasonOf()
      try { replayImpl.unpin(`run:${runId}`) } catch { /* nothing pinned */ }
    }
    runsImpl.save(artifact)

    const summary = replayPlanner.summarise(artifact)
    // Which candidate each step actually resolved. The exporter prefers these, so an export after a
    // green run emits selectors proven to work rather than merely top-ranked ones.
    const usedCandidates = {}
    for (const step of artifact.steps || []) {
      if (step.usedCandidate) usedCandidates[step.n] = step.usedCandidate
      // A rule checkpoint has one per element check that ran, keyed `<n>.<branch>.<i>` (Plan 10).
      for (const [key, candidate] of Object.entries(step.usedCandidates || {})) usedCandidates[`${step.n}.${key}`] = candidate
    }
    // Plan 19 (ruling 11): a batch row keeps what the rows before it proved, so a selector only row 1
    // reached isn't forgotten because row 2 took another path.
    const inBatch = Boolean(artifact.batch && activeBatch && activeBatch.id === artifact.batch.id)
    const previous = inBatch ? ((recordingsImpl.get(artifact.recordingId) || {}).lastRun || null) : null
    const proven = previous && activeBatch.runIds.includes(previous.runId)
      ? { ...(previous.usedCandidates || {}), ...usedCandidates }
      : usedCandidates
    recordingsImpl.setLastRun(artifact.recordingId, {
      runId: artifact.runId, at: artifact.finishedAt, ...summary, usedCandidates: proven
    })

    lastReport = replayPlanner.buildReport(artifact)
    activeRun = null
    if (inBatch) {
      // Plan 19 ruling 7: no notice per row. Stop ends the batch here; otherwise the next row starts
      // under the same grant, and the last one finishes the batch. The launcher posted this result, so it
      // is there for the next row.
      if (activeBatch.stopped && activeBatch.next < activeBatch.of) activeBatch.notRun = 'stopped'
      if (!activeBatch.notRun && activeBatch.next < activeBatch.of) {
        startBatchRow(activeBatch.next)
        persist()
        flushEvents()
        return true
      }
      finishBatch()
      return true
    }
    // The run is over, so the banner comes down and the panel re-opens — the same transition a
    // `control --end` makes.
    drives.endGrant()

    // The agent hears about it through the ordinary queue when — and only when — a checkpoint needs
    // its judgment. A clean pass, or a failure with nothing to review, still gets a message so the
    // panel shows a live card (that needs no agent, which is the point), but it is not queued: waking
    // the agent for every run regardless of whether anything needs it was the exact problem this was
    // built to fix. It is tagged `run-notice` rather than `user` either way, so the panel shows it
    // live — a `user` message is assumed already rendered by the panel's own optimistic send, which
    // never happened for this one.
    const pending = replayPlanner.reviewables(artifact)
    // User-facing: what the panel renders. The CLI-only follow-up steps live in `agentNote` instead —
    // they are instructions for whoever is polling, not part of the notice a person reads.
    const lines = [
      `Run of recording "${artifact.name}" finished — ${artifact.outcome}.`,
      `${summary.passed} passed · ${summary.failed} failed · ${summary.fragile} fragile · ` +
        `${pending.length} note${pending.length === 1 ? '' : 's'} awaiting your review` +
        // Plan 10: a checkpoint the data sent down a branch with no checks is shown as that, never as coverage.
        `${summary.notApplicable ? ` · ${summary.notApplicable} not applicable` : ''}.`
    ]
    const agentLines = [`Read it with: sidekick run --report ${artifact.runId}`]
    if (pending.length) {
      agentLines.push('Judge each note from the evidence in the artifact, then post verdicts with ' +
        '`sidekick run --review`. A note you cannot judge is `inconclusive`, never a pass.')
    }
    stateImpl.appendMessage(session, {
      role: 'run-notice', text: lines.join('\n'), agentNote: agentLines.join('\n'), report: lastReport,
      queued: pending.length > 0
    })
    persist()
    deliverToAgent()
    flushEvents()
    return true
  }

  // One run of a recording with one row's values: its artifact, its copy of the recording, the screen
  // recording pinned, the replay queued. A single run opens its own grant; a batch row runs under the
  // batch's (Plan 19 ruling 7).
  function startRunRow({ recording, values, batch = null, openGrant = false }) {
    const program = replayPlanner.buildProgram(recording, { readReferenceImage: recordingsImpl.readReferenceImage, session: sessionOrigins.snapshot(), inputs: values })
    const artifact = runsImpl.create({
      recordingId: recording.id, name: recording.name, projectRoot: session.repoRoot,
      inputs: inputsLib.shownInputs(recording.inputs, values),
      ...(batch ? { batch } : {})
    })
    // Plan 14 (replay spec §7.1): the recording as it was for this run, so its zip can be replayed later
    // even after the recording is edited; and the screen recording pinned from the run's start.
    try {
      copyRecordingInto(path.join(runsImpl.dir, artifact.runId, 'recording'), recording)
    } catch (err) {
      log(`[bridge] the run's copy of its recording was not written: ${err.message}`)
    }
    if (replayOn()) replayImpl.pin(`run:${artifact.runId}`, now())
    activeRun = {
      runId: artifact.runId, recordingId: recording.id, name: recording.name,
      n: 0, total: program.steps.length, stopped: false,
      ...(batch ? { batch } : {})
    }
    // The grant, opened directly. The user's press of Run is the decision; the banner with Stop is
    // what keeps it revocable, and it stays up for the whole run.
    if (openGrant) drives.openGrant(now(), `Replaying "${recording.name}" — ${program.steps.length} steps`)
    enqueueControl({
      type: 'replay',
      runId: artifact.runId,
      program,
      shotDir: path.dirname(runsImpl.shotPath(artifact.runId, 1))
    })
    return { artifact, program }
  }

  // Plan 19: row i (0-based) of the active batch. Plan 20: entry i, of whichever recording it names.
  function startBatchRow(i) {
    const entry = activeBatch.entries[i]
    const batch = {
      id: activeBatch.id, row: i + 1, of: activeBatch.of,
      ...(activeBatch.folder ? { folder: activeBatch.folder, recordingRow: entry.recordingRow, recordingRows: entry.recordingRows } : {})
    }
    const started = startRunRow({ recording: entry.recording, values: entry.values, batch })
    activeBatch.next = i + 1
    activeBatch.runIds.push(started.artifact.runId)
    return started
  }

  // Plan 19 (ruling 15): what a Run table needs — the inputs it has columns for (secrets only by name: their
  // values never leave the recording), and the saved rows, or one row of blanks.
  const inputsView = (recording) => {
    const declared = recording.inputs || []
    return {
      name: recording.name,
      steps: (recording.steps || []).length,
      inputs: declared.filter((input) => !input.secret).map((input) => ({ name: input.name, default: input.default })),
      secrets: declared.filter((input) => input.secret).map((input) => input.name),
      rows: Array.isArray(recording.rows) && recording.rows.length ? recording.rows : [{}]
    }
  }

  // Plan 20 (rulings 4–6): a folder run. Every test is resolved before the first starts — each recording's
  // rows from `inputs` (by id or name), else its saved rows, else one row of defaults — and every problem is
  // listed at once (F7: nothing is asked half way). One gate, one grant, one batch of every test in order.
  function runFolder(res, body) {
    const folder = projectFolder(String(body.folder))
    if (!folder) return send(res, 404, { ok: false, reason: 'no such folder' })
    const recordings = folder.recordingIds.map((id) => recordingsImpl.get(id)).filter(Boolean)
    if (!recordings.length) return send(res, 400, { ok: false, reason: `"${folder.name}" has no recordings` })
    const inputs = body.inputs === undefined || body.inputs === null ? {} : body.inputs
    if (typeof inputs !== 'object' || Array.isArray(inputs)) {
      return send(res, 400, { ok: false, reason: 'inputs must name recordings: {"<recording>": [{"<input>": "<value>"}, …]}' })
    }
    const problems = []
    const given = new Map()
    for (const [key, rows] of Object.entries(inputs)) {
      const recording = recordings.find((r) => r.id === key) || recordings.find((r) => r.name.toLowerCase() === key.toLowerCase())
      if (recording) given.set(recording.id, rows)
      else problems.push(`no recording called "${key}" in "${folder.name}" — it has: ${recordings.map((r) => r.name).join(', ')}`)
    }
    const resolved = []
    for (const recording of recordings) {
      const source = given.has(recording.id) ? given.get(recording.id) : (Array.isArray(recording.rows) && recording.rows.length ? recording.rows : [{}])
      const checked = inputsLib.normaliseRows(recording.inputs, source)
      if (!checked.ok) {
        problems.push(`"${recording.name}": ${checked.reason}`)
        continue
      }
      const values = []
      for (const row of checked.rows) {
        const runInputs = inputsLib.resolveRunInputs(recording.inputs, row)
        if (!runInputs.ok) {
          problems.push(`"${recording.name}": ${runInputs.reason}`)
          break
        }
        values.push(runInputs.values)
      }
      if (values.length === checked.rows.length) resolved.push({ recording, rows: checked.rows, values })
    }
    if (problems.length) return send(res, 400, { ok: false, reason: problems.join('\n'), problems })
    // Ruling 4: the forms' rows are saved when Run is pressed, before the gate and the launcher check.
    if (body.saveRows === true && !body.dryRun) {
      for (const { recording, rows } of resolved) {
        if (given.has(recording.id)) recordingsImpl.setRows(recording.id, inputsLib.storableRows(recording.inputs, rows))
      }
      flushEvents()
    }
    const gate = replayPlanner.gateFolder(resolved.map(({ recording, values }) => ({ recording, rows: values })), {
      words: (sessionConfig && sessionConfig.confirmWords) || []
    })
    if (body.dryRun) {
      return send(res, 200, { ok: true, dryRun: true, tests: gate.tests, changing: gate.changing, kind: gate.kind, reasons: gate.reasons })
    }
    if (gate.destructive && !body.confirmed) {
      return send(res, 409, {
        ok: false, needsConfirmation: true, folder: folder.name, tests: gate.tests, changing: gate.changing, kind: gate.kind, reasons: gate.reasons
      })
    }
    if (!launcherAlive()) {
      return send(res, 409, { ok: false, reason: 'no launcher is attached — start the session with `sidekick launch`' })
    }
    lastReport = null
    // Ruling 6: frozen here, like a batch's rows; always a batch, even of one test.
    const entries = resolved.flatMap(({ recording, values }) => values.map((v, i) => ({ recording, values: v, recordingRow: i + 1, recordingRows: values.length })))
    activeBatch = {
      id: runsImpl.newBatchId(), name: folder.name, folder: { id: folder.id, name: folder.name }, recording: null,
      entries, of: entries.length, next: 0, runIds: [], stopped: false, notRun: null
    }
    drives.openGrant(now(), `Running folder "${folder.name}" — ${entries.length} test${entries.length === 1 ? '' : 's'}`)
    const { artifact, program } = startBatchRow(0)
    flushEvents()
    return send(res, 200, { ok: true, runId: artifact.runId, total: program.steps.length, batch: { id: activeBatch.id, of: activeBatch.of } })
  }

  // Plan 19 (rulings 7, 10 and 11): the batch is over — its last row finished, or Stop left rows unrun.
  // One notice for all of it, one grant ended, one line on the recording.
  function finishBatch() {
    const batch = activeBatch
    activeBatch = null
    const lastRunId = batch.runIds[batch.runIds.length - 1]
    if (batch.notRun && batch.next < batch.of) {
      const last = runsImpl.get(lastRunId)
      if (last && last.batch) {
        last.batch.notRun = batch.notRun
        runsImpl.save(last)
      }
    }
    const artifacts = runsImpl.forBatch(batch.id)
    const report = replayPlanner.buildBatchReport({ batchId: batch.id, name: batch.name, of: batch.of, artifacts })
    const lastArtifact = artifacts[artifacts.length - 1]
    if (lastArtifact) lastReport = replayPlanner.buildReport(lastArtifact)
    drives.endGrant()
    const recording = batch.recording ? recordingsImpl.get(batch.recording.id) : null
    if (recording && recording.lastRun) {
      recordingsImpl.setLastRun(recording.id, {
        ...recording.lastRun, batch: { id: batch.id, of: batch.of, passed: report.passed, failed: report.failed }
      })
    }
    // Plan 20 (ruling 15): a folder run's last result goes on the folder (a folder deleted meanwhile is
    // skipped: setLastRun finds nothing), never on its recordings' lastRun.batch.
    if (batch.folder) {
      foldersImpl.setLastRun(batch.folder.id, {
        batchId: batch.id, at: lastArtifact ? lastArtifact.finishedAt : new Date(now()).toISOString(), of: batch.of, passed: report.passed, failed: report.failed
      })
    }
    const pending = artifacts.some((artifact) => replayPlanner.reviewables(artifact).length > 0)
    const notRunText = report.notRun
      ? ` ${report.notRun.rows.length} not run (${report.notRun.reason || 'stopped'}).`
      : ''
    const agentLines = batch.folder
      ? [
          ...report.rows.map((row) => `test ${row.row} (${row.recording}${row.recordingRows > 1 ? ` · row ${row.recordingRow}` : ''}): sidekick run --report ${row.runId}`),
          `The folder run: sidekick run --report ${batch.id}`,
          // Plan 21 ruling 6.
          `The folder run as one zip: sidekick run --download ${batch.id}`,
          ...(report.failed > 0 ? [`Investigate it: sidekick investigate --run ${batch.id}`] : [])
        ]
      : [
          ...report.rows.map((row) => `row ${row.row}: sidekick run --report ${row.runId}`),
          `The batch: sidekick run --report ${batch.id}`
        ]
    if (pending) {
      agentLines.push('Judge each note from the evidence in the artifact, then post verdicts with ' +
        '`sidekick run --review`. A note you cannot judge is `inconclusive`, never a pass.')
    }
    stateImpl.appendMessage(session, {
      role: 'run-notice',
      text: batch.folder
        ? `Folder "${batch.folder.name}" finished: ${report.passed} of ${batch.of} passed.${notRunText}`
        : `Run of "${batch.name}" finished: ${report.passed} of ${batch.of} rows passed.${notRunText}`,
      agentNote: agentLines.join('\n'),
      batch: report,
      queued: pending
    })
    persist()
    deliverToAgent()
    flushEvents()
  }

  // ---- routes -------------------------------------------------------------------------------

  async function route(req, res, url) {
    const { pathname, searchParams } = url

    if (req.method === 'OPTIONS') return send(res, 204, {})

    if (pathname === '/health') {
      return send(res, 200, {
        ok: true,
        name: 'sidekick',
        key: session.key, status: session.status, repoRoot: session.repoRoot,
        launcher: launcherAlive() ? 'attached' : 'absent',
        version: VERSION, pluginRoot: PLUGIN_ROOT,
        projectRoot: session.repoRoot, configHash: hashOf(sessionConfig),
        run: activeRun ? activeRun.runId : ''
      })
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      return send(res, 200, {
        key: session.key, status: session.status, cursor: session.seq,
        messages: session.messages, activity, driving: drives.activeAction(),
        control: controlState(),
        permission: permissionMode,
        settings: settingsState(),
        run: runState(),
        recording: stateImpl.recordingSummary(session),
        // Which user messages no agent has read yet. The panel renders a "pending" tag from this: a
        // message can sit here for minutes if nothing is polling, and without the tag that is
        // indistinguishable from an agent that read it and said nothing.
        queue: session.queue.slice(),
        // Hydrate-time only. It rides /api/state rather than /api/agent-events on purpose: the panel
        // applies it once per page load, so pushing it on every event would let a launch preference
        // fight a toggle the user made thirty seconds ago.
        panelCollapsed: session.panelCollapsed !== false,
        // The panel header's project name. Hydrate-only, like panelCollapsed.
        project: sessionConfig ? sessionConfig.name || '' : ''
      })
    }

    // `sidekick launch` posts the session it resolved. Same project: reconfigure in place, so an env
    // switch keeps the transcript. Another project: 409, and the launcher restarts the bridge, which
    // loads that project's own transcript.
    if (pathname === '/api/session-config') {
      if (req.method === 'GET') return send(res, 200, { config: sessionConfig, configHash: hashOf(sessionConfig) })
      if (req.method === 'POST') {
        const body = await readBody(req).catch(() => null)
        const problem = validateSessionConfig(body)
        if (problem) return send(res, 400, { error: problem })
        if (realOr(body.projectRoot) !== realOr(session.repoRoot)) {
          return send(res, 409, { error: `this bridge serves ${session.repoRoot}, not ${body.projectRoot}` })
        }
        sessionOrigins.configure({ origins: body.origins, assetOrigins: body.assetOrigins || [] })
        permissionMode = 'ask' // ruling 9: a launch (or a launcher re-posting after a restart) starts in Ask
        screenRecording = settingsStore.read({ file: settingsFile }).screenRecording
        const redactKeys = { dropKeys: (body.redact && body.redact.dropKeys) || [], maskKeys: (body.redact && body.redact.maskKeys) || [] }
        configureRedaction(redactKeys)
        sessionConfig = {
          projectRoot: session.repoRoot,
          name: String(body.name || ''),
          envName: String(body.envName || ''),
          url: body.url,
          ...sessionOrigins.snapshot(),
          export: {
            dir: (body.export && body.export.dir) || null,
            ...(body.export && body.export.template ? { template: body.export.template } : {}),
            quote: body.export && body.export.quote === 'double' ? 'double' : 'single'
          },
          redact: redactKeys,
          ...(body.replay ? { replay: { enabled: body.replay.enabled, recId: body.replay.recId } } : {}),
          // Plan 18 ruling 12: the project's extra words that make a run ask first.
          ...(Array.isArray(body.confirmWords) && body.confirmWords.length ? { confirmWords: body.confirmWords.map(String) } : {}),
          ...(body.local !== undefined ? { local: body.local } : {})
        }
        // Each launch records into its own folder and deletes earlier launches' (replay spec §5.5). The same
        // recId again is a launcher re-posting after a bridge restart: begin() keeps its folder and says so.
        try {
          if (body.replay && body.replay.enabled) {
            replayImpl.begin(body.replay.recId)
            // Ruling 15: a launch while off starts inside the gap. A re-post (same recId, the index kept) that
            // finds it on again closes one left open — nothing else would (final review M1).
            if (!screenRecording) openOffGap()
            else replayImpl.closeGaps('off in Settings', now())
          } else if (body.replay) replayImpl.removeAll()
        } catch (err) {
          log(`[bridge] screen recording unavailable: ${err.message}`)
        }
        return send(res, 200, { ok: true, configHash: hashOf(sessionConfig) })
      }
    }

    // How the panel opens on the next page load. Written by `--collapsed`/`--expanded` on either
    // skill; read by the panel exactly once, when it hydrates. GET so `sidekick panel` can report the
    // current setting without changing it.
    if (pathname === '/api/panel') {
      if (req.method === 'POST') {
        const body = await readBody(req)
        if (typeof body.collapsed !== 'boolean') {
          return send(res, 400, { error: 'panel needs { collapsed: true | false }' })
        }
        session.panelCollapsed = body.collapsed
        persist()
        return send(res, 200, { ok: true, collapsed: session.panelCollapsed })
      }
      if (req.method === 'GET') {
        return send(res, 200, { collapsed: session.panelCollapsed !== false })
      }
    }

    // The PostToolUse hook, once per tool call. Two rules make this safe to wire globally:
    //
    //  1. It is dropped unless a turn is actually in flight. The hook fires on *every* tool call in
    //     the session, including work that has nothing to do with this panel — narrating that would
    //     be both noise and a small privacy leak.
    //  2. It never fails. A hook that can error or hang would degrade every tool call the agent
    //     makes, so anything unparseable is a quiet 204 rather than a 400.
    if (pathname === '/api/activity' && req.method === 'POST') {
      if (session.status !== 'working') return send(res, 204, {})
      let body = {}
      try {
        body = await readBody(req)
      } catch {
        return send(res, 204, {})
      }
      if (!fromThisProject(body.cwd)) return send(res, 204, {})
      const tool = String(body.tool || '').slice(0, 40)
      if (!tool) return send(res, 204, {})
      const target = maskCards(String(body.target || '').slice(0, 120))
      // Redacted on the way IN, not on the way out — the opposite of the evidence bundle, and
      // deliberately so. A bundle is worth keeping raw because it is the record of what the page
      // actually held; an activity entry has no such value, and it now lands in state.json, so the
      // safe thing is for the unredacted form never to be written down at all.
      const detail = clampField(maskCards(redactText(body.detail)))
      const result = clampField(maskCards(redactText(body.result)))

      const last = activity[activity.length - 1]
      // `|| ''` matters: an entry with no detail omits the key entirely, and `undefined === ''` is
      // false — so without this, nothing ever coalesced for tools that send no detail.
      if (last && last.tool === tool && last.target === target && (last.detail || '') === detail) {
        // Three reads of the same file is one line with a count, not three identical lines. `detail`
        // joins the identity test: two Bash calls can share a 60-char target and be different
        // commands, and collapsing those would hide one of them entirely.
        last.count = (last.count || 1) + 1
        last.result = result // the newest outcome is the one worth showing
      } else {
        activity.push({ tool, target, count: 1, ...(detail ? { detail } : {}), ...(result ? { result } : {}) })
      }
      trimActivity()
      scheduleActivityFlush()
      return send(res, 204, {})
    }

    // Extension -> bridge: a human message, with whatever elements were attached.
    if (pathname === '/api/msg' && req.method === 'POST') {
      // Bigger than the default MAX_BODY_BYTES on purpose: an attached image's base64 form is
      // routinely past 2MB on its own. Applied unconditionally rather than only when images are
      // present — the same trade-off as MAX_RECORD_CHECKPOINT_BODY_BYTES, since the body has to be
      // read before anything in it can be inspected.
      let body
      try {
        body = await readBody(req, { maxBytes: chatImages.MAX_MSG_BODY_BYTES })
      } catch {
        return send(res, 400, { error: 'message body is not valid JSON' })
      }
      const text = String(body.text || '').trim()
      if (!text) return send(res, 400, { error: 'text is required' })
      if (session.status === 'ended') session.status = 'idle' // a new message revives the session

      // Where each pick came from, finished here: relative to this project, and React 19's frame mapped
      // through the dev server's maps. Bounded (3s for the whole message) — a slow map costs a raw URL,
      // never the message.
      const elements = await resolveElementSources(Array.isArray(body.elements) ? body.elements : [], {
        projectRoot: session.repoRoot, origins: sessionOrigins.settleOrigins()
      })

      // Decoded and validated before the message exists, the same discipline record/checkpoint uses
      // for its reference image: a bad upload must not silently become a chip with nothing behind
      // it. Unlike that route this never fails the whole message — a garbled paste is the user's
      // problem to retry, not a reason to drop text they already typed.
      const rawImages = Array.isArray(body.images) ? body.images.slice(0, chatImages.MAX_IMAGES_PER_MESSAGE) : []
      const decodedImages = []
      const droppedImages = Array.isArray(body.dropped) ? body.dropped.slice() : []
      rawImages.forEach((img, i) => {
        try {
          const decoded = chatImages.decodeChatImage(img && img.dataBase64)
          decodedImages.push({ n: i + 1, name: clipText(img && img.name, 120), ...decoded })
        } catch (err) {
          const label = (img && img.name) || `image ${i + 1}`
          droppedImages.push({ reason: `"${label}": ${err.message}` })
        }
      })

      // Plan 16a ruling 12: ids into this session's store, never paths. One that isn't there (cleared, or
      // never uploaded) is dropped with a reason, like an image; the text still goes.
      const attachedExports = []
      let droppedExports = 0
      for (const id of (Array.isArray(body.exports) ? body.exports : []).slice(0, chatExports.MAX_EXPORTS_PER_MESSAGE)) {
        const found = chatExports.get(session.key, id, chatExportsOpts)
        if (found) attachedExports.push({ id: found.id, filename: found.filename, kind: found.kind, title: found.title, bytes: found.bytes, ext: found.ext })
        else {
          droppedExports += 1
          droppedImages.push({ reason: `export ${clipText(String(id), 40)}: not attached (it may have been cleared)` })
        }
      }

      const message = stateImpl.appendMessage(session, {
        role: 'user',
        text,
        elements,
        exports: attachedExports,
        page: body.page || null,
        // No raw bytes on the message — same rule evidence bundles follow: the transcript keeps
        // identity only, the bytes live on disk under chat-images and are fetched by path.
        images: decodedImages.map(({ n, name, mime, ext }) => ({ n, name, mime, ext })),
        // Only 'only' is recognised — any other value (including a stale panel that predates this
        // field) behaves exactly as before, with the full context block rendered.
        contextMode: body.contextMode === 'only' ? 'only' : undefined
      })
      persist()

      // Written after the message exists, because the deterministic path is keyed by message id.
      // A write failure here does not take the message with it, same as evidence just below.
      decodedImages.forEach(({ n, buffer, ext }) => {
        try {
          chatImages.write(session.key, message.id, n, buffer, ext, chatImagesOpts)
        } catch (err) {
          log(`[sidekick] could not write chat image ${n} for ${message.id}: ${err.message}`)
        }
      })

      // The heavy half of the capture goes to disk, keyed by message id. Written before delivery, so
      // a poll parked right now still renders from the same bundle every later read will see.
      let evidencePath = null
      try {
        evidencePath = evidence.write(session.key, message.id, {
          ts: message.ts,
          text,
          page: body.page || null,
          elements,
          runtime: body.runtime || {},
          dropped: droppedImages
        }, evidenceOpts)
      } catch (err) {
        // Losing the evidence must not lose the message: the transcript still has enough to act on.
        log(`[sidekick] could not write evidence for ${message.id}: ${err.message}`)
      }

      // The bytes are already held in the launcher's memory from pick time; this gives them a
      // filename. Unconditional on purpose: a heuristic deciding which picks are "visual enough"
      // would make availability depend on wording, and leave the agent explaining why a screenshot
      // it was offered does not exist.
      elements.forEach((el, i) => {
        if (!el || !el.pickId) return
        enqueueControl({
          type: 'persist',
          pickId: String(el.pickId),
          messageId: message.id,
          el: i + 1,
          out: evidence.screenshotPathFor(session.key, message.id, i + 1, evidenceOpts)
        })
      })

      log(`[sidekick] queued message ${message.id} (${elements.length} element(s), ${decodedImages.length} image(s))`)
      deliverToAgent()
      return send(res, 200, {
        id: message.id,
        seq: message.seq,
        status: session.status,
        evidence: evidencePath,
        images: decodedImages.length,
        // Client-side validation should catch most of these before upload; this is the backstop, and
        // the panel surfaces it so a silently-dropped paste doesn't look like it just went nowhere.
        droppedImages: droppedImages.length - droppedExports,
        droppedExports
      })
    }

    // Panel -> bridge (Plan 16a): a Sidekick export attached in the composer. Its own route, because the
    // message route is sized for four 6 MB images and a session export can be 32 MB (48 MB as base64).
    if (pathname === '/api/chat-export' && req.method === 'POST') {
      let body
      try {
        body = await readBody(req, { maxBytes: chatExports.MAX_EXPORT_BODY_BYTES })
      } catch (err) {
        if (err.message === 'body too large') return send(res, 400, { ok: false, reason: 'the file is larger than 32 MB — give Claude its path in the terminal instead' })
        return send(res, 400, { ok: false, reason: 'an attached export is { filename, base64 }' })
      }
      if (!body || typeof body.base64 !== 'string') return send(res, 400, { ok: false, reason: 'an attached export is { filename, base64 }' })
      try {
        const saved = chatExports.save(session.key, body.filename, Buffer.from(body.base64, 'base64'), chatExportsOpts)
        return send(res, 200, { ok: true, ...saved })
      } catch (err) {
        return send(res, 400, { ok: false, reason: err.message })
      }
    }

    // Extension -> bridge: parked until the agent replies, posts a note, or changes status.
    if (pathname === '/api/agent-events' && req.method === 'GET') {
      const cursor = Number(searchParams.get('cursor') || 0)
      const pending = stateImpl.eventsSince(session, cursor)
      // `activity` rides every one of these, including the empty 25s timeout. The panel replaces its
      // whole feed from whatever arrives, so a response that merely *omits* activity reads as "there
      // is none" and blanks the log — which is what made the milestones vanish and come back on a
      // 25-second cycle, exactly the interval of this poll.
      if (pending.length) {
        return send(res, 200, {
          status: session.status,
          cursor: session.seq,
          events: pending,
          activity,
          driving: drives.activeAction(),
          control: controlState(),
          permission: permissionMode,
          settings: settingsState(),
          run: runState(),
          recording: stateImpl.recordingSummary(session),
          queue: session.queue.slice()
        })
      }
      const parked = { res, cursor }
      parked.timer = setTimeout(() => {
        const idx = parkedEvents.indexOf(parked)
        if (idx !== -1) parkedEvents.splice(idx, 1)
        send(res, 200, {
          status: session.status,
          cursor: session.seq,
          events: [],
          activity,
          driving: drives.activeAction(),
          control: controlState(),
          permission: permissionMode,
          settings: settingsState(),
          run: runState(),
          recording: stateImpl.recordingSummary(session),
          // The 25s timeout path. Same rule as `activity`: a response that merely omits the field
          // would read as "the queue is empty" to a panel that replaces its copy from every response,
          // so a pending tag would blink out on the poll interval and back in on the next real event.
          queue: session.queue.slice()
        })
      }, eventPollTimeoutMs)
      park(parkedEvents, parked)
      return undefined
    }

    // Extension -> bridge: the user just picked something. Fired before the message exists, because
    // this is the only moment the panel is already hidden and the page still looks the way it did
    // when they pointed at it. Answered immediately; the capture happens out of band, and the bytes
    // wait in the launcher's memory until a message id gives them a filename.
    if (pathname === '/api/precapture' && req.method === 'POST') {
      let body = {}
      try {
        body = await readBody(req)
      } catch {
        return send(res, 202, { queued: false }) // a malformed pick must not break the click
      }
      if (body.pickId) enqueueControl({ type: 'capture', pickId: String(body.pickId) })
      return send(res, 202, { queued: Boolean(body.pickId) })
    }

    // Launcher -> bridge: parked until there is something to capture.
    if (pathname === '/api/control' && req.method === 'GET') {
      launcherSeenAt = now()
      // The launcher knows which account the browser is signed in as and the panel does not. Stamped
      // onto recordings so an exported spec's header can say which user it was recorded as.
      const account = searchParams.get('account')
      if (account && session.account !== account) {
        session.account = account
        persist()
      }
      if (controlQueue.length) return send(res, 200, { commands: controlQueue.splice(0) })
      const parked = { res }
      parked.timer = setTimeout(() => {
        const idx = parkedControls.indexOf(parked)
        if (idx !== -1) parkedControls.splice(idx, 1)
        send(res, 200, { commands: [] })
      }, eventPollTimeoutMs)
      park(parkedControls, parked)
      return undefined
    }

    // Launcher -> bridge: how a capture went. Only failures carry information the agent needs, but
    // successes are recorded too so a pull can tell "not captured" from "not attempted".
    //
    // A run's result is the whole run, bodies included, so it reads up to its own ceiling, not the 2 MB
    // default: at 2 MB a run with a long activity history was dropped with a 204 and hung "in progress"
    // (HAR spec §5.0). Over the ceiling the body is never read, so the ids come from the query string,
    // and that run or drive fails with a reason instead of waiting forever.
    if (pathname === '/api/control/result' && req.method === 'POST') {
      let body = {}
      try {
        body = await readBody(req, { maxBytes: maxResultBytes })
      } catch (err) {
        if (err && err.message === 'body too large') {
          const length = Number(req.headers['content-length'])
          const mb = length > 0 ? String(Math.round(length / 1024 / 1024)) : `>${Math.round(maxResultBytes / 1024 / 1024)}`
          const reason = `result too large: ${mb} MB`
          const runId = searchParams.get('runId')
          const driveId = searchParams.get('driveId')
          if (runId) finishRun(runId, { ok: false, reason })
          if (driveId) {
            drives.resolve(driveId, { ok: false, reason })
            flushEvents()
          }
        }
        return send(res, 204, {}) // telemetry must never fail the launcher's loop
      }
      // A replay result is a whole run, not one action — it does not belong to a parked agent request.
      if (body.runId) {
        // The launcher is there: it just posted this. It re-polls right after, for a batch's next row.
        launcherSeenAt = now()
        finishRun(String(body.runId), body)
        return send(res, 204, {})
      }
      // A drive result belongs to a parked agent request, not to the screenshot bookkeeping.
      if (body.driveId) {
        drives.resolve(String(body.driveId), {
          ok: Boolean(body.ok),
          value: body.value,
          reason: String(body.reason || '')
        })
        // The drive is over, so the banner must come down now rather than on the next event to
        // happen along — which, once the agent stops driving, could be 25s of parked poll away.
        flushEvents()
        return send(res, 204, {})
      }
      if (body.messageId) {
        rememberOutcome(`${body.messageId}#${Number(body.el) || 1}`, {
          ok: Boolean(body.ok), reason: String(body.reason || ''), at: now()
        })
      }
      return send(res, 204, {})
    }

    // Agent -> bridge: do something in the browser and tell me what happened. Unlike /api/precapture
    // this parks until the launcher answers, because the answer IS the point.
    if (pathname === '/api/drive' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const action = String(body.action || '')
      if (!DRIVE_ACTIONS.includes(action)) {
        return send(res, 400, { ok: false, reason: `unknown action "${action}"` })
      }
      const payload = {}
      for (const key of DRIVE_STRING_FIELDS) {
        if (body[key] !== undefined) payload[key] = String(body[key])
      }
      if (body.checked !== undefined) payload.checked = Boolean(body.checked)
      if (body.state === false) payload.state = false
      if (action === 'batch') {
        // Validated before consent: the user must never be asked to allow steps that cannot run.
        const checked = batch.validateSteps(body.steps)
        if (!checked.ok) return send(res, 400, { ok: false, reason: checked.reason })
        payload.steps = checked.steps
      }
      const navigates = action === 'navigate' || (action === 'batch' && payload.steps.some((s) => s.verb === 'navigate'))
      if (navigates && !sessionConfig) return send(res, 409, { ok: false, reason: NO_SESSION })
      const gated = action === 'batch' ? batch.needsConsent(payload.steps) : NEEDS_CONSENT.includes(action)
      const { driveId, command } = drives.open(action, payload, action === 'batch' ? { ttlMs: BATCH_DRIVE_TTL_MS } : {})

      // A live control grant is the card, already answered. So is Auto (Plan 17): the card is written
      // answered, as a log line, and the action goes straight to the launcher.
      if (gated && !drives.grantLive() && permissionMode === 'auto') {
        stateImpl.appendConsent(session, { driveId, action, description: consentText(action, payload, body.description), decision: 'auto' })
        persist()
      }
      if (gated && (drives.grantLive() || permissionMode === 'auto')) {
        drives.markActive(driveId, action)
        enqueueControl(command)
        flushEvents()
        const granted = await drives.pending(driveId)
        return send(res, 200, granted)
      }

      if (gated) {
        // The user is told what will happen before it happens, in the panel, in words the agent
        // wrote. Nothing is queued for the launcher until they say yes.
        pendingCommands.set(driveId, command)
        stateImpl.appendConsent(session, {
          driveId,
          action,
          description: consentText(action, payload, body.description)
        })
        persist()
        flushEvents()
      } else {
        enqueueControl(command)
      }
      const result = await drives.pending(driveId)
      return send(res, 200, result)
    }

    // Panel -> bridge (Plan 17): the Settings view. A change is saved, recorded as a gap in this launch's
    // screen recording, and sent to the launcher, which flags every page it opens from now on.
    if (pathname === '/api/settings') {
      if (req.method === 'GET') return send(res, 200, { ok: true, settings: settingsState(), locked: settingsLocked() })
      if (req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}))
        if (typeof (body && body.screenRecording) !== 'boolean') return send(res, 400, { ok: false, reason: 'screenRecording is true or false' })
        const locked = settingsLocked().screenRecording
        if (locked && body.screenRecording !== screenRecording) return send(res, 409, { ok: false, reason: locked })
        try {
          screenRecording = settingsStore.write({ screenRecording: body.screenRecording }, { file: settingsFile }).screenRecording
        } catch (err) {
          return send(res, 500, { ok: false, reason: `the settings file could not be written: ${err.message}` })
        }
        try {
          if (screenRecording) replayImpl.closeGaps('off in Settings', now())
          else openOffGap()
        } catch (err) {
          log(`[bridge] the screen recording's gap was not kept: ${err.message}`)
        }
        enqueueControl({ type: 'replay-setting', enabled: screenRecording })
        flushEvents()
        return send(res, 200, { ok: true, settings: settingsState(), locked: settingsLocked() })
      }
    }

    // Panel -> bridge (Plan 17): the composer's Auto/Ask select. Never answers a card that is already
    // open (ruling 10): only requests that arrive after the switch see the new mode.
    if (pathname === '/api/permission' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      if (body.mode !== 'ask' && body.mode !== 'auto') return send(res, 400, { ok: false, reason: 'mode is ask or auto' })
      permissionMode = body.mode
      flushEvents()
      return send(res, 200, { ok: true, permission: permissionMode })
    }

    // Agent -> bridge: ask once, for a run of actions rather than a single one. Also the route the
    // panel's Stop button posts to, with `{ end: true }` — one door in and out of the grant, so a
    // revoke cannot take a different path from the thing it is revoking.
    if (pathname === '/api/control-session' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      if (body.end) {
        // Plan 19 ruling 8: Stop stops the run — the launcher hears it on its next progress post — and,
        // in a batch, every row after it.
        if (activeRun) activeRun.stopped = true
        if (activeBatch) activeBatch.stopped = true
        const ended = drives.endGrant()
        if (ended) flushEvents() // the panel re-expands and the banner comes down
        return send(res, 200, { ok: true, ended })
      }
      const why = String(body.why || '').trim()
      if (!why) return send(res, 400, { ok: false, reason: 'why is required — it is the consent card' })

      // Plan 17: in Auto the grant opens at once, with the card written answered and nothing parked.
      if (permissionMode === 'auto') {
        const { driveId } = drives.open('control', {})
        stateImpl.appendConsent(session, { driveId, action: 'control', description: why, decision: 'auto' })
        const grant = drives.openGrant(now(), why)
        drives.resolve(driveId, { ok: true, grantId: grant.id, why: grant.why })
        persist()
        flushEvents()
        return send(res, 200, { ok: true, grantId: grant.id, why: grant.why, auto: true })
      }

      // Rides the ordinary consent plumbing: same card message, same "a decision is final" rule,
      // same parked promise. Only the allow branch below diverges.
      const { driveId } = drives.open('control', {})
      stateImpl.appendConsent(session, { driveId, action: 'control', description: why })
      pendingCommands.set(driveId, { type: 'grant', action: 'control', why })
      persist()
      flushEvents()
      const result = await drives.pending(driveId)
      return send(res, 200, result)
    }

    // Panel -> bridge: the user pressed Allow or Deny.
    if (pathname === '/api/drive/consent' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const driveId = String(body.driveId || '')
      const allowed = Boolean(body.allowed)
      // An expired card's action is gone; answering it must do nothing, and say why.
      const expiredCard = session.messages.find((m) => m.role === 'consent' && m.driveId === driveId && m.decision === 'expired')
      if (expiredCard) return send(res, 410, { ok: false, reason: 'this card expired — its action no longer runs' })
      const { found } = stateImpl.resolveConsent(session, driveId, allowed)
      if (!found) return send(res, 404, { ok: false })
      persist()
      flushEvents() // the card re-renders as Allowed/Declined, so it cannot be answered twice
      const command = pendingCommands.get(driveId)
      pendingCommands.delete(driveId)
      // A grant is permission, not work: nothing goes to the launcher, and the answer the agent has
      // been parked on is the grant itself.
      if (allowed && command && command.type === 'grant') {
        const grant = drives.openGrant(now(), command.why)
        flushEvents() // collapse the panel and raise the banner before the first action lands
        drives.resolve(driveId, { ok: true, grantId: grant.id, why: grant.why })
        return send(res, 200, { ok: true })
      }
      if (allowed && command) {
        // Order matters: mark first, then flush, or the panel's next event carries `driving: null`
        // and the banner does not appear until the following one — which for a click that finishes
        // in 300ms is never.
        drives.markActive(driveId, command.action)
        enqueueControl(command)
        flushEvents()
      } else {
        drives.resolve(driveId, {
          ok: false,
          denied: true,
          reason: 'the user declined this action in the panel'
        })
      }
      return send(res, 200, { ok: true })
    }

    // ---- recording -----------------------------------------------------------------------------
    //
    // The in-flight recording lives on the session, not in the panel: a recorded `navigate` reloads
    // the document and destroys panel.js along with its memory. Every route below flushes events, so
    // the floating bar's counts come from the bridge rather than from anything the panel remembers.

    if (pathname === '/api/record/start' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      // Origin-relative (spec §7.8). A start page off the session origins cannot happen — the panel only
      // runs on them — but if one did, it is kept as given rather than guessed into a path.
      const split = sessionOrigins.splitSessionUrl(body.startUrl)
      stateImpl.startRecording(session, {
        startUrl: split ? split.path : String(body.startUrl || ''),
        startOrigin: split ? split.index : null,
        viewport: body.viewport || null,
        lang: String(body.lang || ''),
        recordedAs: String(body.recordedAs || '')
      })
      persist()
      flushEvents()
      return send(res, 200, { ok: true, recording: stateImpl.recordingSummary(session) })
    }

    if (pathname === '/api/record/step' && req.method === 'POST') {
      let body
      try {
        body = await readBody(req)
      } catch {
        return send(res, 400, { ok: false, reason: 'step body is not valid JSON' })
      }
      const step = normaliseStep(body)
      if (!step) {
        return send(res, 400, { ok: false, reason: `unknown verb "${body && body.verb}" — one of ${RECORD_VERBS.join(', ')}` })
      }
      // Plan 18 ruling 6: where in a repeated list the step acted, kept while recording only (stop strips
      // it), so the save card can still make the step item-targeted once the page has moved on.
      if (['click', 'fill', 'select'].includes(step.verb) && body.listHint) {
        const hint = rules.normaliseListHint(body.listHint)
        if (hint) step.listHint = hint
      }
      // D4: the load the recorder re-attached after is stored like a start URL (spec §7.8) — a path and
      // the origin's position — so the recording replays on another env (Plan 4 ruling 8).
      if (step.verb === 'navigate' && step.cause === 'load') {
        const split = sessionOrigins.splitSessionUrl(step.url)
        if (split) {
          step.url = split.path
          step.originIndex = split.index
        }
      }
      // `t` (Plan 10 ruling 4): when the step happened, so a capture added later can tell which step had
      // started before its API call. The page's own event time (`wallTs`) when it is plausible: a click
      // arrives here after a port, a worker and a fetch, while the request it caused started at the
      // click. Stripped when the recording is saved.
      const received = now()
      const wallTs = Number(body && body.wallTs)
      const happened = stepTime(wallTs, received)
      const result = stateImpl.appendStep(session, { ...step, t: happened })
      if (!result.ok) {
        return send(res, 409, { ok: false, reason: result.reason, capped: Boolean(result.capped) })
      }
      persist()
      flushEvents()
      return send(res, 200, { ok: true, n: result.step.n, recording: stateImpl.recordingSummary(session) })
    }

    // What the user did while using the app, recording or not (Plan 13, HAR spec §3.5), for the session's
    // HAR. The same normalising and dating as a recorded step, but it never touches the recording, and the
    // ring keeps a label, never a typed value (ruling 6).
    if (pathname === '/api/session/action' && req.method === 'POST') {
      let body
      try {
        body = await readBody(req)
      } catch {
        return send(res, 400, { ok: false, reason: 'action body is not valid JSON' })
      }
      const step = normaliseStep(body)
      if (!step) return send(res, 400, { ok: false, reason: `unknown verb "${body && body.verb}"` })
      sessionActionSeq += 1
      sessionActions.push({
        n: sessionActionSeq, verb: step.verb, label: har.actionLabel(step), at: stepTime(Number(body && body.wallTs), now()),
        ...(step.url ? { url: step.url } : {})
      })
      if (sessionActions.length > SESSION_ACTIONS_MAX) sessionActions.splice(0, sessionActions.length - SESSION_ACTIONS_MAX)
      return send(res, 200, { ok: true })
    }

    // A variable (spec §4): a value read from the page or from an API response, as a step of its own.
    if (pathname === '/api/record/capture' && req.method === 'POST') {
      let body
      try {
        body = await readBody(req)
      } catch {
        return send(res, 400, { ok: false, reason: 'capture body is not valid JSON' })
      }
      if (!session.recording) return send(res, 409, { ok: false, reason: 'not recording' })
      const captured = rules.normaliseCapture(body, { steps: session.recording.steps, inputs: session.recording.inputs || [] })
      if (!captured.ok) return send(res, 400, { ok: false, reason: captured.reason })
      const result = stateImpl.appendStep(session, { ...captured.step, t: now() })
      if (!result.ok) {
        return send(res, 409, { ok: false, reason: result.reason, capped: Boolean(result.capped) })
      }
      persist()
      flushEvents()
      return send(res, 200, { ok: true, n: result.step.n, recording: stateImpl.recordingSummary(session) })
    }

    // The API picker's two reads (spec §6, Plan 10 ruling 7). The launcher holds the session's calls, so
    // these travel as drive commands — but not through /api/drive: the agent can't name these actions,
    // nothing is consented to, and no "controlling the browser" banner goes up for a read.
    if ((pathname === '/api/record/calls' || pathname === '/api/record/call') && req.method === 'GET') {
      if (activeRun) return send(res, 409, { ok: false, reason: 'a run is in progress — the call list is back when it ends' })
      if (!launcherAlive()) {
        return send(res, 503, { ok: false, reason: 'no launcher — the API picker needs a browser started by sidekick launch' })
      }
      const listing = pathname === '/api/record/calls'
      const { driveId, command } = drives.open(listing ? 'calls-list' : 'calls-body',
        listing ? {} : { id: String(url.searchParams.get('id') || '') })
      enqueueControl(command)
      flushEvents()
      const result = await drives.pending(driveId)
      if (!result.ok) return send(res, 200, { ok: false, reason: result.reason || 'the launcher could not read the calls' })
      if (!listing) {
        const value = result.value || {}
        return send(res, 200, { ok: true, text: String(value.text == null ? '' : value.text), truncated: Boolean(value.truncated) })
      }
      const calls = (result.value && Array.isArray(result.value.calls)) ? result.value.calls : []
      return send(res, 200, {
        ok: true,
        calls: calls.map((entry) => {
          const tell = callMatch.distinguishingParams(calls, entry)
          return {
            ...entry,
            label: callMatch.label(entry),
            // A param that looks personal (a phone number, an email) is never ticked for the user: it would tie the
            // variable to this account, and it would be a literal in an exported spec.
            params: (entry.params || []).map((p) => ({
              name: p.name, value: p.value,
              on: tell.includes(p.name) && !looksSecret(String(p.name).split('.').pop(), p.value)
            }))
          }
        })
      })
    }

    // Plan 11: how the page's cards pair with an array variable (spec §7.1 step 3). The array is read from
    // the launcher's session log, here, so the answer carries counts and field names, never item values
    // (ruling 14). Panel-only, like the call list: the agent can't name `calls-latest`.
    if (pathname === '/api/record/pairing' && req.method === 'POST') {
      if (activeRun) return send(res, 409, { ok: false, reason: 'a run is in progress — pairing is back when it ends' })
      let body
      try {
        body = await readBody(req)
      } catch {
        return send(res, 400, { ok: false, reason: 'pairing body is not valid JSON' })
      }
      if (!session.recording) return send(res, 409, { ok: false, reason: 'not recording' })
      const name = String((body && body.name) || '')
      const capture = session.recording.steps.find((step) => step.verb === 'capture' && step.name === name)
      if (!capture) return send(res, 400, { ok: false, reason: `${name || '(no name)'} is not a variable in this recording` })
      if (!capture.source || capture.source.kind !== 'api') return send(res, 400, { ok: false, reason: 'a page variable isn\'t a list — pick a variable captured from an API array' })
      if (!launcherAlive()) {
        return send(res, 503, { ok: false, reason: 'no launcher — pairing needs a browser started by sidekick launch' })
      }
      const cardTexts = (Array.isArray(body.cardTexts) ? body.cardTexts : []).slice(0, pairing.MAX_CARDS)
        .map((text) => String(text == null ? '' : text).slice(0, pairing.MAX_CARD_TEXT))
      const { driveId, command } = drives.open('calls-latest', { match: capture.source.match })
      enqueueControl(command)
      flushEvents()
      const result = await drives.pending(driveId)
      if (!result.ok) return send(res, 200, { ok: false, reason: result.reason || 'the launcher could not read the response' })
      const label = callMatch.label(capture.source.match)
      const value = result.value || {}
      if (value.bodySkipped || value.truncated) return send(res, 400, { ok: false, reason: `the latest ${label} response wasn't kept whole, so its list can't be read` })
      let json
      try {
        json = JSON.parse(String(value.text == null ? '' : value.text))
      } catch {
        return send(res, 400, { ok: false, reason: `the latest ${label} response isn't JSON` })
      }
      const found = readPath(json, capture.source.field)
      const items = !found.found || found.value === null ? [] : found.value
      if (!Array.isArray(items)) return send(res, 400, { ok: false, reason: `${name} isn't a list in the latest ${label} response` })
      const fields = Array.isArray(capture.itemFields) ? capture.itemFields : pairing.fieldsOf(items)
      // Card attributes (Plan 12) are scored and dropped, like the texts: only names and counts go back.
      const cardAttrs = pairing.cleanCardAttrs(body.cardAttrs)
      const suggestion = pairing.suggest(cardTexts, items, fields, cardAttrs)
      return send(res, 200, { ok: true, itemCount: items.length, best: suggestion.best, fields: suggestion.fields })
    }

    // Plan 18 ruling 7: the forms' live check. Which of the rows the recorder stored with step `n` the
    // current choice picks (I3), so Save can insist on exactly one. A variable's value is the launcher's
    // latest response for its call (ruling 8), as pairing reads it; when that can't be had the answer is
    // "not verified", and Save is allowed with a warning (spec §5.2).
    if (pathname === '/api/record/match' && req.method === 'POST') {
      if (activeRun) return send(res, 409, { ok: false, reason: 'a run is in progress — the check is back when it ends' })
      let body
      try {
        body = await readBody(req)
      } catch {
        return send(res, 400, { ok: false, reason: 'match body is not valid JSON' })
      }
      const recording = session.recording
      if (!recording) return send(res, 409, { ok: false, reason: 'not recording' })
      const step = recording.steps.find((s) => s.n === Number(body && body.n))
      if (!step) return send(res, 409, { ok: false, reason: `no step ${body && body.n}` })
      const hint = step.listHint
      if (!hint || !hint.levels.length) return send(res, 409, { ok: false, reason: 'that step wasn\'t recorded inside a list' })
      const level = hint.levels[Number.isInteger(body.level) && hint.levels[body.level] ? body.level : hint.level]
      const rawKey = body.key || {}
      if (rawKey.by === 'attr' && !pairing.isPairAttr(String(rawKey.attr || ''))) return send(res, 400, { ok: false, reason: 'rows match on their text, id or a data-* attribute' })
      const key = rawKey.by === 'attr' ? { by: 'attr', attr: String(rawKey.attr) } : { by: 'text' }
      const rows = level.rows.map((row) => ({ text: row.lines.join('\n'), lines: row.lines, attr: key.by === 'attr' ? row.attrs[key.attr] || '' : '' }))
      const total = rows.length
      const unverified = (reason) => send(res, 200, { ok: true, verified: false, reason, total })
      // Final review I2: a row whose text the recorder had to cut can hide a match (or fake one), so a text
      // check over it isn't vouched for; replay reads the full text.
      const cut = key.by === 'text' && level.rows.some((row) => row.clipped)
      const answer = (value) => {
        if (cut) return unverified('a row\'s text was cut short while recording, so this can\'t be checked here — replay reads the full text')
        const r = skMatchRow(rows, key, value)
        return send(res, 200, { ok: true, count: r.count, total: r.total, index: r.index, how: r.how, value: redactText(String(value == null ? '' : value)), verified: true })
      }
      const match = body.match || {}
      if (!match.var) return answer(body.value)
      const inputNames = new Set((recording.inputs || []).map((input) => input.name))
      const secretNames = new Set((recording.inputs || []).filter((input) => input.secret).map((input) => input.name))
      const checked = rules.normaliseValueMatch(match, { steps: recording.steps, n: step.n, inputNames, secretNames })
      if (checked.reason) return send(res, 400, { ok: false, reason: checked.reason })
      const capture = rules.variablesBefore(recording.steps, step.n).get(checked.out.var)
      if (!capture.source || capture.source.kind !== 'api') return unverified(`${capture.name} is read from the page when the run gets there`)
      if (!launcherAlive()) return unverified('no launcher to read the response from')
      const { driveId, command } = drives.open('calls-latest', { match: capture.source.match })
      enqueueControl(command)
      flushEvents()
      const result = await drives.pending(driveId)
      const label = callMatch.label(capture.source.match)
      if (!result.ok) return unverified(result.reason || 'the launcher could not read the response')
      const value = result.value || {}
      if (value.bodySkipped || value.truncated) return unverified(`the latest ${label} response wasn't kept whole`)
      let json
      try {
        json = JSON.parse(String(value.text == null ? '' : value.text))
      } catch {
        return unverified(`the latest ${label} response isn't JSON`)
      }
      const found = readPath(json, capture.source.field)
      if (!found.found) return unverified(`${capture.name} isn't in the latest ${label} response`)
      if (!checked.out.field) return answer(found.value)
      if (!Array.isArray(found.value)) return unverified(`${capture.name} isn't a list in the latest ${label} response`)
      // A `where` test that names an input reads its default here, as a run with no --var would.
      const vars = new Map((recording.inputs || []).map((input) => [input.name, { status: 'ok', value: input.default }]))
      const picked = conditions.firstWhere(found.value, checked.out.where || [], vars)
      if (picked.failure) return unverified(picked.failure)
      if (picked.index === null) {
        const why = `${capture.name}: no item where ${conditions.describeWhere(checked.out.where) || 'anything'}`
        return send(res, 200, { ok: true, count: 0, total, index: null, how: null, verified: true, reason: why })
      }
      const field = readPath(found.value[picked.index], checked.out.field)
      if (!field.found) {
        return send(res, 200, { ok: true, count: 0, total, index: null, how: null, verified: true, reason: `${capture.name}[${picked.index}] has no ${checked.out.field}` })
      }
      return answer(field.value)
    }

    if (pathname === '/api/record/checkpoint' && req.method === 'POST') {
      let body
      try {
        body = await readBody(req, { maxBytes: MAX_RECORD_CHECKPOINT_BODY_BYTES })
      } catch {
        return send(res, 400, { ok: false, reason: 'checkpoint body is not valid JSON' })
      }
      // A body with a `then` list is a rule checkpoint (Plan 10 ruling 1); anything else is the legacy
      // shape, normalised exactly as it always was.
      const isRule = Array.isArray(body && body.then)
      const inFlightSteps = session.recording ? session.recording.steps : []
      const editing = isRule && body.n ? inFlightSteps.find((step) => step.n === Number(body.n)) : null
      if (isRule && body.n && !(editing && editing.verb === 'checkpoint')) {
        return send(res, 409, { ok: false, reason: `step ${body.n} is not a checkpoint` })
      }
      let checkpoint
      if (isRule) {
        const ruled = rules.normaliseRuleCheckpoint(body, {
          steps: inFlightSteps, n: editing ? editing.n : inFlightSteps.length + 1,
          inputs: (session.recording && session.recording.inputs) || []
        })
        if (!ruled.ok) return send(res, 400, { ok: false, reason: ruled.reason })
        checkpoint = ruled.step
      } else {
        checkpoint = normaliseCheckpoint(body)
      }
      // Decoded and validated before either step call: a bad upload must fail the save outright,
      // never land as a flag with nothing behind it.
      let imageBuffer = null
      if (body.referenceImage) {
        try {
          imageBuffer = decodeReferenceImage(body.referenceImage)
        } catch (err) {
          return send(res, 400, { ok: false, reason: err.message })
        }
        checkpoint.referenceImage = true
      } else if (body.removeReferenceImage) {
        // Explicit, not just "field absent" — updateStep merges onto the existing step, so omitting
        // the key here would leave a previously-attached image in place instead of clearing it.
        checkpoint.referenceImage = false
      }
      // An `n` means the user chose an existing check to correct. Without one this appends, so an
      // element can carry several checks taken at different points in the flow — which is the default.
      // A rule checkpoint is replaced whole, so an image it already had is carried over unless removed.
      if (editing && editing.referenceImage && checkpoint.referenceImage === undefined) checkpoint.referenceImage = true
      let result
      if (editing) result = stateImpl.replaceStep(session, body.n, checkpoint)
      else if (body.n) result = stateImpl.updateStep(session, body.n, checkpoint)
      else result = stateImpl.appendStep(session, { ...checkpoint, t: now() })
      if (!result.ok) {
        return send(res, 409, { ok: false, reason: result.reason, capped: Boolean(result.capped) })
      }
      if (imageBuffer) {
        pendingReferenceImages.set(result.step.n, imageBuffer)
      } else if (body.removeReferenceImage) {
        pendingReferenceImages.delete(result.step.n)
      }
      persist()
      flushEvents()
      return send(res, 200, {
        ok: true, n: result.step.n, recording: stateImpl.recordingSummary(session)
      })
    }

    // Plan 18 ruling 7: a step becomes item-targeted ("the + in the row whose text matches todo") or takes
    // its value from an input. Both ways in, the bar's {x} Input and the save card's {x} which …?, end here.
    // An input named for the first time is added; one that exists keeps its default.
    if (pathname === '/api/record/target' && req.method === 'POST') {
      let body
      try {
        body = await readBody(req)
      } catch {
        return send(res, 400, { ok: false, reason: 'target body is not valid JSON' })
      }
      const recording = session.recording
      if (!recording) return send(res, 409, { ok: false, reason: 'not recording' })
      const step = recording.steps.find((s) => s.n === Number(body && body.n))
      if (!step) return send(res, 409, { ok: false, reason: `no step ${body && body.n}` })
      const wantsItem = Boolean(body.item)
      const wantsValue = Boolean(body.valueFrom)
      if (wantsItem === wantsValue) return send(res, 400, { ok: false, reason: 'say what the step acts on (item) or where its value comes from (valueFrom)' })
      if (wantsItem && !['click', 'fill', 'select'].includes(step.verb)) return send(res, 400, { ok: false, reason: `step ${step.n} is a ${step.verb}, not a click, fill or select` })
      if (wantsValue && !['fill', 'select'].includes(step.verb)) return send(res, 400, { ok: false, reason: `only a fill or a select takes its value from an input — step ${step.n} is a ${step.verb}` })
      const inputs = recording.inputs || []
      let added = null
      if (body.input) {
        const name = String(body.input.name == null ? '' : body.input.name).trim()
        if (!inputs.some((input) => input.name === name)) {
          // A secret fill's input is secret, and its default is the literal typed (§5.3).
          const secretFill = wantsValue && step.verb === 'fill' && step.secret === true
          const raw = secretFill ? { name, default: step.value, secret: true } : body.input
          const taken = new Set([...rules.variablesBefore(recording.steps, Infinity).keys(), ...inputs.map((input) => input.name)])
          const made = inputsLib.normaliseInput(raw, { taken, inputs })
          if (!made.ok) return send(res, 400, { ok: false, reason: made.reason })
          added = made.input
        }
      }
      const inputNames = new Set([...inputs.map((input) => input.name), ...(added ? [added.name] : [])])
      const secretNames = new Set([...inputs, ...(added ? [added] : [])].filter((input) => input.secret).map((input) => input.name))
      const ctx = { steps: recording.steps, n: step.n, inputNames, secretNames, allowSecret: wantsValue && step.verb === 'fill' }
      const r = wantsItem ? rules.normaliseItemTarget(body.item, ctx) : rules.normaliseValueMatch(body.valueFrom, ctx)
      if (r.reason) return send(res, 400, { ok: false, reason: r.reason })
      if (added) stateImpl.addInput(session, added)
      const result = stateImpl.setStepTarget(session, step.n, wantsItem ? { item: r.out } : { valueFrom: r.out })
      if (!result.ok) return send(res, 409, { ok: false, reason: result.reason })
      persist()
      flushEvents()
      return send(res, 200, { ok: true, n: step.n, inputs: session.recording.inputs, recording: stateImpl.recordingSummary(session) })
    }

    if (pathname === '/api/record/step/delete' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const deletedN = Number(body.n)
      // A variable a later checkpoint reads can't go first (ruling 13): the checkpoint would be left
      // naming nothing. The user removes the check, then the variable.
      const doomed = session.recording && session.recording.steps.find((step) => step.n === deletedN)
      if (doomed && doomed.verb === 'capture') {
        // Plan 18: an item-targeted or valueFrom step that reads it counts too.
        const users = rules.usersOf(session.recording.steps, doomed.name)
        if (users.length) {
          return send(res, 409, { ok: false, reason: `${doomed.name} is used by check #${users.join(', #')} — remove that first` })
        }
      }
      const result = stateImpl.deleteStep(session, body.n)
      if (!result.ok) return send(res, 409, { ok: false, reason: result.reason })
      shiftPendingImagesAfterDelete(deletedN)
      persist()
      flushEvents()
      return send(res, 200, { ok: true, count: result.count, recording: stateImpl.recordingSummary(session) })
    }

    if (pathname === '/api/record/stop' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const inFlight = session.recording
      if (!inFlight) return send(res, 409, { ok: false, reason: 'nothing is being recorded' })

      if (!body.save) {
        stateImpl.stopRecording(session)
        pendingReferenceImages.clear()
        persist()
        flushEvents()
        return send(res, 200, { ok: true, saved: false, steps: inFlight.steps.length })
      }

      const name = String(body.name || '').trim()
      if (!name) return send(res, 400, { ok: false, reason: 'a saved recording needs a name' })
      // Plan 20: straight into a folder. Checked before anything is saved, so a bad id leaves it in flight.
      const folderId = typeof body.folderId === 'string' && body.folderId ? body.folderId : null
      if (folderId && !projectFolder(folderId)) return send(res, 400, { ok: false, reason: 'no such folder' })
      let saved
      try {
        saved = recordingsImpl.create({
          ...inFlight,
          // The `t` stamps were only for working out a capture's `after` while recording.
          // The list hints (Plan 18) were only for the save card: an item-targeted step keeps its `item`.
          steps: inFlight.steps.map(({ t, listHint, ...rest }) => rest),
          name, recordedAs: inFlight.recordedAs || session.account || '',
          projectRoot: session.repoRoot, env: sessionConfig ? sessionConfig.envName : ''
        })
      } catch (err) {
        // The recording stays in flight, so the user can answer the error by typing another name.
        // Dropping eight recorded steps over a name clash would be indefensible.
        return send(res, 409, { ok: false, reason: err.message })
      }
      // Only now does the recording have an id, and so somewhere on disk to put these — they have
      // been waiting in memory since the checkpoint that attached them.
      for (const step of saved.steps) {
        const buffer = step.referenceImage && pendingReferenceImages.get(step.n)
        if (buffer) recordingsImpl.writeReferenceImage(saved.id, step.n, buffer)
      }
      pendingReferenceImages.clear()
      if (folderId) foldersImpl.place(saved.id, folderId)
      stateImpl.stopRecording(session)
      persist()
      flushEvents()
      // Plan 20 (ruling 9): nothing of the session is kept beside it — a recording's download is the
      // recording and its images — so the save needs no launcher round trip.
      return send(res, 200, { ok: true, saved: true, id: saved.id, name: saved.name, steps: saved.steps.length })
    }

    if (pathname === '/api/recordings' && req.method === 'GET') {
      const recordings = recordingsImpl.list({ projectRoot: session.repoRoot })
      const folders = folderViews(new Set(recordings.map((r) => r.id)))
      const folderOf = new Map(folders.flatMap((f) => f.recordingIds.map((id) => [id, f.id])))
      return send(res, 200, {
        recordings: recordings.map((r) => ({ ...r, folderId: folderOf.get(r.id) || null })),
        // Plan 20: this project's folders, by name; each lists only recordings that still exist, in order.
        folders,
        // The in-flight step list, for the save card's review list. The only place the panel needs the
        // steps back — everywhere else it works from counts.
        inFlight: session.recording ? session.recording.steps : [],
        // Plan 18: the inputs named so far, for the save card's badges and the forms' name check.
        inFlightInputs: session.recording ? session.recording.inputs || [] : [],
        // Neither recording nor replay means anything without a launcher, so the list says so rather
        // than offering buttons that cannot work.
        launcher: launcherAlive()
      })
    }

    // Plan 19 (ruling 15): what the Run table needs — the inputs it has columns for (secrets only by name:
    // their values never leave the recording), and the saved rows, or one row of blanks.
    if (pathname === '/api/recordings/inputs' && req.method === 'GET') {
      const recording = recordingsImpl.get(String(searchParams.get('id') || ''))
      if (!recording) return send(res, 404, { ok: false, reason: 'no such recording' })
      return send(res, 200, { ok: true, ...inputsView(recording) })
    }

    // Plan 20 (ruling 3): every recording of a folder, in order, each as /api/recordings/inputs has it.
    // Plan 21 (§6.6): the folder's ▸ History — its runs still on disk, newest first. The run still going isn't one yet.
    if (pathname === '/api/folders/runs' && req.method === 'GET') {
      const folder = projectFolder(String(searchParams.get('id') || ''))
      if (!folder) return send(res, 404, { ok: false, reason: 'no such folder' })
      const runs = runsImpl.forFolder(folder.id)
        .filter(({ batchId }) => !(activeBatch && activeBatch.id === batchId))
        .map(({ batchId, artifacts }) => ({
          batchId,
          startedAt: artifacts[0].startedAt,
          report: replayPlanner.buildBatchReport({ batchId, name: artifacts[0].batch.folder.name, of: artifacts[0].batch.of, artifacts })
        }))
      return send(res, 200, { ok: true, runs })
    }

    if (pathname === '/api/folders/inputs' && req.method === 'GET') {
      const folder = projectFolder(String(searchParams.get('id') || ''))
      if (!folder) return send(res, 404, { ok: false, reason: 'no such folder' })
      const recordings = folder.recordingIds.map((id) => recordingsImpl.get(id)).filter(Boolean)
      return send(res, 200, { ok: true, name: folder.name, recordings: recordings.map((r) => ({ id: r.id, ...inputsView(r) })) })
    }

    if (pathname === '/api/recordings/rename' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      let renamed
      try {
        renamed = recordingsImpl.rename(String(body.id || ''), String(body.name || ''))
      } catch (err) {
        return send(res, 409, { ok: false, reason: err.message })
      }
      if (!renamed) return send(res, 404, { ok: false, reason: 'no such recording' })
      flushEvents()
      return send(res, 200, { ok: true, name: renamed.name })
    }

    if (pathname === '/api/recordings/delete' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const removed = recordingsImpl.remove(String(body.id || ''))
      foldersImpl.forget(String(body.id || ''))
      flushEvents()
      return send(res, 200, { ok: true, removed })
    }

    // Plan 20 (rulings 1–3): folders. Each route sees this project's folders only.
    if (pathname === '/api/folders/create' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      let folder
      try {
        folder = foldersImpl.create({ name: body.name, projectRoot: session.repoRoot })
      } catch (err) {
        return send(res, 409, { ok: false, reason: err.message })
      }
      flushEvents()
      return send(res, 200, { ok: true, id: folder.id, name: folder.name })
    }

    if (pathname === '/api/folders/rename' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const folder = projectFolder(body.id)
      if (!folder) return send(res, 404, { ok: false, reason: 'no such folder' })
      let renamed
      try {
        renamed = foldersImpl.rename(folder.id, body.name)
      } catch (err) {
        return send(res, 409, { ok: false, reason: err.message })
      }
      flushEvents()
      return send(res, 200, { ok: true, name: renamed.name })
    }

    // F17/F18: its recordings move to the top level unless withRecordings is exactly true.
    if (pathname === '/api/folders/delete' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const folder = projectFolder(body.id)
      if (!folder) return send(res, 404, { ok: false, reason: 'no such folder' })
      const ids = folder.recordingIds.filter((id) => recordingsImpl.get(id))
      // Final review M1: only the recordings the user was shown are deleted; one moved in since moves out.
      const shown = body.withRecordings === true ? body.recordingIds : null
      if (body.withRecordings === true && !Array.isArray(shown)) {
        return send(res, 400, { ok: false, reason: 'say which recordings to delete (recordingIds)' })
      }
      let deleted = 0
      for (const id of ids) {
        if (shown && shown.includes(id) && recordingsImpl.remove(id)) deleted += 1
      }
      foldersImpl.remove(folder.id)
      flushEvents()
      return send(res, 200, { ok: true, moved: ids.length - deleted, deleted })
    }

    if (pathname === '/api/recordings/move' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const recording = recordingsImpl.get(String(body.id || ''))
      if (!recording || (recording.projectRoot && recording.projectRoot !== session.repoRoot)) {
        return send(res, 404, { ok: false, reason: 'no such recording' })
      }
      if (!recording.projectRoot) return send(res, 409, { ok: false, reason: notFoldable(recording) })
      const folderId = body.folderId == null || body.folderId === '' ? null : String(body.folderId)
      if (folderId && !projectFolder(folderId)) return send(res, 404, { ok: false, reason: 'no such folder' })
      foldersImpl.place(recording.id, folderId, Number.isInteger(body.index) ? { index: body.index } : {})
      flushEvents()
      return send(res, 200, { ok: true, folderId })
    }

    if (pathname === '/api/folders/order' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const folder = projectFolder(body.id)
      if (!folder) return send(res, 404, { ok: false, reason: 'no such folder' })
      const given = Array.isArray(body.recordingIds) ? body.recordingIds.map(String) : []
      const current = folder.recordingIds.filter((id) => recordingsImpl.get(id))
      const nameOf = (id) => (recordingsImpl.get(id) || { name: id }).name
      const missing = current.filter((id) => !given.includes(id)).map(nameOf)
      const extra = given.filter((id) => !current.includes(id)).map(nameOf)
      if (missing.length || extra.length || new Set(given).size !== given.length) {
        const parts = [missing.length ? `missing: ${missing.join(', ')}` : '', extra.length ? `not in it: ${extra.join(', ')}` : ''].filter(Boolean)
        const why = parts.length ? parts.join('; ') : 'each recording once'
        return send(res, 400, { ok: false, reason: `the order must list exactly the recordings in "${folder.name}" — ${why}` })
      }
      foldersImpl.setOrder(folder.id, given)
      flushEvents()
      return send(res, 200, { ok: true })
    }

    // Plan 20 (ruling 10): a folder as one zip of its recordings, in order. `importable` says whether it fits
    // the 32 MB an import takes; the panel (panel=1) can't carry more than its export limit.
    if (pathname === '/api/folders/download' && req.method === 'GET') {
      const folder = projectFolder(String(searchParams.get('id') || ''))
      if (!folder) return send(res, 404, { ok: false, reason: 'no such folder' })
      const recordings = folder.recordingIds.map((id) => recordingsImpl.get(id)).filter(Boolean)
      const file = folderFile.packFolder(folder, recordings, { readReferenceImage: recordingsImpl.readReferenceImage })
      const base64 = file.buffer.toString('base64')
      if (searchParams.get('panel') === '1' && base64.length > maxPanelExportBytes) {
        return send(res, 413, { ok: false, reason: `too large for the panel — use sidekick record --download-folder '${folder.name.replace(/'/g, "'\\''")}'` })
      }
      return send(res, 200, {
        ok: true, filename: file.filename, type: file.type, base64, bytes: file.buffer.length,
        importable: file.buffer.length <= recordingFile.MAX_FILE_BYTES
      })
    }

    // A recording as a file to share — raw, see recording-file.js. Plan 20
    // (F26): lean, the recording and its reference images only.
    if (pathname === '/api/recordings/download' && req.method === 'GET') {
      const recording = recordingsImpl.get(String(searchParams.get('id') || ''))
      if (!recording) return send(res, 404, { ok: false, reason: 'no such recording' })
      const file = recordingFile.pack(recording, { readReferenceImage: recordingsImpl.readReferenceImage })
      return send(res, 200, { ok: true, filename: file.filename, type: file.type, base64: file.buffer.toString('base64') })
    }

    // Someone else's recording or folder, made this project's (Plan 20, ruling 11). Read and check the whole
    // file first; anything already here is a 409 until the user says Replace or Keep both; then write, whole
    // or nothing.
    if (pathname === '/api/recordings/import' && req.method === 'POST') {
      let body
      try {
        body = await readBody(req, { maxBytes: MAX_IMPORT_BODY_BYTES })
      } catch {
        return send(res, 400, { ok: false, reason: 'the file is too large to import (32 MB at most)' })
      }
      const onConflict = ['replace', 'keep-both'].includes(body.onConflict) ? body.onConflict : null
      let shared
      try {
        shared = folderFile.readShared(Buffer.from(String(body.base64 || ''), 'base64'), { filename: String(body.filename || '') })
      } catch (err) {
        return send(res, 400, { ok: false, reason: err.message })
      }
      const prepared = []
      for (let k = 0; k < shared.entries.length; k += 1) {
        const entry = shared.entries[k]
        const made = prepareImport(entry.recording, entry.images)
        if (!made.ok) {
          const reason = shared.kind === 'folder' ? `recording ${k + 1} ("${String(entry.recording.name || '')}"): ${made.reason}` : made.reason
          return send(res, 400, { ok: false, reason })
        }
        prepared.push(made)
      }

      // F29: the same recording is one whose id or originId is the file's origin id; with none, the same name.
      const here = recordingsImpl.visible({ projectRoot: session.repoRoot })
      const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
      const matches = prepared.map(({ fields }) => (fields.originId
        ? here.find((r) => r.id === fields.originId || r.originId === fields.originId)
        : here.find((r) => sameName(r.name, fields.name))) || null)
      const origins = new Set()
      const matched = new Set()
      for (let k = 0; k < prepared.length; k += 1) {
        const { originId, name } = prepared[k].fields
        const match = matches[k]
        if ((originId && origins.has(originId)) || (match && matched.has(match.id))) {
          return send(res, 400, { ok: false, reason: `the file holds "${match ? match.name : name}" twice` })
        }
        if (originId) origins.add(originId)
        if (match) matched.add(match.id)
      }
      const folderMatch = shared.kind === 'folder' ? foldersImpl.byName(shared.name, session.repoRoot) : null
      if (!onConflict && (matched.size || folderMatch)) {
        return send(res, 409, {
          ok: false,
          reason: 'some of this already exists in this project',
          conflict: { folder: folderMatch ? folderMatch.name : null, recordings: matches.filter(Boolean).map((r) => r.name) }
        })
      }

      const keepBoth = onConflict === 'keep-both'
      const created = []
      const replaced = []
      const results = []
      const foldersBefore = foldersImpl.snapshot()
      let folderName = null
      try {
        for (let k = 0; k < prepared.length; k += 1) {
          const { fields, images } = prepared[k]
          const match = matches[k]
          if (match && !keepBoth) {
            // F30: same id, so its runs and folder place stay. What it was is kept in memory until the end.
            const old = recordingsImpl.get(match.id)
            const oldImages = new Map()
            for (const step of old.steps || []) {
              const bytes = step && step.referenceImage ? recordingsImpl.readReferenceImage(old.id, step.n) : null
              if (bytes) oldImages.set(step.n, bytes)
            }
            replaced.push({ recording: old, images: oldImages })
            for (const n of oldImages.keys()) recordingsImpl.deleteReferenceImage(old.id, n)
            // A legacy one becomes this project's (spec §5.1: re-importing stamps it).
            const next = recordingsImpl.replace(old.id, { ...fields, name: recordingsImpl.freeName(fields.name, session.repoRoot, old.id) }, { projectRoot: session.repoRoot })
            for (const [n, bytes] of images) recordingsImpl.writeReferenceImage(next.id, n, bytes)
            results.push({ id: next.id, name: next.name, steps: next.steps.length, replaced: true })
          } else {
            // F28: a Keep-both copy is a new recording, so it carries no origin id (a later Replace updates
            // the original only).
            const saved = recordingsImpl.create({
              ...fields,
              name: recordingsImpl.freeName(fields.name, session.repoRoot),
              originId: match ? undefined : fields.originId,
              projectRoot: session.repoRoot
            })
            created.push(saved.id)
            for (const [n, bytes] of images) recordingsImpl.writeReferenceImage(saved.id, n, bytes)
            results.push({ id: saved.id, name: saved.name, steps: saved.steps.length, replaced: false })
          }
        }
        if (shared.kind === 'folder') {
          const ids = results.map((r) => r.id)
          let folder = folderMatch
          if (folder && !keepBoth) {
            // F30: the file's order; what isn't in the file moves to the top level, never deleted.
            for (const id of folder.recordingIds) if (!ids.includes(id)) foldersImpl.place(id, null)
          } else {
            folder = foldersImpl.create({ name: folder ? foldersImpl.freeFolderName(shared.name, session.repoRoot) : shared.name, projectRoot: session.repoRoot })
          }
          // Never a recording without a project (ruling 2): it would be in every project's folder.
          for (const id of ids) if ((recordingsImpl.get(id) || {}).projectRoot) foldersImpl.place(id, folder.id)
          folderName = folder.name
        }
      } catch (err) {
        // Whole or nothing (Plan 3b ruling 17): take out what this import made, put back what it replaced.
        const quietly = (fn) => { try { fn() } catch (e) { log(`[bridge] an import's rollback step failed: ${e.message}`) } }
        for (const id of created) quietly(() => recordingsImpl.remove(id))
        for (const { recording, images } of replaced) {
          quietly(() => {
            const now = recordingsImpl.get(recording.id)
            for (const step of (now && now.steps) || []) if (step && step.referenceImage) recordingsImpl.deleteReferenceImage(recording.id, step.n)
            recordingsImpl.restore(recording)
            for (const [n, bytes] of images) recordingsImpl.writeReferenceImage(recording.id, n, bytes)
          })
        }
        quietly(() => foldersImpl.restoreAll(foldersBefore))
        return send(res, 500, { ok: false, reason: `the import could not be written (${err.message}) — nothing was imported` })
      }
      flushEvents()
      const added = results.filter((r) => !r.replaced).length
      const replacedCount = results.length - added
      const [first] = results
      let notice
      if (shared.kind === 'folder') {
        const parts = [added ? `${added} added` : '', replacedCount ? `${replacedCount} replaced` : ''].filter(Boolean)
        notice = `Imported folder "${folderName}": ${parts.length ? parts.join(', ') : 'no recordings'}.`
      } else {
        notice = first.replaced ? `Replaced "${first.name}" (${first.steps} steps).` : `Imported as "${first.name}" (${first.steps} steps).`
      }
      return send(res, 200, {
        ok: true,
        ...(first ? { id: first.id, name: first.name, steps: first.steps } : {}),
        kind: shared.kind,
        added,
        replaced: replacedCount,
        folder: folderName,
        recordings: results.map(({ id, name, steps }) => ({ id, name, steps })),
        notice
      })
    }

    // The recordings list's history dropdown — every run of ONE recording, newest first, summarised
    // the same way /api/run summarises a single one. Deliberately its own route rather than folding
    // onto /api/recordings: the list itself is cheap (recordingsImpl.list() never reads a step body),
    // and a recording's run history means reading up to MAX_RUNS artifact.json files — work only
    // worth doing for the one row someone actually expanded.
    if (pathname === '/api/recordings/runs' && req.method === 'GET') {
      const id = searchParams.get('id')
      if (!id) return send(res, 400, { ok: false, reason: 'id is required' })
      const runs = runsImpl.forRecording(id).map((artifact) => ({
        runId: artifact.runId,
        startedAt: artifact.startedAt,
        finishedAt: artifact.finishedAt,
        outcome: artifact.outcome,
        steps: (artifact.steps || []).length,
        summary: replayPlanner.summarise(artifact)
      }))
      return send(res, 200, { ok: true, runs })
    }

    // ---- runs ----------------------------------------------------------------------------------

    if (pathname === '/api/run' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      if (body.folder !== undefined && body.folder !== null) {
        if ([body.id, body.rows, body.vars].some((v) => v !== undefined && v !== null)) {
          return send(res, 400, { ok: false, reason: 'a folder run takes folder and inputs only' })
        }
        if (!sessionConfig) return send(res, 409, { ok: false, reason: NO_SESSION })
        if (activeRun) return send(res, 409, { ok: false, reason: `run ${activeRun.runId} is already running` })
        return runFolder(res, body)
      }
      const recording = recordingsImpl.get(String(body.id || ''))
      if (!recording) return send(res, 404, { ok: false, reason: 'no such recording' })
      if (!sessionConfig) return send(res, 409, { ok: false, reason: NO_SESSION })
      if (activeRun) {
        return send(res, 409, { ok: false, reason: `run ${activeRun.runId} is already running` })
      }
      const given = (v) => v !== undefined && v !== null
      // Plan 19 ruling 2: which rows this run uses — the body's, then `vars` as one row (Plan 18 ruling 10),
      // then the recording's saved rows, then one row of defaults.
      if (given(body.rows) && given(body.vars)) return send(res, 400, { ok: false, reason: 'vars and rows together — give one' })
      let rows
      if (given(body.vars)) {
        rows = [body.vars]
      } else {
        const source = given(body.rows) ? body.rows : (Array.isArray(recording.rows) && recording.rows.length ? recording.rows : [{}])
        const checked = inputsLib.normaliseRows(recording.inputs, source)
        if (!checked.ok) return send(res, 400, { ok: false, reason: checked.reason })
        rows = checked.rows
      }
      const values = []
      for (const row of rows) {
        // `vars` and anything else the recording doesn't declare is refused here, unprefixed as Plan 18 had it.
        const runInputs = inputsLib.resolveRunInputs(recording.inputs, row)
        if (!runInputs.ok) return send(res, 400, { ok: false, reason: runInputs.reason })
        values.push(runInputs.values)
      }
      // I11: the panel's Run table is saved when Run is pressed — before the confirmation and the launcher
      // check, so a cancelled confirmation or a missing launcher keeps the user's edits. A dry run never saves.
      if (body.saveRows === true && !body.dryRun && given(body.rows)) {
        recordingsImpl.setRows(recording.id, inputsLib.storableRows(recording.inputs, rows))
        flushEvents()
      }
      // This browser may be signed in as a real account with saved payment details, so a flow that spends
      // money is confirmed once before it runs. Not a consent card: the user pressed Run, and this is a
      // "did you mean this recording" check rather than a permission request.
      // Plan 18: the project's own words count, and so does every value an item-targeted or valueFrom step
      // will use (a row named "… Auto-Pay …" still asks). Plan 19 (§7.4): one confirmation for every row.
      const gate = replayPlanner.gateRows(recording, values, { words: (sessionConfig && sessionConfig.confirmWords) || [] })
      if (body.dryRun) {
        return send(res, 200, { ok: true, dryRun: true, rows: gate.rows, changing: gate.changing, kind: gate.kind, reasons: gate.reasons })
      }
      const batched = values.length > 1
      if (gate.destructive && !body.confirmed) {
        return send(res, 409, {
          ok: false,
          needsConfirmation: true,
          reasons: gate.reasons,
          steps: (recording.steps || []).length,
          ...(batched ? { rows: gate.rows, changing: gate.changing } : {})
        })
      }
      // Nothing to drive the browser with. Queuing anyway would leave a run at `running` forever.
      if (!launcherAlive()) {
        return send(res, 409, {
          ok: false,
          reason: 'no launcher is attached — start the session with `sidekick launch`'
        })
      }

      lastReport = null
      if (!batched) {
        const { artifact, program } = startRunRow({ recording, values: values[0], openGrant: true })
        flushEvents()
        return send(res, 200, { ok: true, runId: artifact.runId, total: program.steps.length })
      }
      // Plan 19 ruling 7: a batch is N ordinary runs, one after another. The recording and the rows are
      // frozen here; finishRun starts each next row. The grant opens once, for all of them.
      activeBatch = {
        id: runsImpl.newBatchId(), name: recording.name, folder: null, recording,
        entries: values.map((v, i) => ({ recording, values: v, recordingRow: i + 1, recordingRows: values.length })),
        of: values.length, next: 0, runIds: [], stopped: false, notRun: null
      }
      drives.openGrant(now(), `Replaying "${recording.name}" — ${values.length} rows`)
      const { artifact, program } = startBatchRow(0)
      flushEvents()
      return send(res, 200, {
        ok: true, runId: artifact.runId, total: program.steps.length, batch: { id: activeBatch.id, of: activeBatch.of }
      })
    }

    if (pathname === '/api/run/progress' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      if (activeRun && activeRun.runId === String(body.runId || '')) {
        // The launcher doesn't poll while it replays, so its progress is what says it is still there; a
        // run longer than the poll window would otherwise lose its banner to the stale-grant sweep.
        launcherSeenAt = now()
        activeRun.n = Number(body.n) || 0
        activeRun.total = Number(body.total) || activeRun.total
        flushEvents()
        // Plan 19 ruling 8: the answer carries Stop, so a run aborts at its next step.
        return send(res, 200, { ok: true, stop: Boolean(activeRun.stopped) })
      }
      return send(res, 204, {})
    }

    // Plan 19: a batch's rows so far, for `sidekick run` while it goes and `--report <batchId>` after.
    // Only finished rows count; nothing is "not run" until the batch is done.
    if (pathname === '/api/run/batch' && req.method === 'GET') {
      const batchId = String(searchParams.get('batchId') || '')
      const artifacts = runsImpl.forBatch(batchId)
      if (!artifacts.length) return send(res, 404, { ok: false, reason: 'no such batch' })
      const done = !(activeBatch && activeBatch.id === batchId)
      // Plan 20 (ruling 15): a folder run is named by its folder.
      const head = artifacts[0].batch
      const report = replayPlanner.buildBatchReport({
        batchId, name: head.folder ? head.folder.name : artifacts[0].name, of: head.of,
        artifacts: artifacts.filter((artifact) => artifact.outcome !== 'running')
      })
      if (!done) report.notRun = null
      return send(res, 200, { ok: true, done, report })
    }

    // Plan 21 ruling 2: what a folder run's zip would carry at its root, without zipping anything.
    if (pathname === '/api/folder-run' && req.method === 'GET') {
      const run = folderRunOf(String(searchParams.get('batchId') || ''))
      if (run.status) return send(res, run.status, { ok: false, reason: run.reason })
      return send(res, 200, { ok: true, manifest: run.manifest })
    }

    // Plan 21 ruling 6: the folder run as one zip, built a test at a time. The panel gets the bytes, or the
    // path it was saved at when too large to pass through it (F22); the CLI gets a file in exportsDir.
    if (pathname === '/api/folder-run/download' && req.method === 'GET') {
      const run = folderRunOf(String(searchParams.get('batchId') || ''))
      if (run.status) return send(res, run.status, { ok: false, reason: run.reason })
      let built
      try {
        built = await folderRunZip.buildFolderRunZip({
          manifest: run.manifest,
          partsOf: (test) => runBundleParts(runsImpl.get(test.runId), { replay: true }),
          writerLimits: folderRunZipLimits
        })
      } catch (err) {
        if (err && err.code === 'ZIP_TOO_LARGE') {
          return send(res, 413, { ok: false, reason: 'this folder run is too large for one zip — download its tests one at a time (⤓ on each line)' })
        }
        throw err
      }
      const { buffer, filename, bytes } = built
      if (searchParams.get('panel') === '1') {
        // Final review I2: sized before encoding — base64 of a zip past ~383 MB is longer than a string can be.
        if (Math.ceil(bytes / 3) * 4 <= maxPanelExportBytes) return send(res, 200, { ok: true, filename, base64: buffer.toString('base64'), bytes })
        const savedTo = writeFree(isDir(downloadsDir) ? downloadsDir : exportsDir, filename, buffer)
        return send(res, 200, { ok: true, savedTo, shown: homeShown(savedTo), bytes })
      }
      const file = writeExport(filename, buffer)
      pruneFolderRunExports(filename)
      return send(res, 200, { ok: true, path: file, filename, bytes })
    }

    if (pathname === '/api/run' && req.method === 'GET') {
      const runId = searchParams.get('runId')
      const artifact = runId ? runsImpl.get(runId) : runsImpl.latest({ projectRoot: session.repoRoot })
      if (!artifact) return send(res, 404, { error: 'no such run' })
      return send(res, 200, {
        artifact,
        report: replayPlanner.buildReport(artifact),
        reviewables: replayPlanner.reviewables(artifact),
        // Redacted separately from `artifact.evidence` (which stays raw for the CLI, same as every
        // other artifact field) — the panel's expanded view renders straight into the DOM with no
        // redaction pass of its own, so this has to arrive already safe. `--full`'s CLI redaction is
        // the same function; this is the same evidence, just for a different reader.
        evidence: redact(artifact.evidence || {})
      })
    }

    if (pathname === '/api/run/review' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      // No runId means "the run just finished" — the same default GET /api/run uses. Without this,
      // the documented `sidekick run --review '[...]'` (no --run flag) always 404ed.
      const target = body.runId ? runsImpl.get(String(body.runId)) : runsImpl.latest({ projectRoot: session.repoRoot })
      const artifact = target && runsImpl.applyReview(target.runId, body.verdicts)
      if (!artifact) return send(res, 404, { ok: false, reason: 'no such run' })
      const summary = replayPlanner.summarise(artifact)
      // The recording's row and the panel's report both show verdicts, so both are refreshed.
      recordingsImpl.setLastRun(artifact.recordingId, {
        ...(recordingsImpl.get(artifact.recordingId) || {}).lastRun,
        runId: artifact.runId, at: artifact.finishedAt, ...summary
      })
      lastReport = refreshNoticeReport(artifact)
      persist()
      flushEvents()
      return send(res, 200, { ok: true, summary })
    }

    // Panel -> bridge: the expanded view's screenshots. A run's images are local filesystem paths —
    // the same reason element context screenshots ride the evidence pipeline instead of a raw path —
    // so this is the one new read route that returns bytes rather than JSON-shaped state, base64'd so
    // it can travel the same chrome.runtime port every other panel call already uses. Deliberately
    // NOT a bare `<img src="http://127.0.0.1:4599/...">`: that request's Origin would be the app's
    // page origin, not the extension's, and this bridge refuses exactly that (see the Origin check in
    // the request handler below) — a carve-out here would be a hole in that boundary for one route.
    if (pathname === '/api/run/shot' && req.method === 'GET') {
      const runId = searchParams.get('runId')
      const nRaw = searchParams.get('n')
      const n = Number(nRaw)
      // nRaw === null (the param is simply absent) has to be checked before Number() runs on it —
      // Number(null) is 0, not NaN, so a missing `n` would otherwise sail past Number.isFinite and
      // silently look up step 0's screenshot instead of being refused.
      if (!runId || nRaw === null || !Number.isFinite(n)) {
        return send(res, 400, { ok: false, reason: 'runId and n are required' })
      }
      let buffer
      try {
        buffer = fs.readFileSync(runsImpl.shotPath(runId, n))
      } catch {
        return send(res, 404, { ok: false, reason: `no screenshot for run ${runId} step ${n}` })
      }
      return send(res, 200, { ok: true, dataUrl: `data:image/png;base64,${buffer.toString('base64')}` })
    }

    // Panel -> bridge: re-fetching a chat-attached image after a reload. The panel has the bytes
    // client-side at send time (it just read the file to build the paste/drop), but a fresh page load
    // only gets the metadata back via /api/state — same shape and same reason as /api/run/shot above,
    // right down to why this can't be a bare `<img src>`.
    if (pathname === '/api/chat-image' && req.method === 'GET') {
      const messageId = searchParams.get('messageId')
      const nRaw = searchParams.get('n')
      const n = Number(nRaw)
      if (!messageId || nRaw === null || !Number.isFinite(n)) {
        return send(res, 400, { ok: false, reason: 'messageId and n are required' })
      }
      const message = session.messages.find((m) => m.id === messageId)
      const meta = message && Array.isArray(message.images) && message.images.find((img) => img.n === n)
      if (!meta) return send(res, 404, { ok: false, reason: `no image ${n} for message ${messageId}` })
      let dataUrl
      try {
        dataUrl = chatImages.readDataUrl(session.key, messageId, n, meta.ext, meta.mime, chatImagesOpts)
      } catch {
        return send(res, 404, { ok: false, reason: `image ${n} for message ${messageId} is missing on disk` })
      }
      return send(res, 200, { ok: true, dataUrl, name: meta.name || null })
    }

    // Panel -> bridge: the expanded view's download button. Packages the run's directory —
    // artifact.json plus every screenshot the run wrote (checkpoints, and the -reference/-diff
    // pair a failed image comparison adds) — into one .zip, base64'd over the same port every other
    // panel call already uses, for the same CORS reason /api/run/shot is base64 rather than a bare
    // <img src>.
    //
    // Deliberately the RAW artifact.json, not the redacted `report` GET /api/run returns: this route
    // exists precisely because the rendered views cannot show everything, and screenshots already
    // ride this pipeline unredacted by the same reasoning (see the comment on /api/run/shot above) —
    // "the point of downloading is to see everything" the app captured for this run, on a test
    // account, the same as looking at one screenshot already is.
    if (pathname === '/api/run/download' && req.method === 'GET') {
      const runId = searchParams.get('runId')
      const artifact = runId ? runsImpl.get(runId) : runsImpl.latest({ projectRoot: session.repoRoot })
      if (!artifact) return send(res, 404, { ok: false, reason: 'no such run' })
      if (activeRun && activeRun.runId === artifact.runId) return send(res, 409, { ok: false, reason: 'this run is still going — investigate it when it ends' })
      const bundle = await cachedRunBundle(artifact, { replay: searchParams.get('replay') !== '0' })
      return send(res, 200, {
        ok: true,
        filename: bundle.filename,
        base64: bundle.buffer.toString('base64'),
        summary: { problems: bundle.manifest.problems.length + (bundle.manifest.problemsDropped || 0), gaps: bundle.manifest.gaps.length }
      })
    }

    // The screen recording (Plan 14, replay spec §5.4): batches, stylesheets once, what is already here,
    // and gaps — from the panel, through the worker. Only while this session records.
    if (pathname.startsWith('/api/replay/')) {
      const replayOn = Boolean(sessionConfig && sessionConfig.replay && sessionConfig.replay.enabled && replayImpl.current() === sessionConfig.replay.recId)
      if (!replayOn) return send(res, 409, { ok: false, reason: REPLAY_OFF })
      if (pathname === '/api/replay/sheets' && req.method === 'GET') {
        const known = searchParams.get('recId') === replayImpl.current() ? replayImpl.knownSheets() : []
        return send(res, 200, { ok: true, known })
      }
      // Plan 15b: a font the page loaded, from the launcher (font-capture.js), once per URL.
      if (pathname === '/api/replay/font' && req.method === 'POST') {
        let body
        try {
          body = await readBody(req, { maxBytes: MAX_REPLAY_FONT_BODY_BYTES })
        } catch (err) {
          if (err.message === 'body too large') return send(res, 413, { ok: false, reason: 'font too large' })
          return send(res, 400, { ok: false, reason: 'a font is { url, contentType, data }' })
        }
        const data = typeof body.base64 === 'string' ? Buffer.from(body.base64, 'base64') : null
        const result = replayImpl.addFont({ recId: body.recId, url: body.url, contentType: body.contentType, data })
        return send(res, result.ok ? 200 : 400, result)
      }
      if (req.method === 'POST' && ['/api/replay/batch', '/api/replay/sheet', '/api/replay/gap'].includes(pathname)) {
        const maxBytes = pathname === '/api/replay/sheet' ? MAX_REPLAY_SHEET_BODY_BYTES : MAX_REPLAY_BATCH_BYTES
        let body
        try {
          body = await readBody(req, { maxBytes })
        } catch (err) {
          return send(res, 413, { ok: false, reason: err.message })
        }
        if (pathname === '/api/replay/batch') {
          const result = replayImpl.addBatch(body)
          return send(res, result.ok ? 200 : 400, result)
        }
        if (pathname === '/api/replay/gap') {
          const result = replayImpl.addGap(body)
          return send(res, result.ok ? 200 : 400, result)
        }
        const gz = Buffer.from(String(body.base64 || ''), 'base64')
        if (gz.length > MAX_REPLAY_SHEET_GZ_BYTES) {
          const at = now()
          replayImpl.addGap({ recId: body.recId, from: at, to: at, reason: 'stylesheet too large' })
          return send(res, 413, { ok: false, reason: 'stylesheet too large' })
        }
        const result = replayImpl.addSheet({ recId: body.recId, hash: body.hash, gz })
        if (!result.ok && result.reason === 'stylesheet too large') {
          const at = now()
          replayImpl.addGap({ recId: body.recId, from: at, to: at, reason: 'stylesheet too large' })
        }
        return send(res, result.ok ? 200 : 400, result)
      }
    }

    // Plan 14 (replay spec §7.2 "Session"): the last 5 minutes as one export zip, saved under exports.
    // The panel (panel=1) gets the bytes to download, within its cap; the CLI gets the path.
    if (pathname === '/api/session-export' && req.method === 'GET') {
      if (activeRun) return send(res, 409, { ok: false, reason: 'a run is in progress — the session export is back when it ends' })
      if (!launcherAlive()) {
        return send(res, 503, { ok: false, reason: 'no launcher — a session export needs a browser started by sidekick launch' })
      }
      const made = await sessionExport()
      if (made.status) return send(res, made.status, made.body)
      const { bundle, file } = made
      const summary = { problems: bundle.manifest.problems.length + (bundle.manifest.problemsDropped || 0), gaps: bundle.manifest.gaps.length }
      const reply = { ok: true, filename: bundle.filename, path: file, summary }
      if (searchParams.get('panel') === '1') {
        const base64 = bundle.buffer.toString('base64')
        if (base64.length > maxPanelExportBytes) {
          const mb = Math.round((base64.length / 1024 / 1024) * 10) / 10
          return send(res, 200, { ok: false, path: file, summary, reason: `this export is ${mb} MB, too large for the panel — it is saved at ${file}; or run \`sidekick session-export\`` })
        }
        reply.base64 = base64
      }
      return send(res, 200, reply)
    }

    // A HAR of a run, or of the session's calls since `since` (Plan 13, spec §5.3). The session's come from
    // the launcher (calls-har) and are attributed to the bridge's own action log. Never read by the agent:
    // the CLI prints the summary, the panel downloads the file.
    if (pathname === '/api/har' && req.method === 'GET') {
      const runId = searchParams.get('run')
      let built
      let filename
      if (runId) {
        const artifact = runsImpl.get(runId)
        if (!artifact) return send(res, 404, { ok: false, reason: 'no such run' })
        built = runHar(artifact)
        filename = `${artifact.runId}.har`
      } else {
        if (activeRun) return send(res, 409, { ok: false, reason: 'a run is in progress — the session HAR is back when it ends' })
        if (!launcherAlive()) {
          return send(res, 503, { ok: false, reason: 'no launcher — a session HAR needs a browser started by sidekick launch' })
        }
        const since = Math.max(0, Number(searchParams.get('since')) || 0)
        const { driveId, command } = drives.open('calls-har', { since })
        enqueueControl(command)
        flushEvents()
        const result = await drives.pending(driveId)
        if (!result.ok) return send(res, 200, { ok: false, reason: result.reason || 'the launcher could not read the calls' })
        const entries = (result.value && result.value.entries) || []
        const earliest = Math.min(...entries.map((e) => Number(e.requestTs)).filter(Number.isFinite))
        const comment = earliest < bridgeStartedAt
          ? `actions before ${new Date(bridgeStartedAt).toISOString()} were lost: the bridge started then, so earlier calls have no action`
          : ''
        built = har.toHar(entries, { version: VERSION, actions: har.actionsFromSession(sessionActionsSince(since)), comment })
        filename = `sidekick-${har.stamp(now())}.har`
      }
      const base64 = Buffer.from(JSON.stringify(built)).toString('base64')
      if (searchParams.get('panel') === '1' && base64.length > maxPanelHarBytes) {
        const mb = Math.round((base64.length / 1024 / 1024) * 10) / 10
        return send(res, 200, { ok: false, reason: `this HAR is ${mb} MB, too large to download from the panel — run \`sidekick har\` instead` })
      }
      return send(res, 200, { ok: true, filename, base64, summary: har.summarize(built) })
    }

    // Panel -> bridge: the "Why did it fail?" button. Queues a request for the agent the same way a
    // finished run does — see finishRun's `queued` note above — except this one always queues: a
    // person just asked for it, so unlike a run nobody reacted to, there is no "maybe nobody wants
    // this" case here.
    if (pathname === '/api/run/request-analysis' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      // Plan 21 (F23): Why did these fail? on a folder run's card — one request for the whole run, one finding per test.
      if (body.batchId) {
        const batchId = String(body.batchId)
        const run = folderRunOf(batchId)
        if (run.status) return send(res, run.status, { ok: false, reason: run.reason })
        if (!run.report.failed) return send(res, 409, { ok: false, reason: 'no test failed in this folder run' })
        stateImpl.appendMessage(session, {
          role: 'analysis-request',
          text: `Investigate why ${run.report.failed} of ${run.report.of} tests failed in folder "${run.manifest.title}" (${batchId}).`,
          agentNote: [
            `Run \`sidekick investigate --run ${batchId}\` for the folder run's index (failed tests first), then`,
            `\`sidekick investigate --run ${batchId} --test <k>\` for each failed test, pulling only what you need with`,
            '--problem / --call / --console. Find each test\'s actual cause; say when tests share one. Post one finding',
            'per failed test with `sidekick run --analyze <that test\'s runId> --text "..."`: it attaches to that test and',
            'shows on the card — do not use a plain `reply` for these.'
          ].join('\n')
        })
        persist()
        deliverToAgent()
        flushEvents()
        return send(res, 200, { ok: true, batchId })
      }
      const target = body.runId ? runsImpl.get(String(body.runId)) : runsImpl.latest({ projectRoot: session.repoRoot })
      if (!target) return send(res, 404, { ok: false, reason: 'no such run' })
      stateImpl.appendMessage(session, {
        role: 'analysis-request',
        text: `Investigate why "${target.name}" failed (run ${target.runId}).`,
        // Plan 16a: start from the run's index, then pull only what's needed (HANDOFF decision 34).
        agentNote: [
          `Run \`sidekick investigate --run ${target.runId}\` and read its problems. Pull only what you need next — \`--problem <id>\`,`,
          '`--call <id>`, `--console --around <id>` — and the failed step\'s screenshot if it lists one. Find the actual cause',
          '(a selector that never resolved, an assertion mismatch, a failed request), not a restatement of the status. Then run',
          `\`sidekick run --analyze ${target.runId} --text "..."\` with your finding: that posts it as your reply and attaches it to the`,
          'run — do not use a plain `reply` for this one.'
        ].join('\n')
      })
      persist()
      deliverToAgent()
      flushEvents()
      return send(res, 200, { ok: true, runId: target.runId })
    }

    // Agent -> bridge: the finished investigation. Distinct from /api/reply because this answer
    // belongs to a specific run, not just the conversation — it has to be readable from the run's own
    // report (sidekick run --report, the expanded view) long after this reply has scrolled by.
    if (pathname === '/api/run/analysis' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const text = String(body.text || '').trim()
      if (!text) return send(res, 400, { ok: false, reason: 'text is required' })
      const target = body.runId ? runsImpl.get(String(body.runId)) : runsImpl.latest({ projectRoot: session.repoRoot })
      const artifact = target && runsImpl.applyAnalysis(target.runId, text)
      if (!artifact) return send(res, 404, { ok: false, reason: 'no such run' })
      lastReport = refreshNoticeReport(artifact)
      stateImpl.appendMessage(session, { role: 'agent', text, activity })
      session.status = session.queue.length ? 'working' : 'idle'
      activity = []
      stateImpl.consumeStop(session)
      persist()
      flushEvents()
      return send(res, 200, { ok: true, runId: artifact.runId, status: session.status })
    }

    if (pathname === '/api/export' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const recording = recordingsImpl.get(String(body.id || ''))
      if (!recording) return send(res, 404, { ok: false, reason: 'no such recording' })
      if (!sessionConfig) return send(res, 409, { ok: false, reason: NO_SESSION })
      // The project's template (spec §7.7), loaded fresh, else the core default. A template is project
      // code like the auth adapter; what it returns is checked before anything is written.
      const exportDir = sessionConfig.export.dir
      let spec
      try {
        const template = sessionConfig.export.template ? exporter.loadTemplate(sessionConfig.export.template) : exporter.defaultTemplate
        spec = exporter.exportRecording(recording, { template, quote: sessionConfig.export.quote, exportDir })
      } catch (err) {
        return send(res, 500, { ok: false, reason: err.message })
      }
      const meta = { tag: spec.tag, runCommand: spec.runCommand, envVars: spec.envVars, warnings: spec.warnings, manualChecks: spec.manualChecks }
      // No export.dir in the project's config: nothing is written into the repo. The spec goes back as a
      // file — the panel's worker saves it to the browser's downloads, the CLI to the state folder.
      if (!exportDir) {
        flushEvents()
        return send(res, 200, {
          ok: true, saved: false, ...meta,
          download: { filename: spec.filename, base64: Buffer.from(spec.content, 'utf8').toString('base64'), type: 'text/plain' }
        })
      }
      // Not the REPO_ROOT constant directly: session.repoRoot is what tests inject to isolate this
      // write from the real repo, the same seam evidence.js and recordingsImpl already use.
      const repoRoot = session.repoRoot || REPO_ROOT
      const out = path.join(repoRoot, exportDir, spec.filename)
      if (!isInside(out, repoRoot)) return send(res, 400, { ok: false, reason: 'export.dir must be a relative path inside the project' })
      // Never silently: an exported spec is a file in the repo that somebody may have edited by hand.
      if (fs.existsSync(out) && !body.force) {
        return send(res, 409, {
          ok: false,
          reason: `${path.relative(repoRoot, out)} already exists — pass force to overwrite it`,
          path: out
        })
      }
      // Plan 18 (I7): overwriting a spec with an skRows block keeps the rows QA put there. A block that
      // doesn't parse stops the export rather than lose them; the file is left as it was.
      if (fs.existsSync(out) && Array.isArray(recording.inputs) && recording.inputs.length) {
        let old = null
        try { old = exporter.readRows(fs.readFileSync(out, 'utf8')) } catch { /* unreadable: written over as before */ }
        if (old && old.error) {
          return send(res, 409, { ok: false, reason: `the rows block in ${path.relative(repoRoot, out)} doesn't parse (${old.error}) — fix it or move the file aside; nothing was written`, path: out })
        }
        if (old && old.rows) {
          try {
            const template = sessionConfig.export.template ? exporter.loadTemplate(sessionConfig.export.template) : exporter.defaultTemplate
            // Plan 19: QA's rows, then the saved ones they don't already cover.
            const rows = exporter.mergeRows(old.rows, recording.rows || [], recording.inputs)
            spec = exporter.exportRecording(recording, { template, quote: sessionConfig.export.quote, exportDir, rows })
          } catch (err) {
            return send(res, 500, { ok: false, reason: err.message })
          }
          Object.assign(meta, { tag: spec.tag, runCommand: spec.runCommand, envVars: spec.envVars, warnings: spec.warnings, manualChecks: spec.manualChecks })
        }
      }
      try {
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, spec.content)
      } catch (err) {
        return send(res, 500, { ok: false, reason: `could not write the spec: ${err.message}` })
      }
      flushEvents()
      return send(res, 200, { ok: true, saved: true, path: out, relative: path.relative(repoRoot, out), ...meta })
    }

    // Agent -> bridge: parked until a human message is queued. This is the line that becomes
    // stdout, and therefore the line that becomes the agent's context.
    if (pathname === '/api/poll' && req.method === 'GET') {
      // `?timeout=<ms>` shortens the window, never lengthens it. An agent whose shell waits a bounded
      // time for a command (GitHub Copilot's sync mode) asks for a window inside that wait, so an empty
      // one ends as a clean 204 it can re-poll on, not as its own deadline cutting the request off.
      const asked = Number(searchParams.get('timeout'))
      const windowMs = asked > 0 ? Math.min(Math.max(asked, 1000), AGENT_POLL_TIMEOUT_MS) : AGENT_POLL_TIMEOUT_MS
      const parked = { res }
      parked.timer = setTimeout(() => {
        const idx = parkedPolls.indexOf(parked)
        if (idx !== -1) parkedPolls.splice(idx, 1)
        send(res, 204, {}) // nothing came; the CLI exits and the skill polls again
      }, windowMs)
      park(parkedPolls, parked)
      deliverToAgent() // something may already be queued from before this poll existed
      return undefined
    }

    // Agent -> bridge: an interim note. Status stays `working`, so the loader stays up.
    if (pathname === '/api/status' && req.method === 'POST') {
      const body = await readBody(req)
      const text = String(body.text || '').trim()
      if (!text) return send(res, 400, { error: 'text is required' })
      stateImpl.appendMessage(session, { role: 'status', text })
      persist()
      flushEvents()
      return send(res, 200, { ok: true, cursor: session.seq })
    }

    // Agent -> bridge: the finished answer. This is what flips the loader off.
    if (pathname === '/api/reply' && req.method === 'POST') {
      const body = await readBody(req)
      const text = String(body.text || '').trim()
      if (!text) return send(res, 400, { error: 'text is required' })
      // The turn's tool calls travel WITH the answer rather than being thrown away. They used to be
      // cleared here on the grounds that they were progress rather than conversation — but progress
      // is exactly what you want to re-read once you have the answer and are asking "how did it
      // decide that?". Attached to the message, they survive the turn, a page reload and a restart,
      // and the panel can render them collapsed under the reply.
      stateImpl.appendMessage(session, { role: 'agent', text, activity })
      session.status = session.queue.length ? 'working' : 'idle'
      activity = [] // the live feed starts empty for the next turn; the record lives on the message
      // The turn is over on its own terms — a stop nobody's tool call ever saw must not survive to
      // block whatever comes next.
      stateImpl.consumeStop(session)
      persist()
      flushEvents()
      return send(res, 200, { ok: true, cursor: session.seq, status: session.status })
    }

    // Panel -> bridge: the Stop button, shown in place of Send while a turn is in flight. This cannot
    // reach into a tool call already running — nothing here can — so it does two separate things: flip
    // the panel back to idle *now*, so typing is not blocked on a turn the user already asked to end,
    // and set a flag that hooks/stop-hook.js reads (and clears) before the agent's next tool call,
    // blocking that one. "Immediately" means "before the next action," not mid-command.
    if (pathname === '/api/turn/stop' && req.method === 'POST') {
      const wasWorking = session.status === 'working'
      if (wasWorking) {
        stateImpl.requestStop(session)
        stateImpl.appendMessage(session, {
          role: 'status', text: 'Stop requested — halting before the next action.'
        })
        session.status = 'idle'
      }
      persist()
      flushEvents()
      return send(res, 200, { ok: true, requested: wasWorking })
    }

    // hooks/stop-hook.js -> bridge, once per tool call in every Claude Code session where the plugin is
    // enabled — another project's are answered no — so this must answer in milliseconds and never park.
    // Read-and-clear: see consumeStop in state.js for why a stop must not outlive the single tool call
    // it was meant to block.
    if (pathname === '/api/turn/stop-check' && req.method === 'GET') {
      // Not consumed: the stop stays for this project's next tool call.
      if (!fromThisProject(searchParams.get('cwd'))) return send(res, 200, { stop: false })
      return send(res, 200, { stop: stateImpl.consumeStop(session) })
    }

    // The pull channel. Everything too heavy to render inline is captured anyway and waits here, so
    // the always-on payload can stay small without the agent losing access to the rest.
    //
    // Deliberately not a live re-capture: this answers "what was on screen when the user complained",
    // which is the question being asked, and a live channel would need a request path back into the
    // page for little gain.
    if (pathname === '/api/context' && req.method === 'GET') {
      if (searchParams.get('stats') != null) {
        return send(res, 200, { ok: true, stats: evidence.pullStats(evidenceOpts) })
      }

      const wanted = searchParams.get('msg')
      const target = wanted || (evidence.latest(session.key, evidenceOpts) || {}).messageId
      if (!target) {
        return send(res, 404, { error: 'nothing captured yet — the panel attaches context to each message it sends' })
      }
      const bundle = evidence.read(session.key, target, evidenceOpts)
      if (!bundle) {
        return send(res, 404, {
          error: `no evidence for message ${target} — bundles are pruned to the last ${evidence.KEEP_BUNDLES}. Ask the user to re-send or re-pick.`
        })
      }

      const path_ = evidence.fileFor(session.key, target, evidenceOpts)
      const name = searchParams.get('section')
      // No section named: the index, not a dump. Which section holds the mass is more useful than
      // the mass itself, and dumping a bundle would undo the whole point of budgeting the inline block.
      if (!name || name === 'all') {
        return send(res, 200, {
          ok: true, messageId: target, path: path_, text: bundle.text || '',
          rows: evidence.index(bundle)
        })
      }

      const el = Number(searchParams.get('el') || 1)

      // Screenshots are not in the bundle — they are sibling PNGs written by the launcher — so they
      // are resolved by path rather than by picking a field out of the JSON.
      if (name === 'screenshot') {
        const imagePath = evidence.screenshotFor(session.key, target, el, evidenceOpts)
        if (!imagePath) {
          const outcome = shotResults.get(`${target}#${el}`)
          // Distinct causes get distinct answers. Collapsing them into one "not found" would make
          // the agent abandon a capture that is still in flight; collapsing them the other way —
          // "retry in a moment" for something that will never arrive — is worse, because a
          // retryable error that can never come true never stops looking like it is about to work.
          if (outcome && outcome.pending) {
            const waited = now() - (outcome.at || 0)
            if (!launcherAlive()) {
              return send(res, 404, {
                error: `no screenshot for element #${el} — the launcher went away before it reported back (check \`sidekick health\`)`
              })
            }
            if (waited < SHOT_PENDING_GRACE_MS) {
              return send(res, 409, {
                error: `screenshot for element #${el} is still being taken — retry in a moment`
              })
            }
            return send(res, 404, {
              error: `no screenshot for element #${el} — the launcher never reported back on it after ${Math.round(waited / 1000)}s`
            })
          }
          return send(res, 404, {
            error: outcome && outcome.reason
              ? `no screenshot for element #${el}: ${outcome.reason}`
              : `no screenshot for element #${el} — either no element was picked, or no launcher was attached when the message was sent (check \`sidekick health\`)`
          })
        }
        evidence.logPull({ sessionKey: session.key, messageId: target, section: 'screenshot', el }, evidenceOpts)
        return send(res, 200, { ok: true, messageId: target, path: path_, section: 'screenshot', el, imagePath })
      }

      const picked = evidence.section(bundle, name, { el })
      if (!picked.ok) return send(res, 400, { error: picked.error })

      // Console and error stacks point at a dev server's bundle URL, which is not a
      // place anyone can open. Rewrite them through the dev build's own source maps — best-effort,
      // and only here, because a pull is already an explicit request for the expensive version.
      await mapStacksIn(picked)

      evidence.logPull({ sessionKey: session.key, messageId: target, section: picked.key, el: picked.el || null }, evidenceOpts)
      return send(res, 200, {
        ok: true, messageId: target, path: path_, section: picked.key, el: picked.el || null,
        text: formatSection(picked.key, picked.value)
      })
    }

    // Start the session over on an empty transcript. What `sidekick launch` calls
    // before it opens the browser: the bridge is deliberately reused across launches, so without
    // this the panel hydrates from `/api/state` onto the previous session's conversation.
    //
    // Parked polls are released too. Nothing removes a parked poll when its CLI process dies, so a
    // leftover one would take the new session's first message and write it into a closed socket.
    if (pathname === '/api/reset' && req.method === 'POST') {
      stateImpl.clearMessages(session)
      activity = []
      // The evidence goes with the transcript. Leaving it would make the previous session's page
      // state pullable from a session that is supposed to be empty.
      evidence.prune(session.key, { ...evidenceOpts, keep: 0 })
      // Chat-attached images have no count-based prune of their own (see chat-images.js) — this is
      // the only thing that ever clears them, which is the whole point: "cleared when the chat is
      // cleared" is the retention policy the user asked for.
      chatImages.clear(session.key, chatImagesOpts)
      // Attached exports too (Plan 16a): kept beside chat-images, until the chat is cleared.
      chatExports.clear(session.key, chatExportsOpts)
      // And the outcomes describing that evidence go with it — they are keyed by message ids that
      // no longer exist, so keeping them is pure noise.
      shotResults.clear()
      persist()
      for (const parked of parkedPolls.splice(0)) {
        clearTimeout(parked.timer)
        send(parked.res, 204, {}) // the old CLI exits; the skill's loop re-polls into the new session
      }
      flushEvents()
      return send(res, 200, { ok: true, status: session.status, cursor: session.seq })
    }

    if (pathname === '/api/end' && req.method === 'POST') {
      session.status = 'ended'
      persist()
      flushEvents()
      for (const parked of parkedPolls.splice(0)) {
        clearTimeout(parked.timer)
        send(parked.res, 204, {})
      }
      return send(res, 200, { ok: true, status: 'ended' })
    }

    // Shut the bridge down. Parked long-polls are answered first, otherwise their held sockets
    // keep the server alive and `stop` appears to hang.
    // `sidekick kill` sends { reason: 'kill' }: a parked poll is then told the session ended (410), because a
    // 204 reads as "poll again", and the next poll would start the bridge straight back up.
    if (pathname === '/api/shutdown' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}))
      const killed = Boolean(body && body.reason === 'kill')
      send(res, 200, { ok: true, stopping: true })
      for (const parked of parkedPolls.splice(0)) {
        clearTimeout(parked.timer)
        if (killed) send(parked.res, 410, { ended: 'kill' })
        else send(parked.res, 204, {})
      }
      for (const parked of parkedControls.splice(0)) {
        clearTimeout(parked.timer)
        send(parked.res, 200, { commands: [] })
      }
      flushEvents()
      setImmediate(() => {
        server.closeAllConnections()
        server.close()
      })
      return undefined
    }

    return send(res, 404, { error: `no route for ${req.method} ${pathname}` })
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${HOST}`)
    if (!originAllowed(req.headers.origin)) {
      return send(res, 403, { error: 'origin not allowed' })
    }
    if (req.method === 'POST' && !isJsonRequest(req)) {
      return send(res, 415, { error: 'POST bodies must be application/json' })
    }
    return route(req, res, url).catch((err) => send(res, 400, { error: err.message }))
  })

  // Parked responses hold the event loop open; without this a `stop` would hang.
  server.on('close', () => {
    for (const parked of [...parkedPolls.splice(0), ...parkedEvents.splice(0), ...parkedControls.splice(0)]) {
      clearTimeout(parked.timer)
    }
    clearInterval(driveSweep)
    // A drive request parked on this server will never be answered now. Expiring with a zero ttl
    // turns each one into a reason rather than a socket that closes without a body.
    drives.expire(now(), -1)
  })

  return {
    server,
    // Exposed for tests and for `stop`, which needs to know what it is shutting down.
    get session() { return session },
    reload: () => { session = stateImpl.load(repoRoot); return session },
    counts: () => ({ polls: parkedPolls.length, events: parkedEvents.length, controls: parkedControls.length }),
    // Reading the queue directly, because the only other way to ask "was anything queued?" is
    // GET /api/control — which parks for 25s when the answer is "no", i.e. exactly the case a test
    // most wants to assert.
    controlQueueLength: () => controlQueue.length,
    pendingDrives: () => drives.size(),
    endStaleGrant,
    // The drive sweep, callable directly so a test can expire a card without waiting out the interval.
    sweepDrives,
    // The route reads shotResults straight from this closure; this is purely so a test can assert
    // on an outcome without going through HTTP.
    shotOutcome: (messageId, el) => shotResults.get(`${messageId}#${el}`) || null,
    shotOutcomeCount: () => shotResults.size,
    launcherAlive,
    // So later tasks and tests can reach the store without rebuilding it.
    recordings: recordingsImpl,
    runs: runsImpl,
    // Exposed so a test can drive the launcher's result path directly if the HTTP route ever
    // becomes awkward to exercise.
    finishRun,
    // The session action log, and when this bridge started (a HAR says actions before it were lost).
    sessionActionsSince,
    startedAt: bridgeStartedAt
  }
}

function listen({ port = PORT, host = HOST, ...opts } = {}) {
  const bridge = createBridge(opts)
  return new Promise((resolve, reject) => {
    bridge.server.once('error', reject)
    bridge.server.listen(port, host, () => resolve({ ...bridge, port: bridge.server.address().port }))
  })
}

module.exports = {
  createBridge, listen, originAllowed, isJsonRequest, readBody,
  FOLDER_RUN_EXPORT_KEEP, MAX_BODY_BYTES, MAX_RESULT_BYTES, SESSION_ACTIONS_MAX, MAX_PANEL_HAR_BYTES, MAX_PANEL_EXPORT_BYTES, MAX_REPLAY_SHEET_GZ_BYTES, LAUNCHER_GRACE_MS, SHOT_PENDING_GRACE_MS, SHOT_RESULTS_MAX, RECORD_VERBS, BATCH_DRIVE_TTL_MS
}
