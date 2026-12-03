// The export's own fonts (Plan 15b ruling 7). The launcher kept each font the page loaded, and the zip carries
// them as replay/fonts/<hash>.<ext> with replay/fonts.json mapping each URL to its file. Each file becomes a
// blob: URL (the CSP allows fonts from blob:), and every `url(…)` naming one of those URLs is rewritten, so
// the replay shows the app's type without fetching anything.
const decoder = new TextDecoder()
const URL_REF = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/g

export function readFonts(files, makeUrl) {
  const byUrl = new Map()
  const made = []
  if (!files.has('replay/fonts.json')) return { byUrl, made }
  let listed = null
  try { listed = JSON.parse(decoder.decode(files.get('replay/fonts.json'))).fonts } catch { /* below */ }
  if (!Array.isArray(listed)) return { byUrl, made }
  const urlOfFile = new Map()
  for (const font of listed) {
    if (!font || typeof font.url !== 'string' || !files.has(font.file)) continue
    if (!urlOfFile.has(font.file)) {
      const url = makeUrl(files.get(font.file), typeof font.contentType === 'string' ? font.contentType : '')
      urlOfFile.set(font.file, url)
      made.push(url)
    }
    byUrl.set(font.url, urlOfFile.get(font.file))
  }
  return { byUrl, made }
}

// The blob: URL for one reference, or null. Absolute or resolved against the page's origin; the fragment
// never matters (`?#iefix`), and an empty query matches with or without its `?`.
function blobFor(ref, byUrl, base) {
  if (/^(data|blob):/i.test(ref)) return null
  let href
  try { href = new URL(ref, base || undefined).href } catch { return null }
  for (const candidate of [ref.split('#')[0], href.split('#')[0]]) {
    if (byUrl.has(candidate)) return byUrl.get(candidate)
    const bare = candidate.endsWith('?') ? candidate.slice(0, -1) : `${candidate}?`
    if (byUrl.has(bare)) return byUrl.get(bare)
  }
  return null
}

export function rewriteFontUrls(cssText, byUrl, base) {
  if (!byUrl.size || typeof cssText !== 'string' || !cssText.includes('url(')) return cssText
  return cssText.replace(URL_REF, (whole, dq, sq, bare) => {
    const blob = blobFor(dq ?? sq ?? bare, byUrl, base)
    return blob ? `url("${blob}")` : whole
  })
}
