// "Copy for AI" on a picked element (Plan 15b ruling 14): what the export is, when, where, the element's
// selector, size and key styles, and its HTML, trimmed.
import { withFolderLine } from '@/export/copy-for-ai'
import { fmtOffset } from '@/export/format'
import { rangeOf } from '@/export/model'
import { selectorOf } from './pick'
import { boxOf } from './tree'

export const MAX_HTML_CHARS = 4096
const KIND_TITLE = { run: 'Run', recording: 'Recording', session: 'Session' }

// Without its query and fragment: a sign-in redirect leaves tokens there (#id_token=…), and this text is
// meant to be pasted elsewhere.
function bare(href) {
  try {
    const u = new URL(href)
    return `${u.origin}${u.pathname}`
  } catch {
    return String(href).split(/[?#]/)[0]
  }
}

function pageUrlAt(exp, ts) {
  let href = ''
  for (const e of (exp.replay && exp.replay.events) || []) {
    if (e && e.type === 4 && e.timestamp <= ts && e.data && e.data.href) href = e.data.href
  }
  return bare(href || exp.manifest.origin || '')
}

export function elementMarkdown({ exp, ts, el, win }) {
  const m = exp.manifest
  const r = el.getBoundingClientRect()
  const html = el.outerHTML.length > MAX_HTML_CHARS ? `${el.outerHTML.slice(0, MAX_HTML_CHARS)}… [trimmed]` : el.outerHTML
  return withFolderLine(exp, [
    `# Element in ${KIND_TITLE[m.kind] || 'Export'}: ${m.title || ''}`.trimEnd(),
    '',
    `- At: ${fmtOffset(ts - rangeOf(exp).startTs)} into the export`,
    `- Page: ${pageUrlAt(exp, ts)}`,
    `- Selector (in this replay): \`${selectorOf(el)}\``,
    `- Size: ${Math.round(r.width)} × ${Math.round(r.height)}`,
    '',
    '## Box',
    '',
    ...boxOf(win, el).map(([prop, value]) => `- ${prop}: ${value}`),
    '',
    '## HTML',
    '',
    '```html',
    html,
    '```',
    ''
  ].join('\n'))
}
