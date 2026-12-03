// plugins/sidekick/bridge/bundle.test.js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const har = require('./har')
const { buildBundle, readBundle, FORMAT, fontExtOf } = require('./bundle')

const { T, CSS, SHEET, fixtureInputs } = require('./fixtures/session')

test('bundle: every file of the layout, in order, with format 1', () => {
  const { buffer, manifest, filename } = buildBundle(fixtureInputs())
  assert.equal(FORMAT, 1)
  assert.match(filename, /^session-\d{8}-\d{6}\.zip$/)
  const { manifest: read, files } = readBundle(buffer)
  assert.deepEqual(read, manifest)
  assert.deepEqual([...files.keys()], [
    'summary.md', 'manifest.json', 'replay/events.json', `replay/sheets/${SHEET}.css`, 'network.har', 'console.json', 'actions.json', 'context.json'
  ])
  assert.equal(manifest.format, 1)
  assert.equal(manifest.kind, 'session')
  assert.equal(manifest.durationMs, 10000)
  assert.equal(manifest.sidekick, '0.34.0')
  assert.deepEqual(manifest.replay, { included: true, events: 7, sheets: 1, startedAt: T })
  assert.deepEqual(manifest.counts, { actions: 3, calls: 2, console: 2 })
  assert.deepEqual(manifest.gaps, [{ from: T + 4000, to: T + 6000, reason: 'missed batches', doc: 'd1' }])
  assert.deepEqual(manifest.problems.map((p) => [p.kind, p.action, p.ref]), [
    ['call', 2, { file: 'network.har', id: 'c2' }],
    ['console', 2, { file: 'console.json', id: 'k1' }]
  ])
  assert.equal(files.get(`replay/sheets/${SHEET}.css`).toString(), CSS, 'sheets are stored unzipped in the zip')
  assert.equal(JSON.parse(files.get('replay/events.json')).length, 7)
  assert.deepEqual(JSON.parse(files.get('console.json')).entries.map((e) => e.id), ['k1', 'k2'])
  assert.match(files.get('summary.md').toString(), /^# Session: Sidekick session/)
  const context = JSON.parse(files.get('context.json'))
  assert.notEqual(context.analytics.appDataLayer[0].email, 'test.user@example.com', 'context.json goes through redact()')
})

test('bundle: the HAR passes harProblems and actions.json matches its pages', () => {
  const { buffer } = buildBundle(fixtureInputs())
  const { files } = readBundle(buffer)
  const built = JSON.parse(files.get('network.har'))
  assert.deepEqual(har.harProblems(built), [])
  const actions = JSON.parse(files.get('actions.json'))
  assert.equal(actions.source, 'session')
  assert.deepEqual(actions.actions, built.log._sidekick.actions)
  assert.deepEqual(built.log.pages.slice(1).map((p) => p.id), actions.actions.map((a) => `action-${a.n}`))
})

test('bundle: no replay → replay.included false with the reason, everything else present', () => {
  const inputs = { ...fixtureInputs(), replay: null, replayReason: 'replay.enabled is false' }
  const { manifest, buffer } = buildBundle(inputs)
  assert.deepEqual(manifest.replay, { included: false, reason: 'replay.enabled is false', events: 0, sheets: 0 })
  assert.deepEqual(manifest.gaps, [])
  const { files } = readBundle(buffer)
  assert.ok(!files.has('replay/events.json'))
  for (const f of ['summary.md', 'manifest.json', 'network.har', 'console.json', 'actions.json', 'context.json']) assert.ok(files.has(f), f)
  const empty = buildBundle({ ...fixtureInputs(), replay: { events: [], sheets: new Map(), gaps: [], startedAt: null } })
  assert.deepEqual(empty.manifest.replay, { included: false, reason: 'no screen recording was captured', events: 0, sheets: 0 })
})

test('bundle: one sheet referenced by two full copies appears once', () => {
  const { buffer } = buildBundle(fixtureInputs())
  const { files } = readBundle(buffer)
  assert.equal([...files.keys()].filter((k) => k.startsWith('replay/sheets/')).length, 1)
  assert.equal((files.get('replay/events.json').toString().match(new RegExp(`@sheet:${SHEET}`, 'g')) || []).length, 2)
})

test('bundle: run and recording names; extra files come last', () => {
  const run = buildBundle({ ...fixtureInputs(), kind: 'run', name: 'run_abc_0001', extra: [{ name: 'run/artifact.json', data: '{}' }, { name: 'recording/recording.json', data: '{}' }] })
  assert.equal(run.filename, 'run_abc_0001.zip')
  assert.deepEqual([...readBundle(run.buffer).files.keys()].slice(-2), ['run/artifact.json', 'recording/recording.json'])
  assert.equal(buildBundle({ ...fixtureInputs(), kind: 'recording', name: 'add-todo' }).filename, 'add-todo.recording.zip')
})

test('bundle: no events but a gap → replay.included false, and the gap is in the manifest and summary.md', () => {
  const gap = { from: T + 100, to: T + 9000, reason: 'recorder did not start' }
  const { manifest, buffer } = buildBundle({ ...fixtureInputs(), replay: { events: [], sheets: new Map(), gaps: [gap], startedAt: null } })
  assert.equal(manifest.replay.included, false)
  assert.deepEqual(manifest.gaps, [gap])
  assert.match(readBundle(buffer).files.get('summary.md').toString(), /recorder did not start/)
})

// Plan 15b ruling 6: the launch's fonts, once per file, mapped from each URL the CSS names.
const FONT = Buffer.from('a woff2 font')
const FONT_HASH = 'f'.repeat(32)
const fontsOf = () => [
  { url: 'https://app.test/static/media/a.woff2', hash: FONT_HASH, contentType: 'font/woff2', data: FONT },
  { url: 'https://cdn.test/a.woff2?v=2', hash: FONT_HASH, contentType: 'font/woff2', data: FONT },
  { url: 'https://app.test/static/media/b.otf', hash: 'e'.repeat(32), contentType: '', data: Buffer.from('an otf') }
]

test('bundle: fonts go to replay/fonts/<hash>.<ext> once per hash, and replay/fonts.json maps each URL to its file; manifest.replay.fonts counts the URLs', () => {
  const inputs = fixtureInputs()
  const { manifest, buffer } = buildBundle({ ...inputs, replay: { ...inputs.replay, fonts: fontsOf() } })
  assert.equal(manifest.replay.fonts, 3)
  const { files } = readBundle(buffer)
  const names = [...files.keys()]
  assert.deepEqual(names.filter((n) => n.startsWith('replay/fonts/')), [`replay/fonts/${FONT_HASH}.woff2`, `replay/fonts/${'e'.repeat(32)}.otf`])
  assert.ok(names.indexOf(`replay/fonts/${FONT_HASH}.woff2`) > names.findLastIndex((n) => n.startsWith('replay/sheets/')))
  assert.ok(files.get(`replay/fonts/${FONT_HASH}.woff2`).equals(FONT))
  assert.deepEqual(JSON.parse(files.get('replay/fonts.json')), {
    fonts: [
      { url: 'https://app.test/static/media/a.woff2', file: `replay/fonts/${FONT_HASH}.woff2`, contentType: 'font/woff2' },
      { url: 'https://cdn.test/a.woff2?v=2', file: `replay/fonts/${FONT_HASH}.woff2`, contentType: 'font/woff2' },
      { url: 'https://app.test/static/media/b.otf', file: `replay/fonts/${'e'.repeat(32)}.otf`, contentType: '' }
    ]
  })
})

test('bundle: no fonts → no replay/fonts*, and no manifest.replay.fonts key; no replay → no fonts even if some were given', () => {
  const plain = buildBundle(fixtureInputs())
  assert.ok(!('fonts' in plain.manifest.replay))
  assert.ok(![...readBundle(plain.buffer).files.keys()].some((n) => n.startsWith('replay/fonts')))
  const none = buildBundle({ ...fixtureInputs(), replay: { events: [], sheets: new Map(), gaps: [], startedAt: null, fonts: fontsOf() } })
  assert.ok(!('fonts' in none.manifest.replay))
  assert.ok(![...readBundle(none.buffer).files.keys()].some((n) => n.startsWith('replay/fonts')))
})

test('fontExtOf: content type first, then the URL\'s extension, else bin', () => {
  const cases = [
    ['font/woff2', 'https://a/x', 'woff2'], ['font/woff', 'https://a/x', 'woff'], ['application/font-woff', 'https://a/x', 'woff'],
    ['font/ttf', 'https://a/x', 'ttf'], ['application/x-font-ttf', 'https://a/x', 'ttf'], ['font/otf', 'https://a/x', 'otf'],
    ['application/x-font-opentype', 'https://a/x', 'otf'], ['application/vnd.ms-fontobject', 'https://a/x', 'eot'],
    ['FONT/WOFF2; charset=binary', 'https://a/x', 'woff2'],
    ['', 'https://a/x.TTF?v=1', 'ttf'], ['application/octet-stream', 'https://a/x.eot#iefix', 'eot'],
    ['', 'https://a/x.svg', 'bin'], ['', 'not a url', 'bin']
  ]
  for (const [type, url, ext] of cases) assert.equal(fontExtOf(type, url), ext, `${type} ${url}`)
})

// Backlog S1: the export is where the replay's page URL, a tracking pixel's src and console text leave.
test('bundle: no credential leaves in any text file — the replay\'s page URL and an encoded pixel src, console text, actions, context, extras', () => {
  const JWT = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIiLCJleHAiOjF9.c2lnbmF0dXJlLXBhcnQtb25l'
  const page = `https://app.test/en/app/overview?acr_values=loa2pm#id_token=${JWT}`
  const inputs = fixtureInputs()
  const events = [
    { type: 4, timestamp: T, data: { href: page, width: 800, height: 600 } },
    { type: 2, timestamp: T + 1, data: { node: { type: 0, id: 1, childNodes: [{ type: 2, tagName: 'img', id: 2, attributes: { src: `https://pixel.example.com/action/0?ti=1&p=${encodeURIComponent(page)}` }, childNodes: [] }] } } }
  ]
  const { buffer } = buildBundle({
    ...inputs,
    replay: { ...inputs.replay, events },
    console: { entries: [{ id: 'k1', at: T, level: 'log', text: `redirect ${page}` }] },
    context: { takenAt: T, page: { url: page } },
    extra: [{ name: 'run/artifact.json', data: JSON.stringify({ url: page }) }]
  })
  const { files } = readBundle(buffer)
  for (const [name, data] of files) {
    if (/\.(css|woff2?|ttf|otf|eot|bin|png)$/.test(name)) continue
    const text = data.toString('utf8')
    assert.ok(!text.includes(JWT.slice(0, 24)), `${name} carries the JWT`)
  }
  assert.ok(files.get('replay/events.json').toString().includes('#id_token=[dropped]'))
})

// Plan 21: a folder run's zip reuses each test's entries, so bundleParts hands them over unzipped.
test('bundleParts: its entries, zipped, are buildBundle\'s bytes — a run with sheets and fonts, and a session', () => {
  const { bundleParts } = require('./bundle')
  const { buildZip } = require('./zip')
  const date = new Date(2026, 9, 26, 12, 0, 0)
  const FONT = Buffer.from('wOF2-font-bytes')
  const run = {
    ...fixtureInputs(), kind: 'run', name: 'run_abc_0001', date,
    replay: { ...fixtureInputs().replay, fonts: [{ hash: 'f'.repeat(32), url: 'https://cdn.test/a.woff2', contentType: 'font/woff2', data: FONT }] },
    extra: [{ name: 'run/artifact.json', data: '{}' }]
  }
  const session = { ...fixtureInputs(), date }
  for (const opts of [run, session]) {
    const parts = bundleParts(opts)
    const built = buildBundle(opts)
    assert.ok(buildZip(parts.entries, { date }).equals(built.buffer), opts.kind)
    assert.deepEqual(parts.manifest, built.manifest)
    assert.equal(parts.filename, built.filename)
  }
  assert.ok(bundleParts(run).entries.some((e) => e.name.startsWith('replay/fonts/')))
})

test('bundleParts: a text entry holding #id_token is already scrubbed', () => {
  const { bundleParts } = require('./bundle')
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc'
  const { entries } = bundleParts({ ...fixtureInputs(), extra: [{ name: 'run/artifact.json', data: JSON.stringify({ url: `https://a.test/#id_token=${JWT}` }) }] })
  const text = entries.find((e) => e.name === 'run/artifact.json').data.toString()
  assert.ok(!text.includes(JWT))
  assert.ok(text.includes('#id_token=[dropped]'))
})
