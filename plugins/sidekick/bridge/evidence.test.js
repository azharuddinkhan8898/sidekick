// Bundles are the only home for the heavy half of a capture, so what matters here is that they are
// written where they can be found, pruned before they grow without bound, and honest when a section
// is missing rather than rendering an empty block.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const evidence = require('./evidence')

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dev-chat-evidence-'))

const samplePayload = () => ({
  page: { url: 'http://local.todoapp.test:3000/en/app/todos/new', lang: 'en' },
  elements: [
    {
      outerHTML: '<button class="x">Choose</button>',
      styles: { display: 'flex', opacity: '0' },
      react: { props: { pinnedBoard: false, boardId: 'TASK-50' } },
      ancestors: ['div.board-grid'],
      extra: { row: { scope: 'element', redactKeys: true, value: { n: 1 } } }
    },
    { outerHTML: '<div/>', styles: { display: 'block' }, react: { props: {} } }
  ],
  runtime: {
    console: [{ level: 'error', text: 'boom' }],
    network: [{ url: '/api/v1/boards', status: 500, ok: false }],
    extra: { flags: { scope: 'page', redactKeys: false, value: { region: 'EU', raw: { enableNewTodoCard: true }, resolved: { enableNewTodoCard: true } } } }
  }
})

test('a bundle round trips', () => {
  const root = tempRoot()
  const file = evidence.write('sess1', '42-abcd', samplePayload(), { root })
  assert.ok(fs.existsSync(file))
  const back = evidence.read('sess1', '42-abcd', { root })
  assert.equal(back.page.lang, 'en')
  assert.equal(back.elements.length, 2)
})

test('a bundle is not world-readable — it holds whatever was on screen', () => {
  const root = tempRoot()
  const file = evidence.write('sess1', 'm1', samplePayload(), { root })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
})

test('reading a bundle that was never written returns null rather than throwing', () => {
  assert.equal(evidence.read('nope', 'nope', { root: tempRoot() }), null)
})

test('bundles are pruned to the retention limit, newest kept', () => {
  const root = tempRoot()
  for (let i = 1; i <= 25; i += 1) {
    evidence.write('sess1', `m${String(i).padStart(2, '0')}`, { page: { n: i } }, { root, keep: 5 })
    // Distinct mtimes: the ordering is what decides who survives.
    const file = evidence.fileFor('sess1', `m${String(i).padStart(2, '0')}`, { root })
    fs.utimesSync(file, new Date(1000 + i), new Date(1000 + i))
  }
  const kept = evidence.list('sess1', { root })
  assert.equal(kept.length, 5)
  assert.equal(kept[0].messageId, 'm25', 'newest first')
  assert.ok(!kept.some((k) => k.messageId === 'm01'))
})

test('latest resolves the most recent bundle', () => {
  const root = tempRoot()
  evidence.write('s', 'older', { page: {} }, { root })
  const f1 = evidence.fileFor('s', 'older', { root })
  fs.utimesSync(f1, new Date(1000), new Date(1000))
  evidence.write('s', 'newer', { page: {} }, { root })
  const f2 = evidence.fileFor('s', 'newer', { root })
  fs.utimesSync(f2, new Date(2000), new Date(2000))
  assert.equal(evidence.latest('s', { root }).messageId, 'newer')
})

// ---- sections ---------------------------------------------------------------------------------

test('per-element sections are addressed by 1-based index', () => {
  const payload = samplePayload()
  assert.deepEqual(evidence.section(payload, 'styles', { el: 1 }).value, { display: 'flex', opacity: '0' })
  assert.deepEqual(evidence.section(payload, 'styles', { el: 2 }).value, { display: 'block' })
  assert.equal(evidence.section(payload, 'props', { el: 1 }).value.boardId, 'TASK-50')
})

test('page-wide sections ignore the element index', () => {
  const payload = samplePayload()
  assert.equal(evidence.section(payload, 'extra:flags').value.value.region, 'EU')
  assert.equal(evidence.section(payload, 'console').value.length, 1)
})

test('a CLI-style flag name resolves to its payload key', () => {
  assert.equal(evidence.normaliseSection('--server-data'), 'serverData')
  assert.equal(evidence.normaliseSection('server-data'), 'serverData')
  assert.equal(evidence.normaliseSection('styles'), 'styles')
})

test('an unknown section names the valid ones instead of returning nothing', () => {
  const out = evidence.section(samplePayload(), 'sytles')
  assert.equal(out.ok, false)
  assert.match(out.error, /unknown section/)
  assert.match(out.error, /styles/)
})

test('a missing element and a missing bundle are reported distinctly', () => {
  const absentElement = evidence.section(samplePayload(), 'styles', { el: 9 })
  assert.equal(absentElement.ok, false)
  assert.match(absentElement.error, /no element #9/)
  assert.match(absentElement.error, /2 attached/)

  const absentBundle = evidence.section(null, 'styles')
  assert.equal(absentBundle.ok, false)
  assert.match(absentBundle.error, /no evidence bundle/)
})

test('a section that was simply not captured says so', () => {
  const out = evidence.section({ page: {}, elements: [], runtime: {} }, 'analytics')
  assert.equal(out.ok, false)
  assert.match(out.error, /nothing captured/)
})

// ---- the --all index --------------------------------------------------------------------------

test('the index is ordered by size, so the agent pulls the one section that matters', () => {
  const payload = samplePayload()
  payload.elements[0].react.props.content = { big: 'x'.repeat(4000) }
  const rows = evidence.index(payload)
  assert.equal(rows[0].key, 'props', 'the largest section should lead')
  assert.equal(rows[0].el, 1)
  assert.ok(rows.every((r, i) => i === 0 || rows[i - 1].size >= r.size))
  assert.ok(rows.some((r) => r.key === 'extra:flags' && r.el === null), 'page sections carry no element index')
})

test('the index summarises shape without printing content', () => {
  assert.equal(evidence.describe(['a', 'b']), '2 item(s)')
  assert.equal(evidence.describe({ a: 1, b: 2, c: 3 }), '3 key(s)')
  assert.equal(evidence.describe('hello'), '5 chars')
  assert.equal(evidence.describe(null), 'absent')
})

// ---- pull telemetry ---------------------------------------------------------------------------

test('pulls are logged, and the log is what retunes the always-on field list', () => {
  const root = tempRoot()
  evidence.logPull({ sessionKey: 's', messageId: 'm', section: 'styles', el: 1 }, { root })
  evidence.logPull({ sessionKey: 's', messageId: 'm', section: 'styles', el: 2 }, { root })
  evidence.logPull({ sessionKey: 's', messageId: 'm', section: 'flags', el: null }, { root })
  const stats = evidence.pullStats({ root })
  assert.equal(stats.total, 3)
  assert.deepEqual(stats.bySection, { styles: 2, flags: 1 })
})

test('an unwritable log never fails the pull it was recording', () => {
  assert.doesNotThrow(() => evidence.logPull(
    { sessionKey: 's', messageId: 'm', section: 'styles', el: 1 },
    { root: '/proc/definitely-not-writable' }
  ))
  assert.deepEqual(evidence.pullStats({ root: '/proc/definitely-not-writable' }), { total: 0, bySection: {} })
})

test('screenshotPathFor sits beside the bundle and encodes the element index', () => {
  const p = evidence.screenshotPathFor('sess', '7-abcd', 2, { root: '/tmp/ev' })
  assert.equal(p, path.join('/tmp/ev', 'sess', '7-abcd.el2.png'))
})

test('screenshotFor returns null until the file exists, then the path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devchat-shot-'))
  evidence.write('sess', '1-aaaa', { elements: [] }, { root })

  assert.equal(evidence.screenshotFor('sess', '1-aaaa', 1, { root }), null)

  const shot = evidence.screenshotPathFor('sess', '1-aaaa', 1, { root })
  fs.writeFileSync(shot, 'not-really-a-png')
  assert.equal(evidence.screenshotFor('sess', '1-aaaa', 1, { root }), shot)
})

test('pruning a bundle takes its screenshots with it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devchat-shot-'))
  evidence.write('sess', 'old', { elements: [] }, { root })
  const shot = evidence.screenshotPathFor('sess', 'old', 1, { root })
  fs.writeFileSync(shot, 'png')

  evidence.prune('sess', { root, keep: 0 })

  assert.equal(fs.existsSync(shot), false, 'orphan PNG left behind after prune')
})

test('the screenshot section is external — index never claims it lives in the bundle', () => {
  const rows = evidence.index({ elements: [{ styles: { color: 'red' } }] })
  assert.equal(rows.some((r) => r.key === 'screenshot'), false)
  assert.equal(evidence.SECTIONS.screenshot.external, true)
})

// A lost recording and a quiet page produce the same empty section. Telling the agent the wrong one
// is worse than telling it nothing: it will state as fact that the page made no requests.
test('a section lost to a failed handshake says so instead of "nothing captured"', () => {
  const out = evidence.section({ runtime: { status: 'unavailable' } }, 'network')

  assert.equal(out.ok, false)
  assert.match(out.error, /never answered/)
  assert.match(out.error, /NOT evidence that the page was quiet/)
  assert.doesNotMatch(out.error, /^nothing captured/,
    'the old wording is the bug — it reads as a verdict about the page')
})

test('a genuinely quiet page still reads as nothing captured', () => {
  const out = evidence.section({ runtime: { status: 'ok', console: [] } }, 'analytics')

  assert.equal(out.ok, false)
  assert.match(out.error, /nothing captured for "analytics"/,
    'when the recorder answered, absence really does mean the page had none')
})

test('a late install warns that the early part of the session is missing', () => {
  const out = evidence.section({ runtime: { status: 'recovered' } }, 'console')

  assert.match(out.error, /re-injected mid-session/)
})

test('only recorder-sourced sections blame the recorder', () => {
  // probe contributions and contexts come from probe.js on a different handshake, so a runtime failure says
  // nothing about them — blaming it there would send the agent chasing the wrong thing.
  const payload = { runtime: { status: 'unavailable' } }

  assert.match(evidence.section(payload, 'extra:flags').error, /no extra "flags"/)
  assert.match(evidence.section(payload, 'contexts').error, /^nothing captured/)
  assert.match(evidence.section(payload, 'storage').error, /never answered/)
})

test('extra sections: page scope from the runtime, element scope from the element, unknown ones named', () => {
  const payload = samplePayload()
  assert.equal(evidence.section(payload, 'extra:row', { el: 1 }).value.value.n, 1)
  assert.equal(evidence.section(payload, 'extra:row', { el: 1 }).el, 1)
  assert.match(evidence.section(payload, 'extra:nope').error, /no extra "nope".*captured: flags, row/)
  assert.ok(evidence.index(payload).some((r) => r.key === 'extra:row' && r.el === 1))
})

test('flags is no longer a core section — it is a project contribution now', () => {
  assert.match(evidence.section(samplePayload(), 'flags').error, /unknown section "flags"/)
})
