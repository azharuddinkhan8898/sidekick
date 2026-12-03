// plugins/sidekick/bridge/problem-groups.js
// Problems grouped once (HANDOFF decision 34, Plan 16a rulings 1–3), for summary.md and `investigate`.
// Repeats (the same kind and title) collapse into one group with a count, and React's dev warnings fold
// apart from the real problems: on a large app they can be most of a run's problems, and the real error sits
// among them. They are folded, not dropped: "Cannot update a component while rendering" is sometimes the bug.
'use strict'
const { PRIORITY } = require('./bundle-problems')

// React 17's dev-warning prefix, on a console error. Exceptions, steps and calls are always real.
const isDevWarning = (problem) => Boolean(problem) && problem.kind === 'console' && String(problem.title || '').startsWith('Warning: ')

function groupsOf(problems) {
  const byKey = new Map()
  for (const p of problems) {
    const key = `${p.kind}\n${p.title}`
    const group = byKey.get(key)
    if (group) {
      group.ids.push(p.id)
      group.count += 1
    } else {
      byKey.set(key, { ids: [p.id], kind: p.kind, title: p.title, firstAt: p.at, action: p.action, count: 1, first: p })
    }
  }
  return [...byKey.values()]
}

function groupProblems(problems) {
  const list = (problems || []).filter(Boolean).slice().sort((a, b) => a.at - b.at)
  const real = groupsOf(list.filter((p) => !isDevWarning(p)))
    .sort((a, b) => (PRIORITY[a.kind] ?? 9) - (PRIORITY[b.kind] ?? 9) || a.firstAt - b.firstAt)
  const devWarnings = groupsOf(list.filter(isDevWarning)).sort((a, b) => b.count - a.count || a.firstAt - b.firstAt)
  return { real, devWarnings }
}

// `p3`, `p1, p4 ×2`, or `p2, p5, p9 … ×7` past three ids.
function groupLabel(group) {
  if (group.count <= 1) return group.ids[0]
  const shown = group.ids.slice(0, 3).join(', ')
  return `${shown}${group.ids.length > 3 ? ' …' : ''} ×${group.count}`
}

module.exports = { isDevWarning, groupProblems, groupLabel }
