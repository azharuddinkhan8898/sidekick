// plugins/sidekick/bridge/folders.js
// Recording folders (Plan 20, spec §5.1). Every project's folders live in one folders.json beside
// recordings/, mode 0600, written to a .tmp and renamed so a crash never leaves half a file.
//
// A recording's own file never says which folder it is in: a move rewrites only this file, so moving a
// recording can't damage it, and an older Sidekick reading recordings/ sees nothing new. A folder is a
// name and an ordered list of recording ids; that list *is* the folder's order (a folder run follows it).
//
// The store keeps ids as given. The bridge's views drop ids whose recording is gone, and call forget()
// whenever a recording is deleted. A file that doesn't parse is set aside as folders.json.bad-<ts> and read
// as empty: losing the folders is recoverable, losing the recordings list over it would not be.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { STATE_DIR } = require('./state')

const MAX_FOLDER_NAME = 80
const VERSION = 1

const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
// Final review I3: a name is one line — runs of whitespace and control characters become one space.
const cleanName = (name) => String(name == null ? '' : name).replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
// Final review I1: a hand edit can leave out or mistype any field; every folder reads in one shape.
const shapeOf = (f) => ({
  ...f,
  name: String(f.name == null ? '' : f.name),
  projectRoot: String(f.projectRoot == null ? '' : f.projectRoot),
  recordingIds: Array.isArray(f.recordingIds) ? f.recordingIds.filter((id) => typeof id === 'string') : [],
  lastRun: f.lastRun && typeof f.lastRun === 'object' ? f.lastRun : null
})
const byName = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' })

function createFolders({ file = path.join(STATE_DIR, 'folders.json'), log = () => {} } = {}) {
  // Read on every call, as recordings.js reads its folder: the bridge is the one writer, and a hand edit
  // shows at once.
  function readAll() {
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
    try {
      const doc = JSON.parse(text)
      if (!doc || !Array.isArray(doc.folders)) throw new Error('no folders list')
      return doc.folders.filter((f) => f && typeof f.id === 'string').map(shapeOf)
    } catch (err) {
      const aside = `${file}.bad-${Date.now()}`
      try { fs.renameSync(file, aside) } catch { /* reading it as empty is still right */ }
      log(`folders.json could not be read (${err.message}); kept as ${path.basename(aside)}, starting with no folders`)
      return []
    }
  }

  function writeAll(folders) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify({ version: VERSION, folders }, null, 2)}\n`, { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  }

  // Change one folder in place and write; null when there is no such folder.
  function update(id, change) {
    const folders = readAll()
    const folder = folders.find((f) => f.id === id)
    if (!folder) return null
    change(folder)
    writeAll(folders)
    return folder
  }

  function checkName(name, projectRoot, exceptId, folders = readAll()) {
    const clean = cleanName(name)
    if (!clean) throw new Error('a folder needs a name')
    if (clean.length > MAX_FOLDER_NAME) throw new Error(`a folder name is at most ${MAX_FOLDER_NAME} characters`)
    if (folders.some((f) => f.id !== exceptId && f.projectRoot === projectRoot && sameName(f.name, clean))) {
      throw new Error(`a folder called "${clean}" already exists`)
    }
    return clean
  }

  // No projectRoot: every project's folders (the bridge always passes one).
  const list = ({ projectRoot } = {}) => readAll()
    .filter((f) => projectRoot === undefined || f.projectRoot === projectRoot)
    .sort(byName)

  const get = (id) => readAll().find((f) => f.id === id) || null

  const findByName = (name, projectRoot) => readAll()
    .find((f) => f.projectRoot === projectRoot && sameName(f.name, name)) || null

  function create({ name, projectRoot = '' } = {}) {
    const folders = readAll()
    const folder = {
      id: `f_${crypto.randomBytes(4).toString('hex')}`,
      name: checkName(name, projectRoot, null, folders),
      projectRoot,
      recordingIds: [],
      createdAt: new Date().toISOString(),
      lastRun: null
    }
    folders.push(folder)
    writeAll(folders)
    return folder
  }

  function rename(id, name) {
    const folders = readAll()
    const folder = folders.find((f) => f.id === id)
    if (!folder) return null
    folder.name = checkName(name, folder.projectRoot, id, folders)
    writeAll(folders)
    return folder
  }

  function remove(id) {
    const folders = readAll()
    const i = folders.findIndex((f) => f.id === id)
    if (i < 0) return null
    const [removed] = folders.splice(i, 1)
    writeAll(folders)
    return removed
  }

  // A recording is in one folder at most (F1): out of every folder first, then into this one.
  function place(recordingId, folderId, { index } = {}) {
    const folders = readAll()
    const target = folderId == null ? null : folders.find((f) => f.id === folderId)
    if (folderId != null && !target) return null
    for (const f of folders) f.recordingIds = f.recordingIds.filter((id) => id !== recordingId)
    if (target) {
      const at = Number.isInteger(index) ? Math.min(Math.max(index, 0), target.recordingIds.length) : target.recordingIds.length
      target.recordingIds.splice(at, 0, recordingId)
    }
    writeAll(folders)
    return target
  }

  const folderOf = (recordingId) => readAll().find((f) => f.recordingIds.includes(recordingId)) || null

  function forget(recordingId) {
    const folders = readAll()
    if (!folders.some((f) => f.recordingIds.includes(recordingId))) return
    for (const f of folders) f.recordingIds = f.recordingIds.filter((id) => id !== recordingId)
    writeAll(folders)
  }

  const setOrder = (id, recordingIds) => update(id, (f) => { f.recordingIds = [...recordingIds] })
  const setLastRun = (id, lastRun) => update(id, (f) => { f.lastRun = lastRun })

  // The suffix always fits: the base is shortened so "<base> (copy N)" stays within MAX_FOLDER_NAME.
  function freeFolderName(name, projectRoot) {
    const base = cleanName(name) || 'folder'
    const folders = readAll()
    const taken = (n) => folders.some((f) => f.projectRoot === projectRoot && sameName(f.name, n))
    if (!taken(base)) return base
    for (let i = 1; ; i += 1) {
      const suffix = ` (copy${i === 1 ? '' : ` ${i}`})`
      const next = `${base.slice(0, MAX_FOLDER_NAME - suffix.length).trimEnd()}${suffix}`
      if (!taken(next)) return next
    }
  }

  // An import that fails half way puts every folder back as it was (Plan 20 ruling 11).
  const snapshot = () => readAll()
  const restoreAll = (folders) => writeAll(folders)

  return { list, get, byName: findByName, create, rename, remove, place, folderOf, forget, setOrder, setLastRun, freeFolderName, snapshot, restoreAll }
}

module.exports = { createFolders, cleanName, MAX_FOLDER_NAME }
