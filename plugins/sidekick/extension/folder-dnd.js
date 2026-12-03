// plugins/sidekick/extension/folder-dnd.js
// Where a dragged recording would land (Plan 20, ruling 13; spec §5.2). Pure, so the panel can ask it on
// every dragover to mark the target, and ask it again on drop to send the move. A drop that would change
// nothing — onto the dragged row itself, or into the slot just before or after it — is null, so it marks
// nothing and sends nothing (spec §4: a drop the user didn't see coming is a failure).
//
//   dragged    the recording id being dragged
//   over       { type: 'folder', id } (a folder's head) | { type: 'row', id } (a recording's row) | { type: 'top' }
//   half       'before' | 'after' — which half of the row the pointer is over
//   folders    [{ id, recordingIds }] in the list's order
//   folderOf   (recordingId) → folder id | null
//
// → { folderId, index } into a folder, { folderId: null } out to the top level, or null.
;(function (root) {
  function dropIntent({ dragged, over, half, folders = [], folderOf = () => null } = {}) {
    if (!dragged || !over) return null
    const from = folderOf(dragged) || null
    const into = (folderId, index) => {
      const folder = folders.find((f) => f.id === folderId)
      if (!folder) return null
      const without = (folder.recordingIds || []).filter((id) => id !== dragged)
      const at = Math.min(Math.max(index(without), 0), without.length)
      // Its own place in its own folder: nothing would change.
      if (from === folderId && (folder.recordingIds || []).indexOf(dragged) === at) return null
      return { folderId, index: at }
    }
    if (over.type === 'folder') return into(over.id, (without) => without.length)
    if (over.type === 'row') {
      if (over.id === dragged) return null
      const folderId = folderOf(over.id) || null
      if (folderId) return into(folderId, (without) => without.indexOf(over.id) + (half === 'after' ? 1 : 0))
      return from ? { folderId: null } : null
    }
    if (over.type === 'top') return from ? { folderId: null } : null
    return null
  }

  root.DEV_CHAT_FOLDER_DND = { dropIntent }
  if (typeof module !== 'undefined' && module.exports) module.exports = root.DEV_CHAT_FOLDER_DND
})(typeof globalThis !== 'undefined' ? globalThis : this)
