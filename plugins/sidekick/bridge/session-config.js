// plugins/sidekick/bridge/session-config.js
// What `sidekick launch` tells the bridge about the session: which project, which env, which
// origins, where exports go. Pure, so the route stays thin.
'use strict'
const crypto = require('crypto')
const path = require('path')
const { isInside } = require('./project-root')

// One per launch (cli/launch/run.js mintRecId); it names a folder under <state>/replay, so nothing else passes.
const REC_ID = /^rec_[a-z0-9]+_[0-9a-f]{4}$/

const isOrigin = (v) => {
  try {
    const u = new URL(String(v))
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === String(v)
  } catch {
    return false
  }
}

function validateSessionConfig(body) {
  if (!body || typeof body !== 'object') return 'session config must be an object'
  if (typeof body.projectRoot !== 'string' || !body.projectRoot) return 'projectRoot is required'
  if (typeof body.url !== 'string' || !body.url) return 'url is required'
  if (!Array.isArray(body.origins) || !body.origins.length || !body.origins.every(isOrigin)) return 'origins must be a non-empty list of http(s) origins'
  if (body.assetOrigins !== undefined && (!Array.isArray(body.assetOrigins) || !body.assetOrigins.every(isOrigin))) return 'assetOrigins must be a list of http(s) origins'
  if (body.export !== undefined && body.export.dir !== undefined && body.export.dir !== null && typeof body.export.dir !== 'string') return 'export.dir must be a path'
  if (body.export !== undefined && typeof body.export.dir === 'string' && body.export.dir &&
      (path.isAbsolute(body.export.dir) || !isInside(path.resolve(body.projectRoot, body.export.dir), body.projectRoot))) {
    return 'export.dir must be a relative path inside the project'
  }
  if (body.export !== undefined && body.export.template !== undefined && (typeof body.export.template !== 'string' || !path.isAbsolute(body.export.template))) return 'export.template must be an absolute path'
  if (body.export !== undefined && body.export.quote !== undefined && body.export.quote !== 'single' && body.export.quote !== 'double') return "export.quote must be 'single' or 'double'"
  if (body.redact !== undefined) {
    if (!body.redact || typeof body.redact !== 'object') return 'redact must be { dropKeys, maskKeys }'
    for (const field of ['dropKeys', 'maskKeys']) {
      const list = body.redact[field]
      if (list !== undefined && !(Array.isArray(list) && list.every((k) => typeof k === 'string' && k.trim()))) return `redact.${field} must be a list of key names`
    }
  }
  if (body.replay !== undefined) {
    if (!body.replay || typeof body.replay !== 'object' || Array.isArray(body.replay)) return 'replay must be { enabled, recId }'
    if (typeof body.replay.enabled !== 'boolean') return 'replay.enabled must be true or false'
    if (typeof body.replay.recId !== 'string' || !REC_ID.test(body.replay.recId)) return 'replay.recId must be a recording id (rec_<time>_<hex>)'
  }
  if (body.local !== undefined && typeof body.local !== 'boolean') return 'local must be true or false'
  if (body.confirmWords !== undefined && !(Array.isArray(body.confirmWords) && body.confirmWords.every((w) => typeof w === 'string' && w.trim()))) {
    return 'confirmWords must be a list of words'
  }
  return null
}

function hashOf(config) {
  if (!config) return ''
  const { projectRoot, envName, url, origins, assetOrigins, export: exp, redact, replay, local, confirmWords } = config
  return crypto.createHash('sha256').update(JSON.stringify({ projectRoot, envName, url, origins, assetOrigins, exp, redact, replay, local, confirmWords })).digest('hex').slice(0, 12)
}

module.exports = { validateSessionConfig, hashOf, REC_ID }
