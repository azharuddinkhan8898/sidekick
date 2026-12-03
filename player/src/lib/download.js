// Save bytes as a file. application/octet-stream keeps the name's extension: Chromium renames an unknown
// extension saved as application/json (HANDOFF, Facts learned).
export function downloadBytes(bytes, filename) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
