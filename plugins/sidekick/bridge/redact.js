// plugins/sidekick/bridge/redact.js
// Strips credentials and personal data out of captured page state before it reaches the agent.
//
// WHY THIS IS BRIDGE-SIDE, not in the extension: the threat here is not someone sniffing localhost.
// It is that captured React props land in the agent's context, and from there in session
// transcripts, memory files and anything else derived from them. Every path out of the bridge —
// rendering a prompt, `sidekick context --props`, `--all` — funnels through this one function, so
// there is no route that can quietly skip it.
//
// The policy is deliberately asymmetric, because apps under test hold real user data:
//   dropped — credentials and card data. Never useful for debugging, always harmful to keep.
//   masked  — customer-identifying fields. The *shape* is kept, because "the email is empty" and
//             "the email is wrong" are different bugs, and the shape answers both.
//   kept    — account / list / customer IDs. Correlating those with API calls is the whole
//             point of the feature, and these are test accounts on dev and staging envs.
'use strict'

// Credentials and payment instruments. No debugging value that outweighs holding them.
const DROP_KEY = /token|password|passwd|secret|jwt|bearer|authorization|api[-_]?key|cvv|cvc|\bpan\b|cardnumber|creditcard/i

// Customer-identifying. Masked rather than dropped so the shape still tells you something.
const MASK_KEY = /email|phone|mobilenumber|postal|zip|dob|birth|address|street|nationalid|\bssn\b/i

// A project's own keys (spec §5.2 `redact`, from .sidekick/config.js via the session config). Additive
// only: they widen the two lists above, never narrow them. Literal names, matched case-insensitively
// anywhere in the key like the core lists, so `otp` catches `otpCode`.
let projectKeys = { drop: null, mask: null }
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const anyOf = (keys) => (keys && keys.length ? new RegExp(keys.map(escapeRe).join('|'), 'i') : null)

function configureRedaction({ dropKeys = [], maskKeys = [] } = {}) {
  projectKeys = { drop: anyOf(dropKeys), mask: anyOf(maskKeys) }
}

const isDropKey = (name) => DROP_KEY.test(name) || Boolean(projectKeys.drop && projectKeys.drop.test(name))
const isMaskKey = (name) => MASK_KEY.test(name) || Boolean(projectKeys.mask && projectKeys.mask.test(name))

// Key-based rules miss a token sitting under an innocent name (`data`, `value`, `x`). These catch it
// by looking at the value itself.
const VALUE_RULES = [
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, '[jwt dropped]'], // header.payload of a JWT
  [/\bBearer\s+[A-Za-z0-9._-]{16,}/i, '[bearer token dropped]'],
  [/\b[A-Za-z0-9+/]{120,}={0,2}\b/, '[long base64 dropped]'] // key material, blobs, inline assets
]

// A bare card-shaped digit run. Neither existing layer catches one: DROP_KEY only reads the field
// *name*, and 13–19 digits is far short of the 120-character base64 rule in VALUE_RULES — so a card
// number typed into a field called `number`, or into one with no useful name at all, went through both.
// Recordings made this reachable: they store the value the user actually typed.
// Bounds digit count, not total string length: a 19-digit card with separators will have >19 characters.
const CARD_SHAPED = /^[\d\s-]+$/

const DROPPED = '[dropped]'

// Masks the value but keeps its shape: an address, a phone and an empty string stay distinguishable.
function maskValue(value) {
  if (value == null) return value
  if (typeof value !== 'string') {
    if (typeof value === 'number') return '***'
    return value // booleans and the like carry no PII
  }
  if (!value) return ''
  const email = value.match(/^([^@\s]+)@([^@\s]+)$/)
  if (email) return `${email[1][0]}***@***${email[2].slice(email[2].lastIndexOf('.'))}`
  const digits = value.replace(/\D/g, '')
  if (digits.length >= 7) return `***-***-${digits.slice(-4)}` // phone-shaped: keep the last 4
  return `${value[0]}***(${value.length})`
}

// A single leaf under a masking key. VALUE_RULES come first: when the leaf is *also* a recognisable
// credential, its placeholder says what was removed, where a mask would only say how long it was.
// Everything else falls to maskValue, which keeps the shape.
function maskLeaf(value) {
  if (typeof value === 'string') {
    const scrubbed = scrubString(value)
    if (scrubbed !== value) return scrubbed
  }
  return maskValue(value)
}

function scrubString(str) {
  for (const [pattern, replacement] of VALUE_RULES) {
    if (pattern.test(str)) return replacement
  }
  return str
}

// Keys whose string value is a serialised request/response body rather than a plain value.
const BODY_KEY = /^(reqBody|body)$/

// Keys whose string value is free text the app serialised itself: a console line, a request url, a
// stack, an error message, a failure reason. Like a body it carries fields under their own names —
// the extension JSON-stringifies every console argument, so one `console.error('failed', err.data)`
// puts a real customer's record in here — but unlike a body no parser will ever claim the
// surrounding prose, so shape rules were all these got, and a password has no shape, only a name.
const TEXT_KEY = /^(text|url|stack|message|reason)$/

// Pairs a key name with its value across the separators a captured body actually uses: form
// (`k=v`), header / prose (`k: v`), cookie (`k=v; k=v`) and JSON (`"k":"v"`). This exists because
// scrubString recognises a credential only by its *shape* — a password has no shape, only a name,
// so nothing but a key-name scan can find one in a body no parser would claim.
//
// An unquoted value runs to the next `&`, `;`, `,` or line break. None of those characters appear
// inside a JWT, a base64 run or the token half of `Bearer …`, so a value region does not bisect a
// credential — and if one ever did, the guard in redactByKeyName fails closed rather than emitting
// the stranded half.
const KEY_VALUE_SCAN =
  /(?:"([A-Za-z_][\w.[\]-]{0,63})"|'([A-Za-z_][\w.[\]-]{0,63})'|([A-Za-z_][\w.[\]-]{0,63}))\s*[=:]\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^&;,\r\n]*)/g

// A multipart part names its field in a `Content-Disposition` header and puts the value after a
// blank line, so KEY_VALUE_SCAN — which needs a delimiter between the two — cannot reach it.
// Deliberately narrow: it fires only on `name="…"` followed by a blank line, and only redacts when
// that name matches DROP_KEY/MASK_KEY, so the widest thing it can do is over-redact one part body.
const MULTIPART_PART = /name\s*=\s*"([^"\r\n]*)"[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n([\s\S]*?)(?=\r?\n--|\s*$)/g

// Every span of `text` that a VALUE_RULES pattern claims. Used to prove a key-name replacement
// removes a credential whole or not at all.
function valueRuleRanges(text) {
  const ranges = []
  for (const [pattern] of VALUE_RULES) {
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'
    const scanner = new RegExp(pattern.source, flags)
    let match
    while ((match = scanner.exec(text)) !== null) {
      if (!match[0]) {
        scanner.lastIndex += 1
        continue
      }
      ranges.push([match.index, match.index + match[0].length])
    }
  }
  return ranges
}

// True when [start, end) overlaps a credential without containing it. Cutting there would delete
// the recognisable part and emit the rest — strictly less redaction than doing nothing.
function bisectsCredential(ranges, start, end) {
  return ranges.some(([from, to]) => from < end && start < to && !(start <= from && to <= end))
}

// Finds credentials by KEY NAME in text that no parser claimed, so DROP_KEY/MASK_KEY reach a body
// that is a header dump, a cookie string, a truncated JSON fragment or a multipart part.
//
// Strictly additive by construction: it only ever replaces a value with a placeholder or a mask,
// never rewrites anything else, and returns the input untouched the moment a replacement would
// bisect a credential — so the caller's scrubString still sees exactly the text it sees today and
// the shape-based rules cannot be weakened by anything done here.
//
// `rescan` re-runs the scan inside the value of a key that matched neither rule. An unquoted value
// runs to the next `&`, `;`, `,` or line break, which is right for a body — a body is pairs — but in
// free text a benign key swallows the pairs that follow it and they never get a key of their own:
// `https://host/p?access_token=…` is read as the pair `https: //host/p?access_token=…`, and
// `profile: {"email":…}` as the pair `profile: {"email":…`. Rescanning the swallowed region gives
// those pairs their key back. It is off by default, so every existing caller keeps byte-identical
// behaviour, and bounded, because a text of nested labels (`Error: fetch failed: GET https://…`)
// would otherwise recurse once per separator.
//
// The rescan skips the bisection guard for that region, which is sound: the region begins after a
// `=`/`:` and ends at `&`, `;`, `,`, a line break or the end of the text, and none of those
// characters appear in any VALUE_RULES alphabet — `:` in none of them at all, and base64's `=` only
// as trailing padding, with no part of the match after it. So no credential can straddle the cut,
// and one lying wholly inside it is seen by the inner call's own guard, which fails closed.
function redactByKeyName(text, rescan = 0) {
  if (!text) return text
  let bisected = false

  const rewrite = (key, whole, rawValue, offset, ranges) => {
    const drop = isDropKey(key)
    if (!drop && !isMaskKey(key)) {
      if (rescan <= 0 || !rawValue) return whole
      const inner = redactByKeyName(rawValue, rescan - 1)
      return inner === rawValue ? whole : whole.slice(0, whole.length - rawValue.length) + inner
    }
    const quote = rawValue.length > 1 && (rawValue[0] === '"' || rawValue[0] === "'") ? rawValue[0] : ''
    const inner = quote ? rawValue.slice(1, -1) : rawValue
    if (!inner) return whole // an empty value carries nothing, and `password=` is worth seeing
    const start = offset + whole.length - rawValue.length
    if (bisectsCredential(ranges, start, start + rawValue.length)) {
      bisected = true
      return whole
    }
    return whole.slice(0, whole.length - rawValue.length) + quote + (drop ? DROPPED : maskValue(inner)) + quote
  }

  const pairRanges = valueRuleRanges(text)
  const scanned = text.replace(KEY_VALUE_SCAN, (whole, dq, sq, bare, rawValue, offset) =>
    rewrite(dq || sq || bare, whole, rawValue, offset, pairRanges)
  )

  // Offsets move once the pass above rewrites anything, so the part pass re-derives its own ranges.
  const partRanges = valueRuleRanges(scanned)
  const parted = scanned.replace(MULTIPART_PART, (whole, name, value, offset) =>
    rewrite(name, whole, value, offset, partRanges)
  )

  return bisected ? text : parted
}

// True when `trimmed` is genuinely `key=value(&key=value)*` structured data, rather than an
// opaque blob that happens to contain an `=` (base64 padding, a JWT's padded signature).
//
// Both questions are asked of the *raw* key — the bytes as they appear in the body, before
// percent/plus decoding — and of each key individually, never of the whole body:
//   - Whitespace. A real field name is encoded (`user%20name`, `my+password`), so raw whitespace
//     where a key should be means this text was never a form body. Testing the *decoded* key
//     instead would disqualify a correctly-encoded field name containing a space, and a
//     disqualified body falls through to scrubString, which cannot see keys at all — a password
//     is only ever identifiable by its key name, so it would sail through in the clear.
//     Whitespace inside a *value* is normal (`note=hello world`) and is not consulted.
//   - Blob bytes. A key that itself matches a VALUE_RULES pattern is a blob masquerading as a
//     key: splitting a blob on its own trailing `=` produces exactly one such segment. This is
//     what catches a blob containing `+` or `/`, whose characters are otherwise legal in a key.
//
// Splitting tolerates the shapes an ordinary request body has: a trailing `&` and an empty `&&`
// segment are skipped rather than fatal, and a valueless flag (`debug`) is judged as a bare key.
// An empty key (`=1&...`) is tolerated too — it carries nothing to classify either way, and the
// value behind it still goes through scrubString in the redaction loop below.
function looksFormEncoded(trimmed) {
  if (!trimmed) return false
  let sawPair = false
  for (const segment of trimmed.split('&')) {
    if (!segment) continue // trailing `&` or an empty `&&` segment carries no key to judge
    const eq = segment.indexOf('=')
    const rawKey = eq === -1 ? segment : segment.slice(0, eq)
    if (/\s/.test(rawKey)) return false // raw whitespace where a key belongs: not a field name
    if (rawKey && scrubString(rawKey) !== rawKey) return false // the key is a credential/blob
    if (eq !== -1) sawPair = true
  }
  // At least one real `key=value` is required. A body with no `=` anywhere (a truncated JSON
  // fragment, a header dump, a bare word) is not form data; claiming it here would percent-encode
  // the whole thing into a single "key", which hides it from the key-name scan and from the reader.
  // A valueless flag (`debug`) still rides along fine, as long as some sibling segment has a `=`.
  return sawPair
}

// A body is a string, but it is a string *containing fields* — and scrubString is all-or-nothing,
// so one bearer token anywhere would discard the amount, the item id and everything else that
// explains the failure. Parsing first lets the key rules apply per field.
function redactBody(str) {
  const text = String(str == null ? '' : str)
  if (!text) return text

  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(redact(JSON.parse(trimmed)))
    } catch {
      // Not valid JSON after all — fall through.
    }
  }

  // Form-encoded: pairs joined by &, keys that look like field names rather than blob fragments.
  // Structure is judged per key (see looksFormEncoded), not by a whole-body value-rule scan — a
  // whole-body scan is unanchored and fires on *any* embedded credential, which would throw away
  // every other field the moment one value (e.g. a `sig` param) happens to be base64-shaped. That
  // is exactly the all-or-nothing behaviour this function exists to avoid.
  if (looksFormEncoded(trimmed)) {
    try {
      const params = new URLSearchParams(trimmed)
      const out = new URLSearchParams()
      for (const [key, value] of params) {
        const safe = redact(value, { key })
        // A single form value can itself carry `k=v; k=v` pairs (a cookie header posted as one
        // field, a serialised sub-body). Those keys are invisible to the loop, which only sees the
        // outer key, so the value gets the same key-name scan the fallback uses. It runs after
        // redact, on text that already went through scrubString, so it can only remove more.
        out.append(scrubString(key), redactByKeyName(typeof safe === 'string' ? safe : String(safe)))
      }
      return out.toString()
    } catch {
      // Fall through.
    }
  }

  // Nothing claimed this body. scrubString alone knows credentials only by shape, so a password —
  // which has no shape, only a name — would pass through in the clear; the key-name scan runs
  // first so DROP_KEY/MASK_KEY get a look at a body no parser would take.
  return scrubString(redactByKeyName(text))
}

// How many swallowed value regions deep the key-name scan will follow in free text. Three is the
// worst realistic nesting — `Error: fetch failed: GET https://host/p?access_token=…` buries the
// pair under `Error:`, `failed:` and `https:` — so 16 is headroom for shapes nobody has thought of.
// The bound is not about that headroom, though: cost is quadratic in the nesting a text actually
// has, and an adversarial `'a:'.repeat(1000)` is a text, not a body. Bounded it costs under a
// millisecond; unbounded the same input takes ~19ms and grows 100x for a text 10x longer.
const TEXT_RESCAN = 16

// Free text: a console line, a request url, a stack, an error message (see TEXT_KEY). Like a body
// it is a string *containing fields*, so it gets the same key-name scan a body no parser claimed
// gets; unlike a body it is prose around those fields, so the scan is allowed to follow a benign
// key's value into the pairs it swallowed. scrubString still runs last and unchanged, so every
// credential shape caught today is still caught.
function redactText(str) {
  const text = String(str == null ? '' : str)
  if (!text) return text
  return scrubString(redactByKeyName(text, TEXT_RESCAN))
}

// Walks any JSON-ish value. Pure: the input is never mutated, because callers hand us the live
// captured payload and go on to use it.
//
// `forceMask` is what a MASK_KEY hit on a *container* turns into. Returning the container (what
// maskValue does with any non-string, non-number) would end the walk right there and emit the whole
// subtree verbatim — nested DROP_KEY fields and credential shapes included. A plain fall-through is
// no good either: it would judge each child on its own key name, so `line1` under `address` would
// come out as a street address in the clear. So the mask is carried *down* instead — every leaf
// beneath a masked container is masked whatever it is called — while DROP_KEY, checked first, still
// wins over it, and VALUE_RULES still get first refusal on each leaf via maskLeaf.
//
// `mask: false` is for a probe contribution registered with `redactKeys: false`, whose key names are
// the app's own vocabulary (flag names like `emailDigest`), not customer fields. Dropping and the
// credential value rules still apply.
function redact(value, { depth = 6, key = '', forceMask = false, mask = true } = {}) {
  if (key && BODY_KEY.test(key) && typeof value === 'string') return redactBody(value)
  if (key && isDropKey(key)) return DROPPED
  const masking = mask && (forceMask || Boolean(key && isMaskKey(key)))
  // Leaves (and null) are masked here; containers fall through to the walk below carrying the flag.
  if (masking && (value === null || typeof value !== 'object')) return maskLeaf(value)

  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    return key && TEXT_KEY.test(key) ? redactText(value) : scrubString(value)
  }
  if (depth <= 0) return Array.isArray(value) ? '[…]' : '{…}'

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, { depth: depth - 1, forceMask: masking, mask }))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      // The key itself can BE the credential — `{"eyJhbGci…":1}` is a real captured shape. The form
      // path already scrubs its keys; this is the same rule for the object path.
      out[scrubString(k)] = redact(v, { depth: depth - 1, key: k, forceMask: masking, mask })
    }
    return out
  }
  return value // functions and symbols never survive JSON transport anyway
}

// Whether a recorded input value should be withheld from the agent and parameterised on export.
//
// Deliberately one predicate over both halves — name and value — rather than the drop/mask split the
// rest of this file makes. For a recording the distinction buys nothing: an email is as unwelcome in a
// committed spec as a card number, and the only two outcomes are "literal" and "env var".
//
// Fail-closed on ties: a false positive costs an env var in the exported spec, a false negative commits
// a credential.
function looksSecret(field, value) {
  const name = String(field == null ? '' : field)
  const text = String(value == null ? '' : value)
  if (isDropKey(name) || isMaskKey(name)) return true
  if (VALUE_RULES.some(([pattern]) => pattern.test(text))) return true
  const trimmed = text.trim()
  if (CARD_SHAPED.test(trimmed)) {
    const digitCount = trimmed.replace(/\D/g, '').length
    if (digitCount >= 13 && digitCount <= 19) return true
  }
  return false
}

module.exports = {
  redact, redactBody, redactText, redactByKeyName, maskValue, maskLeaf, scrubString,
  DROP_KEY, MASK_KEY, BODY_KEY, TEXT_KEY, VALUE_RULES, DROPPED, looksSecret, CARD_SHAPED,
  configureRedaction, isDropKey, isMaskKey
}
