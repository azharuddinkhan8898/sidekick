// A folder run's zip (Plan 21 ruling 12, folders spec §8.2): a root manifest listing the tests, each test's run
// export in its own folder, and the stylesheets and fonts they share stored once in shared/. Only the root
// manifest is read up front; a test is unpacked when it is opened, within the same caps as one run's export.
// testFiles is the bridge's (bridge/folder-run-zip.js) in the player's own copy; the folder-run fixture keeps
// the two in step.
import { ExportError, MAX_ENTRIES, MAX_UNZIPPED_BYTES, TOO_BIG, unzip } from './unzip'
import { parseExport } from './load'

export const FOLDER_RUN_FORMAT = 2
export const FOLDER_RUN_KIND = 'folder-run'
export const MAX_FOLDER_RUN_ENTRIES = 65534
const SHARED_ENTRY = /^replay\/(sheets\/[0-9a-f]{32}\.css|fonts\/[^/]+)$/
const TEST_DIR = /^tests\/([^/]+)\/$/
const decoder = new TextDecoder()

export const isFolderRun = (m) => Boolean(m && typeof m === 'object' && m.format === FOLDER_RUN_FORMAT && m.kind === FOLDER_RUN_KIND && Array.isArray(m.tests))

// Every entry's name, nothing inflated.
export function listNames(bytes) {
  const names = []
  unzip(bytes, { maxEntries: MAX_FOLDER_RUN_ENTRIES, filter: (name) => { names.push(name); return false } })
  return names
}

// The zip's root manifest.json, or null when it has none that parses.
export function rootManifest(bytes) {
  const files = unzip(bytes, { maxEntries: MAX_FOLDER_RUN_ENTRIES, filter: (name) => name === 'manifest.json' })
  if (!files.has('manifest.json')) return null
  try { return JSON.parse(decoder.decode(files.get('manifest.json'))) } catch { return null }
}

export function testFiles(files, dir) {
  const m = TEST_DIR.exec(String(dir))
  if (!m || m[1] === '.' || m[1] === '..') throw new Error('a test folder is tests/<name>/')
  const out = new Map()
  for (const [name, data] of files) if (name.startsWith(dir)) out.set(name.slice(dir.length), data)
  let listed = []
  try { listed = JSON.parse(decoder.decode(out.get('replay/shared.json'))).files || [] } catch { listed = [] }
  for (const name of Array.isArray(listed) ? listed : []) {
    if (typeof name !== 'string' || !SHARED_ENTRY.test(name)) continue
    const data = files.get(`shared/${name}`)
    if (data) out.set(name, data)
  }
  return out
}

// One test's files: its folder, then the shared files its shared.json names, counted against one export's caps.
function readTest(bytes, dir) {
  const own = unzip(bytes, { maxEntries: MAX_FOLDER_RUN_ENTRIES, maxBytes: MAX_UNZIPPED_BYTES, filter: (name) => name === `${dir}replay/shared.json` })
  let listed = []
  try { listed = JSON.parse(decoder.decode(own.get(`${dir}replay/shared.json`))).files || [] } catch { listed = [] }
  const wanted = new Set((Array.isArray(listed) ? listed : []).filter((n) => typeof n === 'string' && SHARED_ENTRY.test(n)).map((n) => `shared/${n}`))
  const files = unzip(bytes, { maxEntries: MAX_FOLDER_RUN_ENTRIES, maxBytes: MAX_UNZIPPED_BYTES, filter: (name) => name.startsWith(dir) || wanted.has(name) })
  if (files.size > MAX_ENTRIES) throw new ExportError(TOO_BIG)
  return testFiles(files, dir)
}

export function openFolderRun(bytes, name) {
  const manifest = rootManifest(bytes)
  if (!isFolderRun(manifest)) throw new ExportError("This export's manifest.json can't be read, so the export may be damaged.")
  const tests = manifest.tests
  return {
    kind: 'folder-run',
    name,
    manifest,
    tests,
    loadTest(n) {
      const test = tests.find((t) => t.n === n)
      if (!test || test.outcome === 'not-run') throw new ExportError(`Test ${n} was not run.`)
      let files
      try { files = readTest(bytes, test.dir) } catch (err) {
        if (err instanceof ExportError) throw err
        throw new ExportError("This export's manifest.json can't be read, so the export may be damaged.")
      }
      const exp = parseExport(files, test.recording || name)
      exp.folderRun = {
        name: manifest.title, batchId: manifest.batchId, n: test.n, of: tests.length,
        recording: test.recording, recordingRow: test.recordingRow, recordingRows: test.recordingRows
      }
      return exp
    }
  }
}
