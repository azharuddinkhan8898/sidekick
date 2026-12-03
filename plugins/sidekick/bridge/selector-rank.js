// plugins/sidekick/bridge/selector-rank.js
// How a recorded step decides which selector to use — the one rule the executor and the exporter
// must never disagree about.
//
// They are different operations in different processes: the executor resolves a candidate against a
// live page at replay time, the exporter picks one to write into a .test.ts file. If they order
// candidates differently, a run that passes exports as a spec that fails, and the failure looks like
// a bug in the app rather than in this tool. So the precedence lives here, in a module both require,
// with the round-trip pinned by its own test.
//
// Why a list at all, rather than one selector: `buildSelector` in panel.js falls back to an
// nth-of-type DOM path, which breaks on any layout change — and a list can render six identical todo
// cards, so "the third button" is exactly the wrong way to name one.
'use strict'

// Best first. testid and id are stable across renders and copy changes; role and text survive a
// re-render but not a copy edit; a DOM path survives a copy edit but not a layout change, which is
// the more frequent event.
const KINDS = ['testid', 'id', 'role', 'text', 'path']

// Fragile in the report's sense: it resolved, but it is the kind that silently rots. Surfaced per
// step so a recording doubles as an audit of where the app is missing a data-testid.
const FRAGILE_KINDS = ['path']

const rankOf = (kind) => {
  const i = KINDS.indexOf(String(kind))
  return i === -1 ? KINDS.length : i // an unknown kind sorts last rather than throwing
}

// `unique === false` means it matched several nodes *at record time*. The executor requires exactly
// one match, so such a candidate cannot resolve at replay either — it goes below everything that
// might. `unique` absent is different and must not be treated the same: role and text candidates
// carry no count because the isolated world has no accessibility engine, and demoting them for a
// check nobody ran would bury the two most readable selectors we have.
const demotion = (candidate) => (candidate && candidate.unique === false ? 1 : 0)

function order(candidates) {
  return (candidates || [])
    .map((candidate, index) => ({ candidate, index })) // index keeps the sort stable within a rank
    .sort((a, b) =>
      (demotion(a.candidate) - demotion(b.candidate)) ||
      (rankOf(a.candidate.kind) - rankOf(b.candidate.kind)) ||
      (a.index - b.index))
    .map(({ candidate }) => candidate)
}

// Field-wise, because candidates cross a process boundary as JSON and are never the same object on
// both sides. Comparing every identifying field means a `role` candidate is not equal to another
// with the same role and a different accessible name.
const sameCandidate = (a, b) => Boolean(a && b) &&
  a.kind === b.kind && a.css === b.css && a.role === b.role && a.name === b.name && a.text === b.text

// `preferred` is the candidate a previous run actually resolved. Honouring it is what makes an export
// get better with use: after one green run the emitted selector is a proven one rather than a
// theoretically-best one. A preference for something no longer offered is ignored rather than
// trusted, since the page has evidently changed.
function best(candidates, preferred) {
  const ordered = order(candidates)
  if (preferred) {
    const match = ordered.find((candidate) => sameCandidate(candidate, preferred))
    if (match) return match
  }
  return ordered[0] || null
}

const isFragile = (candidate) => Boolean(candidate) && FRAGILE_KINDS.includes(candidate.kind)

// The regex source a `prefix` text candidate is matched with — here because the executor and the
// exporter both need it, and a run that passes must not export as a spec that fails. Anchored, and
// every recorded run of whitespace matches zero or more: the recorder read innerText, which puts a
// separator between block children, while Playwright's getByText reads textContent, which does not —
// <h2>BEFORE YOU DELETE</h2><p>If…</p> is "DELETEIf" to Playwright. Verified in a real
// browser against exactly that markup.
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const prefixPattern = (text) => `^${String(text).trim().split(/\s+/).map(escapeRegex).join('\\s*')}`

// The candidates that name the element itself, for an absence check (Plan 10, final review). A DOM
// path is positional: with the element gone it matches whichever sibling now sits there, so "the fee
// row is not present" would fail on the account where it rightly isn't. Nor does a candidate the
// recorder already saw match several nodes. The path stays only when nothing else names the element.
function identifying(candidates) {
  const all = Array.isArray(candidates) ? candidates : []
  const named = all.filter((c) => c && c.kind !== 'path' && c.unique !== false)
  return named.length ? named : all
}

module.exports = {
  identifying, KINDS, FRAGILE_KINDS, rankOf, order, best, sameCandidate, isFragile, prefixPattern }
