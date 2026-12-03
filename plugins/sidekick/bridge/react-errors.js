// plugins/sidekick/bridge/react-errors.js
// Production React builds replace every error message with "Minified React error #N; visit <url>…",
// which tells the agent nothing. The table that turns N back into the message is React's own
// (vendor/react-error-codes.json, see vendor/README.md). Expanded wherever errors reach the agent —
// the inline console lines and the pulled console/errors sections (spec §7.4).
'use strict'
const CODES = require('./vendor/react-error-codes.json')

// The tail is optional: the recorder clips a console line at 300 characters plus …, which can cut it,
// or the URL itself. A cut URL keeps the args it still has; the … stays to show the line was cut.
const MINIFIED = /Minified React error #(\d+); visit (\S+?)(?=\s|$|…)(?: for the full[^.…]*\.?)?/g

function argsOf(url) {
  try {
    return new URL(url).searchParams.getAll('args[]')
  } catch {
    return []
  }
}

function expandMinified(text) {
  return String(text == null ? '' : text).replace(MINIFIED, (match, code, url) => {
    const template = CODES[code]
    if (typeof template !== 'string') return match
    const args = argsOf(url)
    let i = 0
    const message = template.replace(/%s/g, () => (i < args.length ? args[i++] : '%s'))
    return `React error #${code} (expanded from the minified build): ${message}`
  })
}

const FIELDS = ['text', 'message', 'stack']

function expandEntries(entries) {
  if (!Array.isArray(entries)) return entries
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry
    const out = { ...entry }
    for (const field of FIELDS) if (typeof out[field] === 'string') out[field] = expandMinified(out[field])
    return out
  })
}

module.exports = { expandMinified, expandEntries }
