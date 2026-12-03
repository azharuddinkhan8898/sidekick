'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const { createDriveRegistry, NEEDS_CONSENT, GRANT_IDLE_MS, GRANT_MAX_MS } = require('./drive')

describe('drive registry', () => {
  test('open mints a unique id and a launcher command', () => {
    const reg = createDriveRegistry()
    const a = reg.open('eval', { expression: '1+1' })
    const b = reg.open('eval', { expression: '2+2' })
    assert.match(a.driveId, /^d[0-9a-f]{8}$/)
    assert.notEqual(a.driveId, b.driveId)
    assert.deepEqual(a.command, { type: 'drive', driveId: a.driveId, action: 'eval', expression: '1+1' })
    assert.equal(reg.size(), 2)
  })

  test('resolve hands the result to exactly one waiter and forgets it', () => {
    const reg = createDriveRegistry()
    const { driveId } = reg.open('eval', { expression: 'x' })
    const seen = []
    reg.pending(driveId).then((r) => seen.push(r))
    reg.resolve(driveId, { ok: true, value: 42 })
    assert.equal(reg.resolve(driveId, { ok: true, value: 99 }), false, 'a second resolve must be a no-op')
    return Promise.resolve().then(() => {
      assert.deepEqual(seen, [{ ok: true, value: 42 }])
      assert.equal(reg.size(), 0)
    })
  })

  test('expire rejects anything older than the ttl, with a reason the agent can act on', () => {
    const reg = createDriveRegistry()
    const { driveId } = reg.open('click', { selector: '#pay' })
    const seen = []
    reg.pending(driveId).then((r) => seen.push(r))
    reg.expire(Date.now() + 61000, 60000)
    return Promise.resolve().then(() => {
      assert.equal(seen[0].ok, false)
      assert.match(seen[0].reason, /no launcher answered/)
      assert.equal(reg.size(), 0)
    })
  })

  test('expire names what it expired, and lets the caller say why', () => {
    const reg = createDriveRegistry()
    const card = reg.open('click', { target: 'e3' })
    const launcher = reg.open('eval', { expression: '1' })
    const seen = {}
    reg.pending(card.driveId).then((r) => { seen.card = r })
    reg.pending(launcher.driveId).then((r) => { seen.launcher = r })
    const expired = reg.expire(Date.now() + 121000, 120000, {
      reasonFor: (id) => (id === card.driveId ? 'the user did not answer the consent card within 120s' : undefined)
    })
    assert.deepEqual(expired.sort(), [card.driveId, launcher.driveId].sort())
    return Promise.resolve().then(() => {
      assert.match(seen.card.reason, /did not answer the consent card/)
      assert.match(seen.launcher.reason, /no launcher answered/)
    })
  })

  test('waiting says whether a drive is still owed an answer', () => {
    const reg = createDriveRegistry()
    const { driveId } = reg.open('click', {})
    assert.equal(reg.waiting(driveId), true)
    reg.resolve(driveId, { ok: true })
    assert.equal(reg.waiting(driveId), false)
  })

  test('every acting verb needs consent; reading does not', () => {
    assert.deepEqual(NEEDS_CONSENT, ['click', 'type', 'select', 'check', 'press', 'navigate'])
    for (const reading of ['eval', 'snapshot', 'screenshot']) assert.ok(!NEEDS_CONSENT.includes(reading))
  })

  test('an entry opened with its own ttl outlives the default, and a negative ttl still expires it', () => {
    const reg = createDriveRegistry()
    const { driveId } = reg.open('batch', { steps: [] }, { ttlMs: 180000 })
    const seen = []
    reg.pending(driveId).then((r) => seen.push(r))
    reg.expire(Date.now() + 150000, 120000)
    assert.equal(reg.size(), 1, 'a batch is not expired at the single-action ttl')
    reg.expire(Date.now(), -1)
    return Promise.resolve().then(() => {
      assert.equal(reg.size(), 0, 'shutdown expires everything regardless')
      assert.match(seen[0].reason, /no launcher answered/)
    })
  })
})

describe('drive registry — what the browser is doing right now', () => {
  test('an unanswered consent card is not "controlling the browser"', () => {
    const reg = createDriveRegistry()
    reg.open('click', { selector: '#pay' })
    // Opened, waiting, and nothing has been handed to the launcher. Claiming control here would
    // point the banner at the exact moment the user is being asked to decide.
    assert.equal(reg.activeAction(), null)
  })

  test('marking active reports the action, and resolving clears it', () => {
    const reg = createDriveRegistry()
    const { driveId } = reg.open('navigate', { url: 'http://x/' })
    reg.markActive(driveId, 'navigate')
    assert.equal(reg.activeAction(), 'navigate')
    reg.resolve(driveId, { ok: true })
    assert.equal(reg.activeAction(), null, 'the banner must come down when the drive ends')
  })

  test('a denied drive never lights the banner', () => {
    const reg = createDriveRegistry()
    const { driveId } = reg.open('click', { selector: '#pay' })
    reg.resolve(driveId, { ok: false, denied: true })
    assert.equal(reg.activeAction(), null)
  })

  test('expiry clears it too — a dead launcher must not pin the banner on forever', () => {
    const reg = createDriveRegistry()
    const { driveId } = reg.open('click', { selector: '#pay' })
    reg.markActive(driveId, 'click')
    assert.equal(reg.activeAction(), 'click')
    reg.expire(Date.now() + 10_000, 1000)
    assert.equal(reg.activeAction(), null)
  })

  test('markActive on an unknown id is ignored', () => {
    const reg = createDriveRegistry()
    reg.markActive('dnope', 'click')
    assert.equal(reg.activeAction(), null, 'a stale id must not be able to strand the banner')
  })
})

// One consent card covering a run of actions, instead of one card per click.
//
// A grant has NO timers. It was built with a 60s idle bound and a 10-minute ceiling, and both were
// wrong in use: only `click` and `navigate` reset the idle clock, while locating what to click is
// almost entirely `eval` — so a session doing real work starved its own grant, three times in one
// evening. Worse, once the panel learned to re-open at the end of a grant, an expiry mid-task put the
// panel back over the very button being clicked and the next action failed outright.
//
// The rule is now the one the user asked for: a grant lasts until it is ended. Two ways to end it, and
// both are decisions rather than deadlines — the agent calling `--end`, or the user pressing Stop.
// `endIfLauncherGone` is the third, and it is not a timer either: it is the observation that a control
// session over a closed browser has nothing left to control.
describe('drive registry — control grant', () => {
  const T0 = 1_000_000

  test('no grant by default, so consent-gated actions stay gated', () => {
    const reg = createDriveRegistry()
    assert.equal(reg.grantLive(), false)
    assert.equal(reg.grant(), null)
  })

  test('opening a grant makes it live and records what was allowed', () => {
    const reg = createDriveRegistry()
    const grant = reg.openGrant(T0, 'add a todo')
    assert.match(grant.id, /^g[0-9a-f]{8}$/)
    assert.equal(grant.why, 'add a todo')
    assert.equal(grant.since, T0)
    assert.equal(reg.grantLive(), true)
  })

  test('it does NOT expire on idle — this is the whole point', () => {
    const reg = createDriveRegistry()
    reg.openGrant(T0, 'why')
    // Two hours of the agent reading the page and never clicking. The old build ended this at 60s.
    assert.equal(reg.grantLive(), true)
  })

  test('there is no ceiling either — no elapsed time ends a grant', () => {
    const reg = createDriveRegistry()
    const grant = reg.openGrant(T0, 'why')
    assert.equal(grant.ceilingAt, undefined, 'a ceiling would be a deadline the user did not ask for')
    assert.equal(reg.grantLive(), true)
  })

  test('ending a grant revokes it immediately — `--end` and the Stop button', () => {
    const reg = createDriveRegistry()
    reg.openGrant(T0, 'why')
    assert.equal(reg.endGrant(), true)
    assert.equal(reg.grantLive(), false)
    assert.equal(reg.endGrant(), false, 'ending twice is a no-op, not an error')
  })

  test('a closed browser ends the grant, because there is nothing left to control', () => {
    const reg = createDriveRegistry()
    reg.openGrant(T0, 'why')
    assert.equal(reg.endIfLauncherGone(true), false, 'launcher alive — nothing to do')
    assert.equal(reg.grantLive(), true)
    assert.equal(reg.endIfLauncherGone(false), true)
    assert.equal(reg.grantLive(), false)
  })

  test('the launcher check reports the end exactly once, so the panel re-opens once', () => {
    const reg = createDriveRegistry()
    reg.openGrant(T0, 'why')
    assert.equal(reg.endIfLauncherGone(false), true)
    assert.equal(reg.endIfLauncherGone(false), false, 'the transition is not re-announced')
  })

  test('with no grant open the launcher check does nothing', () => {
    const reg = createDriveRegistry()
    assert.equal(reg.endIfLauncherGone(false), false)
  })
})
