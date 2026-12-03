// The element under a point of the replayed page, and how to name it (Plan 15b rulings 10 and 13). The player
// asks the replayed document itself: rrweb keeps its frame at pointer-events: none, so nothing else can.
const MAX_DEPTH = 16
const RRWEB_CLASSES = new Set([':hover', 'rrweb-paused'])
const first = (list) => (list && list.length ? list[0] : null)

function frameDocOf(el) {
  if (el.tagName !== 'IFRAME') return null
  try { return el.contentDocument || null } catch { return null }
}

// elementsFromPoint, not elementFromPoint: an in-page overlay with pointer-events: none is already left out.
// From there into an open shadow root, and into a same-origin frame at the point less the frame's offset.
export function elementAt(doc, x, y) {
  if (!doc || typeof doc.elementsFromPoint !== 'function') return null
  let el = first(doc.elementsFromPoint(x, y))
  for (let depth = 0; el && depth < MAX_DEPTH; depth++) {
    const root = el.shadowRoot
    if (root && typeof root.elementsFromPoint === 'function') {
      const inner = first(root.elementsFromPoint(x, y))
      if (inner && inner !== el) { el = inner; continue }
    }
    const frameDoc = frameDocOf(el)
    if (frameDoc && typeof frameDoc.elementsFromPoint === 'function') {
      const box = el.getBoundingClientRect()
      x -= box.left + (el.clientLeft || 0)
      y -= box.top + (el.clientTop || 0)
      const inner = first(frameDoc.elementsFromPoint(x, y))
      if (inner) { el = inner; continue }
    }
    break
  }
  return el || null
}

// The element's box in the replay document: its own rect plus each enclosing frame's offset.
export function rectOf(el, rootDoc) {
  const r = el.getBoundingClientRect()
  let left = r.left
  let top = r.top
  let doc = el.ownerDocument
  for (let depth = 0; doc && doc !== rootDoc && depth < MAX_DEPTH; depth++) {
    const frame = doc.defaultView && doc.defaultView.frameElement
    if (!frame) break
    const f = frame.getBoundingClientRect()
    left += f.left + (frame.clientLeft || 0)
    top += f.top + (frame.clientTop || 0)
    doc = frame.ownerDocument
  }
  return { left, top, width: r.width, height: r.height }
}

// Where an element sits, by tag: its ancestors' tags down to it. rrweb's ids restart with each document (an
// F5), so a pick re-resolved by id is the same element only if it still sits in the same place (final review I1).
export function tagPathOf(el) {
  const parts = []
  for (let node = el, depth = 0; node && depth < 512; depth++) {
    if (node.nodeType === 1) parts.unshift(node.tagName)
    else if (node.nodeType === 11) parts.unshift('#shadow-root')
    else if (node.nodeType === 9) parts.unshift('#document')
    node = node.parentNode || (node.nodeType === 11 ? node.host : null)
  }
  return parts.join('>')
}

export const isBlocked = (el) => Boolean(el && el.hasAttribute && el.hasAttribute('data-sk-blocked'))

export function labelOf(el) {
  const tag = el.tagName.toLowerCase()
  const id = el.id ? `#${el.id}` : ''
  // rrweb's own classes aren't the page's: ':hover' under its replayed mouse, 'rrweb-paused' on <html>.
  const classes = String(el.getAttribute('class') || '').split(/\s+/).filter((c) => c && !RRWEB_CLASSES.has(c))
  const shown = classes.slice(0, 3).map((c) => `.${c}`).join('')
  return `${tag}${id}${shown}${classes.length > 3 ? '…' : ''}`
}

const quoted = (value) => `"${String(value).replace(/["\\]/g, '\\$&')}"`

function anchorOf(el) {
  const testId = el.getAttribute('data-testid')
  if (testId) return `[data-testid=${quoted(testId)}]`
  if (el.id) {
    const root = el.getRootNode ? el.getRootNode() : el.ownerDocument
    let count = 0
    try { count = root.querySelectorAll(`[id=${quoted(el.id)}]`).length } catch { /* unusual id */ }
    if (count === 1) return /^[A-Za-z][\w-]*$/.test(el.id) ? `#${el.id}` : `[id=${quoted(el.id)}]`
  }
  return null
}

// A selector that finds this element in the replay's DOM (not Sidekick's picker selector): data-testid, a
// unique id, else a nth-of-type path from the nearest ancestor that has one of those (or body).
export function selectorOf(el) {
  const parts = []
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    const anchor = anchorOf(node)
    if (anchor) { parts.unshift(anchor); break }
    const tag = node.tagName.toLowerCase()
    if (tag === 'body' || tag === 'html') { parts.unshift(tag); break }
    let n = 1
    for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) if (sib.tagName === node.tagName) n++
    parts.unshift(`${tag}:nth-of-type(${n})`)
  }
  return parts.join(' > ')
}
