// plugins/sidekick/bridge/bundle.js
// One export zip for a run, a recording and the session (replay spec §7.1): what Plan 15's player and
// Plan 16's `investigate` read. The callers gather the pieces (the HAR, the console, the replay window,
// the context); this lays them out the same way for all three, with one problem list (bundle-problems)
// and the brief any AI can read (bundle-summary).
'use strict'
const zlib = require('zlib')
const { buildZip, readZip } = require('./zip')
const har = require('./har')
const { redact } = require('./redact')
const { problemsOf } = require('./bundle-problems')
const { summaryOf } = require('./bundle-summary')
const { dropCredentials } = require('./credentials')

const FORMAT = 1
// Ruling 15: what an import or a test reads back. A large app's 38 MB stylesheet plus 20 minutes of events.
const MAX_UNZIPPED_BYTES = 256 * 1024 * 1024
const MAX_ENTRIES = 1024
const CONTEXT_DEPTH = 12
const json = (value) => `${JSON.stringify(value, null, 2)}\n`

// Plan 15b ruling 6: a font file's extension, from its content type, else its URL, else `bin`.
const EXT_OF_TYPE = {
  'font/woff2': 'woff2',
  'font/woff': 'woff',
  'application/font-woff': 'woff',
  'font/ttf': 'ttf',
  'application/x-font-ttf': 'ttf',
  'font/otf': 'otf',
  'application/x-font-opentype': 'otf',
  'application/vnd.ms-fontobject': 'eot'
}
const FONT_EXT = /\.(woff2|woff|ttf|otf|eot)$/i

function fontExtOf(contentType, url) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase()
  if (EXT_OF_TYPE[type]) return EXT_OF_TYPE[type]
  try {
    const m = FONT_EXT.exec(new URL(String(url)).pathname)
    if (m) return m[1].toLowerCase()
  } catch { /* not a URL */ }
  return 'bin'
}

// One file per distinct font, and the URL → file map the player rewrites the CSS with.
function fontEntries(fonts) {
  const files = new Map()
  const listed = []
  for (const font of fonts) {
    if (!files.has(font.hash)) files.set(font.hash, { name: `replay/fonts/${font.hash}.${fontExtOf(font.contentType, font.url)}`, data: font.data })
    listed.push({ url: font.url, file: files.get(font.hash).name, contentType: font.contentType })
  }
  return [...files.values(), ...(listed.length ? [{ name: 'replay/fonts.json', data: json({ fonts: listed }) }] : [])]
}

// Backlog S1: an export leaves the machine, so no text file in it carries a credential: the replay's page URL
// (a sign-in redirect's #id_token=…), a tracking pixel's src, console text, a run artifact. Stylesheets and
// fonts are left alone (CSS, and binary).
const TEXT_FILE = /\.(json|md|har|txt|ndjson|ts|js)$/i

function scrubEntry(entry) {
  if (!TEXT_FILE.test(entry.name)) return entry
  const text = Buffer.isBuffer(entry.data) ? entry.data.toString('utf8') : String(entry.data)
  const clean = dropCredentials(text)
  return clean === text ? entry : { ...entry, data: clean }
}

function filenameOf(kind, name, endedAt) {
  if (kind === 'run') return `${name || 'run'}.zip`
  if (kind === 'recording') return `${name || 'recording'}.recording.zip`
  return `${kind}-${har.stamp(endedAt)}.zip`
}

// Plan 21: the entries before zipping, each already scrubbed, so a folder run's zip reuses them as they are.
function bundleParts({
  kind, title = '', env = '', origin = '', user = '', startedAt, endedAt, version = '', app = null,
  har: built, actions, steps = [], console: consoleLog = { entries: [] }, context = null, replay = null,
  replayReason = '', extra = [], name = '', consoleSource = ''
}) {
  const harDoc = built || har.toHar([], { version, title })
  const actionList = actions || (harDoc.log._sidekick && harDoc.log._sidekick.actions) || []
  const consoleEntries = (consoleLog && consoleLog.entries) || []
  const { problems, dropped } = problemsOf({ actions: actionList, steps, console: consoleEntries, har: harDoc })
  const events = (replay && replay.events) || []
  const included = events.length > 0
  const sheets = included ? replay.sheets || new Map() : new Map()
  const fonts = included && Array.isArray(replay.fonts) ? replay.fonts : []
  const manifest = {
    format: FORMAT, kind, title, env, origin, user, startedAt, endedAt,
    durationMs: Number.isFinite(startedAt) && Number.isFinite(endedAt) ? endedAt - startedAt : null,
    sidekick: version, app: app || null,
    replay: included
      ? { included: true, events: events.length, sheets: sheets.size, startedAt: replay.startedAt, ...(fonts.length ? { fonts: fonts.length } : {}) }
      : { included: false, reason: replayReason || 'no screen recording was captured', events: 0, sheets: 0 },
    problems, ...(dropped ? { problemsDropped: dropped } : {}),
    gaps: (replay && replay.gaps) || [],
    counts: { actions: actionList.length, calls: harDoc.log.entries.length, console: consoleEntries.length },
    // Plan 16a: 'page' when a run from before Plan 14 had only the page's console tail.
    ...(consoleSource ? { consoleSource } : {})
  }
  const summary = summaryOf({ manifest, actions: actionList, har: harDoc, console: consoleEntries, steps })
  const source = (actionList[0] && actionList[0].source) || kind
  const entries = [
    { name: 'summary.md', data: summary },
    { name: 'manifest.json', data: json(manifest) },
    ...(included
      ? [
          { name: 'replay/events.json', data: JSON.stringify(events) },
          ...[...sheets].map(([hash, gz]) => ({ name: `replay/sheets/${hash}.css`, data: zlib.gunzipSync(gz) })),
          ...fontEntries(fonts)
        ]
      : []),
    { name: 'network.har', data: json(harDoc) },
    { name: 'console.json', data: json({ entries: consoleEntries, ...(consoleLog && consoleLog.dropped ? { dropped: consoleLog.dropped } : {}) }) },
    { name: 'actions.json', data: json({ source, actions: actionList }) },
    // Ruling 9: the page snapshot is the one piece not filtered at capture, so redact() runs here.
    ...(context ? [{ name: 'context.json', data: json(redact(context, { depth: CONTEXT_DEPTH })) }] : []),
    ...(extra || [])
  ]
  return { entries: entries.map(scrubEntry), manifest, filename: filenameOf(kind, name, endedAt) }
}

// `date` (optional) stamps the zip's entries; absent, they read now.
function buildBundle(opts) {
  const { entries, manifest, filename } = bundleParts(opts)
  return { buffer: buildZip(entries, { date: opts && opts.date }), manifest, filename }
}

function readBundle(buffer) {
  const files = readZip(buffer, { maxBytes: MAX_UNZIPPED_BYTES, maxEntries: MAX_ENTRIES })
  if (!files.has('manifest.json')) throw new Error('not a Sidekick export (no manifest.json)')
  return { manifest: JSON.parse(files.get('manifest.json').toString('utf8')), files }
}

module.exports = { buildBundle, bundleParts, readBundle, scrubEntry, fontExtOf, FORMAT, MAX_UNZIPPED_BYTES, MAX_ENTRIES }
