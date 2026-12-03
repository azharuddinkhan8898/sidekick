// plugins/sidekick/bridge/folder-file.js
// A folder of recordings as one file to share (Plan 20, spec §5.5, F25). The zip holds a small folder.json
// (the folder's name and its recordings in order, each with its origin id) and each recording exactly as
// its own lean download would be (recording-file.js packEntries) in a folder of its own:
//
//   folder.json
//   recordings/01-overview-loads/recording.json
//   recordings/02-todos-inputs/recording.json
//   recordings/02-todos-inputs/images/3.png
//
// readShared() reads either kind of shared file — a recording or a folder — for the import route, and
// refuses the whole file in one line if any part of it can't be read.
'use strict'
const { buildZip, readZip } = require('./zip')
const recordingFile = require('./recording-file')
const { slugify } = require('./recordings')
const { cleanName, MAX_FOLDER_NAME } = require('./folders')

const FOLDER_FORMAT = 'sidekick-folder'
const FOLDER_VERSION = 1

const position = (i) => String(i + 1).padStart(2, '0')
const SAFE_PATH = /^recordings\/[A-Za-z0-9._-]+\/$/

function packFolder(folder, recordings, { readReferenceImage = () => null } = {}) {
  const listed = []
  const entries = []
  recordings.forEach((recording, i) => {
    const dir = `recordings/${position(i)}-${recording.slug || slugify(recording.name)}/`
    const files = recordingFile.packEntries(recording, { readReferenceImage })
    listed.push({ path: dir, name: recording.name, originId: recording.originId || recording.id })
    for (const file of files) entries.push({ name: `${dir}${file.name}`, data: file.data })
  })
  const doc = { format: FOLDER_FORMAT, version: FOLDER_VERSION, name: folder.name, recordings: listed }
  return {
    filename: `${slugify(folder.name)}.folder.zip`,
    type: 'application/zip',
    buffer: buildZip([{ name: 'folder.json', data: `${JSON.stringify(doc, null, 2)}\n` }, ...entries])
  }
}

function readFolder(files, what) {
  let doc
  try { doc = JSON.parse(files.get('folder.json').toString('utf8')) } catch { throw new Error(`${what}: folder.json can't be read`) }
  if (!doc || typeof doc !== 'object' || doc.format !== FOLDER_FORMAT) throw new Error(`${what} is not a Sidekick folder`)
  if (doc.version !== FOLDER_VERSION) throw new Error(`${what} is folder format version ${doc.version}; this Sidekick reads version ${FOLDER_VERSION} — update the plugin`)
  if (!Array.isArray(doc.recordings)) throw new Error(`${what}: folder.json lists no recordings`)
  // Final review I3: checked here, before anything is written, in the store's own terms.
  const name = cleanName(doc.name)
  if (!name) throw new Error(`${what}: the folder has no name`)
  if (name.length > MAX_FOLDER_NAME) throw new Error(`${what}: the folder's name is over ${MAX_FOLDER_NAME} characters`)
  const entries = doc.recordings.map((listed, i) => {
    const k = i + 1
    const dir = listed && typeof listed.path === 'string' ? listed.path : ''
    if (!SAFE_PATH.test(dir) || dir.split('/').includes('..')) throw new Error(`${what}: recording ${k} has a bad path`)
    const label = `recording ${k} ("${String((listed && listed.name) || '')}")`
    if (!files.has(`${dir}recording.json`)) throw new Error(`${what}: ${label} has no recording.json`)
    let recording
    try {
      recording = recordingFile.parseRecordingJson(files.get(`${dir}recording.json`).toString('utf8'), 'its recording.json')
    } catch (err) {
      throw new Error(`${what}: ${label}: ${err.message}`)
    }
    if (!recording.originId && typeof listed.originId === 'string') recording.originId = listed.originId
    const images = new Map()
    for (const [file, data] of files) {
      if (!file.startsWith(`${dir}images/`)) continue
      const m = /^(\d+)\.(?:png|jpe?g)$/.exec(file.slice(`${dir}images/`.length))
      if (m) images.set(Number(m[1]), data)
    }
    return { recording, images }
  })
  return { kind: 'folder', name, entries }
}

// A recording file (.recording.json, a lean .recording.zip, an old zip or a Plan 14 export) or a folder zip.
function readShared(buffer, { filename = '' } = {}) {
  const what = filename || 'the file'
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50 && buf.length <= recordingFile.MAX_FILE_BYTES) {
    let files = null
    try {
      files = readZip(buf, { maxBytes: recordingFile.MAX_UNZIPPED_BYTES, maxEntries: recordingFile.MAX_ENTRIES })
    } catch { /* unpack below says why, in its words */ }
    if (files && files.has('folder.json')) return readFolder(files, what)
  }
  const { recording, images } = recordingFile.unpack(buf, { filename })
  return { kind: 'recording', entries: [{ recording, images }] }
}

module.exports = { packFolder, readShared, position, FOLDER_FORMAT, FOLDER_VERSION }
