// plugins/sidekick/bridge/state.test.js
// Pure functions over a session object, tested directly like state-recording.test.js.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const state = require('./state')

describe('state: consent cards', () => {
  test('appendConsent writes a pending card by default', () => {
    const s = state.emptySession('/repo')
    const card = state.appendConsent(s, { driveId: 'd1', action: 'click', description: 'Open it' })
    assert.equal(card.decision, 'pending')
    assert.equal(s.messages.length, 1)
  })

  // Plan 17 ruling 11: in Auto the bridge writes the card already answered.
  test('appendConsent takes a decision: an auto card is written answered', () => {
    const s = state.emptySession('/repo')
    const card = state.appendConsent(s, { driveId: 'd1', action: 'click', description: 'Open it', decision: 'auto' })
    assert.equal(card.decision, 'auto')
    assert.equal(s.messages[0].decision, 'auto')
  })
})
