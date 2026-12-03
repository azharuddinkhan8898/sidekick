// plugins/sidekick/bridge/refs.js
// Turning `e12` back into one live element.
//
// The stamp (data-dc-ref) is the fast path and survives scroll, reflow and most re-renders. React
// replacing the node takes the stamp with it, so every ref also remembers how else to find its
// element — the same candidate kinds a recording keeps, ranked by the same selector-rank.js. A
// candidate is accepted only when it matches exactly one node: the "wrong board tile out of six" failure
// replay already refuses is the same failure here.
'use strict'
const rank = require('./selector-rank')

const REF_RE = /^e\d+$/

// Origin and path — the query string changes on the same screen constantly (filters, ?from=); the route
// is what decides whether "Continue" is still the same Continue, and two session origins can share a path.
function routeOf(url) {
  try {
    const u = new URL(String(url))
    return `${u.origin}${u.pathname}`
  } catch {
    return ''
  }
}

function createRefTable() {
  const table = new Map() // ref -> { candidates, path }
  return {
    // `path` is the route the snapshot was taken on. A ref is only ever re-found by fallback on that
    // same route: an SPA changes route client-side, so the full-load reset alone would let a ref from
    // the last screen fall back onto a same-named button of the next one.
    remember(entries, { path = '' } = {}) {
      for (const entry of entries || []) {
        if (entry && entry.ref) table.set(entry.ref, { candidates: entry.candidates || [], path })
      }
    },
    candidates(ref) {
      return (table.get(ref) || {}).candidates || []
    },
    path(ref) {
      return (table.get(ref) || {}).path || ''
    },
    clear() {
      table.clear()
    },
    size() {
      return table.size
    }
  }
}

async function resolveRef(page, table, ref) {
  const stamped = page.locator(`[data-dc-ref="${ref}"]`)
  let count = 0
  try {
    count = await stamped.count()
  } catch {
    count = 0
  }
  if (count === 1) return { ok: true, locator: stamped, resolvedBy: 'ref' }

  const taken = table.path(ref)
  let here = ''
  try {
    here = routeOf(page.url())
  } catch {
    here = ''
  }
  if (taken && here && taken !== here) return { ok: false, reason: `stale ref ${ref} — run snapshot again` }

  const hit = await fallbackOnce(page, rank.order(table.candidates(ref)))
  if (hit) {
    // Re-stamp so the next action takes the fast path. Any duplicate stamp is removed first, so a ref
    // can never end up naming two nodes. Both are optimisations: failing them must not fail the action.
    try {
      await page.evaluate((r) => {
        document.querySelectorAll(`[data-dc-ref="${r}"]`).forEach((n) => n.removeAttribute('data-dc-ref'))
      }, ref)
      await hit.locator.evaluate((el, r) => el.setAttribute('data-dc-ref', r), ref)
    } catch {
      // nothing to do — the locator in hand is still the right element
    }
    return { ok: true, locator: hit.locator, resolvedBy: 'fallback' }
  }
  return { ok: false, reason: `stale ref ${ref} — run snapshot again` }
}

// replay-exec's resolveOnce, with one deliberate difference: role names match exactly. Playwright's
// default is a case-insensitive substring, which turns a vanished "Pay" into "Pay $34 now" — exactly
// one match, and the wrong element. Replay keeps its own matcher; failing as stale is the safe outcome
// here.
function locatorFor(page, candidate) {
  if (!candidate) return null
  // A clipped (`prefix`) name is only the start of the real one, so exact can never match it.
  if (candidate.kind === 'role') return candidate.role ? page.getByRole(candidate.role, { name: candidate.name, exact: !candidate.prefix }) : null
  if (candidate.kind === 'text') {
    if (!candidate.text) return null
    return candidate.prefix
      ? page.getByText(new RegExp(rank.prefixPattern(candidate.text)))
      : page.getByText(candidate.text, { exact: true })
  }
  return candidate.css ? page.locator(candidate.css) : null
}

async function fallbackOnce(page, candidates) {
  for (const candidate of candidates) {
    try {
      const locator = locatorFor(page, candidate)
      if (locator && (await locator.count()) === 1) return { locator, candidate }
    } catch {
      // a malformed candidate is one bad candidate, not a failed lookup
    }
  }
  return null
}

module.exports = { createRefTable, resolveRef, routeOf, REF_RE }
