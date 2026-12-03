// An export zip → one LoadedExport (Plan 15 Task 3). A file the player can't open at all is one sentence
// (ruling 7); a part it can't read becomes a note, and the rest still opens (spec §8.4).
import { ExportError, RECORDING_FILE, unzip } from './unzip'
import { restoreSheets } from './sheets'
import { labelBlocked } from './blocked'
import { readFonts, rewriteFontUrls } from './fonts'
import { FOLDER_RUN_FORMAT, isFolderRun, openFolderRun, rootManifest } from './folder-run'

export { ExportError }

export const FORMAT = 1
const decoder = new TextDecoder()
const textOf = (bytes) => decoder.decode(bytes)

const FOLDER_FILE = 'This is a folder of recordings, not an export: import it in Sidekick.'
// Plan 21: a single export stays format 1; a folder run's root manifest is format 2.
const newerPlayer = (format) => new ExportError(`This export needs a newer player (it's format ${format}; this player reads formats 1 and ${FOLDER_RUN_FORMAT}).`)

function readManifest(files) {
  if (!files.has('manifest.json')) {
    if (files.has('folder.json')) throw new ExportError(FOLDER_FILE)
    if (files.has('recording.json')) throw new ExportError(RECORDING_FILE)
    if (files.has('artifact.json')) {
      throw new ExportError('This is a run zip from before Sidekick 0.34: download the run again from Sidekick to open it here.')
    }
    throw new ExportError("This zip isn't a Sidekick export: it has no manifest.json.")
  }
  let manifest = null
  try { manifest = JSON.parse(textOf(files.get('manifest.json'))) } catch { /* said below */ }
  if (!manifest || typeof manifest !== 'object' || !Number.isInteger(manifest.format) || manifest.format < 1) {
    throw new ExportError("This export's manifest.json can't be read, so the export may be damaged.")
  }
  if (manifest.format > FORMAT) throw newerPlayer(manifest.format)
  return {
    ...manifest,
    problems: Array.isArray(manifest.problems) ? manifest.problems : [],
    gaps: Array.isArray(manifest.gaps) ? manifest.gaps : []
  }
}

const blobUrl = (bytes, type) => URL.createObjectURL(new Blob([bytes], { type }))

function readReplay(files, manifest, makeFontUrl) {
  const none = (replayNote) => ({ replay: null, replayNote, missingSheets: [], fontUrls: [] })
  if (manifest.replay && manifest.replay.included === false) {
    const reason = manifest.replay.reason
    return none(reason ? `No screen recording in this export: ${reason}.` : 'No screen recording in this export.')
  }
  const unreadable = "The screen recording in this export can't be read."
  if (!files.has('replay/events.json')) return none(manifest.replay ? unreadable : 'No screen recording in this export.')
  let events = null
  try { events = JSON.parse(textOf(files.get('replay/events.json'))) } catch { /* said below */ }
  if (!Array.isArray(events) || !events.some((e) => e && e.type === 4) || !events.some((e) => e && e.type === 2)) return none(unreadable)
  // Plan 15b: the fonts first, so each sheet is rewritten once, before rrweb's CSS cache (keyed by text) sees it.
  const { byUrl, made } = readFonts(files, makeFontUrl)
  const base = typeof manifest.origin === 'string' ? manifest.origin : ''
  const rewrite = (text) => rewriteFontUrls(text, byUrl, base)
  const sheets = new Map()
  for (const [name, bytes] of files) {
    const m = /^replay\/sheets\/([0-9a-f]{32})\.css$/.exec(name)
    if (m) sheets.set(m[1], rewrite(textOf(bytes)))
  }
  const { missingSheets } = restoreSheets(events, sheets, { rewrite })
  labelBlocked(events)
  // A loop, not Math.min(...times): spreading more than ~120,000 arguments overflows the stack.
  let firstTs = Infinity
  let lastTs = -Infinity
  for (const e of events) {
    if (!Number.isFinite(e.timestamp)) continue
    if (e.timestamp < firstTs) firstTs = e.timestamp
    if (e.timestamp > lastTs) lastTs = e.timestamp
  }
  return { replay: { events, firstTs, lastTs, sheets: [...sheets.values()] }, replayNote: '', missingSheets, fontUrls: made, fonts: byUrl.size }
}

export function parseExport(files, name, { makeFontUrl = blobUrl } = {}) {
  const manifest = readManifest(files)
  const notes = []
  const readJson = (file, { optional = false } = {}) => {
    if (!files.has(file)) {
      if (!optional) notes.push(`${file} is missing from this export.`)
      return null
    }
    try { return JSON.parse(textOf(files.get(file))) } catch {
      notes.push(`${file} can't be read.`)
      return null
    }
  }
  const har = readJson('network.har')
  const consoleDoc = readJson('console.json')
  const actionsDoc = readJson('actions.json')
  const context = readJson('context.json', { optional: true })
  const artifact = manifest.kind === 'run' ? readJson('run/artifact.json', { optional: true }) : null
  const summary = files.has('summary.md') ? textOf(files.get('summary.md')) : ''
  if (!summary) notes.push('summary.md is missing from this export.')
  const { fontUrls, fonts = 0, ...replayParts } = readReplay(files, manifest, makeFontUrl)
  let released = false
  return {
    name,
    manifest,
    ...replayParts,
    fonts,
    // The fonts' blob: URLs, revoked once when the export closes.
    release() {
      if (released) return
      released = true
      for (const url of fontUrls) URL.revokeObjectURL(url)
    },
    har: har && har.log && Array.isArray(har.log.entries) ? har : null,
    harBytes: files.get('network.har') || null,
    console: consoleDoc && Array.isArray(consoleDoc.entries) ? consoleDoc.entries : [],
    actions: actionsDoc && Array.isArray(actionsDoc.actions) ? actionsDoc.actions : [],
    steps: artifact && Array.isArray(artifact.steps) ? artifact.steps : null,
    outcome: artifact && typeof artifact.outcome === 'string' ? artifact.outcome : null,
    context: context && typeof context === 'object' ? context : null,
    summary,
    notes
  }
}

// The loader takes a source (spec §8.2, ruling 6): a File today, a URL once upload-and-link exists.
export async function loadExport(source) {
  if (source && source.kind === 'url') throw new ExportError("Opening a link isn't available yet.")
  if (!source || source.kind !== 'file' || !source.file) throw new ExportError("This file isn't a zip, so it can't be a Sidekick export.")
  const bytes = new Uint8Array(await source.file.arrayBuffer())
  const name = source.file.name.replace(/\.zip$/i, '')
  // Plan 21 ruling 12: the root manifest alone first; a folder run unpacks a test only when it is opened.
  const root = rootManifest(bytes)
  if (root && Number.isInteger(root.format) && root.format > FORMAT) {
    if (!isFolderRun(root)) throw newerPlayer(root.format)
    return openFolderRun(bytes, name)
  }
  return parseExport(unzip(bytes), name)
}
