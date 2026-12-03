// plugins/sidekick/bridge/credentials.js
// The credentials no export may carry, whatever field they sit in (Backlog S1, found in Plan 15b's review). A
// sign-in redirect leaves `#id_token=<JWT>` on the page's URL, and from there it spreads: rrweb's page URL, the
// `referer` and `location` headers, analytics beacons' bodies, a tracking pixel's `src` (percent-encoded inside
// another URL). The capture rules (har-redact.js) drop query values by name but never looked at fragments or
// at URLs nested in other values, so this runs on everything an export or a HAR writes:
// - anything JWT-shaped (`eyJ…` header, `.`, payload) goes whole, encoded or not;
// - a drop-listed parameter (`id_token`, `access_token`, `…token…`, see redact.js DROP_KEY) loses its value
//   in a query or a fragment, plain or percent-encoded; the name stays, so it's clear something was there.
'use strict'
const { isDropKey, DROPPED } = require('./redact')

// No word boundary before `eyJ`: percent-encoded, it follows `%3D` (`…%3DeyJ…`).
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g
// separator, name, `=`, value. Encoded separators (%26 &, %23 #, %3F ?) count; a value runs to the next
// separator, through any other %xx.
const PARAM = /(^|[?&#;]|%3[Ff]|%26|%23)([A-Za-z0-9_.-]+)(=|%3[Dd])((?:[^&#;\s"'<>%]|%(?!26|23|3[Ff])[0-9A-Fa-f]{2})+)/g

function decodeName(name) {
  try { return decodeURIComponent(name) } catch { return name }
}

function dropCredentials(text) {
  if (typeof text !== 'string' || text === '') return text
  let out = text
  if (out.includes('=') || out.includes('%3D') || out.includes('%3d')) {
    out = out.replace(PARAM, (whole, sep, name, eq, value) => (isDropKey(decodeName(name)) && value !== DROPPED ? `${sep}${name}${eq}${DROPPED}` : whole))
  }
  if (out.includes('eyJ')) out = out.replace(JWT, DROPPED)
  return out
}

// Every string in a JSON-shaped value (keys too: a JWT can be a key), structure kept.
function scrubStrings(value) {
  if (typeof value === 'string') return dropCredentials(value)
  if (Array.isArray(value)) return value.map(scrubStrings)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[dropCredentials(k)] = scrubStrings(v)
    // A HAR keeps query parameters, headers and cookies as { name, value }: the name says what it is.
    if (typeof value.name === 'string' && typeof value.value === 'string' && isDropKey(value.name)) out.value = DROPPED
    return out
  }
  return value
}

module.exports = { dropCredentials, scrubStrings }
