// plugins/sidekick/bridge/call-match.js
// Which API call a variable reads from (spec §4.2).
//
// A recording made on one env replays on another, so a call is named without its origin: method, path
// and, for GraphQL, the operation. A GraphQL app sends many operations to one /graphql path, so the path
// alone would read whichever operation answered last. Query params and GraphQL variables are kept as
// `params`, and only the ones the user ticked (`on`) are compared: by default, the ones that told this
// call apart from another to the same place while recording (distinguishingParams).
'use strict'

const MAX_POST_BYTES = 64 * 1024
// A GraphQL GET carries its operation in the query string: `operationName` names it, `variables` is
// expanded like a POST body's, and `query` / `extensions` are the document itself, not a parameter.
const GRAPHQL_QUERY_KEYS = new Set(['operationName', 'query', 'variables', 'extensions'])

const asParamValue = (value) => (typeof value === 'string' ? value : JSON.stringify(value))

function variablesOf(variables) {
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return []
  return Object.keys(variables).map((key) => ({ name: `variables.${key}`, value: asParamValue(variables[key]) }))
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function describeRequest({ method, url, postData } = {}) {
  const raw = String(url || '')
  const out = { method: String(method || 'GET').toUpperCase(), path: raw.split(/[?#]/)[0], operation: null, params: [] }
  let parsed = null
  try {
    parsed = new URL(raw)
  } catch {
    return out
  }
  out.path = parsed.pathname
  const query = []
  const getOperation = parsed.searchParams.get('operationName')
  for (const [key, value] of parsed.searchParams) {
    if (getOperation && GRAPHQL_QUERY_KEYS.has(key)) continue
    query.push({ name: `query.${key}`, value })
  }
  let variables = []
  if (getOperation) {
    out.operation = getOperation
    variables = variablesOf(parseJson(parsed.searchParams.get('variables') || ''))
  }
  const body = typeof postData === 'string' ? postData : ''
  if (body && body.length <= MAX_POST_BYTES) {
    const json = parseJson(body)
    if (json && typeof json === 'object' && !Array.isArray(json) && typeof json.operationName === 'string' && json.operationName) {
      out.operation = json.operationName
      variables = variablesOf(json.variables)
    }
  }
  out.params = [...query, ...variables]
  return out
}

const sameCall = (a, b) =>
  String(a.method || '').toUpperCase() === String(b.method || '').toUpperCase() &&
  a.path === b.path &&
  (a.operation || null) === (b.operation || null)

function matches(match, entry) {
  if (!match || !entry || !sameCall(match, entry)) return false
  const has = entry.params || []
  for (const param of match.params || []) {
    if (!param.on) continue
    if (!has.some((p) => p.name === param.name && p.value === String(param.value))) return false
  }
  return true
}

function distinguishingParams(entries, picked) {
  const names = []
  for (const param of (picked && picked.params) || []) {
    if (names.includes(param.name)) continue
    const differs = (entries || []).some((other) => other !== picked && sameCall(other, picked) &&
      !(other.params || []).some((p) => p.name === param.name && p.value === param.value))
    if (differs) names.push(param.name)
  }
  return names
}

const label = (entry) => `${String(entry.method || '').toUpperCase()} ${entry.path}${entry.operation ? ` · ${entry.operation}` : ''}`

module.exports = { describeRequest, matches, distinguishingParams, label, MAX_POST_BYTES }
