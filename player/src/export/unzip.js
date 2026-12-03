// Unzip in the tab, within the bridge's limits (bridge/bundle.js MAX_UNZIPPED_BYTES, MAX_ENTRIES).
import { unzipSync } from 'fflate'

export const MAX_UNZIPPED_BYTES = 256 * 1024 * 1024
export const MAX_ENTRIES = 1024

// A file the player won't open, with the one sentence that says why (ruling 7).
export class ExportError extends Error {}

const NOT_A_ZIP = "This file isn't a zip, so it can't be a Sidekick export."
export const TOO_BIG = "This export unpacks to more than 256 MB or 1,024 files, which the player won't open."

// Spec §5.5: a lean recording download is a bare .recording.json, so it gets its own sentence.
export const RECORDING_FILE = "This is a recording, not an export: run it in Sidekick and open the run's zip."

function notAZip(bytes) {
  let i = 0
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i += 1
  if (bytes[i] === 0x7b) {
    let doc = null
    try { doc = JSON.parse(new TextDecoder().decode(bytes)) } catch { /* not JSON either */ }
    if (doc && doc.format === 'sidekick-recording') return new ExportError(RECORDING_FILE)
  }
  return new ExportError(NOT_A_ZIP)
}

const looksLikeZip = (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6))

// Plan 21 ruling 4: `filter(name)` keeps an entry; one it skips is never inflated and doesn't count toward
// maxBytes (it still counts toward maxEntries), as the bridge's readZip does.
export function unzip(bytes, { maxBytes = MAX_UNZIPPED_BYTES, maxEntries = MAX_ENTRIES, filter = null } = {}) {
  if (!looksLikeZip(bytes)) throw notAZip(bytes)
  let entries = 0
  let total = 0
  let out
  try {
    // The sizes the zip declares are checked before anything is inflated.
    out = unzipSync(bytes, {
      filter(file) {
        entries += 1
        if (entries > maxEntries) throw new ExportError(TOO_BIG)
        if (filter && !filter(file.name)) return false
        total += file.originalSize
        if (total > maxBytes) throw new ExportError(TOO_BIG)
        return true
      }
    })
  } catch (err) {
    if (err instanceof ExportError) throw err
    throw new ExportError(NOT_A_ZIP)
  }
  return new Map(Object.entries(out))
}
