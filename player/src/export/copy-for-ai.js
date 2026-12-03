// "Copy for AI" on a problem (ruling 17): sliced from the export's summary.md, so it has the shape and the
// redaction bridge/bundle-summary.js gave it — what this export is, the problem's own section, and the
// timeline block of the action just before it. A section cut from summary.md (200 KB) falls back to the
// manifest's line for it.
import { fmtClock } from './format'

const KIND_TITLE = { run: 'Run', recording: 'Recording', session: 'Session' }
const clockMs = (ts) => `${fmtClock(ts)}.${String(new Date(ts).getMilliseconds()).padStart(3, '0')}`

// The lines from `start` up to (not including) the first line `stop` accepts, outside fenced blocks.
function until(lines, start, stop) {
  const out = []
  let fenced = false
  for (let i = start; i < lines.length; i++) {
    if (!fenced && i > start && stop(lines[i])) break
    if (lines[i].startsWith('```')) fenced = !fenced
    out.push(lines[i])
  }
  return out
}

const trimBlank = (lines) => {
  let a = 0
  let b = lines.length
  while (a < b && !lines[a].trim()) a++
  while (b > a && !lines[b - 1].trim()) b--
  return lines.slice(a, b)
}

function headerOf(lines, manifest) {
  const at = lines.indexOf('## Problems')
  if (at > 0) return trimBlank(lines.slice(0, at))
  return [`# ${KIND_TITLE[manifest.kind] || 'Export'}: ${manifest.title || 'untitled'}`]
}

// Plan 16a: summary.md gives repeats one section, headed `### p1, p4 ×2 · title` (or `p1, p2, p3 … ×7`
// past three ids, where the title is what's left to find it by).
const HEADING = /^### ((?:p\d+)(?:, p\d+)*(?: …)?(?: ×\d+)?) · (.*)$/
function sectionOf(lines, problem) {
  const heads = lines.map((l) => HEADING.exec(l))
  let at = heads.findIndex((m) => m && m[1].split(/[, ]+/).includes(problem.id))
  if (at < 0) at = heads.findIndex((m) => m && m[1].includes(' …') && m[2] === problem.title)
  if (at < 0) return null
  return trimBlank(until(lines, at, (l) => l.startsWith('### ') || l.startsWith('## ')))
}

function timelineBlockOf(lines, action) {
  const timeline = lines.indexOf('## Timeline')
  if (timeline < 0) return null
  const head = action
    ? (l) => new RegExp(`^- \\d\\d:\\d\\d:\\d\\d\\.\\d{3} ${action} · `).test(l)
    : (l) => l === '- before the first action'
  const at = lines.findIndex((l, i) => i > timeline && head(l))
  if (at < 0) return null
  return until(lines, at, (l) => !l.startsWith('  '))
}

// Plan 21 ruling 12: which folder run, and which of its tests, a test opened from a folder-run zip is.
export function folderLine(exp) {
  const f = exp.folderRun
  const row = Number(f.recordingRows) > 1 ? ` · row ${f.recordingRow} of ${f.recordingRows}` : ''
  return `Folder run "${f.name}" (${f.batchId}) · test ${f.n} of ${f.of} · ${f.recording}${row}`
}
export const withFolderLine = (exp, text) => (exp && exp.folderRun ? `${folderLine(exp)}\n\n${text}` : text)

export function problemMarkdown(exp, problemId) {
  const lines = (exp.summary || '').split('\n')
  const problem = (exp.manifest.problems || []).find((p) => p.id === problemId)
  if (!problem) return ''
  const parts = [headerOf(lines, exp.manifest).join('\n')]
  const section = sectionOf(lines, problem)
  if (section) parts.push(section.join('\n'))
  else {
    const action = exp.actions.find((a) => a.n === problem.action)
    const when = problem.action && action ? `after action ${problem.action} · ${action.label}` : 'before the first action'
    // React's dev warnings are folded into one list in summary.md, with no stacks (Plan 16a ruling 1).
    const folded = problem.kind === 'console' && String(problem.title).startsWith('Warning: ')
    const note = folded
      ? `A React dev warning, folded in summary.md; its stack is in console.json (${problem.ref && problem.ref.id}).`
      : 'The details were cut from summary.md; see console.json and network.har.'
    parts.push([`### ${problem.id} · ${problem.title}`, `${clockMs(problem.at)} · ${when}`, note].join('\n'))
  }
  const block = timelineBlockOf(lines, problem.action)
  if (block) parts.push(['## Around it', '', ...block].join('\n'))
  return withFolderLine(exp, `${parts.join('\n\n')}\n`)
}
