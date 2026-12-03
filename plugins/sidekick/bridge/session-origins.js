// plugins/sidekick/bridge/session-origins.js
// The origins this session may attach to and navigate within. One per process: the launcher sets it
// when it opens the page (`sidekick launch`, live-check), the bridge when `sidekick launch` posts the
// session config. It replaces the hard-coded app origin that act, replay, snapshot and
// the bridge used.
'use strict'

let current = { origins: [], assetOrigins: [] }

function normalise(value) {
  let u
  try {
    u = new URL(String(value))
  } catch {
    throw new Error(`[sidekick] not an http(s) origin: ${value}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`[sidekick] not an http(s) origin: ${value}`)
  return u.origin
}

const unique = (list) => [...new Set(list)]

function configure({ origins = [], assetOrigins = [] } = {}) {
  current = { origins: unique(origins.map(normalise)), assetOrigins: unique(assetOrigins.map(normalise)) }
  return snapshot()
}

function snapshot() {
  return { origins: current.origins.slice(), assetOrigins: current.assetOrigins.slice() }
}

const primary = () => current.origins[0] || ''

function originOf(url) {
  try {
    return new URL(String(url)).origin
  } catch {
    return ''
  }
}

// Exact origin, never a prefix: a prefix match let http://host:3000.evil.com through once already.
function isSessionOrigin(url) {
  const origin = originOf(url)
  return origin !== '' && origin !== 'null' && current.origins.includes(origin)
}

// Absolute URLs pass through unchanged when they are on a session origin. A path joins the current
// page's origin if that is a session origin (an SSO page added as an extra origin), else the primary.
function toSessionUrl(input, { currentUrl } = {}) {
  const raw = String(input || '')
  if (/^https?:\/\//i.test(raw)) return isSessionOrigin(raw) ? raw : null
  const base = isSessionOrigin(currentUrl) ? originOf(currentUrl) : primary()
  if (!base) return null
  return `${base}${raw.startsWith('/') ? '' : '/'}${raw}`
}

const settleOrigins = () => [...current.origins, ...current.assetOrigins]

// An asset origin that is not also an app origin (Plan 13): its requests go to the recorders' bodiless
// `network` list, never to `calls`.
function isAssetOrigin(url) {
  const origin = originOf(url)
  if (!origin || origin === 'null' || current.origins.includes(origin)) return false
  return settleOrigins().includes(origin)
}

function describeOrigins() {
  if (!current.origins.length) return 'none — start a session with `sidekick launch`'
  return current.origins.map((o) => o.replace(/^https?:\/\//, '')).join(', ')
}

// Where a URL sits, worked out here — in the launcher, which has the session's origins — for readers in
// processes that have none (the CLI and the MCP server render snapshot headers and states). Off the
// session origins only the origin is kept: an IdP URL's query carries state and code values.
function where(url) {
  if (isSessionOrigin(url)) {
    const u = new URL(String(url))
    return { path: `${u.pathname}${u.search}`, offOrigin: '' }
  }
  const origin = originOf(url)
  return { path: '', offOrigin: origin && origin !== 'null' ? origin : String(url || '').split(/[?#]/)[0] }
}

// A recording stores where it started relative to the session's origins (spec §7.8): the path, and
// which origin by position — so the same recording replays when the origins are another env's.
function splitSessionUrl(url) {
  if (!isSessionOrigin(url)) return null
  const u = new URL(String(url))
  return { path: `${u.pathname}${u.search}${u.hash}`, index: current.origins.indexOf(u.origin) }
}

module.exports = { configure, snapshot, primary, originOf, isSessionOrigin, isAssetOrigin, where, splitSessionUrl, toSessionUrl, settleOrigins, describeOrigins, normaliseOrigin: normalise }
