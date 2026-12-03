import { describe, expect, test, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { ExportError, loadExport, parseExport } from './load'
import { unzip } from './unzip'
import { fixture, sessionZip } from '../test/fixtures'

const T = 1792490400000
const SESSION = sessionZip()
const RUN = fixture('run.zip')
const NO_REPLAY = fixture('no-replay.zip')
const zip = (files) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v])))
const fromFiles = (bytes, edit = {}) => {
  const files = unzip(bytes)
  for (const [name, value] of Object.entries(edit)) {
    if (value === null) files.delete(name)
    else files.set(name, strToU8(value))
  }
  return files
}
const message = (fn) => { try { fn(); return null } catch (err) { expect(err).toBeInstanceOf(ExportError); return err.message } }

// Every central-directory entry claims `size` uncompressed bytes (a zip bomb by declared size).
function declareSize(bytes, size) {
  const out = bytes.slice()
  const view = new DataView(out.buffer)
  for (let i = 0; i + 4 <= out.length; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, size, true)
  return out
}

describe('load', () => {
  test('load: the session fixture → kind session, 7 events from 1792490400000 to 1792490409500, 2 problems, 2 console entries, 3 actions, a HAR with 2 entries, summary.md text', () => {
    const exp = parseExport(unzip(SESSION), 'session')
    expect(exp.name).toBe('session')
    expect(exp.manifest.kind).toBe('session')
    expect(exp.replay.events).toHaveLength(7)
    expect([exp.replay.firstTs, exp.replay.lastTs]).toEqual([T, T + 9500])
    expect(exp.manifest.problems.map((p) => p.id)).toEqual(['p1', 'p2'])
    expect(exp.console).toHaveLength(2)
    expect(exp.actions).toHaveLength(3)
    expect(exp.har.log.entries).toHaveLength(2)
    expect(exp.harBytes).toBeInstanceOf(Uint8Array)
    expect(exp.summary).toMatch(/^# Session: Sidekick session/)
    expect(exp.notes).toEqual([])
  })

  test('load: the run fixture → steps from run/artifact.json and outcome "failed"', () => {
    const exp = parseExport(unzip(RUN), 'run_fixture_0001')
    expect(exp.outcome).toBe('failed')
    expect(exp.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'ok', 'failed', 'skipped'])
  })

  test('load: no-replay → replay null, replayNote "No screen recording in this export: saved before screen recording."', () => {
    const exp = parseExport(unzip(NO_REPLAY), 'no-replay')
    expect(exp.replay).toBeNull()
    expect(exp.replayNote).toBe('No screen recording in this export: saved before screen recording.')
    expect(exp.console).toHaveLength(2)
  })

  test("load: not a zip → \"This file isn't a zip, so it can't be a Sidekick export.\"", () => {
    expect(message(() => unzip(strToU8('hello, not a zip')))).toBe("This file isn't a zip, so it can't be a Sidekick export.")
  })

  test('load: a pre-0.34 run zip → its sentence', () => {
    expect(message(() => parseExport(unzip(zip({ 'artifact.json': '{}', 'network.har': '{}' })), 'old')))
      .toBe('This is a run zip from before Sidekick 0.34: download the run again from Sidekick to open it here.')
  })

  test('load: a recording file (a lean zip, or its .json) says what it is; a folder zip too (spec §5.5)', () => {
    const RECORDING = "This is a recording, not an export: run it in Sidekick and open the run's zip."
    expect(message(() => parseExport(unzip(zip({ 'recording.json': '{"format":"sidekick-recording","version":1,"name":"x","steps":[]}', 'images/1.png': new Uint8Array([1, 2]) })), 'x'))).toBe(RECORDING)
    expect(message(() => unzip(strToU8('{"format":"sidekick-recording","version":1,"name":"x","steps":[]}')))).toBe(RECORDING)
    expect(message(() => unzip(strToU8('  \n{"format":"sidekick-recording","version":2,"name":"x","steps":[]}')))).toBe(RECORDING)
    expect(message(() => parseExport(unzip(zip({ 'folder.json': '{"format":"sidekick-folder","version":1}', 'recordings/01-a/recording.json': '{}' })), 'x')))
      .toBe('This is a folder of recordings, not an export: import it in Sidekick.')
    expect(message(() => unzip(strToU8('{"format":"something-else"}')))).toBe("This file isn't a zip, so it can't be a Sidekick export.")
  })

  test('load: no manifest.json → its sentence', () => {
    expect(message(() => parseExport(unzip(zip({ 'hello.txt': 'hi' })), 'x')))
      .toBe("This zip isn't a Sidekick export: it has no manifest.json.")
  })

  test("load: an unreadable manifest, or a format that isn't a positive integer → the damaged sentence", () => {
    const damaged = "This export's manifest.json can't be read, so the export may be damaged."
    expect(message(() => parseExport(fromFiles(SESSION, { 'manifest.json': '{nope' }), 'x'))).toBe(damaged)
    expect(message(() => parseExport(fromFiles(SESSION, { 'manifest.json': '{"format":"1"}' }), 'x'))).toBe(damaged)
    expect(message(() => parseExport(fromFiles(SESSION, { 'manifest.json': '{"format":0}' }), 'x'))).toBe(damaged)
  })

  test('load: format 2 → the newer-player sentence', () => {
    expect(message(() => parseExport(fromFiles(SESSION, { 'manifest.json': '{"format":2,"kind":"session"}' }), 'x')))
      .toBe("This export needs a newer player (it's format 2; this player reads formats 1 and 2).")
  })

  // Plan 21 ruling 12: a folder run is probed by its root manifest before anything else is unpacked.
  test('loadExport: a folder-run zip opens as a folder run; a root format 2 of another kind, or 3, needs a newer player', async () => {
    const file = (bytes, name) => ({ kind: 'file', file: new File([bytes], name) })
    const run = await loadExport(file(fixture('folder-run.zip'), 'folder-run.zip'))
    expect(run.kind).toBe('folder-run')
    expect(run.name).toBe('folder-run')
    await expect(loadExport(file(zip({ 'manifest.json': '{"format":2,"kind":"run"}' }), 'x.zip')))
      .rejects.toThrow("This export needs a newer player (it's format 2; this player reads formats 1 and 2).")
    await expect(loadExport(file(zip({ 'manifest.json': '{"format":3,"kind":"folder-run","tests":[]}' }), 'x.zip')))
      .rejects.toThrow("This export needs a newer player (it's format 3; this player reads formats 1 and 2).")
    const single = await loadExport(file(RUN, 'run.zip'))
    expect(single.manifest.kind).toBe('run')
    expect(single.kind).toBeUndefined()
  })

  test('load: entries that declare 300 MB, or more than 1,024 files → the limits sentence', () => {
    const limits = 'This export unpacks to more than 256 MB or 1,024 files, which the player won\'t open.'
    expect(message(() => unzip(declareSize(zip({ 'manifest.json': '{}' }), 300 * 1024 * 1024)))).toBe(limits)
    const many = Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`f${i}.txt`, 'x']))
    expect(message(() => unzip(zip(many)))).toBe(limits)
  })

  test("load: events.json that isn't an array → replay null with \"The screen recording in this export can't be read.\" and the rest loads", () => {
    const exp = parseExport(fromFiles(SESSION, { 'replay/events.json': '{}' }), 'x')
    expect(exp.replay).toBeNull()
    expect(exp.replayNote).toBe("The screen recording in this export can't be read.")
    expect(exp.console).toHaveLength(2)
    const noSnapshot = parseExport(fromFiles(SESSION, { 'replay/events.json': '[{"type":3,"timestamp":1,"data":{}}]' }), 'x')
    expect(noSnapshot.replayNote).toBe("The screen recording in this export can't be read.")
  })

  test('load: an export with 150,000 replay events opens, with its first and last times (review I3)', () => {
    const events = [{ type: 4, timestamp: T, data: { href: 'http://x.test/', width: 800, height: 600 } }, { type: 2, timestamp: T + 1, data: { node: { type: 0, id: 1, childNodes: [] } } }]
    for (let i = 0; i < 150000; i++) events.push({ type: 3, timestamp: T + 2 + i, data: { source: 1, positions: [] } })
    const exp = parseExport(fromFiles(SESSION, { 'replay/events.json': JSON.stringify(events) }), 'big')
    expect([exp.replay.firstTs, exp.replay.lastTs]).toEqual([T, T + 150001])
  })

  test('load: console.json unreadable → console [] and a note naming console.json', () => {
    const exp = parseExport(fromFiles(SESSION, { 'console.json': 'not json' }), 'x')
    expect(exp.console).toEqual([])
    expect(exp.notes).toEqual(["console.json can't be read."])
    expect(exp.har.log.entries).toHaveLength(2)
  })

  test('load: a file source opens; a url source throws "Opening a link isn\'t available yet."', async () => {
    const exp = await loadExport({ kind: 'file', file: new File([SESSION], 'session.zip') })
    expect(exp.name).toBe('session')
    await expect(loadExport({ kind: 'url', url: 'https://example.test/x.zip' })).rejects.toThrow("Opening a link isn't available yet.")
  })

  // Plan 15b ruling 7: the export's fonts become blob: URLs in the restored CSS, revoked on release().
  test('parseExport: a zip with fonts rewrites the restored sheet text and an inline _cssText to the fake blob URLs; fonts counts them; release() revokes each made URL once', () => {
    const H = 'c'.repeat(32)
    const FONT = 'https://app.test/static/media/a.woff2'
    const el = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, tagName, attributes, id, childNodes })
    const events = [
      { type: 4, timestamp: T, data: { href: 'https://app.test/', width: 800, height: 600 } },
      { type: 2, timestamp: T + 1, data: { node: { type: 0, id: 1, childNodes: [el(2, 'html', {}, [el(3, 'head', {}, [
        el(4, 'style', { _cssText: `@sheet:${H}` }),
        el(5, 'style', { _cssText: '@font-face{font-family:i;src:url(/static/media/a.woff2)}' })
      ])])] } } }
    ]
    const manifest = { format: 1, kind: 'session', title: 's', origin: 'https://app.test', startedAt: T, endedAt: T + 10, replay: { included: true, events: 2, sheets: 1, startedAt: T, fonts: 1 }, problems: [], gaps: [] }
    const files = unzip(zip({
      'manifest.json': JSON.stringify(manifest), 'summary.md': '# s', 'network.har': JSON.stringify({ log: { entries: [] } }),
      'console.json': '{"entries":[]}', 'actions.json': '{"actions":[]}', 'replay/events.json': JSON.stringify(events),
      [`replay/sheets/${H}.css`]: `@font-face{font-family:s;src:url("${FONT}") format("woff2")}`,
      'replay/fonts/f.woff2': 'font bytes',
      'replay/fonts.json': JSON.stringify({ fonts: [{ url: FONT, file: 'replay/fonts/f.woff2', contentType: 'font/woff2' }] })
    }))
    const exp = parseExport(files, 's', { makeFontUrl: (bytes, type) => `blob:fake/${type}/${bytes.length}` })
    const [restored, inline] = exp.replay.events[1].data.node.childNodes[0].childNodes[0].childNodes
    expect(restored.attributes._cssText).toBe('@font-face{font-family:s;src:url("blob:fake/font/woff2/10") format("woff2")}')
    expect(inline.attributes._cssText).toBe('@font-face{font-family:i;src:url("blob:fake/font/woff2/10")}')
    expect(exp.replay.sheets).toEqual([restored.attributes._cssText])
    expect(exp.fonts).toBe(1)
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    exp.release()
    exp.release()
    expect(revoke.mock.calls).toEqual([['blob:fake/font/woff2/10']])
    revoke.mockRestore()
  })

  test('parseExport: no fonts → fonts 0, CSS untouched, and release() is safe', () => {
    const exp = parseExport(unzip(SESSION), 'session')
    expect(exp.fonts).toBe(0)
    expect(() => exp.release()).not.toThrow()
    expect(parseExport(unzip(NO_REPLAY), 'no-replay').fonts).toBe(0)
  })
})
