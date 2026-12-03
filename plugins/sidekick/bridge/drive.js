// The agent asks the browser to do something and waits for the answer. The existing control queue
// is fire-and-forget — a screenshot reports success or failure and nothing more — so this adds the
// one thing it lacks: a correlation id, and a promise the HTTP handler can park on.
'use strict'
const crypto = require('crypto')
const { ACTING_VERBS } = require('./constants')

// Anything that changes the page. Reading — eval, snapshot, screenshot — never asks.
const NEEDS_CONSENT = ACTING_VERBS

// A control grant is one consent card standing in for a run of actions, and it has NO timers.
//
// It shipped with a 60s idle bound and a 10-minute ceiling. Both were wrong in practice, for the same
// underlying reason: elapsed time is a bad proxy for whether a session is still wanted. Only `click`
// and `navigate` reset the idle clock, while working out *what* to click is almost entirely `eval` — so
// a grant doing real work starved itself, three times in one evening. And once the panel learned to
// re-open when a grant ends, a mid-task expiry put the panel back over the button being clicked and the
// next action failed outright: the timer did not merely end the session early, it broke it.
//
// A grant now ends only when someone decides it should — the agent via `--end`, or the user via Stop —
// with one exception that is an observation rather than a deadline: `endIfLauncherGone`. A control
// session over a closed browser has nothing left to control.
//
// Two properties worth knowing, since nothing expires any more:
//   - the grant is in memory only, never written to state.json, so a bridge restart clears it
//   - the panel keeps a banner up for the whole grant, with Stop, so an open grant is always visible

function createDriveRegistry() {
  const waiting = new Map() // driveId -> { resolve, promise, at }
  // driveId -> action, for the ones the launcher is actually working on right now. Deliberately not
  // the same set as `waiting`: a drive sits in `waiting` from the moment it is opened, which for a
  // consent-gated action includes the whole time the card is unanswered. Telling the user "the agent
  // is controlling your browser" while it is in fact waiting on *them* would be a lie, and the
  // scarier of the two. Membership is owned here rather than by the caller so that every exit path —
  // answered, denied, expired — clears it without anyone having to remember to.
  const active = new Map()

  // The live control grant, or null. Deliberately a single slot rather than a set: two overlapping
  // grants would mean two Stop buttons and no way for the user to tell which one they just revoked.
  let activeGrant = null

  return {
    // Called on Allow, never before — an unanswered card is not a grant. `since` is kept for display
    // only; nothing reads it to decide whether the grant is still alive.
    openGrant(nowMs, why) {
      activeGrant = {
        id: `g${crypto.randomBytes(4).toString('hex')}`,
        why: String(why || ''),
        since: nowMs
      }
      return activeGrant
    },
    grant() {
      return activeGrant
    },
    // No clock. A grant is live because it exists.
    grantLive() {
      return Boolean(activeGrant)
    },
    endGrant() {
      if (!activeGrant) return false
      activeGrant = null
      return true
    },
    // Not a timer: the browser this grant applies to is gone, so the grant has no meaning. Takes the
    // liveness answer as an argument rather than reaching for it, because the launcher heartbeat lives
    // in the server and this file deliberately knows nothing about HTTP.
    //
    // Returns true only on the transition. The panel re-opens when a grant ends, and re-announcing it
    // on every sweep tick would fight a user who had collapsed the panel themselves in the meantime.
    endIfLauncherGone(launcherAlive) {
      if (!activeGrant || launcherAlive) return false
      activeGrant = null
      return true
    },
    open(action, payload, { ttlMs } = {}) {
      const driveId = `d${crypto.randomBytes(4).toString('hex')}`
      let resolve
      const promise = new Promise((r) => {
        resolve = r
      })
      waiting.set(driveId, { resolve, promise, at: Date.now(), ttlMs })
      return { driveId, command: { type: 'drive', driveId, action, ...payload } }
    },
    pending(driveId) {
      const entry = waiting.get(driveId)
      return entry ? entry.promise : Promise.resolve({ ok: false, reason: 'unknown driveId' })
    },
    // Called the moment the command is handed to the launcher, i.e. after consent for the actions
    // that need it. Guarded on `waiting` so a stale id can never light the banner permanently.
    markActive(driveId, action) {
      if (waiting.has(driveId)) active.set(driveId, String(action || ''))
    },
    // What to tell the user the agent is doing, or null when it is doing nothing. The first entry
    // is enough: the panel says "the browser is being controlled", not how many times over.
    activeAction() {
      for (const action of active.values()) return action
      return null
    },
    resolve(driveId, result) {
      const entry = waiting.get(driveId)
      if (!entry) return false
      waiting.delete(driveId)
      active.delete(driveId)
      entry.resolve(result)
      return true
    },
    reject(driveId, reason) {
      return this.resolve(driveId, { ok: false, reason })
    },
    // A drive nobody answered must not leave the agent parked until its HTTP timeout. The reason says
    // which of the two happened, because they need different responses: `reasonFor` lets the caller —
    // which knows whether a consent card was outstanding — say "the user did not answer" instead of
    // blaming the launcher. Returns the ids it expired, so the caller can retire their cards too.
    expire(nowMs, ttlMs, { reasonFor } = {}) {
      const expired = []
      for (const [driveId, entry] of waiting) {
        // A batch carries a longer ttl of its own (consent wait + its 60s run). A negative ttl is the
        // shutdown path and overrides everything.
        const limit = ttlMs < 0 ? ttlMs : (entry.ttlMs || ttlMs)
        if (nowMs - entry.at > limit) {
          waiting.delete(driveId)
          active.delete(driveId)
          expired.push(driveId)
          const reason = (reasonFor && reasonFor(driveId)) ||
            'no launcher answered within the timeout — is the session still open?'
          entry.resolve({ ok: false, reason })
        }
      }
      return expired
    },
    // Is anyone still parked on this drive? False once it was answered or expired.
    waiting(driveId) {
      return waiting.has(driveId)
    },
    size() {
      return waiting.size
    }
  }
}

module.exports = { createDriveRegistry, NEEDS_CONSENT }
