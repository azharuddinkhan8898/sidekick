// Blocked and other sites' frames as labelled boxes (ruling 10). rrweb serialises a blocked element as
// { class, rr_width, rr_height } and keeps its tag; an <iframe> can't show a label, so a labelled node
// becomes a <div>. A 0 × 0 one (Sidekick's panel host) is left alone, so nothing is drawn for it.
const NOT_RECORDED = 'not recorded'
const FOREIGN_FRAME = "another site's frame, not recorded"
const zero = (size) => typeof size !== 'string' || parseFloat(size) === 0

function label(node) {
  if (!node || node.type !== 2 || !node.attributes) return
  const a = node.attributes
  if (typeof a.rr_width === 'string' || typeof a.rr_height === 'string') {
    if (!zero(a.rr_width) && !zero(a.rr_height)) {
      node.tagName = 'div'
      a['data-sk-blocked'] = NOT_RECORDED
    }
  } else if (node.tagName === 'iframe' && typeof a.rr_src === 'string') {
    node.tagName = 'div'
    a['data-sk-blocked'] = FOREIGN_FRAME
  }
}

function walk(node) {
  if (!node || typeof node !== 'object') return
  label(node)
  if (Array.isArray(node.childNodes)) node.childNodes.forEach(walk)
}

export function labelBlocked(events) {
  for (const event of events || []) {
    const data = event && event.data
    if (!data) continue
    if (event.type === 2) walk(data.node)
    if (event.type === 3 && data.source === 0) for (const add of data.adds || []) walk(add && add.node)
  }
  return events
}

// For the Replayer's insertStyleRules: a hatched box with its label centred.
export const BLOCKED_STYLE_RULES = [
  '[data-sk-blocked] { display: flex !important; align-items: center; justify-content: center; box-sizing: border-box; ' +
    'min-height: 24px; outline: 1px dashed #8a8a8a; outline-offset: -1px; color: #555; font: 12px/1.2 system-ui, sans-serif; overflow: hidden; ' +
    'background: repeating-linear-gradient(45deg, #ececec 0 6px, #f8f8f8 6px 12px) !important; }',
  '[data-sk-blocked]::after { content: attr(data-sk-blocked); padding: 2px 6px; background: rgba(255, 255, 255, 0.85); border-radius: 3px; }'
]
