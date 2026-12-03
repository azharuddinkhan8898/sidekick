// plugins/sidekick/cli/launch/auth.js
// The optional auth adapter a project names in .sidekick/config.js. Sidekick never knows what its
// headers mean — so it never prints them unless the adapter says that is safe (printOnFailure).
'use strict'

function loadAuthAdapter(file, { requireImpl = require } = {}) {
  const mod = requireImpl(file)
  const fn = typeof mod === 'function' ? mod : mod && mod.default
  if (typeof fn !== 'function') throw new Error(`[sidekick] ${file} must export a function (the auth adapter)`)
  return fn
}

async function runAuth(adapter, { env, url, user, password, log = () => {} } = {}) {
  const r = await adapter({ env, url, user, password, log })
  if (!r || typeof r !== 'object') throw new Error('[sidekick] the auth adapter returned nothing')
  const headers = r.headers && typeof r.headers === 'object' ? r.headers : {}
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string') throw new Error(`[sidekick] auth adapter header "${name}" must be a string`)
  }
  let expiresAt = null
  if (r.expiresAt !== undefined && r.expiresAt !== null) {
    expiresAt = typeof r.expiresAt === 'number' ? r.expiresAt : Date.parse(String(r.expiresAt))
    if (!Number.isFinite(expiresAt)) throw new Error('[sidekick] auth adapter expiresAt must be a time (ms or ISO)')
  }
  return {
    headers: { ...headers },
    account: r.account ? String(r.account) : '',
    subject: r.subject ? String(r.subject) : '',
    expiresAt,
    printOnFailure: r.printOnFailure === true
  }
}

const formatHeaders = (headers) => Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n')

module.exports = { loadAuthAdapter, runAuth, formatHeaders }
