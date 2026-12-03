// plugins/sidekick/extension/panel-consent.test.js
// consent.js assigns to globalThis and touches no DOM, so it runs with no browser — same trick as
// capture.test.js and pick.test.js. panel.js itself is an IIFE that bails without `chrome.runtime`,
// which is exactly why the renderer lives in its own file.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

function loadConsent() {
  const src = fs.readFileSync(path.join(__dirname, 'consent.js'), 'utf8')
  const sandbox = {}
  new Function('globalThis', src)(sandbox)
  assert.ok(sandbox.DEV_CHAT_CONSENT, 'consent.js did not set DEV_CHAT_CONSENT')
  return sandbox.DEV_CHAT_CONSENT
}

describe('consent card', () => {
  test("states the action in the agent's own words", () => {
    const { renderConsent } = loadConsent()
    const html = renderConsent({
      driveId: 'd1', action: 'click', description: 'Click Pay Now to reproduce the 507', decision: 'pending'
    })
    assert.match(html, /Click Pay Now to reproduce the 507/)
    assert.match(html, /data-consent-allow="d1"/)
    assert.match(html, /data-consent-deny="d1"/)
  })

  test('names which of the two things it is about to do', () => {
    const { renderConsent } = loadConsent()
    assert.match(renderConsent({ driveId: 'd1', action: 'navigate', description: 'x', decision: 'pending' }),
      /navigate this tab/)
    assert.match(renderConsent({ driveId: 'd1', action: 'click', description: 'x', decision: 'pending' }),
      /click an element on this page/)
  })

  test('a decided card shows the outcome and offers no buttons', () => {
    const { renderConsent } = loadConsent()
    const html = renderConsent({ driveId: 'd2', action: 'navigate', description: 'Open billing', decision: 'denied' })
    assert.doesNotMatch(html, /data-consent-allow/, 'a decision is final; re-asking is a bug')
    assert.match(html, /Declined/)

    const allowed = renderConsent({ driveId: 'd2', action: 'navigate', description: 'Open billing', decision: 'allowed' })
    assert.doesNotMatch(allowed, /data-consent-allow/)
    assert.match(allowed, /Allowed/)
  })

  test('description is escaped — it is agent text rendered into the page', () => {
    const { renderConsent } = loadConsent()
    const html = renderConsent({ driveId: 'd3', action: 'click', description: '<img src=x onerror=alert(1)>', decision: 'pending' })
    assert.doesNotMatch(html, /<img/)
    assert.match(html, /&lt;img/)
  })

  test('the driveId is escaped too — it lands inside an attribute', () => {
    const { renderConsent } = loadConsent()
    const html = renderConsent({ driveId: 'd4" onmouseover="alert(1)', action: 'click', description: 'x', decision: 'pending' })
    // The payload survives as text; what must not survive is the quote that would end the attribute
    // and let the rest of it parse as markup.
    assert.doesNotMatch(html, /data-consent-allow="[^"]*" [a-z-]+=/, 'the attribute must not be escapable')
    assert.match(html, /&quot; onmouseover=&quot;/)
  })
})

describe('the drive banner', () => {
  test('nothing renders when nothing is driving', () => {
    const { renderDriveBanner } = loadConsent()
    assert.equal(renderDriveBanner(null), '')
    assert.equal(renderDriveBanner(''), '')
  })

  test('it names what is happening, per action', () => {
    const { renderDriveBanner } = loadConsent()
    assert.match(renderDriveBanner('navigate'), /being controlled by the agent/)
    assert.match(renderDriveBanner('navigate'), /navigating this tab/)
    assert.match(renderDriveBanner('click'), /clicking on this page/)
  })

  test('the action is escaped — nothing reaches the DOM raw from this file', () => {
    const { renderDriveBanner } = loadConsent()
    const html = renderDriveBanner('<img src=x onerror=alert(1)>')
    assert.doesNotMatch(html, /<img/)
  })

  test('the drive banner shows run progress when a run supplies it', () => {
    // A 12-step run against a local build takes long enough that a banner with no progress reads as a
    // hang, and the panel is collapsed so there is nowhere else to say it.
    const { renderDriveBanner } = loadConsent()
    const html = renderDriveBanner(null, { active: true, why: 'replaying' }, 'step 3 of 12')
    assert.match(html, /step 3 of 12/)
    assert.match(html, /data-control-stop/)
  })

  test('the banner without progress is unchanged', () => {
    const { renderDriveBanner } = loadConsent()
    const html = renderDriveBanner(null, { active: true, why: 'x' })
    assert.match(html, /being controlled/)
    assert.ok(!/step/.test(html))
  })
})

// One card for a run of actions means the card stops being the thing that keeps the user in control.
// The banner takes that job over: present for the whole grant, and revocable.
describe('the control-session card', () => {
  test('asks for the session rather than for one action, and says the panel will get out of the way', () => {
    const { renderConsent } = loadConsent()
    const html = renderConsent({
      driveId: 'd9', action: 'control', description: 'Add a todo and save', decision: 'pending'
    })
    assert.match(html, /Add a todo and save/)
    assert.match(html, /control this browser/)
    assert.match(html, /collapse/, 'the user should not be surprised by the panel shrinking')
    assert.match(html, /data-consent-allow="d9"/)
  })

  test('a decided session card offers no buttons, like every other card', () => {
    const { renderConsent } = loadConsent()
    const html = renderConsent({ driveId: 'd9', action: 'control', description: 'x', decision: 'allowed' })
    assert.doesNotMatch(html, /data-consent-allow/)
    assert.match(html, /Allowed/)
  })
})

describe('the drive banner during a control session', () => {
  test('stays up between actions — an idle grant is still a grant', () => {
    const { renderDriveBanner } = loadConsent()
    const html = renderDriveBanner(null, { active: true, why: 'Add a todo' })
    assert.match(html, /being controlled/,
      'without this the banner blinks out between clicks and the user thinks it is over')
  })

  // Reported from use: the bar is `white-space: nowrap` and centred, so putting the agent's whole
  // `--why` in it made a single line wider than the viewport that ran off the right edge. The card
  // above the bar already carries the reasoning, at a moment the user is actually reading. The bar's
  // job is only "this is happening, here is how to stop it".
  test('does NOT repeat the reason — that is what made the bar overflow the screen', () => {
    const { renderDriveBanner } = loadConsent()
    const why = 'Go to Lists and Todos, open All Todos, add one todo and purchase it, '
      + 'which submits a real charge against the registered card on this account'
    const html = renderDriveBanner(null, { active: true, why })
    assert.doesNotMatch(html, /Lists and Todos/)
    assert.ok(html.length < 260, `the bar must stay short; got ${html.length} chars`)
  })

  test('carries a Stop button, because one Allow covered everything', () => {
    const { renderDriveBanner } = loadConsent()
    const html = renderDriveBanner(null, { active: true, why: 'x' })
    assert.match(html, /data-control-stop/)
    assert.match(html, /Stop/)
  })

  test('no agent text reaches the bar at all, so nothing in it needs escaping', () => {
    const { renderDriveBanner } = loadConsent()
    const html = renderDriveBanner(null, { active: true, why: '<img src=x onerror=alert(1)>' })
    assert.doesNotMatch(html, /<img/)
    assert.doesNotMatch(html, /onerror/, 'not even escaped — the reason is simply not rendered here')
  })

  test('an inactive session leaves the old per-action banner alone', () => {
    const { renderDriveBanner } = loadConsent()
    assert.equal(renderDriveBanner(null, { active: false, why: '' }), '')
    assert.match(renderDriveBanner('click', { active: false, why: '' }), /clicking on this page/)
    assert.doesNotMatch(renderDriveBanner('click', { active: false, why: '' }), /data-control-stop/,
      'a single consented click is over in 300ms — there is nothing to stop')
  })
})

// Reported from use: the panel stayed collapsed after the session ended.
//
// The cause was that the panel remembered "how you had it" in a page-local variable — and `navigate`
// reloads the page *mid-grant*, so after the reload it re-remembered the panel as collapsed (which it
// was, but only because the launch preference had just applied). On grant end it faithfully restored
// "collapsed" and never re-opened. A grant outlives page loads; a page-local memory cannot describe
// what came before one.
//
// The rule is now simply: if this page load ever saw an active grant, expand when it ends. Losing the
// restore-what-you-had nicety is the right trade — the panel is where the answer lands, and a session
// that ends behind a 44px rail hides its own result.
describe('control collapse decisions', () => {
  const decide = (prev, next) => loadConsent().controlCollapseAction(prev, next)

  test('an opening grant collapses the panel', () => {
    assert.equal(decide({ sawGrant: false, collapsed: false }, { active: true }), 'collapse')
  })

  test('an ending grant expands it — the reported bug', () => {
    assert.equal(decide({ sawGrant: true, collapsed: true }, { active: false }), 'expand')
  })

  test('expands even when the grant was only ever seen after a mid-session reload', () => {
    const afterReload = { sawGrant: false, collapsed: true }
    assert.equal(decide(afterReload, { active: true }), 'collapse',
      'already collapsed, so applying it is a no-op — but it must still record that a grant was seen')
    assert.equal(decide({ sawGrant: true, collapsed: true }, { active: false }), 'expand')
  })

  test('a live grant on a later event does nothing — the collapse is not re-applied', () => {
    assert.equal(decide({ sawGrant: true, collapsed: true }, { active: true }), null,
      'otherwise expanding mid-run to read something gets undone a second later')
  })

  test('a panel the user collapsed themselves is left alone', () => {
    assert.equal(decide({ sawGrant: false, collapsed: true }, { active: false }), null)
    assert.equal(decide({ sawGrant: false, collapsed: false }, { active: false }), null)
  })
})

describe('panel wiring', () => {
  const read = (name) => require('fs').readFileSync(require('path').join(__dirname, name), 'utf8')

  test('the panel uses the shared decision rather than inline logic of its own', () => {
    assert.match(read('panel.js'), /controlCollapseAction/)
  })

  test('expanding scrolls the transcript to the newest message', () => {
    // Reported from use: after a reload the panel opened scrolled to the top. Hydrate does set
    // scrollTop, but the body is `display: none` while collapsed and a hidden element cannot scroll —
    // so the write is silently dropped and the reader is left at message one. Re-applying it at the
    // moment the body becomes visible is the only place that works.
    assert.match(read('panel.js'), /scrollToNewest/)
  })
})

describe('consent card — the new actions', () => {
  test('each new action names what it is about to do', () => {
    const { renderConsent } = loadConsent()
    const heads = {
      type: 'type into a field on this page',
      select: 'choose an option on this page',
      check: 'tick or untick a box on this page',
      press: 'press a key on this page',
      batch: 'run these steps on this page'
    }
    for (const [action, words] of Object.entries(heads)) {
      const html = renderConsent({ driveId: 'd1', action, description: 'x', decision: 'pending' })
      assert.ok(html.includes(`Claude wants to ${words}`), action)
    }
  })

  test('a batch card keeps its step list as lines, escaped', () => {
    const { renderConsent } = loadConsent()
    const html = renderConsent({ driveId: 'd1', action: 'batch', description: 'Why\n\n1. click e3\n2. type e4 "<b>"', decision: 'pending' })
    assert.ok(html.includes('1. click e3\n2. type e4 &quot;&lt;b&gt;&quot;'))
  })

  test('the banner says what kind of action is running', () => {
    const { renderDriveBanner } = loadConsent()
    assert.match(renderDriveBanner('type', null), /typing on this page/)
    assert.match(renderDriveBanner('batch', null), /running steps on this page/)
    assert.match(renderDriveBanner('click', null), /clicking on this page/)
    assert.match(renderDriveBanner('navigate', null), /navigating this tab/)
  })
})

test('an expired card says so and offers no buttons', () => {
  const { renderConsent } = loadConsent()
  const html = renderConsent({ driveId: 'd1', action: 'click', description: 'Pay now', decision: 'expired' })
  assert.match(html, /Expired/)
  assert.ok(!html.includes('data-consent-allow'))
})

// Plan 17 ruling 11.
test('an auto card reads "Allowed automatically" and has no buttons', () => {
  const { renderConsent } = loadConsent()
  const html = renderConsent({ driveId: 'd3', action: 'click', description: 'Open <b>it</b>', decision: 'auto' })
  assert.equal(html, '<div class="consent done"><b>Allowed automatically</b> — Open &lt;b&gt;it&lt;/b&gt;</div>')
  assert.doesNotMatch(html, /data-consent-allow|data-consent-deny/)
})
