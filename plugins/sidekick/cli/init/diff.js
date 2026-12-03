// plugins/sidekick/cli/init/diff.js
// A small line diff for init's --update and --suggest output: LCS over lines, printed with two lines of
// context. Config files are a few hundred lines, so the quadratic table is fine.
'use strict'

function diffLines(a, b) {
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  }
  const ops = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i += 1; j += 1 } else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i]]); i += 1 } else { ops.push(['+', b[j]]); j += 1 }
  }
  while (i < n) { ops.push(['-', a[i]]); i += 1 }
  while (j < m) { ops.push(['+', b[j]]); j += 1 }
  return ops
}

function formatDiff(before, after, { from = 'before', to = 'after', context = 2 } = {}) {
  const ops = diffLines(String(before).split(/\r?\n/), String(after).split(/\r?\n/))
  if (!ops.some(([op]) => op !== ' ')) return ''
  const near = (k) => ops.slice(Math.max(0, k - context), k + context + 1).some(([op]) => op !== ' ')
  const out = [`--- ${from}`, `+++ ${to}`]
  let gap = false
  ops.forEach(([op, line], k) => {
    if (!near(k)) {
      if (!gap) out.push('…')
      gap = true
      return
    }
    gap = false
    out.push(`${op}${line}`)
  })
  return out.join('\n')
}

module.exports = { diffLines, formatDiff }
