// The replayed DOM as the Elements tab shows it (Plan 15b ruling 12): a node's children, an element's
// ancestors, and its styles. Shadow roots and same-origin frames are rows of their own.
export const BOX_PROPS = [
  'display', 'position', 'width', 'height', 'margin', 'padding', 'border-width', 'font-family', 'font-size',
  'font-weight', 'color', 'background-color', 'z-index'
]

const shown = (n) => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim() !== '')

export function childrenOf(node) {
  if (node.nodeType === 9) return [...node.childNodes].filter((n) => n.nodeType === 1)
  const out = [...node.childNodes].filter(shown)
  if (node.nodeType === 1) {
    if (node.shadowRoot) out.push(node.shadowRoot)
    if (node.tagName === 'IFRAME') {
      let doc = null
      try { doc = node.contentDocument } catch { /* another site's */ }
      if (doc) out.push(doc)
    }
  }
  return out
}

// From the replay document down to the element's parent: a shadow root sits between its host and its
// children, a frame's document between the <iframe> and its <html>.
export function ancestorsOf(el, rootDoc) {
  const out = []
  let node = el
  for (let depth = 0; node && depth < 512; depth++) {
    let up = node.parentNode
    if (!up && node.nodeType === 11 && node.host) up = node.host
    if (!up && node.nodeType === 9 && node !== rootDoc) up = node.defaultView && node.defaultView.frameElement
    if (!up) break
    out.unshift(up)
    if (up === rootDoc) break
    node = up
  }
  return out
}

export function boxOf(win, el) {
  const cs = win.getComputedStyle(el)
  return BOX_PROPS.map((prop) => [prop, cs.getPropertyValue(prop)])
}

export function computedOf(win, el, filter = '') {
  const cs = win.getComputedStyle(el)
  const want = String(filter).trim().toLowerCase()
  const out = []
  for (let i = 0; i < cs.length; i++) {
    const prop = cs[i]
    const value = cs.getPropertyValue(prop)
    if (!want || prop.toLowerCase().includes(want) || String(value).toLowerCase().includes(want)) out.push([prop, value])
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}
