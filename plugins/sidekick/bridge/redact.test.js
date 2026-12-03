// Unit tests for the redaction policy. This is the only thing standing between captured React props
// and the agent's context, so the matrix is spelled out rather than sampled.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')

const { redact, maskValue, DROPPED, VALUE_RULES, TEXT_KEY } = require('./redact')

test('credentials are dropped outright', () => {
  const out = redact({
    authToken: 'abc123', password: 'notarealsecret1', jwt: 'x.y.z', apiKey: 'k',
    api_key: 'k', authorization: 'Bearer x', cvv: '123', cardNumber: '4111111111111111'
  })
  for (const value of Object.values(out)) assert.equal(value, DROPPED)
})

test('customer fields are masked but keep their shape', () => {
  const out = redact({
    email: 'avery@example.com',
    phoneNumber: '555-555-1234',
    postalCode: '10001',
    emptyEmail: ''
  })
  assert.equal(out.email, 'a***@***.com', 'the domain suffix survives — wrong-domain bugs are real')
  assert.equal(out.phoneNumber, '***-***-1234')
  assert.notEqual(out.postalCode, '10001')
  assert.equal(out.emptyEmail, '', 'empty and wrong are different bugs; keep them distinguishable')
})

test('account and list identifiers survive', () => {
  const out = redact({ accountNumber: '123456789', boardListId: 'list-42', customerId: 'c-7' })
  assert.deepEqual(out, { accountNumber: '123456789', boardListId: 'list-42', customerId: 'c-7' },
    'correlating these with API calls is the point, and these are test accounts')
})

test('a field named for a customer detail is masked even when it also names an id', () => {
  const out = redact({ accountEmail: 'a@b.com' })
  assert.equal(out.accountEmail, 'a***@***.com')
})

test('secrets hiding under innocent keys are caught by value', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
  const out = redact({ data: jwt, note: 'Bearer faketoken_01234567890123456789', blob: 'A'.repeat(200) })
  assert.equal(out.data, '[jwt dropped]', 'key-based rules alone would have let this through')
  assert.equal(out.note, '[bearer token dropped]')
  assert.equal(out.blob, '[long base64 dropped]')
})

test('ordinary debugging values pass through untouched', () => {
  const props = {
    pinnedBoard: false, ribbonLabel: null, boardId: 'TASK-50', dataGb: 50,
    label: 'Choose board', region: 'EU'
  }
  assert.deepEqual(redact(props), props, 'over-redaction hides the prop that explains the bug')
})

test('nested structures are walked, and arrays keep their shape', () => {
  const out = redact({
    boards: [{ id: 'a', ownerEmail: 'x@y.com' }, { id: 'b', authToken: 't' }]
  })
  assert.equal(out.boards.length, 2)
  assert.equal(out.boards[0].id, 'a')
  assert.equal(out.boards[0].ownerEmail, 'x***@***.com')
  assert.equal(out.boards[1].authToken, DROPPED)
})

test('depth is bounded, and the elision says which kind it was', () => {
  const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } }
  const out = redact(deep, { depth: 3 })
  assert.equal(JSON.stringify(out).includes('"g"'), false, 'a CMS tree must not be walked forever')
  assert.deepEqual(redact({ x: [[[[1]]]] }, { depth: 2 }).x, ['[…]'])
})

test('the input is never mutated — callers keep using the live payload', () => {
  const input = { email: 'a@b.com', nested: { password: 'p' } }
  const snapshot = JSON.stringify(input)
  redact(input)
  assert.equal(JSON.stringify(input), snapshot)
})

test('maskValue handles the non-string cases it will really meet', () => {
  assert.equal(maskValue(null), null)
  assert.equal(maskValue(undefined), undefined)
  assert.equal(maskValue(5555551234), '***')
  assert.equal(maskValue(true), true)
})

test('a request body keeps its other fields when one field is a token', () => {
  const body = JSON.stringify({
    amount: 3400,
    boardId: 'TASK-50',
    authToken: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'
  })

  const out = redact({ reqBody: body })
  const parsed = JSON.parse(out.reqBody)

  assert.equal(parsed.amount, 3400, 'the amount is the whole reason to look at the body')
  assert.equal(parsed.boardId, 'TASK-50')
  assert.equal(parsed.authToken, '[dropped]')
})

test('a form-encoded body is parsed rather than scrubbed whole', () => {
  const out = redact({ reqBody: 'amount=3400&password=notarealsecret1' })

  assert.match(out.reqBody, /amount=3400/)
  assert.doesNotMatch(out.reqBody, /notarealsecret1/)
})

test('a body that parses as neither falls back to whole-string scrubbing', () => {
  const out = redact({ reqBody: 'Bearer abcdefghijklmnop1234567890' })

  assert.equal(out.reqBody, '[bearer token dropped]',
    'an opaque blob has no fields to preserve, so all-or-nothing is correct')
})

test('customer fields inside a body are masked, not dropped', () => {
  const out = redact({ reqBody: JSON.stringify({ email: 'alex@example.com', amount: 1 }) })
  const parsed = JSON.parse(out.reqBody)

  assert.notEqual(parsed.email, 'alex@example.com')
  assert.notEqual(parsed.email, '[dropped]', '"empty" and "wrong" are different bugs')
  assert.equal(parsed.amount, 1)
})

test('an opaque padded base64 blob is still dropped whole', () => {
  assert.equal(redact({ body: 'Q'.repeat(180) + '==' }).body, '[long base64 dropped]',
    'a trailing = must not turn a credential blob into "form-encoded data"')
})

test('a credential under an innocent key inside a body is still dropped', () => {
  const out = redact({ body: JSON.stringify({ data: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0' }) })
  assert.match(out.body, /jwt dropped/)
})

test('a data URI carrying a long base64 payload is still dropped whole', () => {
  const out = redact({ body: 'data:application/octet-stream;base64,' + 'A'.repeat(200) + '==' })
  assert.equal(out.body, '[long base64 dropped]',
    'punctuation elsewhere in the string must not stop the blob from being recognised')
})

test('a JWT with a trailing padding character is still dropped whole', () => {
  const out = redact({ body: 'eyJhbGciOiJIUzI1NiJ9.eyJzZWMiOiJ4In0.sigsigsigsig=' })
  assert.equal(out.body, '[jwt dropped]',
    'a trailing = must not turn a JWT into a single-pair "key=value"')
})

test('a password is redacted even when a sibling key is percent-encoded', () => {
  const out = redact({ body: 'user%2Ename=alex&password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/,
    'a tightened key charset must not fail open onto whole-string scrubbing, which cannot see keys at all')
})

test('a password is redacted even when a sibling key contains punctuation', () => {
  const out = redact({ body: 'filter:type=a&password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
})

test('a form body keeps unrelated fields when only one value is a long base64 blob', () => {
  const out = redact({ body: 'amount=3400&sig=' + 'A'.repeat(200) })
  assert.match(out.body, /amount=3400/, 'a per-field value rule match must not void the whole body')
  assert.doesNotMatch(out.body, /A{100,}/, 'the blob itself must still be caught')
})

test('a password is redacted despite a trailing &', () => {
  const out = redact({ body: 'password=notarealsecret1&' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
})

test('a password is redacted despite a valueless flag param before it', () => {
  const out = redact({ body: 'debug&password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
})

test('a password is redacted despite a valueless flag param after it', () => {
  const out = redact({ body: 'password=notarealsecret1&flag' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
})

test('a password is redacted despite an empty && segment', () => {
  const out = redact({ body: 'a=1&&password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
  assert.match(out.body, /a=1/, 'the unrelated field must survive too')
})

test('a password is redacted despite a sibling empty-key segment', () => {
  const out = redact({ body: '=1&password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
})

test('a password is redacted even when another value has a raw space', () => {
  const out = redact({ body: 'password=notarealsecret1&note=hello world' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
  assert.match(out.body, /hello/, 'a space in a value, not a key, must not void the whole body')
})

test('a password is redacted when a sibling key encodes a space as %20', () => {
  const out = redact({ body: 'user%20name=alex&password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/,
    'an encoded space in a field name must not disqualify the whole body onto the keyless fallback')
  assert.equal(out.body, 'user+name=alex&password=%5Bdropped%5D')
})

test('a password is redacted when its own key encodes a space as +', () => {
  const out = redact({ body: 'my+password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/,
    '"my+password" is how a form serializer encodes "my password"; the decoded key still matches DROP_KEY')
  assert.equal(out.body, 'my+password=%5Bdropped%5D')
})

test('a base64 blob containing + is still dropped whole', () => {
  const out = redact({ body: 'A'.repeat(60) + '+' + 'A'.repeat(60) + '==' })
  assert.equal(out.body, '[long base64 dropped]',
    'a + inside a blob must not make it look like a form-encoded field name')
})

test('a colon-separated password is redacted by key name', () => {
  const out = redact({ body: 'password: notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/,
    'the fallback only sees credential *shapes*; a password is identifiable only by its key name')
})

test('a password in a cookie-style body is redacted, and the session id survives', () => {
  const out = redact({ body: 'sessionid=abc; password=notarealsecret1' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
  assert.match(out.body, /abc/, 'the sibling field must survive — this is not all-or-nothing')
})

test('a password in a truncated JSON body is redacted, and the amount survives', () => {
  const out = redact({ body: '{"amount":3400,"password":"notarealsecret1"' })
  assert.doesNotMatch(out.body, /notarealsecret1/,
    'bodies clip at 2000 chars, so JSON.parse failing on a truncated body is the common case')
  assert.match(out.body, /3400/, 'the field that explains the failure must survive')
})

test('a customer field found by key name is masked, not dropped', () => {
  const out = redact({ body: 'email: alex@example.com' })
  assert.doesNotMatch(out.body, /alex@example\.com/)
  assert.match(out.body, /a\*\*\*@\*\*\*\.com/, '"empty" and "wrong" are different bugs; keep the shape')
})

test('an ordinary labelled value is left readable', () => {
  const out = redact({ body: 'note: hello world' })
  assert.equal(out.body, 'note: hello world', 'over-redaction hides the field that explains the bug')
})

test('a multipart part named for a credential loses its value', () => {
  const out = redact({ body: 'Content-Disposition: form-data; name="password"\r\n\r\nnotarealsecret1\r\n' })
  assert.doesNotMatch(out.body, /notarealsecret1/,
    'the key and its value are separated by a blank line rather than a delimiter')
})

test('a body carrying both a password and a JWT loses both without collapsing whole', () => {
  const out = redact({ body: 'password: notarealsecret1, token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0' })
  assert.doesNotMatch(out.body, /notarealsecret1/)
  assert.doesNotMatch(out.body, /eyJhbGciOiJIUzI1NiJ9/)
  assert.match(out.body, /password/, 'a key-name match must not resurrect all-or-nothing scrubbing')
})

test('a key-name redaction that would bisect a credential fails closed instead', () => {
  const out = redact({ body: 'authorization: Bearer\nabcdefghijklmnop1234' })
  assert.equal(out.body, '[bearer token dropped]',
    'cutting the value at the newline would strand the token half; the whole body must scrub instead')
})

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'

// H1 — a MASK_KEY whose value is a container must not short-circuit the walk.
test('a credential nested under a masked key inside a body is still dropped', () => {
  const out = redact({ reqBody: '{"email":{"cvv":"Bearer faketoken_0123456789abcdefghij"}}' })
  assert.doesNotMatch(out.reqBody, /faketoken/,
    'maskValue returns a container unchanged, which would skip the walk and emit the whole subtree')
  assert.equal(JSON.parse(out.reqBody).email.cvv, DROPPED, 'DROP_KEY must still win under a masked parent')
})

test('a credential nested under a masked key on the props channel is still dropped', () => {
  const out = redact({ billingAddress: { line1: '123 Main St', token: JWT } })
  assert.equal(out.billingAddress.token, DROPPED,
    'the identical object under a non-MASK_KEY name is redacted today; the name must not buy immunity')
  assert.notEqual(out.billingAddress.line1, '123 Main St',
    'falling through would judge line1 on its own name and emit a street address in the clear')
})

test('a masked key holding an array still has its elements redacted', () => {
  const out = redact({ addresses: [{ cvv: '123', line1: '9 Elm St' }] })
  assert.equal(out.addresses[0].cvv, DROPPED)
  assert.notEqual(out.addresses[0].line1, '9 Elm St')
})

test('a value rule still applies to a leaf under a masked container', () => {
  const out = redact({ address: { note: JWT } })
  assert.equal(out.address.note, '[jwt dropped]',
    'forceMask must not displace VALUE_RULES — a shape-matched credential still gets its placeholder')
})

// H2 — a credential-shaped object KEY must be scrubbed, as the form path already does.
test('a credential-shaped JSON key inside a body is not emitted verbatim', () => {
  const out = redact({ body: JSON.stringify({ [JWT]: 1 }) })
  assert.doesNotMatch(out.body, /eyJhbGciOiJIUzI1NiJ9/,
    'the object walk writes out[k] without ever looking at k')
})

test('a credential-shaped object key is scrubbed on the props channel too', () => {
  const out = redact({ outer: { [JWT]: 1 } })
  assert.deepEqual(Object.keys(out.outer), ['[jwt dropped]'])
})

// H3 — free text. A console line, a request url, a stack and an error message are the app's own
// data serialised into a *string*: the extension JSON-stringifies every console argument, so one
// `console.error('profile fetch failed', err.response.data)` writes a real customer's fields into
// the capture. They arrive under their own names, exactly as they do in a body — but no parser will
// ever claim the surrounding prose, so shape rules were all they got, and a password has no shape.

test('a password serialised into a console line is redacted', () => {
  const out = redact({ level: 'error', text: 'auth failed for {"password":"notarealsecret1","email":"a@b.com"}' })

  assert.doesNotMatch(out.text, /notarealsecret1/,
    'stringified console arguments are the widest uncontrolled path into the agent context')
  assert.doesNotMatch(out.text, /a@b\.com/)
  assert.match(out.text, /auth failed for/, 'the line still has to say what failed')
})

test('customer fields in a console line are masked rather than dropped', () => {
  const out = redact({ level: 'warn', text: 'profile: {"email":"alex@example.com","phone":"555-555-1234"}' })

  assert.match(out.text, /a\*\*\*@\*\*\*\.com/, '"empty" and "wrong" are different bugs here too')
  assert.match(out.text, /\*\*\*-\*\*\*-1234/)
})

test('a relative network url loses its access token and masks its email', () => {
  const out = redact({ method: 'GET', url: '/api/v1/profile?access_token=s3cr3tvalue&email=alex@example.com', status: 200 })

  assert.doesNotMatch(out.url, /s3cr3tvalue/)
  assert.doesNotMatch(out.url, /alex@example\.com/)
  assert.match(out.url, /\/api\/v1\/profile/, 'which endpoint failed is the whole point of the entry')
  assert.equal(out.status, 200)
})

test('an absolute network url loses a token in its query too', () => {
  const out = redact({ url: 'https://api.todoapp.test/v1/profile?access_token=s3cr3tvalue&email=alex@example.com' })

  assert.doesNotMatch(out.url, /s3cr3tvalue/,
    'the scheme ends in a colon, which the key/value scan reads as a pair whose value eats the query')
  assert.doesNotMatch(out.url, /alex@example\.com/)
  assert.match(out.url, /api\.todoapp\.test\/v1\/profile/)
})

test('a stack string gets the key-name scan', () => {
  const out = redact({ stack: 'at refresh (https://api.todoapp.test/auth?refresh_token=abc123xyz789)' })

  assert.doesNotMatch(out.stack, /abc123xyz789/)
  assert.match(out.stack, /at refresh/)
})

test('an error message and a failure reason get the key-name scan', () => {
  const out = redact({
    message: 'rejected body {"password":"notarealsecret1"}',
    reason: 'aborted for {"email":"alex@example.com"}'
  })

  assert.doesNotMatch(out.message, /notarealsecret1/)
  assert.doesNotMatch(out.reason, /alex@example\.com/)
})

test('an ordinary console line passes through unchanged', () => {
  const lines = [
    'user clicked save',
    'TypeError: boards is undefined',
    'Warning: Each child in a list should have a unique "key" prop.',
    'render took 42ms'
  ]
  for (const text of lines) {
    assert.equal(redact({ level: 'log', text }).text, text,
      'over-redaction hides the console line that explains the bug')
  }
})

test('an ordinary url passes through unchanged', () => {
  const urls = [
    '/api/v1/boards?region=EU',
    '/en/app/todos/new',
    'https://api.todoapp.test/v1/boards?region=EU&limit=20',
    '/api/v1/lists/list-42?include=todos'
  ]
  for (const url of urls) {
    assert.equal(redact({ method: 'GET', url, status: 200 }).url, url,
      'the url is how a network entry is correlated with the code that made the call')
  }
})

test('an ordinary stack and message pass through unchanged', () => {
  const stack = 'TypeError: x is undefined\n    at TodoCard (webpack:///./src/TodoCard.js:42:11)'
  assert.equal(redact({ stack }).stack, stack)
  assert.equal(redact({ message: 'Request failed with status code 500' }).message,
    'Request failed with status code 500')
})

test('free text still collapses whole when a key-name cut would strand a credential', () => {
  const out = redact({ text: 'authorization: Bearer\nabcdefghijklmnop1234' })

  assert.equal(out.text, '[bearer token dropped]',
    'the fail-closed guard must reach the free-text channels as it reaches a body')
})

test('a shape-matched credential in free text is still dropped whole', () => {
  assert.equal(redact({ text: `token issued: ${JWT}` }).text, '[jwt dropped]')
  assert.equal(redact({ url: `/cb#${JWT}` }).url, '[jwt dropped]')
})

// The differential fuzzer next door never generates a text/url/stack/message/reason key, so it
// covers none of this. The same two monotonicity properties it asserts are checked here instead,
// over the prose positions a captured line really puts a payload in — a bare payload, a payload
// after a label, after a nested label, inside a call frame, inside JSON and inside a query string.
// The labelled positions are the point: a benign key's value runs to the next delimiter, so each
// label is another chance for the payload to be swallowed into a pair that has no key of its own.
const TEXT_POSITIONS = [
  (payload) => payload,
  (payload) => `fetch failed ${payload}`,
  (payload) => `profile: ${payload}`,
  (payload) => `Error: request failed: GET ${payload}`,
  (payload) => `at load (${payload})`,
  (payload) => `{"detail":${payload},"at":1}`,
  (payload) => `https://api.todoapp.test/v1/x?trace=1&detail=${payload}`
]

const SEKRET = 'SEKRETzz42'
const SECRET_PAYLOADS = [
  `password=${SEKRET}`,
  `password: ${SEKRET}`,
  `{"password":"${SEKRET}"}`,
  `access_token=${SEKRET}`,
  `authorization=${SEKRET}`,
  `cvv=${SEKRET}`
]
const SHAPED_PAYLOADS = [JWT, 'Bearer faketoken_0123456789abcdefghij', 'A'.repeat(200), 'Q'.repeat(180) + '==']

function valueRuleHit(text) {
  for (const [pattern, replacement] of VALUE_RULES) {
    if (pattern.test(text)) return `${replacement} pattern survived`
  }
  return null
}

test('free text: no credential shape survives in any prose position, under any text key', () => {
  for (const key of ['text', 'url', 'stack', 'message', 'reason']) {
    assert.match(key, TEXT_KEY, 'the matrix must cover every key the policy claims')
    for (const position of TEXT_POSITIONS) {
      for (const payload of SHAPED_PAYLOADS) {
        const input = position(payload)
        const out = redact({ [key]: input })[key]
        assert.equal(valueRuleHit(out), null, `${key}: ${valueRuleHit(out)}\ninput: ${input.slice(0, 200)}`)
      }
    }
  }
})

test('free text: no value under a credential key name survives in any prose position', () => {
  for (const key of ['text', 'url', 'stack', 'message', 'reason']) {
    for (const position of TEXT_POSITIONS) {
      for (const payload of SECRET_PAYLOADS) {
        const input = position(payload)
        const out = redact({ [key]: input })[key]
        assert.equal(out.includes(SEKRET), false,
          `${key}: the secret survived\ninput:  ${input}\noutput: ${out}`)
      }
    }
  }
})

test('free text: ordinary prose in every position is returned byte for byte', () => {
  const benign = ['region=EU', 'status: 500', '{"boardId":"TASK-50"}', 'limit=20', 'boards is undefined']
  for (const key of ['text', 'url', 'stack', 'message', 'reason']) {
    for (const position of TEXT_POSITIONS) {
      for (const payload of benign) {
        const input = position(payload)
        assert.equal(redact({ [key]: input })[key], input,
          `${key}: over-redacted ordinary prose\ninput: ${input}`)
      }
    }
  }
})

describe('looksSecret — what a recorded input value is withheld for', () => {
  const { looksSecret } = require('./redact')

  test('a credential-shaped field name is secret', () => {
    assert.equal(looksSecret('cardNumber', '4111111111111111'), true)
    assert.equal(looksSecret('cvv', '123'), true)
    assert.equal(looksSecret('password', 'notarealsecret1'), true)
    assert.equal(looksSecret('authorization', 'x'), true)
  })

  test('a customer-identifying field name is secret too', () => {
    // Masked rather than dropped elsewhere, but for a *recording* the distinction does not help: the
    // export must not put a real email or postal code into a committed spec either way.
    assert.equal(looksSecret('email', 'a@b.com'), true)
    assert.equal(looksSecret('postalCode', '2026-12-01'), true)
    assert.equal(looksSecret('phone', '5550101234'), true)
  })

  test('a token-shaped value under an innocent field name is secret', () => {
    assert.equal(looksSecret('data', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'), true)
    assert.equal(looksSecret('value', `Bearer ${'a'.repeat(40)}`), true)
  })

  test('a card-shaped digit run is secret even when nothing names it', () => {
    // The gap this closes: DROP_KEY only sees the field name, and 16 digits is far short of the
    // 120-character base64 rule — so a card typed into a field called `number` passed both layers.
    assert.equal(looksSecret('number', '4111 1111 1111 1111'), true)
    assert.equal(looksSecret('', '4111-1111-1111-1111'), true)
  })

  test('card-shaped digit count boundaries are enforced correctly', () => {
    // Below range: 12 digits should NOT be secret
    assert.equal(looksSecret('', '411111111111'), false, '12 digits unformatted should not match')
    // Bottom of range: 13 digits should be secret
    assert.equal(looksSecret('', '4111111111111'), true, '13 digits unformatted should match')
    // Top of range: 19 digits should be secret
    assert.equal(looksSecret('', '4111111111111111111'), true, '19 digits unformatted should match')
    // Above range: 20 digits should NOT be secret
    assert.equal(looksSecret('', '41111111111111111111'), false, '20 digits unformatted should not match')
    // Formatted cards where separators make total length exceed original 19-char boundary
    // 19 digits grouped 4-4-4-4-3 = "1234 5678 9012 3456 789" = 23 chars, should match
    assert.equal(looksSecret('', '1234 5678 9012 3456 789'), true, '19 digits with spaces should match')
    // 17 digits grouped 4-4-4-4-1 = "1234 5678 9012 345 6" = 21 chars, should match
    assert.equal(looksSecret('', '1234 5678 9012 345 6'), true, '17 digits with spaces should match')
    // 19 digits with dashes = "1234-5678-9012-3456-789" = 23 chars, should match
    assert.equal(looksSecret('', '1234-5678-9012-3456-789'), true, '19 digits with dashes should match')
  })

  test('ordinary test data is not secret, so it can replay and export as a literal', () => {
    assert.equal(looksSecret('boardId', 'TASK-50'), false)
    assert.equal(looksSecret('quantity', '1'), false)
    assert.equal(looksSecret('region', 'EU'), false)
    assert.equal(looksSecret('newTodo', 'SAVE10'), false)
    assert.equal(looksSecret('', ''), false)
  })

  test('a date is not mistaken for a card number', () => {
    assert.equal(looksSecret('expiry', '2026-08-13'), false)
  })

  test('missing arguments are handled rather than thrown on', () => {
    assert.equal(looksSecret(undefined, undefined), false)
    assert.equal(looksSecret(null, null), false)
  })
})

test('mask:false skips key-name masking but never the credential rules', () => {
  const value = { emailDigest: { active: true, region: ['EU'] }, token: 'x', note: 'Bearer abcdefghijklmnopqrstuvwxyz' }
  assert.deepEqual(redact(value, { mask: false }), {
    emailDigest: { active: true, region: ['EU'] }, token: '[dropped]', note: '[bearer token dropped]'
  })
  assert.notDeepEqual(redact(value).emailDigest.region, ['EU'], 'the default still masks a mask-key subtree')
})

describe('project redaction keys (spec §5.2 redact, additive only)', () => {
  const r = require('./redact')

  test('a project adds drop and mask keys; the core rules still apply', (t) => {
    t.after(() => r.configureRedaction())
    r.configureRedaction({ dropKeys: ['otp'], maskKeys: ['accountHolder'] })
    assert.deepEqual(
      r.redact({ otpCode: '123456', accountHolderName: 'Jane Smith', password: 'p', email: 'a@b.com', board: 'X' }),
      { otpCode: '[dropped]', accountHolderName: 'J***(10)', password: '[dropped]', email: 'a***@***.com', board: 'X' }
    )
  })

  test('keys are literal names, not patterns; drop wins over mask', (t) => {
    t.after(() => r.configureRedaction())
    r.configureRedaction({ dropKeys: ['a.b'], maskKeys: ['a.b', 'nick'] })
    assert.equal(r.redact({ axb: 'v' }).axb, 'v', 'the dot is a dot, not any character')
    assert.equal(r.redact({ 'a.b': 'v' })['a.b'], '[dropped]')
    assert.equal(r.redact({ nickname: 'Bob' }).nickname, 'B***(3)')
  })

  test('project keys reach free text, bodies and looksSecret; configuring nothing clears them', (t) => {
    t.after(() => r.configureRedaction())
    r.configureRedaction({ dropKeys: ['otp'] })
    assert.equal(r.redactText('otp=482913&next=1'), 'otp=[dropped]&next=1')
    assert.equal(r.redactBody('{"otp":"482913","n":1}'), '{"otp":"[dropped]","n":1}')
    assert.equal(r.looksSecret('otp', '482913'), true)
    r.configureRedaction()
    assert.equal(r.redact({ otp: '1' }).otp, '1')
    assert.equal(r.isDropKey('password'), true, 'the core keys never depend on the project')
  })

  test('a redactKeys:false contribution skips project masking too, never dropping', (t) => {
    t.after(() => r.configureRedaction())
    r.configureRedaction({ dropKeys: ['otp'], maskKeys: ['nick'] })
    assert.deepEqual(r.redact({ nick: 'Bob', otp: '1' }, { mask: false }), { nick: 'Bob', otp: '[dropped]' })
  })
})
