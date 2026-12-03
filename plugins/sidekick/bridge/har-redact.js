// plugins/sidekick/bridge/har-redact.js
// What a recorded call may never keep (HAR spec §4, with the session-replay spec §4's request-body rule).
// Applied at capture, in the launcher's recorder, so every later path (run artifact, zip, HAR, recording,
// panel) is safe without a filter of its own.
//
// - Headers: the two auth headers, cookies, proxy credentials and any drop-list name keep their name and
//   lose their value, so the HAR still shows they were sent.
// - Query strings: a drop-list parameter's value goes, nothing else changes.
// - Request bodies: card details and other payment data go. By name, the
//   drop list plus PAYMENT_KEY; by value, anything Luhn-valid and card-length. Tracking, serial and order
//   numbers stay: they can pass the same Luhn check, and they are what people debug with. "Account number"
//   means a bank account only under a payment or bank object; at the top of a call it is the app's own account id.
// - Response bodies are not touched here: the API picker and the variables need them raw.
'use strict'
const { isDropKey, DROPPED } = require('./redact')

const ALWAYS_DROPPED_HEADERS = ['authorization', 'x-id-token', 'cookie', 'proxy-authorization']
// Headers whose value is a URL: a drop-listed query value in it goes the way it does in the entry's url
// (Chrome's default referrer policy sends the page's full URL, query included, on same-origin requests).
const URL_HEADERS = ['referer', 'location', 'content-location']

const PAYMENT_KEY = /expir|^exp(month|year|date)?$|securitycode|cardholder|paymenttoken|routing|sortcode|iban|swift|\bbic\b|bankaccount|^pin$|pincode|pinnumber/i
const KEEP_KEY = /^shipment|trackingnumber|serialnumber|^ordernumber$/i
const PAYMENT_ANCESTOR = /payment|card|bank|billing/i
const ACCOUNT_NUMBER = /^accountnumber$/i
const DROPPED_QUERY_VALUE = encodeURIComponent(DROPPED)

function dropHeaders(headers, { response = false } = {}) {
  const out = {}
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase()
    const drop = ALWAYS_DROPPED_HEADERS.includes(lower) || (response && lower === 'set-cookie') || isDropKey(lower)
    out[name] = drop ? DROPPED : (URL_HEADERS.includes(lower) ? dropQuery(value) : value)
  }
  return out
}

const decode = (s) => {
  try {
    return decodeURIComponent(String(s).replace(/\+/g, ' '))
  } catch {
    return String(s)
  }
}

// Rewrites only the values that go, so a URL with nothing to drop comes back byte for byte (relative
// URLs included: the recorder sees absolute ones, the tests both).
function dropQuery(url) {
  const text = String(url)
  const q = text.indexOf('?')
  if (q < 0) return text
  const hash = text.indexOf('#', q)
  const query = text.slice(q + 1, hash < 0 ? undefined : hash)
  const kept = query.split('&').map((part) => {
    const eq = part.indexOf('=')
    const name = eq < 0 ? part : part.slice(0, eq)
    return eq >= 0 && isDropKey(decode(name)) ? `${name}=${DROPPED_QUERY_VALUE}` : part
  })
  return `${text.slice(0, q + 1)}${kept.join('&')}${hash < 0 ? '' : text.slice(hash)}`
}

function isLuhnCard(value) {
  const text = String(value)
  if (!/^[\d][\d -]*$/.test(text)) return false
  const digits = text.replace(/[ -]/g, '')
  if (digits.length < 13 || digits.length > 19) return false
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return sum % 10 === 0
}

// The field rules, in order. `ancestors` are the keys above this one. A KEEP_KEY name, or one under it,
// is exempt from the digit rule; payment-named fields under it still go.
function judgeKey(key, ancestors) {
  if (!key) return 'none'
  if (KEEP_KEY.test(key)) return 'keep'
  if (isDropKey(key) || PAYMENT_KEY.test(key)) return 'drop'
  if (ACCOUNT_NUMBER.test(key) && ancestors.some((a) => PAYMENT_ANCESTOR.test(a))) return 'drop'
  return 'none'
}

function redactValue(value, key, ancestors, exempt, changed) {
  const verdict = judgeKey(key, ancestors)
  if (verdict === 'drop') {
    changed.any = true
    return DROPPED
  }
  const keep = exempt || verdict === 'keep'
  if (Array.isArray(value)) return value.map((item) => redactValue(item, '', key ? [...ancestors, key] : ancestors, keep, changed))
  if (value && typeof value === 'object') {
    const out = {}
    const above = key ? [...ancestors, key] : ancestors
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k, above, keep, changed)
    return out
  }
  if (!keep && (typeof value === 'string' || typeof value === 'number') && isLuhnCard(value)) {
    changed.any = true
    return DROPPED
  }
  return value
}

function redactForm(text) {
  let changed = false
  const parts = text.split('&').map((part) => {
    const eq = part.indexOf('=')
    if (eq < 0) return part
    const name = decode(part.slice(0, eq))
    const value = decode(part.slice(eq + 1))
    const verdict = judgeKey(name, [])
    if (verdict === 'drop' || (verdict !== 'keep' && isLuhnCard(value))) {
      changed = true
      return `${part.slice(0, eq)}=${DROPPED_QUERY_VALUE}`
    }
    return part
  })
  return changed ? parts.join('&') : text
}

function redactPostData(text, { contentType = '', url = '' } = {}) {
  if (text === undefined || text === null) return undefined
  // Lazy: run-responses requires this module, and its exports are assigned at the end of the file.
  if (require('./run-responses').isAuthUrl(url)) return undefined
  const body = String(text)
  const type = String(contentType).toLowerCase()
  if (type.includes('application/x-www-form-urlencoded')) return redactForm(body)
  const trimmed = body.trim()
  if (type.includes('json') || /^[{[]/.test(trimmed)) {
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      return body
    }
    const changed = { any: false }
    const out = redactValue(parsed, '', [], false, changed)
    return changed.any ? JSON.stringify(out) : body
  }
  return body
}

module.exports = { dropHeaders, dropQuery, redactPostData, isLuhnCard, PAYMENT_KEY, KEEP_KEY, PAYMENT_ANCESTOR }
