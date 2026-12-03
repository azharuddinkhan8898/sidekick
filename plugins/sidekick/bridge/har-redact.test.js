// plugins/sidekick/bridge/har-redact.test.js
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const {
  dropHeaders, dropQuery, redactPostData, isLuhnCard, PAYMENT_KEY, KEEP_KEY
} = require('./har-redact')
const { configureRedaction } = require('./redact')

test('dropHeaders: auth headers and cookies keep their name, lose their value', () => {
  const headers = { authorization: 'Bearer x', 'x-id-token': 'eyJhbGciOi', cookie: 'a=b', accept: 'json', 'set-cookie': 's=1' }
  const request = dropHeaders(headers)
  assert.equal(request.authorization, '[dropped]')
  assert.equal(request['x-id-token'], '[dropped]')
  assert.equal(request.cookie, '[dropped]')
  assert.equal(request.accept, 'json')
  assert.equal(request['set-cookie'], 's=1', 'set-cookie is a response header')
  assert.equal(dropHeaders(headers, { response: true })['set-cookie'], '[dropped]')
  assert.equal(headers.authorization, 'Bearer x', 'the input is not changed')
})

test('dropHeaders: proxy-authorization and drop-list names, the project\'s included', (t) => {
  t.after(() => configureRedaction())
  configureRedaction({ dropKeys: ['otp'] })
  const out = dropHeaders({ 'proxy-authorization': 'Basic x', 'x-api-key': 'k', 'x-otp': '1234', 'x-trace': 't' })
  assert.deepEqual(out, { 'proxy-authorization': '[dropped]', 'x-api-key': '[dropped]', 'x-otp': '[dropped]', 'x-trace': 't' })
})

test('dropQuery: drop-list parameters only', () => {
  assert.equal(dropQuery('/api?token=abc&page=2'), '/api?token=%5Bdropped%5D&page=2')
  assert.equal(dropQuery('http://h/a?page=2&x=%20y#frag'), 'http://h/a?page=2&x=%20y#frag', 'nothing to drop: unchanged byte for byte')
  assert.equal(dropQuery('http://h/a?access_token=1#t'), 'http://h/a?access_token=%5Bdropped%5D#t')
  assert.equal(dropQuery('http://h/a'), 'http://h/a')
})

test('redactPostData: tracking and serial numbers stay, card numbers go (Review Focus 2)', () => {
  const body = { trackingNumber: '1234567890123456785', serialNumber: '701234567890121', number: '4111 1111 1111 1111', orderNumber: '123456789' }
  const out = redactPostData(JSON.stringify(body), { contentType: 'application/json' })
  assert.deepEqual(JSON.parse(out), { trackingNumber: '1234567890123456785', serialNumber: '701234567890121', number: '[dropped]', orderNumber: '123456789' })
  assert.equal(isLuhnCard('1234567890123456785'), true, 'a tracking number can pass the card check, which is why it needs the exemption')
  assert.equal(isLuhnCard('701234567890121'), true)
  assert.equal(isLuhnCard('4111-1111-1111-1111'), true)
  assert.equal(isLuhnCard('4111 1111 1111 1112'), false, 'Luhn-invalid')
  assert.equal(isLuhnCard('411111111111'), false, '12 digits is too short')
  assert.equal(isLuhnCard('TASK-4111111111111111'), false)
})

test('redactPostData: accountNumber is the account id at the top, a bank account under payment', () => {
  const body = { accountNumber: '123456789', payment: { bankAccount: { accountNumber: '000123' }, cvv: '123', expiryMonth: '04' } }
  const out = redactPostData(JSON.stringify(body), { contentType: 'application/json' })
  assert.deepEqual(JSON.parse(out), {
    accountNumber: '123456789', payment: { bankAccount: '[dropped]', cvv: '[dropped]', expiryMonth: '[dropped]' }
  })
  const nested = redactPostData(JSON.stringify({ billing: { accountNumber: '42' }, sub: { accountNumber: '42' } }), { contentType: 'application/json' })
  assert.deepEqual(JSON.parse(nested), { billing: { accountNumber: '[dropped]' }, sub: { accountNumber: '42' } })
})

test('redactPostData: the payment list by name', () => {
  for (const name of ['expiryDate', 'expirationYear', 'expMonth', 'securityCode', 'cardHolderName', 'paymentToken', 'routingNumber', 'sortCode', 'bic', 'iban', 'swift', 'pin', 'pinCode']) {
    assert.ok(PAYMENT_KEY.test(name), name)
  }
  for (const name of ['spinner', 'expand', 'todoName', 'trackingNumber']) assert.ok(!PAYMENT_KEY.test(name), name)
  for (const name of ['trackingNumber', 'shipment', 'serialNumber', 'orderNumber']) assert.ok(KEEP_KEY.test(name), name)
  assert.ok(!KEEP_KEY.test('ordernumbers'))
})

test('redactPostData: a shipment object keeps its card-shaped numbers, never its payment-named fields', () => {
  const body = { shipment: { number: '1234567890123456785', cvv: '1' }, items: [{ cardNumber: '4111111111111111' }, '4111111111111111'] }
  const out = JSON.parse(redactPostData(JSON.stringify(body), { contentType: 'application/json' }))
  assert.deepEqual(out, { shipment: { number: '1234567890123456785', cvv: '[dropped]' }, items: [{ cardNumber: '[dropped]' }, '[dropped]'] })
})

test('redactPostData: form-encoded', () => {
  const out = redactPostData('cardNumber=4111111111111111&todo=TASK-1', { contentType: 'application/x-www-form-urlencoded; charset=UTF-8' })
  assert.equal(out, 'cardNumber=%5Bdropped%5D&todo=TASK-1')
  assert.equal(redactPostData('n=4111+1111+1111+1111&trackingNumber=1234567890123456785', { contentType: 'application/x-www-form-urlencoded' }),
    'n=%5Bdropped%5D&trackingNumber=1234567890123456785')
})

test('redactPostData: a login URL keeps no body', () => {
  assert.equal(redactPostData('{"password":"x"}', { url: 'http://h/api/auth/authenticate' }), undefined)
})

test('redactPostData: a body that isn\'t JSON or a form is raw', () => {
  const graphql = 'query Boards($id: ID!) { boards(id: $id) { id name price } }'
  assert.equal(redactPostData(graphql, { contentType: 'application/graphql' }), graphql)
  assert.equal(redactPostData('not json {', { contentType: 'application/json' }), 'not json {')
})

test('redactPostData: JSON with nothing to drop comes back byte for byte', () => {
  const text = '{ "variables": { "listId": 4 },\n  "query": "q" }'
  assert.equal(redactPostData(text, { contentType: 'application/json' }), text)
  assert.equal(redactPostData(text), text, 'no content type: still recognised as JSON')
  assert.equal(redactPostData(undefined), undefined)
  assert.equal(redactPostData(null), undefined)
})

test('dropHeaders: a drop-listed query value in referer, location or content-location is [dropped] (final review #1)', () => {
  const req = dropHeaders({ referer: 'http://app.test/reset-password?token=RESETTOKEN&step=2', accept: '*/*' })
  assert.equal(req.referer, 'http://app.test/reset-password?token=%5Bdropped%5D&step=2')
  const res = dropHeaders({ location: '/callback?access_token=LOC', 'content-location': '/x?api_key=K&y=1' }, { response: true })
  assert.equal(res.location, '/callback?access_token=%5Bdropped%5D')
  assert.equal(res['content-location'], '/x?api_key=%5Bdropped%5D&y=1')
  assert.equal(dropHeaders({ referer: 'http://app.test/boards?lang=en' }).referer, 'http://app.test/boards?lang=en')
})
