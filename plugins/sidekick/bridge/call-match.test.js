// plugins/sidekick/bridge/call-match.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const callMatch = require('./call-match')

test('GraphQL operations on one path are different calls', () => {
  const a = callMatch.describeRequest({ method: 'POST', url: 'http://local.todoapp.test:3000/graphql',
    postData: JSON.stringify({ operationName: 'ListDetails', variables: { listId: 'L1', lang: 'en' } }) })
  assert.deepEqual(a, { method: 'POST', path: '/graphql', operation: 'ListDetails',
    params: [{ name: 'variables.listId', value: 'L1' }, { name: 'variables.lang', value: 'en' }] })
  const b = callMatch.describeRequest({ method: 'POST', url: 'http://x/graphql', postData: JSON.stringify({ operationName: 'Boards' }) })
  const match = { method: 'POST', path: '/graphql', operation: 'ListDetails', params: [] }
  assert.equal(callMatch.matches(match, a), true)
  assert.equal(callMatch.matches(match, b), false)
})

test('query params: only the ticked ones are compared, and the query is not part of the path', () => {
  const e = callMatch.describeRequest({ method: 'GET', url: 'http://x/api/stats?list=L2&t=99' })
  assert.equal(e.path, '/api/stats')
  assert.equal(callMatch.matches({ method: 'GET', path: '/api/stats', operation: null,
    params: [{ name: 'query.list', value: 'L1', on: true }, { name: 'query.t', value: '1', on: false }] }, e), false)
  assert.equal(callMatch.matches({ method: 'GET', path: '/api/stats', operation: null,
    params: [{ name: 'query.list', value: 'L2', on: true }, { name: 'query.t', value: '1', on: false }] }, e), true)
})

test('a ticked param the call does not carry is not a match', () => {
  const e = callMatch.describeRequest({ method: 'GET', url: 'http://x/api/stats' })
  assert.equal(callMatch.matches({ method: 'GET', path: '/api/stats', operation: null,
    params: [{ name: 'query.list', value: 'L1', on: true }] }, e), false)
})

test('non-string GraphQL variables are compared as JSON', () => {
  const e = callMatch.describeRequest({ method: 'POST', url: 'http://x/graphql',
    postData: JSON.stringify({ operationName: 'Q', variables: { n: 2, f: { a: true } } }) })
  assert.deepEqual(e.params, [{ name: 'variables.n', value: '2' }, { name: 'variables.f', value: '{"a":true}' }])
})

test('a GraphQL GET names its operation from the query string, and its variables are variables', () => {
  const vars = encodeURIComponent(JSON.stringify({ listId: 'L1' }))
  const e = callMatch.describeRequest({ method: 'GET', url: `http://x/graphql?operationName=Stats&query=q&variables=${vars}&lang=en` })
  assert.equal(e.operation, 'Stats')
  assert.deepEqual(e.params, [{ name: 'query.lang', value: 'en' }, { name: 'variables.listId', value: 'L1' }])
})

test('distinguishingParams names what tells two same-path calls apart', () => {
  const l1 = callMatch.describeRequest({ method: 'GET', url: 'http://x/api/stats?list=L1&lang=en' })
  const l2 = callMatch.describeRequest({ method: 'GET', url: 'http://x/api/stats?list=L2&lang=en' })
  const other = callMatch.describeRequest({ method: 'GET', url: 'http://x/api/boards?list=L9&lang=fr' })
  assert.deepEqual(callMatch.distinguishingParams([l1, l2, other], l1), ['query.list'])
  assert.deepEqual(callMatch.distinguishingParams([l1], l1), [])
})

test('a non-JSON or huge post body is not an error', () => {
  assert.equal(callMatch.describeRequest({ method: 'POST', url: 'http://x/a', postData: 'a=1&b=2' }).operation, null)
  const huge = JSON.stringify({ operationName: 'Big', variables: { x: 'y'.repeat(70 * 1024) } })
  assert.equal(callMatch.describeRequest({ method: 'POST', url: 'http://x/graphql', postData: huge }).operation, null)
  assert.equal(callMatch.describeRequest({ method: 'POST', url: 'http://x/graphql', postData: '[{"operationName":"A"}]' }).operation, null)
  assert.equal(callMatch.describeRequest({ method: 'GET', url: 'not a url' }).path, 'not a url')
})

test('label is METHOD /path, plus the operation', () => {
  assert.equal(callMatch.label({ method: 'POST', path: '/graphql', operation: 'ListDetails' }), 'POST /graphql · ListDetails')
  assert.equal(callMatch.label({ method: 'GET', path: '/api/stats', operation: null }), 'GET /api/stats')
})
