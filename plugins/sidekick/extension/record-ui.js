// plugins/sidekick/extension/record-ui.js
// Every piece of recording chrome, as a pure string function.
//
// Split from panel.js for the reason consent.js was: panel.js is an IIFE that needs chrome.runtime and
// a live document, so nothing inside it can be tested outside a browser. These four renderers hold the
// fiddly parts — the modal has nine fields and three of them have to round-trip an existing value —
// and they are exactly the parts worth testing.
//
// Escaping is not incidental here. Every one of these interpolates text scraped off the page (an
// element's inner text, a step's label) or typed by the user (a recording's name), which is the same
// untrusted content the rest of this skill fences off. Nothing reaches the DOM unescaped.
;(function (root) {
  'use strict'

  const escape = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  // Duplicated from bridge/asserts.js rather than imported: a content script cannot require() from the
  // bridge — the same constraint that makes capture.js restate render-policy's style list. The bridge
  // is the authority and rejects anything else, and record-ui.test.js pins this list against it.
  const ASSERT_KINDS = ['exists', 'visible', 'notPresent', 'enabled', 'containsText', 'equalsText']
  const ASSERT_LABELS = {
    exists: 'exists',
    visible: 'is visible',
    notPresent: 'is not present',
    enabled: 'is enabled',
    containsText: 'contains text',
    equalsText: 'equals text'
  }
  const SCREENSHOT_MODES = ['none', 'element', 'viewport', 'fullpage']
  const SEVERITIES = ['blocking', 'warning']
  // Duplicated from bridge/server.js's WAIT_MODES for the same reason ASSERT_KINDS is duplicated above.
  const WAIT_MODES = ['', 'element', 'networkIdle']
  const WAIT_MODE_LABELS = {
    '': "Don't wait",
    element: 'Wait for this element',
    networkIdle: 'Wait for network idle'
  }

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  const count = (value) => Math.max(0, Number(value) || 0)

  const option = (value, label, selected) =>
    `<option value="${escape(value)}"${value === selected ? ' selected' : ''}>${escape(label)}</option>`

  // ---- the bar ---------------------------------------------------------------------------------

  // Up for the whole recording. `pointer-events: none` on the bar with the button re-enabling it is
  // what stops it stealing clicks from the app underneath — the same rule .drivebar follows, and the
  // reason Stop once rendered and could not be pressed.
  // Plan 10: a variable (from page text or an API response) and a checkpoint with no element both start
  // from the bar; the variable count appears once there is one.
  // Plan 18: {x} Input arms the next click, fill or select to become an input (spec §5.1 C); `armed` says so.
  function renderRecordBar({ steps, checks, variables, armed } = {}) {
    return '<div class="recbar-inner">' +
      '<span class="recbar-dot"></span>' +
      `<span class="recbar-counts">Recording · ${plural(count(steps), 'step')} · ${plural(count(checks), 'check')}` +
      `${count(variables) ? ` · ${plural(count(variables), 'variable')}` : ''}</span>` +
      (armed
        ? '<span class="recbar-hint recbar-armed">Click the control to make it an input. Esc to cancel.</span>'
        : '<span class="recbar-hint">Alt+click an element to add a check</span>') +
      `<button class="recbar-btn${armed ? ' on' : ''}" data-record-input="1" title="Make the next click or typed value an input">{x} Input</button>` +
      '<button class="recbar-btn" data-record-variable="1" title="Save a value from the page or an API response">{x} Variable</button>' +
      '<button class="recbar-btn" data-record-checkpoint="1" title="A check with no element, or with several">✓ Checkpoint</button>' +
      '<button class="recbar-btn" data-rec-har="1" title="The session\'s network calls as a HAR file, for DevTools or a ticket">⤓ HAR</button>' +
      '<button class="recbar-btn" data-session-export="1" title="Export the last 5 minutes: screen recording, calls, console and a summary, as one zip">⤓ Session</button>' +
      '<button class="recbar-stop" data-record-stop="1">Stop</button>' +
      '</div>'
  }

  // ---- the save card ---------------------------------------------------------------------------

  const stepLabel = (step) => {
    if (step.verb === 'capture') return `{x} ${step.name || 'variable'}`
    if (step.verb === 'checkpoint') return step.label || 'check'
    if (step.verb === 'fill') return step.field || 'input' // never step.value — see below
    if (step.verb === 'navigate') return step.late ? `${step.url} (page load — recorder re-attached)` : (step.url || 'navigate')
    if (step.verb === 'press') return step.key || 'key'
    const target = step.target || {}
    return target.text || target.tag || 'element'
  }

  const isFragileStep = (step) => {
    const candidates = (step.target && step.target.candidates) || []
    const usable = candidates.filter((c) => c.unique !== false)
    return usable.length > 0 && usable.every((c) => c.kind === 'path')
  }

  // Plan 18: what a repeated list's rows are, guessed from its selectors ("todo", "board"), or null.
  const NOUNS = [[/todos?\b|todo[-_]/i, 'todo'], [/boards?\b|board[-_]/i, 'board']]
  function nounOf(hint) {
    const level = hint && Array.isArray(hint.levels) ? hint.levels[hint.level] || hint.levels[0] : null
    const text = level ? (level.candidates || []).map((c) => c.css || '').join(' ') : ''
    const hit = NOUNS.find(([pattern]) => pattern.test(text))
    return hit ? hit[1] : null
  }

  // A step recorded inside a list can become "the row an input names" (spec §5.1 B), a fill or select can
  // take its value from an input; once it has, the row says which input or variable.
  function targetControl(step) {
    const match = step.item ? step.item.match : step.valueFrom
    if (match) return `<span class="rec-input" title="Its row or value comes from this input or variable">{x} ${escape(match.input || match.var)}</span>`
    if (step.verb === 'click' && step.listHint) {
      return `<button class="rec-step-target" data-record-target="${count(step.n)}" title="Act on the row an input or a variable names">{x} which ${escape(nounOf(step.listHint) || 'row')}?</button>`
    }
    if (step.verb === 'fill' || step.verb === 'select') {
      return `<button class="rec-step-target" data-record-target="${count(step.n)}" title="Take the value from an input or a variable">{x} from input</button>`
    }
    return ''
  }

  function renderStepRow(step) {
    const fragile = isFragileStep(step) ? '<span class="rec-fragile" title="No testid or id — this selector may break">fragile</span>' : ''
    const secret = step.secret ? '<span class="rec-secret" title="Withheld — parameterised on export">····</span>' : ''
    return '<li class="rec-step">' +
      `<span class="rec-step-n">${count(step.n)}</span>` +
      `<span class="rec-step-verb">${escape(step.verb)}</span>` +
      `<span class="rec-step-label">${escape(stepLabel(step))}</span>` +
      secret + fragile + targetControl(step) +
      `<button class="rec-step-drop" data-record-drop="${count(step.n)}" title="Drop this step">✕</button>` +
      '</li>'
  }

  // Shown in the page, not in the panel — the panel is still hidden, and naming a recording belongs
  // next to what was just done rather than behind a re-opening animation.
  //
  // The step list with a ✕ per row is not a nicety: every real recording picks up a stray click, and
  // dropping it here costs one tap against re-recording the whole flow.
  // Plan 20 (ruling 14): where it is saved — the top level, a folder, or a folder made now.
  function renderFolderSelect(folders, folderId) {
    const option = (value, label) => `<option value="${escape(value)}"${value === (folderId || '') ? ' selected' : ''}>${label}</option>`
    return '<label class="savecard-folder">Folder <select data-el="rec-folder">' +
      option('', 'Top level') +
      (folders || []).map((f) => option(f.id, `📁 ${escape(f.name)}`)).join('') +
      '<option value="__new__">＋ New folder…</option>' +
      '</select></label>'
  }

  function renderSaveCard({ steps, suggestedName, folders, folderId } = {}) {
    const list = Array.isArray(steps) ? steps : []
    if (!list.length) {
      return '<div class="savecard">' +
        '<div class="savecard-head">Nothing was recorded</div>' +
        '<div class="savecard-body">No clicks, inputs or navigations were captured, so there is nothing to save.</div>' +
        '<div class="savecard-actions"><button data-record-discard="1">Close</button></div>' +
        '</div>'
    }
    return '<div class="savecard">' +
      '<div class="savecard-head">Save this recording</div>' +
      `<input class="savecard-name" data-el="rec-name" value="${escape(suggestedName)}" ` +
      'placeholder="Name this recording" spellcheck="false">' +
      renderFolderSelect(folders, folderId) +
      `<ul class="savecard-steps">${list.map(renderStepRow).join('')}</ul>` +
      '<div class="savecard-actions">' +
      '<button data-record-discard="1">Discard</button>' +
      '<button class="savecard-save" data-record-save="1">Save</button>' +
      '</div>' +
      '</div>'
  }

  // ---- the checkpoint modal --------------------------------------------------------------------

  const candidateLabel = (candidate) => {
    if (candidate.kind === 'role') return `role: ${candidate.role} "${candidate.name}"`
    if (candidate.kind === 'text') return `text: "${candidate.text}${candidate.prefix ? '…' : ''}"`
    return `${candidate.kind}: ${candidate.css}`
  }

  // `existingList` is every check already on this element; `existing` is the one being edited, and its
  // absence is what puts the modal in add mode. Alt+clicking an element that already has a check opens
  // a *new* one rather than reloading the old — a second check on the same node is the normal case (the
  // cart total before adding an item and again after it), while correcting an earlier check is the exception,
  // so the exception is the click. The chips are how that exception is reached.
  function renderCheckpointChips({ existingList, existing } = {}) {
    const list = Array.isArray(existingList) ? existingList : []
    if (!list.length) return ''
    const editing = existing && existing.n
    const chip = (step) =>
      `<button class="cpchip${step.n === editing ? ' on' : ''}" data-cp-edit="${count(step.n)}" ` +
      `title="${escape(step.label || 'check')}">#${count(step.n)}</button>`
    // Only offered while editing — in add mode the modal is already the new check.
    const back = editing ? '<button class="cpchip cpchip-new" data-cp-new="1">＋ New check</button>' : ''
    return '<div class="cpmodal-existing">Already checked here: ' +
      list.map(chip).join('') + back + '</div>'
  }

  // Uploaded, never captured live: the point is comparing the app against a design comp (a Figma
  // export, an earlier known-good shot from elsewhere), which "use the current view" cannot supply —
  // the current view is exactly the thing being checked. The bytes never touch this template; panel.js
  // reads the chosen File and sends it alongside the rest of the checkpoint.
  function renderReferenceImageField(saved) {
    const hasExisting = Boolean(saved.referenceImage)
    return '<label>Compare against (optional)' +
      '<input type="file" accept="image/png,image/jpeg" data-el="cp-image"></label>' +
      (hasExisting
        // Re-uploading replaces it; the checkbox is the only way to drop it with nothing in its
        // place, which is why it is offered even though it looks redundant next to a file input.
        ? '<label class="cpmodal-wait">' +
          '<input type="checkbox" data-el="cp-image-remove"> Remove the attached reference image' +
          '</label>'
        : '')
  }

  // The modal's assert fields as the list the bridge expects. Pure, so the one rule in it — an unticked
  // Case sensitive box only means something to the two text kinds — is tested without a browser.
  function checkpointAsserts({ kind, value, caseSensitive } = {}) {
    if (!kind) return []
    const assertion = { kind, value }
    if ((kind === 'containsText' || kind === 'equalsText') && !caseSensitive) assertion.ignoreCase = true
    return [assertion]
  }

  function renderCheckpointModal({ target, existing, existingList } = {}) {
    const saved = existing || {}
    const firstAssert = (saved.asserts && saved.asserts[0]) || {}
    const candidates = (target && target.candidates) || []
    const waitMode = saved.waitFor ? (saved.waitFor.mode || 'element') : ''
    const waitMs = (saved.waitFor && saved.waitFor.timeoutMs) || 10000
    const waitOrigin = (saved.waitFor && saved.waitFor.origin) || ''

    return '<div class="cpmodal">' +
      `<div class="cpmodal-card"${saved.n ? ` data-cp-n="${count(saved.n)}"` : ''}>` +
      '<div class="cpmodal-head">What should be true here?</div>' +
      `<div class="cpmodal-target">&lt;${escape((target && target.tag) || 'element')}&gt; ${escape((target && target.text) || '')}</div>` +
      renderCheckpointChips({ existingList, existing }) +

      '<label>Step label' +
      `<input data-el="cp-label" value="${escape(saved.label)}" placeholder="List shows both todos"></label>` +

      '<label>What to verify, in plain English' +
      `<textarea data-el="cp-note" rows="2" placeholder="the total should include tax">${escape(saved.note)}</textarea></label>` +

      '<label>Check automatically' +
      `<select data-el="cp-assert-kind">${['', ...ASSERT_KINDS]
        .map((kind) => option(kind, kind ? ASSERT_LABELS[kind] : '(none)', firstAssert.kind || ''))
        .join('')}</select></label>` +
      `<input data-el="cp-assert-value" value="${escape(firstAssert.value)}" placeholder="$16.30">` +
      // Ticked by default: that is how every check behaved before the option existed. Only read for
      // the text kinds — see checkpointAsserts.
      '<label class="cpmodal-wait">' +
      `<input type="checkbox" data-el="cp-assert-case"${firstAssert.ignoreCase ? '' : ' checked'}> Case sensitive` +
      '</label>' +

      '<label>Screenshot' +
      `<select data-el="cp-shot">${SCREENSHOT_MODES
        .map((mode) => option(mode, mode, saved.screenshot || 'element')).join('')}</select></label>` +

      renderReferenceImageField(saved) +

      '<label>If this fails' +
      `<select data-el="cp-severity">${SEVERITIES
        .map((severity) => option(severity, severity === 'blocking' ? 'stop the run' : 'note it and continue',
          saved.severity || 'blocking')).join('')}</select></label>` +

      '<label>Wait before checking' +
      `<select data-el="cp-wait">${WAIT_MODES
        .map((mode) => option(mode, WAIT_MODE_LABELS[mode], waitMode)).join('')}</select></label>` +
      '<label class="cpmodal-wait">Timeout' +
      `<input data-el="cp-waitms" value="${count(waitMs)}" size="6"> ms</label>` +
      '<label>Origin (network idle only)' +
      `<input data-el="cp-wait-origin" value="${escape(waitOrigin)}" placeholder="the app origin, e.g. https://app.example.com"></label>` +

      '<details class="cpmodal-selector"><summary>Selector</summary>' +
      `<select data-el="cp-selector">${candidates
        .map((candidate, i) => option(String(i), candidateLabel(candidate), '0')).join('')}</select>` +
      '</details>' +

      '<div class="cpmodal-actions">' +
      '<button data-cp-cancel="1">Cancel</button>' +
      `<button class="cpmodal-save" data-cp-save="1">${saved.n ? `Update check ${count(saved.n)}` : 'Add check'}</button>` +
      '</div></div></div>'
  }

  // ---- generic modals: stand-ins for window.prompt/confirm/alert ------------------------------
  //
  // The panel runs inside a Playwright-driven browser (`sidekick launch`) that registers no
  // `page.on('dialog')` handler. Playwright's default for an unhandled dialog is to auto-dismiss it
  // immediately, so a native prompt/confirm/alert here flashes and vanishes before anyone can act on
  // it. These render into the same `.modalhost` the save card and checkpoint modal already use, so
  // rename/delete/export/run feedback works the same in the automated session as in a plain tab.

  function renderPromptModal({ title, label, value, placeholder, confirmLabel } = {}) {
    return '<div class="cpmodal"><div class="cpmodal-card">' +
      `<div class="cpmodal-head">${escape(title || 'Rename')}</div>` +
      `<label>${escape(label || '')}` +
      `<input data-el="prompt-value" value="${escape(value)}" placeholder="${escape(placeholder)}"></label>` +
      '<div class="cpmodal-actions">' +
      '<button data-prompt-cancel="1">Cancel</button>' +
      `<button class="cpmodal-save" data-prompt-ok="1">${escape(confirmLabel || 'Save')}</button>` +
      '</div></div></div>'
  }

  function renderConfirmModal({ title, body, confirmLabel, cancelLabel, danger } = {}) {
    return '<div class="cpmodal"><div class="cpmodal-card">' +
      `<div class="cpmodal-head">${escape(title || 'Are you sure?')}</div>` +
      `<div class="cpmodal-body">${escape(body).replace(/\n/g, '<br>')}</div>` +
      '<div class="cpmodal-actions">' +
      `<button data-confirm-cancel="1">${escape(cancelLabel || 'Cancel')}</button>` +
      `<button class="cpmodal-save${danger ? ' cpmodal-danger' : ''}" data-confirm-ok="1">` +
      `${escape(confirmLabel || 'Confirm')}</button>` +
      '</div></div></div>'
  }

  function renderNoticeModal({ title, body, okLabel } = {}) {
    return '<div class="cpmodal"><div class="cpmodal-card">' +
      `<div class="cpmodal-head">${escape(title || 'Notice')}</div>` +
      `<div class="cpmodal-body">${escape(body).replace(/\n/g, '<br>')}</div>` +
      '<div class="cpmodal-actions">' +
      `<button class="cpmodal-save" data-notice-ok="1">${escape(okLabel || 'OK')}</button>` +
      '</div></div></div>'
  }

  // Plan 13: which stretch of the session goes into the HAR. One click to open, one to download.
  function renderHarModal() {
    return '<div class="cpmodal"><div class="cpmodal-card">' +
      '<div class="cpmodal-head">Download HAR</div>' +
      '<div class="cpmodal-body">The session\'s network calls, grouped by what you did. Opens in Chrome DevTools ' +
      '(Network → Import HAR file). Sign-in headers and cookies are left out; card and payment fields are dropped.</div>' +
      '<div class="cpmodal-actions">' +
      '<button data-har-cancel="1">Cancel</button>' +
      '<button class="cpmodal-save" data-har-since="300000">Last 5 min</button>' +
      '<button class="cpmodal-save" data-har-since="900000">Last 15 min</button>' +
      '<button class="cpmodal-save" data-har-since="0">Whole session</button>' +
      '</div></div></div>'
  }

  // ---- the recordings list ---------------------------------------------------------------------

  const runSummary = (lastRun) => {
    if (!lastRun) return '<span class="rec-never">never run</span>'
    if (lastRun.imported) return '<span class="rec-never">imported · not run here yet</span>'
    // Plan 19: a batch's last run reads as its rows, not as the counts of whichever row came last.
    if (lastRun.batch) return `<span class="rec-lastrun">${escape(`rows: ${count(lastRun.batch.passed)} of ${count(lastRun.batch.of)} passed`)}</span>`
    // A run that checked nothing (every checkpoint not applicable) is never shown as "0 passed".
    const parts = [lastRun.outcome === 'inconclusive' ? 'inconclusive' : `${count(lastRun.passed)} passed`]
    if (count(lastRun.failed)) parts.push(`${count(lastRun.failed)} failed`)
    if (count(lastRun.review)) parts.push(`${count(lastRun.review)} awaiting review`)
    if (count(lastRun.notApplicable)) parts.push(`${count(lastRun.notApplicable)} n/a`)
    return `<span class="rec-lastrun">${escape(parts.join(' · '))}</span>`
  }

  // "Mon D YYYY, HH:MM" in the viewer's own local time — a history list can span years (recordings
  // are never pruned, only runs are), so the year is worth the width once month/day is already there.
  // Month names are a fixed table rather than toLocaleDateString: this file's output has to be
  // identical regardless of which ICU data a given Chromium build ships, the same reason record.js
  // avoids Intl elsewhere. An unparseable/missing timestamp renders nothing rather than "NaN:NaN".
  const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  function formatRunTime(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${MONTH_ABBR[d.getMonth()]} ${d.getDate()} ${d.getFullYear()}, ${hh}:${mm}`
  }

  const HISTORY_OUTCOME_LABEL = { passed: 'passed', failed: 'failed', aborted: 'aborted', running: 'running…', inconclusive: 'inconclusive' }

  // One row of a recording's history dropdown: when it ran, its outcome, step count, and the same
  // pass/fail/review tally the inline report card uses — then an expand button reusing the SAME
  // `data-run-expand` attribute `openRunModal` already listens for, so no new click wiring is needed
  // for "see it in expanded modal".
  function renderHistoryRow(run) {
    const summary = run.summary || {}
    const parts = [`${count(summary.passed)} passed`]
    if (count(summary.failed)) parts.push(`${count(summary.failed)} failed`)
    if (count(summary.review)) parts.push(`${count(summary.review)} awaiting review`)
    return '<div class="rechistory-row">' +
      `<span class="rechistory-time">${escape(formatRunTime(run.startedAt))}</span>` +
      `<span class="rechistory-outcome ${escape(run.outcome)}">${escape(HISTORY_OUTCOME_LABEL[run.outcome] || run.outcome)}</span>` +
      `<span class="rechistory-steps">${plural(count(run.steps), 'step')}</span>` +
      `<span class="rechistory-tally">${escape(parts.join(' · '))}</span>` +
      `<button class="runreport-expand" data-run-expand="${escape(run.runId)}" title="Open the full run detail">⤢</button>` +
      '</div>'
  }

  // `history` is `undefined` (never asked for), `'loading'` (fetch in flight), or the array
  // /api/recordings/runs returned — three states, all worth telling apart: a row the user just
  // expanded should not look identical to one still fetching, and neither should look like a
  // recording that has genuinely never run.
  function renderHistorySection(history) {
    if (history === 'loading') return '<div class="rechistory rechistory-loading">Loading…</div>'
    if (!Array.isArray(history)) return ''
    if (!history.length) return '<div class="rechistory rechistory-empty">No runs on record.</div>'
    return `<div class="rechistory">${history.map(renderHistoryRow).join('')}</div>`
  }

  // Plan 21 (ruling 11): a folder's past runs, newest first — `runs` is undefined, 'loading' or the list from
  // /api/folders/runs — each with ⤓ All and ▸ to show its card.
  function renderFolderHistory(runs, expandedRuns = []) {
    if (runs === 'loading') return '<div class="rechistory rechistory-loading">Loading…</div>'
    if (!Array.isArray(runs)) return ''
    if (!runs.length) return '<div class="rechistory rechistory-empty">No folder runs on record.</div>'
    return '<div class="rechistory folderhistory">' + runs.map((run) => {
      const report = run.report || {}
      const id = escape(run.batchId)
      const open = expandedRuns.includes(run.batchId)
      return '<div class="rechistory-run">' +
        '<div class="rechistory-row">' +
        `<span class="rechistory-time">${escape(`${formatRunTime(run.startedAt)} · ${count(report.passed)} of ${count(report.of)} passed`)}</span>` +
        `<button class="runreport-expand" data-folder-run-download="${id}" title="${FOLDER_RUN_DOWNLOAD_TITLE}">⤓ All</button>` +
        `<button class="runreport-expand" data-folder-run-expand="${id}" title="${open ? 'Hide' : 'Show'} its tests">${open ? '▾' : '▸'}</button>` +
        '</div>' +
        (open ? renderBatchReport(report) : '') +
        '</div>'
    }).join('') + '</div>'
  }

  // Plan 20 (ruling 12): folders first (the bridge's order, by name), then the top-level recordings as
  // they always were. A folder's rows are today's row with a drag handle and ↑ ↓; which folders are closed
  // is the viewer's (`closedFolders`, kept by the panel).
  function renderRecordingsList(recordings, { launcher, expandedHistory, history, folders, closedFolders, expandedFolderHistory, folderHistory, expandedFolderRuns } = {}) {
    const all = Array.isArray(recordings) ? recordings : []
    const folderList = Array.isArray(folders) ? folders : []
    const closed = closedFolders || []
    const byId = new Map(all.map((row) => [row.id, row]))
    const foldered = new Set(folderList.flatMap((f) => f.recordingIds || []))
    // The bridge lists newest first (bridge/recordings.js, which `record --list` prints as is); the panel
    // reads like the chat beside it, newest at the bottom, so it reverses a copy for display only.
    const rows = all.filter((row) => !foldered.has(row.id)).reverse()
    const expanded = expandedHistory || []
    const historyById = history || {}
    // Plan 21 (ruling 11): a folder's ▸ History, kept like a recording's.
    const folderHistoryOpen = expandedFolderHistory || []
    const folderHistoryById = folderHistory || {}
    const head = '<div class="reclist-head">Recordings' +
      '<button class="reclist-folder" data-new-folder="1" title="Make a folder to keep recordings together and run them in order">＋ Folder</button>' +
      '<button class="reclist-import" data-import="1" title="Import a recording file (.json or .zip) someone shared">⤒ Import</button>' +
      '<button class="reclist-har" data-har="1" title="The session\'s network calls as a HAR file, for DevTools or a ticket">⤓ Download HAR</button>' +
      '<button class="reclist-export" data-session-export="1" title="Export the last 5 minutes: screen recording, calls, console and a summary, as one zip">⤓ Export session</button>' +
      '<button class="reclist-close" data-list-close="1">✕</button></div>'
    const note = launcher
      ? ''
      : '<div class="reclist-note">No launcher is attached, so nothing can be recorded or replayed. ' +
        'Relaunch with <code>sidekick launch</code>.</div>'
    if (!rows.length && !folderList.length) {
      return `<div class="reclist">${head}${note}` +
        '<div class="reclist-empty">No recordings yet. Press <b>⏺ Rec</b> and use the app — ' +
        'clicks, typing and navigation are captured, and Alt+click adds a check.</div></div>'
    }
    const off = launcher ? '' : ' disabled'
    const rowHtml = (row, place) => {
      const isOpen = expanded.includes(row.id)
      const id = escape(row.id)
      const legacyTag = row.legacy
        ? '<span class="rec-legacy" title="Recorded before recordings were kept per project — listed in every project — import it again to put it in a folder">legacy</span> '
        : ''
      return `<div class="reclist-row${place ? ' in-folder' : ''}" data-recording-id="${id}"${row.legacy ? '' : ' draggable="true"'}>` +
        `<div class="reclist-name">${place ? '<span class="rec-handle" data-drag-handle="1" title="Drag to move it">⠿</span>' : ''}${escape(row.name)}</div>` +
        `<div class="reclist-meta">${legacyTag}` +
        `${row.env ? `${escape(row.env)} · ` : ''}${plural(count(row.steps), 'step')} · ` +
        `${plural(count(row.checks), 'check')} · ${runSummary(row.lastRun)}</div>` +
        '<div class="reclist-actions">' +
        // Plan 19: a recording with inputs opens the Run table first.
        `<button data-run="${id}"${count(row.inputs) > 0 ? ' data-run-inputs="1"' : ''}${off} title="Replay this recording">▶ Run</button>` +
        `<button class="rechistory-toggle${isOpen ? ' on' : ''}" data-history-toggle="${id}" ` +
        `title="${isOpen ? 'Hide' : 'Show'} past runs">${isOpen ? '▾' : '▸'} History</button>` +
        `<button data-rename="${id}" title="Rename">✎</button>` +
        `<button data-export="${id}" title="Export as a Playwright spec">⤓</button>` +
        `<button data-download="${id}" title="Download the recording file to share — every typed value included, so it replays as recorded">⇩</button>` +
        (place && !place.first ? `<button data-move-up="${id}" title="Move up">↑</button>` : '') +
        (place && !place.last ? `<button data-move-down="${id}" title="Move down">↓</button>` : '') +
        (row.legacy ? '' : `<button data-move-menu="${id}" title="Move it into a folder or out to the top level">Move to…</button>`) +
        `<button data-delete="${id}" title="Delete">✕</button>` +
        '</div>' +
        (isOpen ? renderHistorySection(historyById[row.id]) : '') +
        '</div>'
    }
    const folderHtml = (folder) => {
      const fid = escape(folder.id)
      const members = (folder.recordingIds || []).map((id) => byId.get(id)).filter(Boolean)
      const isClosed = closed.includes(folder.id)
      const historyOpen = folderHistoryOpen.includes(folder.id)
      const last = folder.lastRun ? ` · last run ${count(folder.lastRun.passed)} of ${count(folder.lastRun.of)} passed` : ''
      const run = members.length
        ? `<button data-run-folder="${fid}"${off} title="Run every recording in this folder, in order">▶ Run folder</button>`
        : `<button data-run-folder="${fid}" disabled title="This folder has no recordings">▶ Run folder</button>`
      return `<div class="recfolder" data-folder-id="${fid}">` +
        '<div class="recfolder-head">' +
        `<button class="recfolder-toggle" data-folder-toggle="${fid}" title="${escape(folder.name)} — ${isClosed ? 'open' : 'close'} this folder">` +
        `${isClosed ? '▸' : '▾'} 📁 ${escape(folder.name)} · ${plural(members.length, 'recording')}${last}</button>` +
        '<span class="recfolder-actions">' + run +
        `<button class="rechistory-toggle${historyOpen ? ' on' : ''}" data-folder-history="${fid}" ` +
        `title="${historyOpen ? 'Hide' : 'Show'} this folder's past runs">${historyOpen ? '▾' : '▸'} History</button>` +
        `<button data-folder-rename="${fid}" title="Rename this folder">✎</button>` +
        `<button data-folder-download="${fid}" title="Download the folder to share — every recording, every typed value included">⇩</button>` +
        `<button data-folder-delete="${fid}" title="Delete this folder">✕</button>` +
        '</span></div>' +
        (historyOpen ? renderFolderHistory(folderHistoryById[folder.id], expandedFolderRuns || []) : '') +
        (isClosed ? '' : members.map((row, i) => rowHtml(row, { first: i === 0, last: i === members.length - 1 })).join('')) +
        '</div>'
    }
    // The top level is a drop target (out of a folder) only when there are folders to drag out of.
    const top = rows.map((row) => rowHtml(row, null)).join('')
    const body = folderList.length
      ? `${folderList.map(folderHtml).join('')}<div class="reclist-top" data-top-level="1">${top}</div>`
      : top
    return `<div class="reclist">${head}${note}${body}</div>`
  }

  // Plan 20 (ruling 12): Move to… — the top level unless it is there, then every other folder.
  function renderMoveMenu({ name, folders, currentFolderId } = {}) {
    const choices = [
      ...(currentFolderId ? ['<button data-move-to="">Top level</button>'] : []),
      ...(folders || []).filter((f) => f.id !== currentFolderId).map((f) => `<button data-move-to="${escape(f.id)}">📁 ${escape(f.name)}</button>`)
    ]
    return '<div class="cpmodal"><div class="cpmodal-card">' +
      `<div class="cpmodal-head">Move "${escape(name)}" to…</div>` +
      `<div class="cpmodal-body movemenu">${choices.length ? choices.join('') : 'There are no folders yet — make one with ＋ Folder.'}</div>` +
      '<div class="cpmodal-actions"><button data-confirm-cancel="1">Cancel</button></div>' +
      '</div></div>'
  }

  // F27: an import of something already here asks once for the whole import. Replace is the default.
  function renderImportConflictModal({ conflict } = {}) {
    const c = conflict || {}
    const names = Array.isArray(c.recordings) ? c.recordings : []
    const lines = [
      ...(c.folder ? [`Folder: ${escape(c.folder)}`] : []),
      ...(names.length ? [`Recordings (${names.length}): ${names.map(escape).join(' · ')}`] : [])
    ]
    return '<div class="cpmodal"><div class="cpmodal-card">' +
      '<div class="cpmodal-head">Some of this already exists in this project</div>' +
      `<div class="cpmodal-body">${lines.join('<br>')}<br><br>Replace makes them the versions in this file; Keep both adds them as "… (copy)".</div>` +
      // Spec §5.5's order: Replace (the default), Keep both, Cancel.
      '<div class="cpmodal-actions folderdelete">' +
      '<button class="cpmodal-save" data-import-replace="1" autofocus>Replace</button>' +
      '<button data-import-keep="1">Keep both</button>' +
      '<button data-confirm-cancel="1">Cancel</button>' +
      '</div></div></div>'
  }

  // F17: a folder that holds recordings asks which delete; folder only is the default.
  function renderFolderDeleteModal({ name, count: held } = {}) {
    const n = count(held)
    if (!n) {
      return '<div class="cpmodal"><div class="cpmodal-card">' +
        `<div class="cpmodal-head">Delete folder "${escape(name)}"?</div>` +
        '<div class="cpmodal-actions"><button data-confirm-cancel="1">Cancel</button>' +
        '<button class="cpmodal-save cpmodal-danger" data-folder-delete-only="1">Delete</button></div>' +
        '</div></div>'
    }
    return '<div class="cpmodal"><div class="cpmodal-card">' +
      `<div class="cpmodal-head">Delete "${escape(name)}"?</div>` +
      `<div class="cpmodal-body">It holds ${plural(n, 'recording')}.</div>` +
      '<div class="cpmodal-actions folderdelete">' +
      '<button class="cpmodal-save" data-folder-delete-only="1" autofocus>Delete folder only</button>' +
      `<button class="cpmodal-danger" data-folder-delete-all="1">Delete folder and its ${plural(n, 'recording')}</button>` +
      '<button data-confirm-cancel="1">Cancel</button>' +
      '</div></div></div>'
  }

  // ---- naming ----------------------------------------------------------------------------------

  // Derived from where the recording started, because that is the one thing about a flow the user does
  // not have to remember. Editable — this is a suggestion in a text field, not a decision.
  function suggestName({ startUrl, steps, now } = {}) {
    let route = 'recording'
    try {
      const segments = String(startUrl || '').split('?')[0].split('/').filter(Boolean)
      const last = segments[segments.length - 1]
      if (last && !/^https?:$/i.test(last) && !last.includes(':')) route = last
    } catch {
      // A malformed URL is not worth failing a name suggestion over.
    }
    const at = now instanceof Date ? now : new Date()
    const hh = String(at.getHours()).padStart(2, '0')
    const mm = String(at.getMinutes()).padStart(2, '0')
    return `${route} · ${plural(count(steps), 'step')} · ${hh}:${mm}`
  }

  // ---- the run report --------------------------------------------------------------------------

  const MARK = { ok: '✔', failed: '✖', pending: '⏳', skipped: '·', na: '–', unread: '?' }

  // Plan 10: why a rule checkpoint took its branch, then each check it ran. Page and API data, escaped.
  function renderRuleDetail(row) {
    const lines = [
      ...(row.status === 'na' ? ['not applicable'] : []),
      ...(row.trace || []),
      ...(row.checks || []).map((c) => `${MARK[c.status] || '·'} ${c.text}${c.reason ? ` — ${c.reason}` : ''}`)
    ]
    // Plan 11: a for-each's cards, then the items with no card and the hidden cards it skipped.
    const cards = (row.cards || []).map((c) =>
      `<span class="rep-card ${escape(c.status)}">${escape(`${MARK[c.status] || '·'} ${String(c.key || c.text || '').slice(0, 40)}  ${c.detail || ''}`)}</span>`)
    const after = []
    if (row.ignored && row.ignored.count) {
      const n = row.ignored.count
      const more = n > (row.ignored.keys || []).length ? ', …' : ''
      after.push(`${n} item${n === 1 ? '' : 's'} had no card (ignored): ${(row.ignored.keys || []).join(', ')}${more}`)
    }
    if (row.hidden) after.push(`${row.hidden} hidden card${row.hidden === 1 ? '' : 's'} skipped`)
    return lines.map((line) => `<span class="rep-trace">${escape(line)}</span>`).join('') + cards.join('') +
      after.map((line) => `<span class="rep-trace">${escape(line)}</span>`).join('')
  }

  function renderReportRow(row) {
    const bits = []
    if (row.secret) bits.push('<span class="rec-secret">····</span>')
    if (row.fragile) bits.push('<span class="rec-fragile" title="No testid or id — add one">fragile</span>')
    // Never "passed": a note nobody has judged is exactly as unknown as it looks.
    if (row.review === 'pending') bits.push('<span class="rep-review">awaiting review</span>')
    else if (row.review === 'inconclusive') bits.push('<span class="rep-review">inconclusive</span>')
    else if (row.review) bits.push(`<span class="rep-review">note ${escape(row.review)}</span>`)
    const rule = row.status === 'na' || Array.isArray(row.trace) || Array.isArray(row.checks) || Array.isArray(row.cards)
    return `<div class="row ${escape(row.status)}${rule ? ' rule' : ''}">` +
      `<span class="rep-mark">${MARK[row.status] || '·'}</span>` +
      `<span class="rep-n">${count(row.n)}</span>` +
      `<span class="rep-verb">${escape(row.verb)}</span>` +
      `<span class="rep-label">${escape(row.label)}</span>` +
      (row.via ? `<span class="rep-via">${escape(row.via)}</span>` : '') +
      (row.detail ? `<span class="rep-detail">${escape(row.detail)}</span>` : '') +
      bits.join('') +
      (row.screenshot ? `<code class="rep-shot">${escape(row.screenshot)}</code>` : '') +
      (row.imageDiff ? renderImageDiff(row.imageDiff) : '') +
      renderRuleDetail(row) +
      '</div>'
  }

  // A path, same as the screenshot line above it — not an <img>, because these are local filesystem
  // paths the extension has no way to serve back into the page. Never a pass/fail chip of its own;
  // the percentage is context for the note review, not a verdict.
  function renderImageDiff(imageDiff) {
    if (imageDiff.error) return `<code class="rep-shot rep-imgdiff-error">${escape(imageDiff.error)}</code>`
    const sizeOf = (s) => (s ? `${count(s.width)}x${count(s.height)}` : '?')
    // Same reasoning as the CLI's formatReport: a scaled comparison is less exact than a
    // pixel-for-pixel one, so it stays visible instead of quietly implied by the percentage alone.
    const sizeNote = imageDiff.scaled
      ? ` (reference ${sizeOf(imageDiff.referenceSize)} scaled to match observed ${sizeOf(imageDiff.observedSize)})`
      : ''
    return `<code class="rep-shot">${escape(imageDiff.mismatchPct)}% pixels differ${escape(sizeNote)} — ` +
      `${escape(imageDiff.reference)} · ${escape(imageDiff.diff)}</code>`
  }

  function runTally(s) {
    return [
      s.outcome === 'inconclusive' ? 'inconclusive — nothing was checked' : '',
      `${count(s.passed)} passed`,
      count(s.failed) ? `${count(s.failed)} failed` : '',
      count(s.fragile) ? `${count(s.fragile)} fragile` : '',
      count(s.review) ? `${count(s.review)} awaiting review` : '',
      count(s.notApplicable) ? `${count(s.notApplicable)} n/a` : ''
    ].filter(Boolean).join(' · ')
  }

  // The analysis block is the one piece of a run report that changes after the card first renders —
  // a click on "Why did it fail?" turns into a write-up sometime later, on the same card. Shared by
  // the inline card and the expanded view so the two never describe the button's state differently.
  function renderAnalysisBlock(report, { compact = false } = {}) {
    const runId = escape(report.runId)
    if (report.analysis && report.analysis.text) {
      return `<div class="runreport-analysis${compact ? ' compact' : ''}">` +
        `<div class="runreport-analysis-text">${escape(report.analysis.text)}</div>` +
        `<button class="runreport-analyze" data-run-analyze="${runId}">↻ Re-analyze</button>` +
        '</div>'
    }
    if ((report.summary || {}).outcome !== 'failed') return ''
    return `<div class="runreport-analysis${compact ? ' compact' : ''}">` +
      `<button class="runreport-analyze" data-run-analyze="${runId}">Why did it fail?</button>` +
      '</div>'
  }

  function renderRunReport(report) {
    if (!report) return ''
    const rows = Array.isArray(report.rows) ? report.rows : []
    const s = report.summary || {}
    const elapsed = Number.isFinite(report.ms) && report.ms !== null
      ? ` · ${(report.ms / 1000).toFixed(1)}s`
      : ''
    return '<div class="runreport">' +
      '<div class="runreport-head">' +
      `<span>▶ ${escape(report.name)}${escape(elapsed)}</span>` +
      '<span class="runreport-actions">' +
      `<button class="runreport-expand" data-run-download="${escape(report.runId)}" ` +
      'title="Download this run\'s artifact.json + screenshots (.zip). Includes the full API responses (customer data) — share it as you would the account itself">⤓</button>' +
      `<button class="runreport-expand" data-run-expand="${escape(report.runId)}" title="Open the full run detail">⤢</button>` +
      '</span>' +
      '</div>' +
      (report.aborted ? `<div class="runreport-empty">Run aborted: ${escape(report.abortReason)}</div>` : '') +
      (rows.length
        ? rows.map(renderReportRow).join('')
        : '<div class="runreport-empty">The run recorded no steps.</div>') +
      `<div class="runreport-tally">${escape(runTally(s))}</div>` +
      renderAnalysisBlock(report, { compact: true }) +
      '</div>'
  }

  // Plan 19 (ruling 16): a batch's card — its head, a line per row with that row's own ⤓ ⤢ (the same
  // buttons a single run's card has, so the same handlers open them), a failed row's first failure and
  // its Why did it fail?, and the rows Stop left unrun. Every value came through the bridge's report,
  // already redacted.
  const FOLDER_RUN_DOWNLOAD_TITLE = 'Download the whole folder run as one zip — every test\'s screen recording, calls and console; it holds customer data, so share it as you would the account'

  function renderBatchReport(batch) {
    if (!batch) return ''
    const rows = Array.isArray(batch.rows) ? batch.rows : []
    const seconds = (ms) => (Number.isFinite(ms) && ms !== null ? ` · ${(ms / 1000).toFixed(1)}s` : '')
    const outcomeMark = { passed: MARK.ok, failed: MARK.failed, aborted: MARK.failed, inconclusive: MARK.unread }
    const line = (row) => {
      const inputs = (row.inputs || []).map((i) => `${i.name} = ${i.value}`).join(' · ')
      const failed = row.outcome === 'failed' || row.outcome === 'aborted'
      // Plan 20 (ruling 17): a folder run's test names its recording, and its row when it has more than one.
      const which = batch.folder
        ? `${row.row} ${row.recording}${Number(row.recordingRows) > 1 ? ` · row ${row.recordingRow} of ${row.recordingRows}` : ''}`
        : `row ${row.row}`
      return `<div class="batchrow batchrow-${escape(row.outcome)}">` +
        '<div class="batchrow-line">' +
        `<span class="batchrow-mark">${escape(outcomeMark[row.outcome] || '·')}</span> ` +
        `<span class="batchrow-n">${escape(which)}</span>` +
        (inputs ? ` <span class="batchrow-inputs">${escape(batch.folder ? `· ${inputs}` : inputs)}</span>` : '') +
        ` <span class="batchrow-tally">${escape(`${count(row.summary && row.summary.passed)} passed${seconds(row.ms)}`)}</span>` +
        '<span class="runreport-actions">' +
        `<button class="runreport-expand" data-run-download="${escape(row.runId)}" ` +
        'title="Download this row\'s artifact.json + screenshots (.zip). Includes the full API responses (customer data) — share it as you would the account itself">⤓</button>' +
        `<button class="runreport-expand" data-run-expand="${escape(row.runId)}" title="Open this row's full run detail">⤢</button>` +
        '</span></div>' +
        (row.failure ? `<div class="batchrow-failure">${escape(`#${row.failure.n} ${row.failure.label} — ${row.failure.detail}`)}</div>` : '') +
        (!row.failure && row.abortReason ? `<div class="batchrow-failure">${escape(`aborted: ${row.abortReason}`)}</div>` : '') +
        // Plan 19 M7 (Plan 21 ruling 10): a row's finding stays on its line, with ↻ Re-analyze.
        (row.analysis && row.analysis.text
          ? renderAnalysisBlock(row, { compact: true })
          : failed ? `<div class="runreport-analysis compact"><button class="runreport-analyze" data-run-analyze="${escape(row.runId)}">Why did it fail?</button></div>` : '') +
        '</div>'
    }
    const notRun = batch.notRun && batch.notRun.rows && batch.notRun.rows.length
      ? (() => {
          const r = batch.notRun.rows
          const [one, many] = batch.folder ? ['test', 'tests'] : ['row', 'rows']
          const which = r.length === 1 ? `${one} ${r[0]}` : `${many} ${r[0]}–${r[r.length - 1]}`
          return `<div class="runreport-empty">${escape(`${which} not run (${batch.notRun.reason || 'stopped'})`)}</div>`
        })()
      : ''
    return '<div class="runreport batchreport">' +
      '<div class="runreport-head">' +
      `<span>${escape(batch.folder
        ? `▶ Folder "${batch.folder.name}" · ${batch.of} test${batch.of === 1 ? '' : 's'} · ${batch.passed} of ${batch.of} passed${seconds(batch.ms)}`
        : `▶ ${batch.name} · ${batch.of} rows · ${batch.passed} of ${batch.of} passed${seconds(batch.ms)}`)}</span>` +
      // Plan 21 (ruling 9): the whole folder run as one zip, and one question to Claude about it.
      (batch.folder
        ? '<span class="runreport-actions">' +
          `<button class="runreport-expand" data-folder-run-download="${escape(batch.batchId)}" title="${FOLDER_RUN_DOWNLOAD_TITLE}">⤓ All</button>` +
          (batch.failed > 0 ? `<button class="runreport-analyze" data-batch-analyze="${escape(batch.batchId)}">Why did these fail?</button>` : '') +
          '</span>'
        : '') +
      '</div>' +
      rows.map(line).join('') +
      notRun +
      '</div>'
  }

  // ---- the expanded run view ---------------------------------------------------------------------
  //
  // Built from the SAME redacted `report` rows the inline card and `sidekick run --report` already
  // use — never the raw artifact — so the panel never needs a redaction pass of its own. Screenshots
  // are the one exception, fetched separately as data URLs (see /api/run/shot) and passed in as
  // `shots`, keyed by step number: element text and screenshots are shown verbatim everywhere else in
  // this tool, on the same reasoning renderCheckpointModal's target text is — the point of looking at
  // one is to actually see it.

  // The extra detail the compact inline card has no room for: the checkpoint's own English
  // question and a reviewer's own comment. `recorded`/`observed` ride along in the underlying report
  // row (see replay.js's buildReport) for the CLI and for whoever judges a note, but were dropped
  // from this view on request — the note plus the automatic check description (`row.detail`, e.g.
  // `contains "Total"`) already say what was being verified, and the screenshot right below is
  // the actual evidence, so the two full-text blocks were redundant with the picture.
  function renderModalStepDetail(row) {
    const parts = []
    if (row.note) parts.push(`<b>Check:</b> ${escape(row.note)}`)
    if (row.detail) parts.push(escape(row.detail))
    if (row.reviewComment) parts.push(`<b>Reviewer note:</b> ${escape(row.reviewComment)}`)
    if (row.status === 'na' || (row.trace || []).length || (row.checks || []).length || (row.cards || []).length) parts.push(renderRuleDetail(row))
    return parts.map((p) => `<div class="runmodal-step-detail">${p}</div>`).join('')
  }

  function renderModalStep(row, shots) {
    const shot = shots && shots[String(row.n)]
    const badges = []
    if (row.secret) badges.push('<span class="rec-secret">····</span>')
    if (row.fragile) badges.push('<span class="rec-fragile" title="No testid or id — add one">fragile</span>')
    if (row.review === 'pending') badges.push('<span class="rep-review">awaiting review</span>')
    else if (row.review) badges.push(`<span class="rep-review">note ${escape(row.review)}</span>`)
    return `<div class="runmodal-step ${escape(row.status)}">` +
      '<div class="runmodal-step-head">' +
      `<span class="rep-mark">${MARK[row.status] || '·'}</span>` +
      `<span class="rep-n">#${count(row.n)}</span>` +
      `<span class="rep-verb">${escape(row.verb)}</span>` +
      `<span class="rep-label">${escape(row.label)}</span>` +
      (row.via ? `<span class="rep-via">${escape(row.via)}</span>` : '') +
      (row.ms ? `<span class="runmodal-step-ms">${count(row.ms)}ms</span>` : '') +
      badges.join('') +
      '</div>' +
      renderModalStepDetail(row) +
      (shot ? `<img class="runmodal-shot" src="${escape(shot)}" alt="step ${count(row.n)} screenshot">` : '') +
      (row.imageDiff ? `<div class="runmodal-step-detail">${renderImageDiff(row.imageDiff)}</div>` : '') +
      (row.selector ? `<div class="runmodal-step-selector">selector: ${escape(candidateLabel(row.selector))}</div>` : '') +
      '</div>'
  }

  function renderEvidenceSection(evidence) {
    const lines = (kind, entries) => (entries || []).map((e) => JSON.stringify(e)).join('\n')
    const consoleText = lines('console', evidence && evidence.console)
    const networkText = lines('network', evidence && evidence.network)
    if (!consoleText && !networkText) return ''
    return '<details class="runmodal-evidence">' +
      '<summary>Console &amp; network at the time this run failed</summary>' +
      (consoleText ? `<div class="runmodal-evidence-head">Console</div><pre>${escape(consoleText)}</pre>` : '') +
      (networkText ? `<div class="runmodal-evidence-head">Network</div><pre>${escape(networkText)}</pre>` : '') +
      '</details>'
  }

  function renderRunModal({ report, evidence, shots } = {}) {
    if (!report) return ''
    const rows = Array.isArray(report.rows) ? report.rows : []
    const elapsed = Number.isFinite(report.ms) && report.ms !== null
      ? ` · ${(report.ms / 1000).toFixed(1)}s`
      : ''
    return '<div class="runmodal">' +
      '<div class="runmodal-card">' +
      '<div class="runmodal-head">' +
      `<div class="runmodal-title">▶ ${escape(report.name)}${escape(elapsed)}</div>` +
      '<span class="runmodal-actions">' +
      `<button class="runmodal-download" data-run-download="${escape(report.runId)}" ` +
      'title="Download this run\'s artifact.json + screenshots (.zip). Includes the full API responses (customer data) — share it as you would the account itself">⤓</button>' +
      '<button class="runmodal-close" data-runmodal-close="1">✕</button>' +
      '</span>' +
      '</div>' +
      `<div class="runmodal-tally">${escape(runTally(report.summary || {}))}</div>` +
      (report.aborted ? `<div class="runmodal-tally">Run aborted: ${escape(report.abortReason)}</div>` : '') +
      '<div class="runmodal-steps">' +
      (rows.length
        ? rows.map((row) => renderModalStep(row, shots)).join('')
        : '<div class="runreport-empty">The run recorded no steps.</div>') +
      '</div>' +
      renderEvidenceSection(evidence) +
      renderAnalysisBlock(report) +
      '</div></div>'
  }

  root.DEV_CHAT_RECORD_UI = {
    renderRecordBar, renderSaveCard, renderCheckpointModal, renderCheckpointChips, renderRecordingsList, renderMoveMenu, renderFolderDeleteModal, renderImportConflictModal, suggestName,
    renderRunReport, renderBatchReport, runSummary, renderRunModal, renderPromptModal, renderConfirmModal, renderNoticeModal, renderHarModal,
    renderReferenceImageField, renderImageDiff, formatRunTime, renderFolderHistory,
    escape, checkpointAsserts, ASSERT_KINDS, ASSERT_LABELS, SCREENSHOT_MODES, SEVERITIES, renderStepRow, nounOf
  }
})(globalThis)
