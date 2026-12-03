// plugins/sidekick/bridge/replay-store.js
// The bridge's copy of the screen recording (replay spec §5.4–5.5, ruling 6). One folder per launch,
// <dir>/<recId>/: a gzipped NDJSON file per minute (each batch appended as its own gzip member, which
// gunzip reads back as one stream), every big stylesheet once as sheets/<hash>.css.gz, and index.json.
//
// It keeps about six minutes: everything from the newest full copy at or before now − 5 minutes, so a
// 5-minute export can always start from one. A run or a recording pins its start, and keeps everything
// from its last full copy until it ends and copies its window out. A 200 MB ceiling backs that up.
// What is lost — a seq that never came, a restart, the ceiling — is a gap in words (ruling 7).
'use strict'
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { STATE_DIR } = require('./state')
const { REC_ID } = require('./session-config')

const MINUTE_MS = 60000
const MAX_SHEET_TEXT_BYTES = 64 * 1024 * 1024
const MAX_AWAITED_SEQS = 1000
// Plan 15b ruling 4: the launch's fonts, so a replay shows the app's own type. Not tied to a moment: every
// window carries all of them.
const MAX_FONT_BYTES = 1024 * 1024
const MAX_FONTS_BYTES = 8 * 1024 * 1024
const MAX_FONT_URL_CHARS = 2048
const MAX_FONT_TYPE_CHARS = 100
const BAD_FONT = 'a font is { url, contentType, data }'
const HASH = /^[0-9a-f]{32}$/
const SHEET_REF = /@sheet:([0-9a-f]{32})|"_sheet":"([0-9a-f]{32})"/g
const GAP_REASONS = [
  'recorder did not start', 'panel never connected', 'missed batches', 'bridge restarted',
  'stylesheet too large', 'disk ceiling', 'before the recording',
  // Plan 17: the user turned screen recording off in the panel's Settings.
  'off in Settings'
]
// Opened by the switch and closed only by it (Plan 17 ruling 15): a batch the page flushed as it stopped
// can land after the switch, and must not end the off stretch.
const SWITCH_GAP = 'off in Settings'

const minuteOf = (ts) => Math.floor(ts / MINUTE_MS)
// Ruling 5: SHA-256 of the UTF-8 text, hex, first 32 — what the page computed.
const hashOfSheet = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 32)
const writePrivate = (file, data) => fs.writeFileSync(file, data, { mode: 0o600 })

function emptyIndex(recId) {
  return { recId, checkouts: [], minutes: {}, sheets: {}, sheetBytes: {}, gaps: [], lastEventAt: 0, docs: {}, fonts: {}, fontBytes: 0 }
}

// Plan 16a ruling 14: `blobsDir` (beside `dir`, so <state>/blobs) holds each stylesheet and font a copy uses
// once, by its hash; every run's or recording's replay/ hard-links to it instead of keeping its own copy of
// a large app's 3 MB sheet. `linkImpl` is injectable so a test can make linking fail.
function createReplayStore({
  dir = path.join(STATE_DIR, 'replay'), now = Date.now, windowMs = 5 * MINUTE_MS, maxBytes = 200 * 1024 * 1024,
  blobsDir = path.join(path.dirname(dir), 'blobs'), linkImpl = fs.linkSync
} = {}) {
  let recId = null
  let index = null
  let restartPending = false
  const pins = new Map() // key → fromTs

  const folder = () => path.join(dir, recId)
  const minuteFile = (m) => path.join(folder(), `${m}.ndjson.gz`)
  const sheetFile = (hash) => path.join(folder(), 'sheets', `${hash}.css.gz`)
  const fontFile = (hash) => path.join(folder(), 'fonts', hash)
  const saveIndex = () => writePrivate(path.join(folder(), 'index.json'), JSON.stringify(index))

  function begin(id) {
    if (!REC_ID.test(String(id))) throw new Error(`not a recording id: ${id}`)
    if (recId === id && index) return
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const name of fs.readdirSync(dir)) {
      if (name !== id) fs.rmSync(path.join(dir, name), { recursive: true, force: true })
    }
    recId = id
    pins.clear()
    restartPending = false
    index = null
    try {
      index = JSON.parse(fs.readFileSync(path.join(folder(), 'index.json'), 'utf8'))
      // This launch's folder is already here: the bridge restarted mid-launch.
      restartPending = Boolean(index.lastEventAt)
    } catch {
      index = emptyIndex(id)
      fs.mkdirSync(path.join(folder(), 'sheets'), { recursive: true, mode: 0o700 })
      saveIndex()
    }
  }

  const current = () => recId
  // The newest event time the page has sent: how a run's end knows its last batch has arrived.
  const lastEventAt = () => (index ? index.lastEventAt : 0)
  const mine = (id) => recId !== null && id === recId

  function closeOpenGaps(at) {
    for (const gap of index.gaps) if (gap.to === undefined && gap.reason !== SWITCH_GAP) gap.to = at
  }

  // Closes every open gap with this reason at `at`; how many it closed.
  function closeGaps(reason, at) {
    if (!index) return 0
    let closed = 0
    for (const gap of index.gaps) {
      if (gap.to === undefined && gap.reason === reason) { gap.to = at; closed += 1 }
    }
    if (closed) saveIndex()
    return closed
  }

  function addBatch({ recId: id, docId, seq, events, sheets = [] } = {}) {
    if (!mine(id)) return { ok: false, reason: 'not this launch\'s recording' }
    if (typeof docId !== 'string' || !docId || !Number.isInteger(seq) || seq < 0 || !Array.isArray(events) || !events.length) {
      return { ok: false, reason: 'a batch is { docId, seq, events }' }
    }
    if (!events.every((e) => e && typeof e === 'object' && Number.isFinite(e.timestamp))) return { ok: false, reason: 'every event needs a timestamp' }
    const doc = index.docs[docId] || (index.docs[docId] = { lastSeq: -1, lastAt: 0, metaAt: 0 })
    if (!Array.isArray(doc.missing)) doc.missing = []
    const first = events[0].timestamp
    if (seq <= doc.lastSeq) {
      // The worker posts every batch as its own fetch, so a big one can land after a smaller later one
      // (final review I1). A late seq the gap was waiting for is stored, and the gap shrinks or goes; a
      // seq already stored is a repeat.
      const at = doc.missing.indexOf(seq)
      if (at === -1) return { ok: true }
      doc.missing.splice(at, 1)
      index.gaps = index.gaps.filter((gap) => {
        if (!Array.isArray(gap._seqs) || gap.doc !== docId) return true
        gap._seqs = gap._seqs.filter((n) => n !== seq)
        return gap._seqs.length > 0
      })
    } else if (restartPending) {
      index.gaps.push({ from: index.lastEventAt, to: first, reason: 'bridge restarted' })
      restartPending = false
    } else if (seq > doc.lastSeq + 1) {
      const skipped = seq - doc.lastSeq - 1
      // Waited for, so a late arrival can withdraw the gap; past a thousand it is a loss, not a reordering.
      const seqs = skipped <= MAX_AWAITED_SEQS ? Array.from({ length: skipped }, (_, i) => doc.lastSeq + 1 + i) : []
      doc.missing.push(...seqs)
      index.gaps.push({ from: doc.lastAt || first, to: first, reason: 'missed batches', doc: docId, ...(seqs.length ? { _seqs: seqs } : {}) })
    }
    closeOpenGaps(first)

    const byMinute = new Map()
    for (const ev of events) {
      const m = minuteOf(ev.timestamp)
      if (!byMinute.has(m)) byMinute.set(m, [])
      byMinute.get(m).push(JSON.stringify({ doc: docId, seq, ev }))
      // A checkout starts at the Meta event rrweb emits just before its full snapshot.
      if (ev.type === 4) doc.metaAt = ev.timestamp
      if (ev.type === 2) {
        const at = doc.metaAt && ev.timestamp - doc.metaAt <= 1000 && doc.metaAt <= ev.timestamp ? doc.metaAt : ev.timestamp
        index.checkouts.push({ at, doc: docId })
      }
    }
    for (const [m, lines] of byMinute) {
      const gz = zlib.gzipSync(`${lines.join('\n')}\n`)
      fs.appendFileSync(minuteFile(m), gz, { mode: 0o600 })
      index.minutes[m] = (index.minutes[m] || 0) + gz.length
    }
    index.checkouts.sort((a, b) => a.at - b.at)
    const last = events[events.length - 1].timestamp
    for (const hash of sheets) if (HASH.test(hash)) index.sheets[hash] = Math.max(index.sheets[hash] || 0, last)
    doc.lastSeq = Math.max(doc.lastSeq, seq)
    doc.lastAt = Math.max(doc.lastAt, last)
    index.lastEventAt = Math.max(index.lastEventAt, last)
    prune()
    return { ok: true }
  }

  function knownSheets() {
    if (!recId) return []
    return Object.keys(index.sheets).filter((hash) => fs.existsSync(sheetFile(hash)))
  }

  function addSheet({ recId: id, hash, gz } = {}) {
    if (!mine(id)) return { ok: false, reason: 'not this launch\'s recording' }
    if (!HASH.test(String(hash))) return { ok: false, reason: 'a sheet hash is 32 hex characters' }
    let text
    try {
      text = zlib.gunzipSync(gz, { maxOutputLength: MAX_SHEET_TEXT_BYTES })
    } catch (err) {
      if (err && err.code === 'ERR_BUFFER_TOO_LARGE') return { ok: false, reason: 'stylesheet too large' }
      return { ok: false, reason: 'the stylesheet is not gzip' }
    }
    if (hashOfSheet(text) !== hash) return { ok: false, reason: 'the stylesheet does not match its hash' }
    if (fs.existsSync(sheetFile(hash))) return { ok: true }
    fs.mkdirSync(path.join(folder(), 'sheets'), { recursive: true, mode: 0o700 })
    writePrivate(sheetFile(hash), gz)
    // Stored before the batch that references it arrives: dated now, so pruning doesn't take it at once.
    index.sheets[hash] = Math.max(index.sheets[hash] || 0, now())
    index.sheetBytes[hash] = gz.length
    saveIndex()
    return { ok: true }
  }

  function addFont({ recId: id, url, contentType, data } = {}) {
    if (!mine(id)) return { ok: false, reason: 'not this launch\'s recording' }
    const urlOk = typeof url === 'string' && url.length <= MAX_FONT_URL_CHARS && /^https?:\/\//i.test(url)
    const typeOk = typeof contentType === 'string' && contentType.length <= MAX_FONT_TYPE_CHARS
    if (!urlOk || !typeOk || !Buffer.isBuffer(data) || !data.length) return { ok: false, reason: BAD_FONT }
    if (data.length > MAX_FONT_BYTES) return { ok: false, reason: 'font too large' }
    const hash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 32)
    if (!index.fonts) index.fonts = {}
    const stored = fs.existsSync(fontFile(hash))
    if (!stored && (index.fontBytes || 0) + data.length > MAX_FONTS_BYTES) return { ok: false, reason: 'fonts are full' }
    if (!stored) {
      fs.mkdirSync(path.join(folder(), 'fonts'), { recursive: true, mode: 0o700 })
      writePrivate(fontFile(hash), data)
      index.fontBytes = (index.fontBytes || 0) + data.length
    }
    index.fonts[url] = { hash, contentType, bytes: data.length }
    saveIndex()
    return { ok: true }
  }

  // Every font of the launch, in the order they arrived; a file that has gone missing is left out.
  function fontsOf() {
    const out = []
    for (const [url, font] of Object.entries((index && index.fonts) || {})) {
      try { out.push({ url, hash: font.hash, contentType: font.contentType, data: fs.readFileSync(fontFile(font.hash)) }) } catch { /* gone */ }
    }
    return out
  }

  function addGap({ recId: id, from, to, reason, docId, lastSeq } = {}) {
    if (!mine(id)) return { ok: false, reason: 'not this launch\'s recording' }
    if (!GAP_REASONS.includes(reason)) return { ok: false, reason: `a gap's reason is one of: ${GAP_REASONS.join(', ')}` }
    if (!Number.isFinite(from)) return { ok: false, reason: 'a gap needs from' }
    // Off twice, or a relaunch while off, still leaves one open off stretch (Review Focus 5).
    if (reason === SWITCH_GAP && !Number.isFinite(to) && index.gaps.some((g) => g.reason === SWITCH_GAP && g.to === undefined)) return { ok: true }
    const gap = { from, ...(Number.isFinite(to) ? { to } : {}), reason, ...(typeof docId === 'string' && docId ? { doc: docId } : {}) }
    index.gaps.push(gap)
    // The page let these batches go before the panel connected (ruling, Task 4): no "missed batches" too.
    if (typeof docId === 'string' && docId && Number.isInteger(lastSeq)) {
      const doc = index.docs[docId] || (index.docs[docId] = { lastSeq: -1, lastAt: 0, metaAt: 0 })
      doc.lastSeq = Math.max(doc.lastSeq, lastSeq)
      if (Number.isFinite(to)) doc.lastAt = Math.max(doc.lastAt, to)
    }
    saveIndex()
    return { ok: true }
  }

  function pin(key, fromTs) {
    pins.set(key, fromTs)
  }

  function unpin(key) {
    pins.delete(key)
  }

  const checkoutAtOrBefore = (ts) => {
    let found = null
    for (const c of index.checkouts) if (c.at <= ts) found = c
    return found
  }

  // The first minute a pin needs: that of its last full copy at or before its start, else of its start.
  function pinnedFrom() {
    let from = Infinity
    for (const fromTs of pins.values()) {
      const c = checkoutAtOrBefore(fromTs)
      from = Math.min(from, minuteOf(c ? c.at : fromTs))
    }
    return from
  }

  function dropMinute(m) {
    fs.rmSync(minuteFile(m), { force: true })
    delete index.minutes[m]
    index.checkouts = index.checkouts.filter((c) => minuteOf(c.at) !== m)
  }

  function prune() {
    if (!recId) return
    const minutes = () => Object.keys(index.minutes).map(Number).sort((a, b) => a - b)
    const cutoff = checkoutAtOrBefore(now() - windowMs)
    const pinned = pinnedFrom()
    if (cutoff) {
      const keepFrom = Math.min(minuteOf(cutoff.at), pinned)
      for (const m of minutes()) if (m < keepFrom) dropMinute(m)
    }
    const sheetTotal = () => Object.keys(index.sheets).reduce((sum, h) => sum + (index.sheetBytes[h] || 0), 0)
    const total = () => minutes().reduce((sum, m) => sum + index.minutes[m], 0) + sheetTotal()
    while (total() > maxBytes) {
      const list = minutes()
      const oldest = list[0]
      if (list.length <= 1 || oldest >= pinned) break
      dropMinute(oldest)
      index.gaps.push({ from: oldest * MINUTE_MS, to: (oldest + 1) * MINUTE_MS, reason: 'disk ceiling' })
    }
    const kept = minutes()
    const oldestKept = kept.length ? kept[0] * MINUTE_MS : now()
    for (const [hash, lastRef] of Object.entries(index.sheets)) {
      if (lastRef < oldestKept) {
        fs.rmSync(sheetFile(hash), { force: true })
        delete index.sheets[hash]
        delete index.sheetBytes[hash]
      }
    }
    saveIndex()
  }

  function readMinute(m) {
    try {
      return zlib.gunzipSync(fs.readFileSync(minuteFile(m))).toString('utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  // The stored gaps overlapping [from, to]; one still open reads as ending at `to`.
  function gapsIn(from, to) {
    const out = []
    for (const gap of index.gaps) {
      const end = gap.to === undefined ? to : gap.to
      const { _seqs, ...shown } = gap
      if (end >= from && gap.from <= to) out.push({ ...shown, to: end })
    }
    return out.sort((a, b) => a.from - b.from)
  }

  function readWindow({ fromTs, toTs }) {
    if (!recId) return { events: [], sheets: new Map(), gaps: [], startedAt: null, fonts: [] }
    const empty = { events: [], sheets: new Map(), gaps: [], startedAt: null, fonts: fontsOf() }
    // No full copy at all (a recorder that never started): the gaps are the only account of why (final review I2).
    if (!index.checkouts.length) return { ...empty, gaps: gapsIn(fromTs, toTs) }
    let start = checkoutAtOrBefore(fromTs)
    const gaps = []
    if (!start) {
      start = index.checkouts[0]
      gaps.push({ from: fromTs, to: Math.min(start.at, toTs), reason: 'before the recording' })
      if (start.at > toTs) return { ...empty, gaps }
    }
    const startAt = start.at
    // Each document's lines in the order they arrived (seq order), documents by their first event.
    const docs = new Map()
    const refs = new Set()
    for (let m = minuteOf(startAt); m <= minuteOf(toTs); m++) {
      if (index.minutes[m] === undefined) continue
      for (const line of readMinute(m)) {
        let row
        try { row = JSON.parse(line) } catch { continue }
        const ts = row.ev && row.ev.timestamp
        if (!(ts >= startAt && ts <= toTs)) continue
        if (!docs.has(row.doc)) docs.set(row.doc, [])
        docs.get(row.doc).push(row)
        for (const match of line.matchAll(SHEET_REF)) refs.add(match[1] || match[2])
      }
    }
    const ordered = [...docs.values()]
      .map((rows) => rows.sort((a, b) => a.seq - b.seq))
      .sort((a, b) => a[0].ev.timestamp - b[0].ev.timestamp)
    const events = ordered.flatMap((rows) => rows.map((r) => r.ev))
    const sheets = new Map()
    for (const hash of refs) {
      try { sheets.set(hash, fs.readFileSync(sheetFile(hash))) } catch { /* pruned or never sent: the player says so */ }
    }
    // Everything lost inside the asked-for window, including before its first full copy.
    gaps.push(...gapsIn(Math.min(fromTs, startAt), toTs))
    gaps.sort((a, b) => a.from - b.from)
    return { events, sheets, gaps, startedAt: startAt, fonts: fontsOf() }
  }

  const privateDir = (folderPath) => {
    fs.mkdirSync(folderPath, { recursive: true, mode: 0o700 })
    fs.chmodSync(folderPath, 0o700)
  }

  // A blob nothing links to any more (its runs were pruned) has a link count of 1: itself.
  function sweepBlobs() {
    let removed = 0
    for (const kind of ['sheets', 'fonts']) {
      let names = []
      try { names = fs.readdirSync(path.join(blobsDir, kind)) } catch { continue }
      for (const name of names) {
        const file = path.join(blobsDir, kind, name)
        try {
          if (fs.statSync(file).nlink === 1) { fs.unlinkSync(file); removed += 1 }
        } catch { /* gone already */ }
      }
    }
    return removed
  }

  // The blob is written once (its name is its content's hash); `dest` becomes another name for it. A
  // filesystem that can't link (another volume, no support) gets a plain copy, which readers can't tell
  // apart. `dest` is removed first: writing over an existing link would write through to the blob.
  function linkBlob(kind, name, data, dest) {
    try { fs.rmSync(dest, { force: true }) } catch { /* nothing there */ }
    try {
      privateDir(path.join(blobsDir, kind))
      const blob = path.join(blobsDir, kind, name)
      if (!fs.existsSync(blob)) writePrivate(blob, data)
      linkImpl(blob, dest)
    } catch {
      writePrivate(dest, data)
    }
  }

  function copyWindow(destDir, { fromTs, toTs }) {
    try { sweepBlobs() } catch { /* best effort */ }
    try { privateDir(blobsDir) } catch { /* linkBlob falls back to copies */ }
    const w = readWindow({ fromTs, toTs })
    const out = path.join(destDir, 'replay')
    fs.mkdirSync(path.join(out, 'sheets'), { recursive: true, mode: 0o700 })
    writePrivate(path.join(out, 'events.ndjson.gz'), zlib.gzipSync(w.events.map((e) => JSON.stringify(e)).join('\n')))
    for (const [hash, gz] of w.sheets) linkBlob('sheets', `${hash}.css.gz`, gz, path.join(out, 'sheets', `${hash}.css.gz`))
    writePrivate(path.join(out, 'gaps.json'), JSON.stringify(w.gaps))
    writePrivate(path.join(out, 'meta.json'), JSON.stringify({ startedAt: w.startedAt, endedAt: toTs }))
    if (w.fonts.length) fs.mkdirSync(path.join(out, 'fonts'), { recursive: true, mode: 0o700 })
    for (const font of w.fonts) linkBlob('fonts', font.hash, font.data, path.join(out, 'fonts', font.hash))
    writePrivate(path.join(out, 'fonts.json'), JSON.stringify(w.fonts.map(({ url, hash, contentType }) => ({ url, hash, contentType }))))
    return { events: w.events.length }
  }

  function readCopy(destDir) {
    const out = path.join(destDir, 'replay')
    let meta
    try { meta = JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8')) } catch { return null }
    const text = zlib.gunzipSync(fs.readFileSync(path.join(out, 'events.ndjson.gz'))).toString('utf8')
    const events = text ? text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const sheets = new Map()
    let names = []
    try { names = fs.readdirSync(path.join(out, 'sheets')) } catch { /* none */ }
    for (const name of names) {
      const hash = name.replace(/\.css\.gz$/, '')
      if (HASH.test(hash)) sheets.set(hash, fs.readFileSync(path.join(out, 'sheets', name)))
    }
    let gaps = []
    try { gaps = JSON.parse(fs.readFileSync(path.join(out, 'gaps.json'), 'utf8')) } catch { /* none */ }
    // A copy made before Plan 15b has no fonts.json.
    const fonts = []
    let listed = []
    try { listed = JSON.parse(fs.readFileSync(path.join(out, 'fonts.json'), 'utf8')) } catch { /* none */ }
    for (const font of Array.isArray(listed) ? listed : []) {
      if (!font || !HASH.test(String(font.hash))) continue
      try { fonts.push({ url: font.url, hash: font.hash, contentType: font.contentType, data: fs.readFileSync(path.join(out, 'fonts', font.hash)) }) } catch { /* gone */ }
    }
    return { events, sheets, gaps, startedAt: meta.startedAt, fonts }
  }

  function removeAll() {
    fs.rmSync(dir, { recursive: true, force: true })
    recId = null
    index = null
    pins.clear()
  }

  return { begin, current, lastEventAt, addBatch, knownSheets, addSheet, addFont, addGap, closeGaps, pin, unpin, prune, readWindow, copyWindow, readCopy, sweepBlobs, removeAll }
}

module.exports = { createReplayStore, hashOfSheet, GAP_REASONS, MINUTE_MS, MAX_FONT_BYTES, MAX_FONTS_BYTES }
