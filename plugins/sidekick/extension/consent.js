// extension/consent.js — the card that asks the user before the agent touches the page.
//
// The user is being asked to let the agent act inside a browser signed in as a real account,
// possibly with saved payment details, so the card states exactly what will happen, in the agent's own words, and
// refuses to render buttons a second time once answered.
//
// Split out of panel.js for the same reason capture.js and pick.js were: panel.js is an IIFE that
// needs `chrome.runtime` and a document, so nothing inside it can be tested without a browser. This
// file touches no DOM at all — it returns a string.
;(function (root) {
  'use strict'

  // `description` is agent-authored text going into the panel's DOM. The agent is not the same trust
  // domain as this panel, and its text routinely quotes page content — so escape it like any other
  // untrusted string. Same map panel.js uses; kept here so the module stands alone.
  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  // `control` is the session grant: one card standing in for a run of actions. It says out loud what
  // the other two do not have to — that the panel is about to collapse, and that the permission
  // outlives this card — because a user who allowed "click a button" and then watched their panel
  // shrink and the agent click four more things would be right to feel misled.
  const VERBS = {
    navigate: 'navigate this tab',
    control: 'control this browser',
    click: 'click an element on this page',
    type: 'type into a field on this page',
    select: 'choose an option on this page',
    check: 'tick or untick a box on this page',
    press: 'press a key on this page',
    batch: 'run these steps on this page'
  }
  // What the banner says while one of these is actually running.
  const DOING = {
    navigate: 'navigating this tab',
    type: 'typing on this page',
    select: 'choosing an option on this page',
    check: 'ticking a box on this page',
    press: 'pressing a key on this page',
    batch: 'running steps on this page'
  }

  function renderConsent(message) {
    const desc = escape(String(message.description || ''))
    const verb = VERBS[message.action] || VERBS.click
    if (message.decision === 'allowed') return `<div class="consent done"><b>Allowed</b> — ${desc}</div>`
    // Plan 17: the bridge answered it in Auto mode; a log line, never a question.
    if (message.decision === 'auto') return `<div class="consent done"><b>Allowed automatically</b> — ${desc}</div>`
    if (message.decision === 'denied') return `<div class="consent done"><b>Declined</b> — ${desc}</div>`
    if (message.decision === 'expired') return `<div class="consent done"><b>Expired</b> — ${desc} (not answered in time; nothing ran)</div>`
    const note = message.action === 'control'
      ? '<div class="consent-note">The panel will collapse while this runs, and re-open when it ends. ' +
        'A banner with a Stop button stays up the whole time.</div>'
      : ''
    return `<div class="consent">
      <div class="consent-head">Claude wants to ${verb}</div>
      <div class="consent-body">${desc}</div>
      ${note}
      <div class="consent-actions">
        <button class="consent-deny" data-consent-deny="${escape(message.driveId)}">Deny</button>
        <button class="consent-allow" data-consent-allow="${escape(message.driveId)}">Allow</button>
      </div>
    </div>`
  }

  // Shown across the viewport for as long as the launcher is actually driving. Consent is a
  // point-in-time decision — the card answers "may it?" and then reads Allowed forever — so on its
  // own it never tells the user when the agent *stopped*. This is the other half: a thing that is
  // present exactly while control is, and whose disappearance is the all-clear.
  //
  // `action` is the drive action or null. It is bridge-authored rather than agent-authored, but it
  // is escaped anyway — the rule in this file is that nothing reaches the DOM unescaped, so that no
  // future caller has to work out which strings were the trusted ones.
  // Two shapes, and the difference is whether there is anything to stop.
  //
  // A single consented click is over in ~300ms, so its banner is a notice: it appears and goes. A
  // control grant can run for minutes across many actions, and the user only said yes once — so that
  // banner has to persist between actions (an idle grant is still a grant) and it has to carry the
  // revoke. The Stop button is the whole reason one-card-for-many is defensible.
  // The grant's `why` is deliberately NOT repeated here. The bar is `white-space: nowrap` and centred,
  // so a sentence-long reason became one line wider than the viewport and ran off the right edge —
  // taking the Stop button with it on a narrow window. The card that opened the session already
  // carries the reasoning, at the moment the user is deciding. Down here the only two things that
  // matter are that it is happening and how to stop it.
  function renderDriveBanner(action, control, progress) {
    if (control && control.active) {
      const note = progress ? `<span class="drivebar-progress">${escape(progress)}</span>` : ''
      return `<div class="drivebar-inner"><span class="drivebar-dot"></span>` +
        `<span>Your browser is being controlled by the agent</span>${note}` +
        `<button class="drivebar-stop" data-control-stop="1">Stop</button></div>`
    }
    if (!action) return ''
    const what = DOING[action] || 'clicking on this page'
    return `<div class="drivebar-inner"><span class="drivebar-dot"></span>` +
      `<span>Your browser is being controlled by the agent — ${escape(what)}</span></div>`
  }

  // Whether an incoming grant state should move the panel, as 'collapse' | 'expand' | null.
  //
  // `prev.sawGrant` is per page load, and that is the whole subtlety. An earlier version tried to
  // restore "how the user had it", remembering the pre-grant collapsed state — but `navigate` reloads
  // the page mid-grant, so after a reload it remembered "collapsed" (true, yet only because the launch
  // preference had just applied) and on grant end restored exactly that. The panel never re-opened and
  // the session's own result stayed hidden behind a 44px rail.
  //
  // A grant outlives page loads; a page-local memory cannot describe what preceded one. So: whenever
  // this page load has seen a live grant, expand when it ends. A panel the user collapsed themselves
  // with no grant in sight is still left alone.
  function controlCollapseAction(prev, next) {
    const sawGrant = Boolean(prev && prev.sawGrant)
    const active = Boolean(next && next.active)
    if (active && !sawGrant) return 'collapse'
    if (!active && sawGrant) return 'expand'
    return null
  }

  root.DEV_CHAT_CONSENT = { renderConsent, renderDriveBanner, controlCollapseAction, escape }
})(globalThis)
