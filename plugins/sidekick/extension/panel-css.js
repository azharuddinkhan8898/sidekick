// extension/panel-css.js — styles for the panel, carried as a string rather than a .css file.
//
// The panel lives in a closed shadow root, and MV3's `content_scripts.css` injects into the
// *document*, not into a shadow root. Shipping it as a separate file would instead mean listing it
// in web_accessible_resources and fetching it at runtime — more moving parts for no benefit. A
// string keeps the shadow root self-contained, which is the whole point of using one: the app's
// Tailwind and styled-components cannot reach in, and these rules cannot leak out.
globalThis.DEV_CHAT_CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; }

  .wrap {
    position: fixed; top: 0; right: 0; bottom: 0;
    width: var(--w, 420px); min-width: 300px; max-width: 90vw;
    display: flex; flex-direction: column;
    background: #16181d; color: #e6e8ee;
    font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    border-left: 1px solid #2b2f39;
    box-shadow: -8px 0 32px rgba(0,0,0,.35);
    z-index: 2147483000;
  }
  .wrap.collapsed { width: 44px; min-width: 44px; }
  /* The labelled Pick goes: its ~62px min-content width is what used to burst the 44px rail. The rail
     gets the icon-only twin below instead, so picking never requires expanding first — attaching an
     element expands the panel for you, which is where the composer it needs lives. */
  .wrap.collapsed .body, .wrap.collapsed .composer, .wrap.collapsed .title,
  .wrap.collapsed [data-el="pick"], .wrap.collapsed [data-el="settings"] { display: none; }
  /* Exactly one of the two pickers is ever displayed, so the rail one is hidden when expanded rather
     than merely unstyled — two live pick toggles would each carry their own armed state. */
  .wrap:not(.collapsed) [data-el="railpick"] { display: none; }
  /* Stack what is left so the header fits inside the rail. This is load-bearing, not cosmetic:
     .wrap is pinned right:0 and overflow is visible, so anything wider than the rail lands past
     the right edge of the viewport — which is how the expand button became unclickable and the
     panel could be collapsed but never re-opened. panel-collapse.test.js pins this. */
  .wrap.collapsed header { flex-direction: column; gap: 10px; padding: 10px 0; }
  /* The whole rail reads as one target, so a stray click on it re-opens rather than doing nothing. */
  .wrap.collapsed { cursor: pointer; }
  .wrap.collapsed [data-el="collapse"] { cursor: pointer; }
  /* Both rail buttons are stacked by the collapsed header rule above. Nothing extra is needed for the
     fit — an .icon button is ~26px wide against a 44px rail — and panel-collapse.test.js measures it
     in a real engine rather than trusting that. NB: no backticks anywhere in this file, comments
     included. The whole thing is one template literal, and panel-collapse.test.js evaluates it with
     new Function, so a stray backtick ends the string and every geometry test dies on a SyntaxError. */
  .wrap.collapsed [data-el="railpick"] { cursor: pointer; }

  .grip {
    position: absolute; left: -3px; top: 0; bottom: 0; width: 6px;
    cursor: col-resize; background: transparent;
  }
  .grip:hover { background: #3d6be5; }

  header {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 12px; border-bottom: 1px solid #2b2f39; flex: 0 0 auto;
  }
  .title { font-weight: 600; font-size: 12px; letter-spacing: .02em; flex: 1 1 auto; }
  .project { font-weight: 400; opacity: .65; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #4d5261; flex: 0 0 auto; }
  .dot.idle { background: #35c46b; }
  .dot.working { background: #e8b339; animation: pulse 1.2s ease-in-out infinite; }
  .dot.down { background: #e2565a; }
  @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: .35 } }

  button {
    font: inherit; color: #c8ccd8; background: #22262e; border: 1px solid #333845;
    border-radius: 6px; padding: 4px 9px; cursor: pointer;
  }
  button:hover { background: #2b303a; color: #fff; }
  button.on { background: #3d6be5; border-color: #3d6be5; color: #fff; }
  button.icon { padding: 4px 7px; }
  /* Same red as .cpmodal-danger: Send becomes this while a turn is working, so Stop reads as the
     one-way, ends-something action it is rather than a second flavour of Send. */
  button.stop { background: #c0392b; border-color: #c0392b; color: #fff; }
  button.stop:hover { background: #a9311f; }

  .body { flex: 1 1 auto; overflow-y: auto; overflow-x: hidden; padding: 12px; }

  .msg { margin-bottom: 14px; }
  .who { font-size: 10px; text-transform: uppercase; letter-spacing: .08em; color: #7c8396; margin-bottom: 4px; }
  /* Amber, matching the working dot, because it means the same thing: the bridge is holding something.
     It sits on the WHO line rather than in the bubble so it cannot be mistaken for message content. */
  .tag {
    display: inline-block; margin-left: 6px; padding: 0 5px; border-radius: 3px;
    font-size: 9px; letter-spacing: .06em; vertical-align: 1px;
  }
  .tag.pending { background: rgba(232,179,57,.16); border: 1px solid rgba(232,179,57,.45); color: #e8b339; }
  .bubble { border-radius: 8px; padding: 8px 10px; overflow-wrap: anywhere; }
  .msg.user .bubble { background: #232936; border: 1px solid #2f3746; }
  .msg.agent .bubble { background: #1b1e25; border: 1px solid #282d38; }
  /* A run-notice is neither side of the conversation, but it no longer gets a fixed colour of its
     own either — the base case matches Claude's neutral bubble, and a .status-* modifier (added in
     panel.js from the message's own report.summary) is what actually colours it: amber while a note
     is still awaiting review, red once something has genuinely failed, green only once the whole run
     is both passed and reviewed. A notice with no report (pre-0.13, or the launcher never reported
     back) keeps the neutral base rather than guessing. */
  .msg.notice .bubble { background: #1b1e25; border: 1px solid #282d38; }
  .msg.notice .who { color: #7c8396; }

  /* Same tinted-background-plus-matching-border formula as the green case below, just re-hued — so
     "still analysing", "failed" and "passed" read as one family of state colour, not three unrelated
     choices. */
  .msg.notice.status-pending .bubble { background: #242015; border: 1px solid #4a3f1e; }
  .msg.notice.status-pending .who { color: #e8b339; }
  .msg.notice.status-failed .bubble { background: #241a1a; border: 1px solid #4a2b2b; }
  .msg.notice.status-failed .who { color: #e0726a; }
  .msg.notice.status-passed .bubble { background: #1a2420; border: 1px solid #2b4536; }
  .msg.notice.status-passed .who { color: #6fae8a; }

  .notes { margin: 6px 0 0; padding: 0; list-style: none; }
  .notes li { color: #8b93a7; font-size: 11.5px; padding: 1px 0 1px 12px; position: relative; }
  .notes li::before { content: "\\2022"; position: absolute; left: 2px; color: #555c6e; }

  /* Tool activity from the PostToolUse hook. Visually quieter than .notes on purpose: notes are
     Claude's own words about intent, activity is a machine log of what it touched. Same weight for
     both would bury the former in the latter. */
  .acts { margin: 6px 0 0; padding: 0; list-style: none; }
  /* The dashed rule belongs *between* the two lists, so it hangs off whichever one comes second
     rather than being baked into .acts. .acts now leads the bubble, and a border-top there would
     draw a line immediately under the "Claude" label separating nothing from anything. */
  .acts + .notes { margin-top: 8px; padding-top: 6px; border-top: 1px dashed #2b3140; }
  .acts li { display: block; padding: 0; }
  /* The row itself. A button when it has something to open, a plain div when it does not — a caret
     that expands nothing reads as broken, so rows with no detail keep the old flat look. */
  .acts .actrow {
    display: flex; gap: 7px; align-items: baseline; width: 100%; text-align: left;
    color: #767d91; font-size: 11px; padding: 2px 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: none; border: 0; border-radius: 3px;
  }
  .acts button.actrow { cursor: pointer; }
  .acts button.actrow:hover { background: #1f242e; color: #aab2c5; }
  .acts .caret { color: #5d6478; flex: 0 0 auto; width: 9px; }
  /* Rows without a caret still line up with rows that have one. */
  .acts .actrow.plain { padding-left: 16px; }
  .acts .t { color: #9aa3b8; flex: 0 0 auto; min-width: 54px; }
  .acts .g { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 auto; }
  .acts .n { color: #5d6478; flex: 0 0 auto; }

  /* The expanded IN/OUT panel. Hidden by default and shown by .open on the <li>, so the open set the
     panel keeps in memory is the single source of truth — the markup is rebuilt on every event. */
  .actio { display: none; margin: 2px 0 6px 16px; border-left: 1px solid #2b3140; padding-left: 8px; }
  .act.open .actio { display: block; }
  .actio .io { margin: 4px 0; }
  .actio .lbl {
    display: inline-block; color: #5d6478; font-size: 9px; letter-spacing: .08em;
    margin-bottom: 2px;
  }
  .actio pre {
    margin: 0; padding: 5px 7px; background: #12151b; border: 1px solid #232833; border-radius: 4px;
    color: #98a0b4; font-size: 10.5px; line-height: 1.5;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    white-space: pre-wrap; word-break: break-word;
    max-height: 220px; overflow: auto;
  }

  /* A finished turn's record, under its reply. Collapsed by default — the answer is what you came
     for, and forty unrolled steps above every past reply would bury the conversation. */
  .past { margin-top: 8px; padding-top: 6px; border-top: 1px dashed #2b3140; }
  .pasttoggle {
    display: flex; align-items: center; gap: 6px;
    background: none; border: 0; padding: 1px 0; cursor: pointer;
    color: #5d6478; font-size: 10.5px; letter-spacing: .03em;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .pasttoggle:hover { color: #8b93a7; }

  .typing { display: inline-flex; gap: 4px; align-items: center; padding: 3px 0; }
  /* Only when it trails something. On a turn with no notes and no tool calls yet the dots are the
     whole bubble, and a top margin there just makes an empty bubble taller. */
  .notes + .typing, .acts + .typing { margin-top: 6px; }
  .typing i { width: 6px; height: 6px; border-radius: 50%; background: #6b7285; animation: bounce 1.3s infinite; }
  .typing i:nth-child(2) { animation-delay: .18s }
  .typing i:nth-child(3) { animation-delay: .36s }
  @keyframes bounce { 0%,60%,100% { transform: translateY(0); opacity: .45 } 30% { transform: translateY(-4px); opacity: 1 } }

  .chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
  .chip {
    display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
    background: #202634; border: 1px solid #33405c; border-radius: 999px;
    padding: 2px 8px; font-size: 11px; color: #b9c2d6;
  }
  .chip code { font-size: 10.5px; color: #8fb6ff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chip button { border: 0; background: none; padding: 0 0 0 2px; color: #7c8396; line-height: 1; }
  .chip button:hover { color: #fff; background: none; }

  /* Pasted/dropped image attachments — a thumbnail rather than a text chip, since the point of
     attaching one is to look at it, not read a filename. Sized to be recognisable, not a preview. */
  .img-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  /* Plan 16a: an attached export; empty, the row takes no room. */
  .export-chips:empty { display: none; }
  .export-chip, .file-chip { color: #d6dbe6; }
  .img-chip {
    position: relative; display: inline-flex; width: 44px; height: 44px;
    border-radius: 6px; overflow: hidden; border: 1px solid #33405c; background: #202634;
  }
  .img-chip img { width: 100%; height: 100%; object-fit: cover; cursor: zoom-in; }
  .img-chip.img-loading { align-items: center; justify-content: center; color: #7c8396; font-size: 11px; }
  .img-chip button {
    position: absolute; top: 1px; right: 1px; border: 0; border-radius: 999px; line-height: 1;
    width: 15px; height: 15px; font-size: 10px; background: rgba(15,17,22,.85); color: #e6e8ee;
  }
  .img-chip button:hover { background: #1b1f27; color: #fff; }

  .composer { flex: 0 0 auto; border-top: 1px solid #2b2f39; padding: 10px; }
  /* The whole composer is a drop target, not just the textarea — see panel.js's dragover handler. */
  .composer.drag-over { background: rgba(61,107,229,.08); outline: 2px dashed #3d6be5; outline-offset: -2px; }
  .composer textarea {
    width: 100%; resize: none; min-height: 58px; max-height: 180px;
    background: #1b1f27; color: #e6e8ee; border: 1px solid #333845;
    border-radius: 8px; padding: 8px 9px; font: inherit;
  }
  .composer textarea:focus { outline: none; border-color: #3d6be5; }
  .row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
  /* Plan 17 ruling 8: the one element in the row that gives up room. */
  .hint { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: #6d748a; }
  /* Matches the plain 'button' rule above rather than the browser's native select chrome — a white
     dropdown was the one thing in the composer that didn't look like it belonged to this panel. */
  select[data-el="contextMode"], select[data-el="permission"] {
    font: inherit; font-size: 11px; color: #c8ccd8; background-color: #22262e;
    border: 1px solid #333845; border-radius: 6px; padding: 4px 20px 4px 8px; cursor: pointer;
    appearance: none; -webkit-appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%23c8ccd8' stroke-width='1.5' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
    background-repeat: no-repeat; background-position: right 8px center;
  }
  select[data-el="contextMode"]:hover, select[data-el="permission"]:hover { background-color: #2b303a; color: #fff; }
  select[data-el="contextMode"]:focus, select[data-el="permission"]:focus { outline: none; border-color: #3d6be5; }
  select[data-el="contextMode"] option, select[data-el="permission"] option { background: #22262e; color: #c8ccd8; }

  /* markdown */
  .bubble p { margin: 0 0 8px }
  .bubble p:last-child { margin-bottom: 0 }
  .bubble h1, .bubble h2, .bubble h3, .bubble h4 { margin: 12px 0 6px; font-size: 13.5px; line-height: 1.3 }
  .bubble h1:first-child, .bubble h2:first-child, .bubble h3:first-child { margin-top: 0 }
  .bubble ul, .bubble ol { margin: 0 0 8px; padding-left: 20px }
  .bubble li { margin: 2px 0 }
  .bubble a { color: #8fb6ff }
  .bubble code {
    background: #262c37; border-radius: 4px; padding: 1px 4px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
  }
  .bubble pre {
    background: #12151b; border: 1px solid #282d38; border-radius: 6px;
    padding: 9px 10px; margin: 0 0 8px; overflow-x: auto;
  }
  .bubble pre code { background: none; padding: 0; font-size: 11.5px; line-height: 1.5 }
  .bubble blockquote { margin: 0 0 8px; padding-left: 10px; border-left: 2px solid #333845; color: #a8b0c2 }
  .bubble table { border-collapse: collapse; width: 100%; margin: 0 0 8px; display: block; overflow-x: auto }
  .bubble th, .bubble td { border: 1px solid #2b3140; padding: 4px 7px; text-align: left; font-size: 11.5px }
  .bubble th { background: #1f242e }
  .bubble hr { border: 0; border-top: 1px solid #2b3140; margin: 10px 0 }

  /* While picking, the panel gets out of the way completely rather than shrinking to the rail.
     Even collapsed it still occupies a 44px strip pinned to the right edge, and an element behind
     it cannot be reached by the picker at all. Hiding is the only state where the whole viewport is
     selectable. Nothing here touches the .collapsed class, so whatever the user had chosen is
     exactly what comes back. */
  .wrap.hidden { display: none; }

  /* The only way back out of picking once the panel is hidden — so it is load-bearing, not a hint.
     Fixed top-centre, clear of the right edge where the panel lives. */
  .pickbar {
    position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
    display: none; align-items: center; gap: 10px;
    background: #16181d; color: #e6e8ee;
    border: 1px solid #3d6be5; border-radius: 999px;
    padding: 7px 8px 7px 14px; white-space: nowrap;
    font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    box-shadow: 0 8px 28px rgba(0,0,0,.45);
    z-index: 2147483002;
  }
  .pickbar.on { display: flex; }
  /* The panel stays hidden a beat longer while the launcher takes the picture. Saying so is the
     difference between "processing my click" and "glitched" — the unexplained version is exactly
     what the old send-time hide looked like. */
  .pickbar.capturing span { opacity: .75; }
  .pickbar.capturing span::after { content: " · capturing…"; }
  .pickbar.capturing button { visibility: hidden; }
  .pickbar button { border-radius: 999px; padding: 3px 10px; }

  /* "Your browser is being controlled" — amber like the consent card, because it is the same
     conversation continued, and deliberately not blue like the picker, which is the user driving.
     pointer-events: none throughout: it reports, it never intercepts, so it can sit over the app
     without stealing a click from whatever is underneath. */
  .drivebar {
    position: fixed; bottom: 0; left: 0; right: 0;
    display: none; justify-content: center;
    pointer-events: none; z-index: 2147483002;
    padding: 0 0 14px;
  }
  .drivebar.on { display: flex; }
  .drivebar-inner {
    display: flex; align-items: center; gap: 9px;
    background: #16181d; color: #f5e2c4;
    border: 1px solid #b45309; border-radius: 999px;
    padding: 8px 16px; white-space: nowrap;
    font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    box-shadow: 0 8px 28px rgba(0,0,0,.45);
  }
  .drivebar-dot {
    width: 8px; height: 8px; border-radius: 50%; background: #b45309;
    animation: devchat-drive-pulse 1.1s ease-in-out infinite;
  }
  @keyframes devchat-drive-pulse { 0%, 100% { opacity: 1 } 50% { opacity: .25 } }
  @media (prefers-reduced-motion: reduce) {
    .drivebar-dot { animation: none; }
  }
  /* The one exception to the bar's pointer-events: none. The bar itself must stay transparent to
     clicks — it sits over the app and stealing one would be its own bug — but during a control
     session this button is the user's only way to revoke, since the panel is collapsed. Inheriting
     none here would render a Stop that cannot be pressed, which is worse than no Stop at all. */
  .drivebar-stop {
    pointer-events: auto; cursor: pointer;
    background: #b45309; color: #fff; border: 1px solid #b45309;
    border-radius: 999px; padding: 3px 12px; margin-left: 4px;
    font: 600 11px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .drivebar-stop:hover { background: #c2620b; }

  /* Deliberately not styled like a message bubble: this is the one thing in the panel that asks the
     user for something rather than telling them something, so it reads as an interrupt. */
  .consent { border: 1px solid #b45309; border-radius: 8px; padding: 10px; margin: 8px 0;
             background: rgba(180,83,9,.08); font-size: 12px; }
  .consent-head { font-weight: 600; margin-bottom: 4px; }
  .consent-body { opacity: .85; margin-bottom: 8px; word-break: break-word; white-space: pre-wrap; }
  /* Only the control-session card has this: it is where the card explains that the permission
     outlives the card, which is the part a per-action card never had to say. */
  .consent-note { opacity: .7; margin-bottom: 8px; font-size: 11px; line-height: 1.45; }
  .consent-actions { display: flex; gap: 6px; justify-content: flex-end; }
  .consent-actions button { border-radius: 6px; padding: 4px 12px; cursor: pointer;
                            border: 1px solid currentColor; font: inherit; }
  .consent-allow { background: #b45309; color: #fff; border-color: #b45309; }
  .consent-deny  { background: transparent; opacity: .7; }
  .consent.done  { border-style: dashed; opacity: .7; }

  .empty { color: #6d748a; text-align: center; padding: 28px 12px; font-size: 12px; }
  .banner { background: #3a2326; border: 1px solid #5d3438; color: #f0b5b8; border-radius: 6px; padding: 7px 9px; margin-bottom: 10px; font-size: 11.5px; }

  /* The recording bar. pointer-events: none with the button re-enabling it is the rule that keeps the
     bar from stealing clicks from the app underneath — the same reason .drivebar has it. Without it, a
     full-width bar makes everything behind it unclickable and the recording captures nothing. */
  .recbar { position: fixed; left: 0; right: 0; bottom: 0; display: none;
    justify-content: center; align-items: center; gap: 10px; padding: 8px 12px;
    background: #7a1020; color: #fff; font: 12px/1.4 -apple-system, sans-serif;
    z-index: 2147483000; pointer-events: none; }
  .recbar.on { display: flex; }
  .recbar-inner { display: flex; align-items: center; gap: 10px; max-width: 100%; }
  /* nowrap plus a hint that can be dropped: a sentence-long bar once ran off the right edge of a narrow
     window and took the Stop button with it. Anything optional here shrinks before Stop does. */
  .recbar-counts { white-space: nowrap; font-weight: 600; }
  .recbar-hint { white-space: nowrap; opacity: .75; overflow: hidden; text-overflow: ellipsis; }
  .recbar-dot { width: 8px; height: 8px; border-radius: 50%; background: #ff5a6e;
    animation: recpulse 1.4s ease-in-out infinite; flex: none; }
  @keyframes recpulse { 0%, 100% { opacity: 1 } 50% { opacity: .3 } }
  .recbar-stop { pointer-events: auto; flex: none; cursor: pointer; border: 0; border-radius: 4px;
    padding: 4px 12px; background: #fff; color: #7a1020; font-weight: 600; }
  /* Plan 10: the bar's Variable and Checkpoint buttons. pointer-events re-enabled, as on Stop. */
  .recbar-btn { pointer-events: auto; flex: none; cursor: pointer; border: 1px solid rgba(255, 255, 255, .6);
    border-radius: 4px; padding: 3px 9px; background: transparent; color: #fff; font: inherit; }

  /* Plan 10: the rule modal, the variable chooser, the API call list, the JSON tree, the capture form.
     They reuse the cpmodal card; these are the rows inside it. */
  .rm-section { border-top: 1px solid #e4e6ee; margin-top: 8px; padding-top: 6px; }
  .rm-head { display: flex; align-items: center; gap: 6px; font-weight: 600; margin-bottom: 4px; }
  .rm-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 3px 0; }
  .rm-row select, .rm-row input { max-width: 180px; }
  .rm-group { border: 1px solid #c9cde0; border-left: 3px solid #3d6be5; border-radius: 4px; padding: 4px 6px; margin: 4px 0 4px 8px; }
  /* Plan 11: the For each section, and the outlines on every card of the chosen list. */
  .rm-foreach { border: 1px solid #c9cde0; border-left: 3px solid #0e9f9a; border-radius: 4px; padding: 4px 6px; }
  .rm-count { font-weight: 600; margin-right: 6px; }
  .listoutlines { position: fixed; inset: 0; pointer-events: none; z-index: 2147483002; }
  .listoutline { position: fixed; border: 2px dashed #0e9f9a; border-radius: 4px; pointer-events: none; box-sizing: border-box; }
  /* Plan 18's input form outlines its list in its own colour, so it never reads as a checkpoint's. */
  .listoutline.input { border-color: #8b5cf6; }
  .listoutline.input.hit { border-style: solid; border-width: 3px; }
  .rm-array { margin: 3px 0; }
  .rm-where { margin-left: 18px; }
  .rm-word { opacity: .7; }
  .rm-add, .rm-pick { cursor: pointer; font: inherit; font-size: 11px; padding: 1px 6px; border-radius: 4px;
    border: 1px solid #c9cde0; background: #f4f5f9; color: #1d2333; }
  .rm-remove { cursor: pointer; border: 0; background: transparent; color: #a33; font-size: 12px; }
  .rm-hint { font-size: 11px; opacity: .7; margin: 3px 0; }
  .rm-error, .vpick-error { color: #b3261e; font-size: 12px; margin: 4px 0; }
  .rm-error:empty { display: none; }
  .rm-warn { color: #8a5300; background: #fff4e0; border-radius: 4px; font-size: 12px; margin: 4px 0; padding: 4px 6px; }
  .vpick-sources { display: flex; gap: 8px; margin: 8px 0; }
  .vpick-source { flex: 1; cursor: pointer; text-align: left; padding: 8px; border-radius: 6px;
    border: 1px solid #c9cde0; background: #f4f5f9; font: inherit; font-weight: 600; }
  .vpick-source span { display: block; font-weight: 400; font-size: 11px; opacity: .75; }
  .vcalls { max-height: 60vh; overflow-y: auto; }
  .vcall-filter { width: 100%; box-sizing: border-box; margin-bottom: 6px; }
  .vcall { display: flex; gap: 8px; padding: 3px 4px; cursor: pointer; border-radius: 3px; font: 12px/1.4 ui-monospace, monospace; }
  .vcall:hover { background: #eef1fb; }
  .vcall.skipped { cursor: default; opacity: .5; }
  .vcall-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vcall-why { font-size: 11px; }
  .jtree { max-height: 60vh; overflow: auto; font: 12px/1.5 ui-monospace, monospace; }
  .jtree .jt-children { padding-left: 14px; }
  .jt-toggle { cursor: pointer; border: 0; background: transparent; padding: 0 2px; font: inherit; }
  .jt-pick[data-json-path] { cursor: pointer; border-radius: 3px; padding: 0 2px; }
  .jt-pick[data-json-path]:hover { background: #dfe7ff; }
  .jt-key { color: #5a3fa0; }
  .jt-type, .jt-more { opacity: .6; }
  .vcap-path code, .vcap-value code { word-break: break-all; }
  .vcap-params { margin: 6px 0; }
  .vcap-param { display: block; font-size: 12px; }

  /* The gear on an Alt-selected element. Fixed, because it tracks a viewport box. */
  .recgear { position: fixed; display: none; z-index: 2147483002; cursor: pointer;
    width: 22px; height: 22px; border: 0; border-radius: 4px; background: #3d6be5; color: #fff;
    font: 13px/22px -apple-system, sans-serif; text-align: center; padding: 0; }
  .recgear.on { display: block; }

  /* Save card and checkpoint modal both sit in the page, over the app, while the panel is hidden. */
  .modalhost { position: fixed; inset: 0; display: none; z-index: 2147483003;
    align-items: center; justify-content: center; background: rgba(15, 18, 24, .45); }
  .modalhost.on { display: flex; }
  .savecard, .cpmodal-card { background: #fff; color: #17202a; border-radius: 8px; padding: 16px;
    width: 420px; max-width: 92vw; max-height: 86vh; overflow: auto;
    font: 13px/1.5 -apple-system, sans-serif; box-shadow: 0 12px 40px rgba(0, 0, 0, .3); }
  .savecard-head, .cpmodal-head { font-weight: 600; font-size: 14px; margin-bottom: 10px; }
  .savecard-name { width: 100%; box-sizing: border-box; padding: 6px 8px; margin-bottom: 10px;
    border: 1px solid #c9d2dc; border-radius: 4px; font: inherit; }
  .savecard-steps { list-style: none; margin: 0 0 12px; padding: 0; max-height: 40vh; overflow: auto; }
  .rec-step { display: flex; align-items: center; gap: 8px; padding: 4px 0; border-bottom: 1px solid #eef1f5; }
  .rec-step-n { color: #7b8794; min-width: 18px; text-align: right; }
  .rec-step-verb { font-family: ui-monospace, monospace; font-size: 11px; color: #3d6be5; min-width: 62px; }
  .rec-step-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rec-secret, .rec-fragile { font-size: 10px; padding: 1px 5px; border-radius: 3px; flex: none; }
  .rec-secret { background: #eef1f5; color: #58636f; font-family: ui-monospace, monospace; }
  .rec-fragile { background: #fdf3d7; color: #7a5b00; }
  .rec-step-drop { border: 0; background: none; color: #98a3ae; cursor: pointer; font-size: 12px; }
  .savecard-actions, .cpmodal-actions { display: flex; justify-content: flex-end; gap: 8px; }
  .savecard-actions button, .cpmodal-actions button { cursor: pointer; border-radius: 4px;
    border: 1px solid #c9d2dc; background: #fff; padding: 5px 12px; font: inherit; }
  /* Selector must out-specify ".cpmodal-actions button" above (class+element) or its white
     background wins while this rule's white text still applies, making the label invisible. */
  .savecard-actions .savecard-save, .cpmodal-actions .cpmodal-save {
    background: #3d6be5; border-color: #3d6be5; color: #fff; font-weight: 600; }
  .cpmodal-target { font-family: ui-monospace, monospace; font-size: 11px; color: #58636f;
    background: #f5f7fa; border-radius: 4px; padding: 6px 8px; margin-bottom: 10px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* The checks already on this element. Buttons, not inputs, so the card's blanket full-width rule for
     inputs does not reach them and they can sit inline on one wrapping row. */
  .cpmodal-existing { font-size: 11px; color: #58636f; margin-bottom: 10px;
    display: flex; align-items: center; flex-wrap: wrap; gap: 4px; }
  .cpchip { cursor: pointer; font: inherit; font-size: 11px; padding: 2px 7px; border-radius: 10px;
    border: 1px solid #c9d2dc; background: #fff; color: #3d6be5; }
  .cpchip.on { background: #3d6be5; border-color: #3d6be5; color: #fff; font-weight: 600; }
  .cpchip-new { color: #58636f; }
  .cpmodal-card label { display: block; margin-bottom: 8px; font-weight: 600; }
  .cpmodal-card input, .cpmodal-card select, .cpmodal-card textarea { width: 100%; box-sizing: border-box;
    font: inherit; font-weight: 400; padding: 5px 8px; border: 1px solid #c9d2dc; border-radius: 4px;
    margin-top: 3px; }
  .cpmodal-wait { display: flex; align-items: center; gap: 6px; }
  .cpmodal-wait input[type=checkbox] { width: auto; margin: 0; }
  .cpmodal-wait input:not([type=checkbox]) { width: 70px; }
  .cpmodal-selector summary { cursor: pointer; color: #3d6be5; margin-bottom: 8px; }
  .cpmodal-body { margin-bottom: 12px; white-space: pre-wrap; }
  .cpmodal-danger { background: #c0392b !important; border-color: #c0392b !important; }

  /* Plan 18's input form (extension/input-ui.js): a card like the checkpoint modal's, one field per line.
     Its rows are <label>s, which would otherwise run inline into each other over the page. */
  .inputform { background: #fff; color: #17202a; border-radius: 8px; padding: 16px;
    width: 460px; max-width: 92vw; max-height: 86vh; overflow: auto; box-sizing: border-box;
    font: 13px/1.5 -apple-system, sans-serif; box-shadow: 0 12px 40px rgba(0, 0, 0, .3); }
  .inputform .if-head { font-weight: 600; font-size: 14px; margin-bottom: 10px; }
  .inputform .if-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
  .inputform .if-row input, .inputform .if-row select { flex: 1; min-width: 140px; font: inherit;
    padding: 4px 8px; border: 1px solid #c9d2dc; border-radius: 4px; box-sizing: border-box; }
  .inputform .if-row input:disabled { background: #f5f7fa; color: #58636f; }
  .inputform .if-where input, .inputform .if-where select { min-width: 90px; }
  .inputform button { cursor: pointer; font: inherit; border-radius: 4px; border: 1px solid #c9d2dc;
    background: #fff; color: #17202a; padding: 3px 10px; }
  .inputform button:disabled { cursor: default; opacity: .5; }
  .inputform .if-note { font-size: 12px; color: #58636f; margin: -4px 0 8px; }
  .inputform .if-check { margin: 4px 0 12px; padding: 6px 8px; border-radius: 4px; background: #f5f7fa; }
  .inputform .if-ok { background: #e7f6ec; color: #1e6b3a; }
  .inputform .if-warn { background: #fdf3d7; color: #7a5b00; }
  .inputform .if-bad { background: #fde8e6; color: #a5281b; }
  .inputform .if-actions { display: flex; justify-content: flex-end; gap: 8px; }
  .inputform .if-actions button { padding: 5px 12px; }
  .inputform .if-actions .if-save { background: #3d6be5; border-color: #3d6be5; color: #fff; font-weight: 600; }

  /* Plan 19: the Run table — a row per test, a column per input, scrolling sideways when it is wide. */
  .runtable .rt-table { width: 100%; border-collapse: collapse; margin-bottom: 8px; display: block; overflow-x: auto; }
  .runtable .rt-table th { text-align: left; font-weight: 600; padding: 2px 4px; white-space: nowrap; color: #17202a; }
  /* The card is white, so its buttons can't take the dark panel's button look. */
  .runtable button { cursor: pointer; font: inherit; border-radius: 4px; border: 1px solid #c9d2dc;
    background: #fff; color: #17202a; padding: 3px 10px; }
  .runtable button:disabled { cursor: default; opacity: .5; }
  .runtable .rt-remove { padding: 2px 7px; color: #98a3ae; }
  .runtable .cpmodal-actions .cpmodal-save { background: #3d6be5; border-color: #3d6be5; color: #fff; padding: 5px 12px; }
  .runtable .cpmodal-actions button { padding: 5px 12px; }
  .runtable .rt-table td { padding: 2px 4px; }
  .runtable .rt-table input { width: 100%; min-width: 120px; box-sizing: border-box; }
  .runtable .rt-n { color: #7b8794; text-align: right; }
  .runtable .rt-tools, .runtable .rt-paste-actions { display: flex; gap: 6px; margin: 6px 0; }
  .runtable .rt-paste textarea { width: 100%; box-sizing: border-box; font-family: monospace; }
  .runtable .rt-hint, .runtable .rt-note { color: #58636f; font-size: 12px; margin: 4px 0; }
  .runtable .rt-error { color: #c0392b; margin: 4px 0; }
  .runtable .rt-error:empty { display: none; }
  /* Plan 19: the batch card's row lines. */
  .batchreport .batchrow { padding: 3px 0; border-top: 1px solid rgba(127,127,127,.2); }
  .batchreport .batchrow-line { display: flex; gap: 6px; align-items: baseline; flex-wrap: wrap; }
  .batchreport .batchrow-inputs { opacity: .85; }
  .batchreport .batchrow-tally { opacity: .7; }
  .batchreport .batchrow-line .runreport-actions { margin-left: auto; }
  .batchreport .batchrow-failure { color: #c0392b; margin-left: 18px; }

  /* Lightbox for a chat image thumbnail — no card chrome, just the image at its own size, capped to
     the viewport. Unlike the other modals there is nothing to fill in, so a click on the dimmed
     backdrop closes it too (see the modalhost handler in panel.js). */
  .imgmodal-card { position: relative; max-width: 90vw; max-height: 90vh; }
  .imgmodal-card img { display: block; max-width: 90vw; max-height: 90vh; border-radius: 6px; }
  .imgmodal-close { position: absolute; top: -12px; right: -12px; cursor: pointer;
    width: 28px; height: 28px; border: 0; border-radius: 999px; line-height: 1;
    background: #1b1f27; color: #e6e8ee; font-size: 14px; box-shadow: 0 2px 8px rgba(0,0,0,.4); }
  .imgmodal-close:hover { background: #2b303c; color: #fff; }

  /* The recordings list replaces the panel body, so it inherits the panel's own dark surface. */
  /* The head stays put while the rows scroll under it. .body is the scroller and has 12px padding, so the
     head pulls itself out over that padding (top and margins of -12px) and paints the panel's surface, or
     rows would show through the gap above it. */
  .reclist-head { display: flex; justify-content: space-between; align-items: center;
    font-weight: 600; position: sticky; top: -12px; z-index: 1; background: #16181d;
    margin: -12px -12px 8px; padding: 12px 12px 8px;
    border-bottom: 1px solid rgba(255, 255, 255, .08); }
  .reclist-close { border: 0; background: none; color: inherit; cursor: pointer; }
  /* Plan 17: the Settings view takes over the body like the recordings list, with the same sticky head. */
  .settings-head { display: flex; justify-content: space-between; align-items: center;
    font-weight: 600; position: sticky; top: -12px; z-index: 1; background: #16181d;
    margin: -12px -12px 8px; padding: 12px 12px 8px;
    border-bottom: 1px solid rgba(255, 255, 255, .08); }
  .settings-close { border: 0; background: none; color: inherit; cursor: pointer; }
  .settings-list { list-style: none; margin: 0; padding: 0; }
  .setting { padding: 8px 0; border-bottom: 1px solid rgba(255, 255, 255, .08); }
  .setting-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .setting-label { font-weight: 600; }
  .setting-help { opacity: .7; font-size: 11px; margin-top: 4px; }
  .setting-locked { color: #ffd777; font-size: 11px; margin-top: 4px; }
  .switch { min-width: 44px; border-radius: 999px; font-size: 11px; }
  .switch.on { background: #3d6be5; border-color: #3d6be5; color: #fff; }
  .switch:disabled { opacity: .5; cursor: not-allowed; }
  /* Plan 20: five buttons share the head with its title, so labels never wrap and the gaps are tighter. */
  .reclist-folder { margin-left: auto; margin-right: 4px; font-size: 11px; white-space: nowrap; }
  .reclist-import { margin-left: auto; margin-right: 4px; font-size: 11px; white-space: nowrap; }
  .reclist-folder + .reclist-import { margin-left: 0; }
  .reclist-har { margin-right: 4px; font-size: 11px; white-space: nowrap; }
  .reclist-export { margin-right: 4px; font-size: 11px; white-space: nowrap; }
  .reclist-note, .reclist-empty { opacity: .75; margin-bottom: 10px; }
  .reclist-row { padding: 8px 0; border-bottom: 1px solid rgba(255, 255, 255, .08); }
  .reclist-name { font-weight: 600; }
  .reclist-meta { opacity: .7; font-size: 11px; margin: 2px 0 6px; }
  .reclist-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .reclist-actions button { cursor: pointer; font: inherit; font-size: 11px; padding: 3px 8px;
    border-radius: 4px; border: 1px solid rgba(255, 255, 255, .18); background: transparent; color: inherit; }
  .reclist-actions button[disabled] { opacity: .4; cursor: not-allowed; }
  .rec-never { opacity: .6; }
  .rec-legacy { opacity: .65; font-size: 10px; border: 1px solid currentColor; border-radius: 3px; padding: 0 3px; margin-left: 4px; }
  /* Plan 20: folders — a head row that opens and closes, its recordings indented under it with a handle. */
  .recfolder { border-bottom: 1px solid rgba(255, 255, 255, .08); padding: 4px 0; }
  .recfolder-head { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; }
  /* Plan 21: the head stays one line at 420 px; a long name truncates, its full text in the title. */
  .recfolder-toggle { border: 0; background: none; color: inherit; font: inherit; font-weight: 600; cursor: pointer;
    padding: 4px 0; text-align: left; flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .recfolder-actions { display: flex; gap: 6px; flex: 0 0 auto; }
  .recfolder-actions button { cursor: pointer; font: inherit; font-size: 11px; padding: 3px 8px;
    border-radius: 4px; border: 1px solid rgba(255, 255, 255, .18); background: transparent; color: inherit; }
  .recfolder-actions button[disabled] { opacity: .4; cursor: not-allowed; }
  .reclist-row.in-folder { padding-left: 18px; }
  .reclist-row.in-folder:last-child { border-bottom: 0; }
  .rec-handle { cursor: grab; opacity: .5; margin-right: 6px; user-select: none; }
  .movemenu { display: flex; flex-direction: column; gap: 6px; align-items: stretch; }
  .movemenu button { text-align: left; }
  .folderdelete { flex-wrap: wrap; }
  /* Ruling 13: where a dragged recording would land, marked before release. */
  .recfolder-head.drop-into { background: rgba(61, 107, 229, .25); border-radius: 4px; }
  .reclist-row.drop-before { box-shadow: inset 0 2px 0 #3d6be5; }
  .reclist-row.drop-after { box-shadow: inset 0 -2px 0 #3d6be5; }
  .reclist-top.drop-top { outline: 2px dashed rgba(61, 107, 229, .6); outline-offset: -2px; }
  .reclist-top { min-height: 24px; }
  .savecard-folder { display: block; font-size: 11px; opacity: .85; margin: 6px 0 2px; }
  .savecard-folder select { margin-left: 6px; font: inherit; }

  /* The recordings list's run-history dropdown — dark theme, same as the row it hangs off of. */
  .rechistory-toggle.on { background: rgba(255, 255, 255, .12); }
  .rechistory { margin-top: 8px; padding-top: 6px; border-top: 1px solid rgba(255, 255, 255, .08);
    display: flex; flex-direction: column; }
  .rechistory-loading, .rechistory-empty { opacity: .6; font-size: 11px; }
  .rechistory-row { display: flex; gap: 8px; align-items: baseline; font-size: 11px;
    font-family: ui-monospace, monospace; padding: 5px 0; }
  /* Dotted rather than the solid hairline .rechistory itself uses above — a visibly different
     rule, so "this divides the history rows" doesn't read as another section boundary. Skipped after
     the last row: a divider with nothing following it just reads as a stray line under the list. */
  .rechistory-row:not(:last-child) { border-bottom: 1px dotted rgba(255, 255, 255, .2); }
  .rechistory-time { opacity: .6; flex: none; width: 118px; white-space: nowrap; }
  .rechistory-outcome { flex: none; text-transform: capitalize; }
  .rechistory-outcome.failed { color: #ff9aa6; }
  .rechistory-outcome.aborted { color: #ffd777; }
  .rechistory-steps { opacity: .6; flex: none; }
  .rechistory-tally { opacity: .8; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rechistory-row .runreport-expand { flex: none; padding: 0 5px; font-size: 10px; }
  /* Plan 21: a folder's past run is one line of when and how many passed, then its two buttons. */
  .folderhistory .rechistory-time { width: auto; flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }

  .drivebar-progress { white-space: nowrap; opacity: .8; }
  .runreport { font: 11px/1.6 ui-monospace, monospace; margin-top: 8px;
    border: 1px solid rgba(255, 255, 255, .12); border-radius: 6px; padding: 8px; }
  .runreport-head { font-weight: 600; margin-bottom: 6px; }
  .runreport-tally { margin-top: 6px; padding-top: 6px; opacity: .8;
    border-top: 1px solid rgba(255, 255, 255, .12); }
  .runreport-empty { opacity: .7; }
  .runreport .row { display: flex; gap: 6px; align-items: baseline; padding: 1px 0; }
  .runreport .row.failed { color: #ff9aa6; }
  /* Same amber as the awaiting-review tag it always sits next to — nobody has looked yet, which
     reads very differently from the red above meaning "looked, and it's broken". */
  .runreport .row.pending { color: #ffd777; }
  .runreport .row.skipped { opacity: .5; }
  .rep-mark { width: 10px; flex: none; }
  .rep-n { width: 16px; text-align: right; opacity: .6; flex: none; }
  .rep-verb { width: 62px; flex: none; opacity: .8; }
  .rep-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rep-via { opacity: .55; flex: none; }
  .rep-detail { opacity: .85; flex: none; }
  .rep-review { background: #4a3a10; color: #ffd777; border-radius: 3px; padding: 0 4px; flex: none; }
  .rep-shot { opacity: .5; flex: none; }
  /* Plan 10: a rule checkpoint's trace and checks, each on its own line under the row. */
  .runreport .row.na { opacity: .75; }
  .runreport .row.rule { flex-wrap: wrap; }
  .rep-trace { display: block; flex-basis: 100%; padding-left: 30px; opacity: .8; white-space: normal; }
  .rep-card { display: block; flex-basis: 100%; padding-left: 30px; white-space: normal; }
  .rep-card.failed { color: #f87171; }

  /* The inline card's own header button and analysis block — dark-themed, matching .runreport itself
     rather than the white popup convention below, since this sits inside a chat bubble, not a modal. */
  .runreport-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .runreport-actions { display: flex; gap: 6px; flex: none; }
  .runreport-expand { cursor: pointer; font: inherit; font-size: 11px; padding: 1px 7px;
    border-radius: 4px; border: 1px solid rgba(255, 255, 255, .18); background: transparent; color: inherit; }
  .runreport-analysis { margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(255, 255, 255, .12); }
  .runreport-analysis-text { opacity: .9; margin-bottom: 6px; white-space: pre-wrap; }
  .runreport-analyze { cursor: pointer; font: inherit; font-size: 11px; padding: 3px 9px;
    border-radius: 4px; border: 1px solid rgba(255, 255, 255, .18); background: transparent; color: inherit; }

  /* The expanded run view — a popup like the checkpoint modal (white card, sans-serif, over the app),
     not the dark monospace chat theme .runreport uses. Wider than .cpmodal-card: this has to hold a
     full step list plus screenshots, not a handful of form fields. */
  .runmodal-card { background: #fff; color: #17202a; border-radius: 8px; padding: 16px;
    width: 640px; max-width: 95vw; max-height: 90vh; overflow: auto;
    font: 13px/1.5 -apple-system, sans-serif; box-shadow: 0 12px 40px rgba(0, 0, 0, .3); }
  .runmodal-head { display: flex; align-items: center; justify-content: space-between;
    margin-bottom: 10px; }
  .runmodal-title { font-weight: 600; font-size: 14px; }
  .runmodal-actions { display: flex; align-items: center; gap: 8px; flex: none; }
  .runmodal-close { cursor: pointer; border: 0; background: none; color: #58636f; font-size: 16px;
    line-height: 1; padding: 2px 4px; }
  .runmodal-download { cursor: pointer; border: 0; background: none; color: #3d6be5; font-size: 15px;
    line-height: 1; padding: 2px 4px; }
  .runmodal-tally { font-size: 12px; opacity: .75; margin-bottom: 12px; }
  .runmodal-steps { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
  .runmodal-step { border: 1px solid #eef1f5; border-radius: 6px; padding: 8px 10px; }
  .runmodal-step.failed { border-color: #f3c8c4; background: #fdf5f4; }
  .runmodal-step.pending { border-color: #f0dfa8; background: #fdf9ee; }
  .runmodal-step.skipped { opacity: .55; }
  .runmodal-step-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    font-family: ui-monospace, monospace; font-size: 12px; }
  .runmodal-step-ms { opacity: .55; margin-left: auto; }
  .runmodal-step-detail { margin-top: 6px; font-size: 12px; opacity: .85; white-space: pre-wrap; }
  .runmodal-step-selector { margin-top: 6px; font-size: 11px; opacity: .6;
    font-family: ui-monospace, monospace; }
  .runmodal-shot { display: block; margin-top: 8px; max-width: 100%; border: 1px solid #eef1f5;
    border-radius: 4px; }
  .runmodal-evidence { margin-bottom: 12px; font-size: 12px; }
  .runmodal-evidence summary { cursor: pointer; color: #3d6be5; margin-bottom: 6px; }
  .runmodal-evidence-head { font-weight: 600; margin: 6px 0 2px; }
  .runmodal-evidence pre { margin: 0; padding: 8px; background: #f5f7fa; border-radius: 4px;
    overflow: auto; max-height: 180px; font-size: 11px; white-space: pre-wrap; word-break: break-word; }
  /* .runreport-analysis is shared with the inline card above (renderAnalysisBlock renders the exact
     same markup in both places) — its default border/button colours are the dark chat theme's, so
     the white modal needs its own to stay visible rather than a near-invisible near-white hairline. */
  .runmodal-card .runreport-analysis { border-top-color: #eef1f5; }
  .runmodal-card .runreport-analyze { border-color: #c9d2dc; color: inherit; }
  .runreport-analysis.compact .runreport-analysis-text { font-size: 12px; }
`
