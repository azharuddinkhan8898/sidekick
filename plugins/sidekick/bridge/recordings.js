// plugins/sidekick/bridge/recordings.js
// Saved recordings. One JSON file per recording under the state folder's recordings/, mode 0600.
//
// Three properties differ from the evidence store next door, and each is deliberate:
//
//   - **Never pruned.** Evidence bundles are a debugging by-product and keeping the last 20 is
//     plenty. A recording is an asset somebody built by hand, and silently dropping the 21st would
//     be indefensible. Deletion is explicit only.
//   - **Untouched by `reset`.** A reset empties the conversation. Recordings are not conversation.
//   - **0600 for a different reason.** A recording holds the values the user actually typed, which on
//     a payment flow is a card number. Redaction happens on the way *out* to the agent, so the file
//     itself is raw — which is exactly why it never leaves this directory and never enters the repo.
//     Export is the sanitised path; see bridge/export.js.
//
// Names are unique, case-insensitively, because a name is what the CLI resolves to an id.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { STATE_DIR } = require('./state')

const MAX_SLUG = 60

// Filename-safe and never empty: the slug becomes part of an exported spec's filename.
const slugify = (name) => String(name || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, MAX_SLUG)
  .replace(/-+$/, '') || 'recording'

function createRecordings({ dir = path.join(STATE_DIR, 'recordings') } = {}) {
  const ensure = () => {
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }
  const fileFor = (id) => path.join(dir, `${id}.json`)

  function readAll() {
    ensure()
    const out = []
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8')))
      } catch {
        // A half-written or hand-edited file must not take the whole list down with it.
      }
    }
    return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  }

  function write(recording) {
    ensure()
    fs.writeFileSync(fileFor(recording.id), `${JSON.stringify(recording, null, 2)}\n`, { mode: 0o600 })
    return recording
  }

  const get = (id) => readAll().find((r) => r.id === id) || null

  const byName = (name) => readAll()
    .find((r) => String(r.name).toLowerCase() === String(name).toLowerCase()) || null

  // Unique within what one project sees: its own recordings and the legacy ones every project lists.
  const visibleTo = (projectRoot) => (r) => !projectRoot || !r.projectRoot || r.projectRoot === projectRoot
  const nameTaken = (name, exceptId, projectRoot) => readAll().some((r) =>
    r.id !== exceptId && visibleTo(projectRoot)(r) && String(r.name).toLowerCase() === String(name).toLowerCase())

  // An import must not refuse over a name the importer already uses — it says what it became instead.
  // Plan 20: a Replace passes the replaced recording's id, so its own name doesn't count as taken.
  function freeName(name, projectRoot, exceptId = null) {
    const base = String(name || '').trim() || 'recording'
    if (!nameTaken(base, exceptId, projectRoot)) return base
    for (let i = 1; ; i += 1) {
      const next = `${base} (copy${i === 1 ? '' : ` ${i}`})`
      if (!nameTaken(next, exceptId, projectRoot)) return next
    }
  }

  // One shape for a new recording and a replaced one (Plan 20), so both write the same keys in the same order.
  const shape = ({ id, name, createdAt, projectRoot }, recording) => ({
    id,
    name,
    slug: slugify(name),
    createdAt,
    startUrl: recording.startUrl || '',
    startOrigin: Number.isInteger(recording.startOrigin) ? recording.startOrigin : null,
    // Spec §7.8. Empty on a recording from before per-project lists: it is "legacy", shown everywhere.
    projectRoot: projectRoot || '',
    env: recording.env || '',
    viewport: recording.viewport || null,
    lang: recording.lang || '',
    recordedAs: recording.recordedAs || '',
    // Plan 18: only when there are some, so a recording without inputs is stored as it always was.
    ...(Array.isArray(recording.inputs) && recording.inputs.length ? { inputs: recording.inputs } : {}),
    // Plan 19: the Run table's rows, likewise only when there are some.
    ...(Array.isArray(recording.rows) && recording.rows.length ? { rows: recording.rows } : {}),
    steps: recording.steps || [],
    lastRun: recording.lastRun || null,
    // Plan 20 (F29): the recording an imported one came from, so a later import of it is a Replace.
    ...(typeof recording.originId === 'string' && recording.originId ? { originId: recording.originId } : {})
  })

  function create(recording) {
    const name = String((recording && recording.name) || '').trim()
    if (!name) throw new Error('a recording needs a name')
    if (nameTaken(name, null, recording.projectRoot)) {
      throw new Error(`a recording called "${name}" already exists — rename or delete it first`)
    }
    return write(shape({ id: `r_${crypto.randomBytes(4).toString('hex')}`, name, createdAt: new Date().toISOString(), projectRoot: recording.projectRoot }, recording))
  }

  // Plan 20 (F30): an import's Replace. The recording keeps its id (so its runs and folder place stay), its
  // createdAt and its project; everything else comes from the file.
  // Final review I2 (spec §5.1): replacing a legacy recording stamps it with the importing project, given
  // as `projectRoot`; a recording that has one keeps it.
  function replace(id, fields, { projectRoot } = {}) {
    const old = get(id)
    if (!old) return null
    const root = old.projectRoot || projectRoot || ''
    const name = String((fields && fields.name) || '').trim()
    if (!name) throw new Error('a recording needs a name')
    if (nameTaken(name, id, root)) throw new Error(`a recording called "${name}" already exists`)
    return write(shape({ id: old.id, name, createdAt: old.createdAt, projectRoot: root }, fields))
  }

  // Plan 20: an import that failed half way puts a replaced recording back exactly as it was.
  const restore = (recording) => write(recording)

  function rename(id, name) {
    const recording = get(id)
    if (!recording) return null
    const next = String(name || '').trim()
    if (!next) throw new Error('a recording needs a name')
    if (nameTaken(next, id, recording.projectRoot)) throw new Error(`a recording called "${next}" already exists`)
    recording.name = next
    recording.slug = slugify(next)
    return write(recording)
  }

  // Plan 13/14 kept the session beside a recording: <id>.har and <id>/bundle/. Plan 20 (ruling 9) stopped
  // writing them; recordings saved before 0.40.0 still have them, and remove() deletes them. An id is a
  // store id, never a path.
  const harFor = (id) => (/^[A-Za-z0-9_-]+$/.test(String(id)) ? path.join(dir, `${id}.har`) : null)

  function remove(id) {
    try {
      fs.unlinkSync(fileFor(id))
      const har = harFor(id)
      if (har) fs.rmSync(har, { force: true })
      // The reference images belong to this recording alone — nothing else can name them once the
      // JSON that points at them is gone, so leaving the folder behind would just be an orphan with
      // no way back to a recording name.
      fs.rmSync(imageDir(id), { recursive: true, force: true })
      return true
    } catch {
      return false
    }
  }

  // A checkpoint's reference image, for design-fidelity comparison at replay time. Stored as a plain
  // file rather than inline in the recording JSON for the same reason evidence.js keeps bundles
  // separate from state.json: one home each, so the JSON a human might open stays readable instead of
  // growing a base64 blob per checkpoint. 0600, matching the recording it belongs to — a reference
  // image is as much "something the user provided" as a typed card number is.
  const imageDir = (id) => path.join(dir, id)
  const referenceImagePath = (id, n) => path.join(imageDir(id), `${n}.png`)

  function writeReferenceImage(id, n, buffer) {
    fs.mkdirSync(imageDir(id), { recursive: true, mode: 0o700 })
    fs.writeFileSync(referenceImagePath(id, n), buffer, { mode: 0o600 })
    return referenceImagePath(id, n)
  }

  function readReferenceImage(id, n) {
    try {
      return fs.readFileSync(referenceImagePath(id, n))
    } catch {
      return null // never recorded, or the recording/step was deleted since
    }
  }

  function deleteReferenceImage(id, n) {
    try {
      fs.unlinkSync(referenceImagePath(id, n))
    } catch {
      // Nothing there to delete — not an error, just nothing to clean up.
    }
  }

  function setLastRun(id, lastRun) {
    const recording = get(id)
    if (!recording) return null
    recording.lastRun = lastRun
    return write(recording)
  }

  // Plan 19 (I11): the Run table's rows, saved when the user presses Run. null takes the key away, so a
  // recording back to "the defaults" is stored as it was before it had rows.
  function setRows(id, rows) {
    const recording = get(id)
    if (!recording) return null
    if (Array.isArray(rows) && rows.length) recording.rows = rows
    else delete recording.rows
    return write(recording)
  }

  const countChecks = (recording) =>
    ((recording && recording.steps) || []).filter((s) => s.verb === 'checkpoint').length

  const plainInputCount = (r) => {
    const count = (r.inputs || []).filter((input) => !input.secret).length
    return count > 0 ? { inputs: count } : {}
  }

  // Plan 20: whole recordings this project sees, for an import to match against (list() has no originId).
  const visible = ({ projectRoot } = {}) => readAll().filter(visibleTo(projectRoot))

  // Summaries only: the list view renders one row per recording and has no use for step bodies,
  // which are the large half of the file.
  const list = ({ projectRoot } = {}) => readAll().filter(visibleTo(projectRoot)).map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    createdAt: r.createdAt,
    steps: (r.steps || []).length,
    checks: countChecks(r),
    lastRun: r.lastRun || null,
    legacy: !r.projectRoot,
    env: r.env || '',
    // Plan 19: the inputs a Run table has columns for. Only when there are some, so other summaries are
    // as they were.
    ...plainInputCount(r)
  }))

  return {
    create, replace, restore, get, byName, list, visible, rename, remove, setLastRun, setRows, countChecks, dir, slugify, freeName,
    referenceImagePath, writeReferenceImage, readReferenceImage, deleteReferenceImage
  }
}

module.exports = { createRecordings, slugify, MAX_SLUG }
