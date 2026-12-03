// plugins/sidekick/extension/manifest.test.js
// The panel is assembled out of eight sibling files that talk to each other through globals, and the
// manifest's `js` array is the only thing that decides whether they exist and in what order.
//
// The failure mode this pins is total and silent from the code's point of view: panel.js reads
// `globalThis.DEV_CHAT_PENDING` at render time, so a module added to the directory but not to the
// manifest — or listed *after* panel.js — throws on the first render and takes the entire panel with
// it. Nothing in any other test would notice: every one of those modules passes its own unit tests in
// isolation, precisely because they are pure. Only the wiring is broken, and only in a browser.
//
// Deliberately generic rather than a check for one filename. The next module split out of panel.js
// gets this guard for free, which is the point — the ordering rule is what matters, not the roster.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'))

// The isolated world is the one with no explicit `world` — MV3's default, and where the panel lives
// because it is the only world with `chrome.runtime`.
const isolated = manifest.content_scripts.find((cs) => !cs.world)
const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8')

// `root.X =`, `globalThis.X =` and `g.X =` are all in use across these files — the IIFEs name their
// global parameter differently. Match any single-identifier receiver rather than pinning the spelling.
const ASSIGNS = /(?:^|[^\w.])[A-Za-z_$][\w$]*\.((?:DEV_CHAT_[A-Z0-9_]+)|devChat[A-Za-z0-9_]*)\s*=[^=]/g
const CONSUMES = /globalThis\.((?:DEV_CHAT_[A-Z0-9_]+)|devChat[A-Za-z0-9_]*)/g

const matches = (src, re) => [...src.matchAll(new RegExp(re.source, 'g'))].map((m) => m[1])

describe('the isolated-world content script list', () => {
  test('every file it declares exists on disk', () => {
    assert.ok(isolated, 'no isolated-world content script entry in the manifest')
    for (const file of isolated.js) {
      assert.ok(fs.existsSync(path.join(__dirname, file)), `manifest declares ${file}, which is missing`)
    }
  })

  test('session-actions.js loads after record.js and before panel.js (Plan 13)', () => {
    const order = isolated.js
    assert.ok(order.indexOf('record.js') >= 0 && order.indexOf('record.js') < order.indexOf('session-actions.js'))
    assert.ok(order.indexOf('session-actions.js') < order.indexOf('panel.js'))
  })

  test('panel.js is last — it is the consumer, everything else is a provider', () => {
    assert.equal(isolated.js[isolated.js.length - 1], 'panel.js',
      'anything listed after panel.js has not run by the time panel.js reads its global')
  })

  test('every global panel.js reads is provided by a file declared before it', () => {
    const order = isolated.js
    const panelIndex = order.indexOf('panel.js')

    // Which file supplies which global, taken from the sources rather than a hand-kept list.
    const providerOf = new Map()
    order.forEach((file, index) => {
      if (file === 'panel.js' || file.startsWith('vendor/')) return
      for (const name of matches(read(file), ASSIGNS)) {
        if (!providerOf.has(name)) providerOf.set(name, { file, index })
      }
    })

    const consumed = [...new Set(matches(read('panel.js'), CONSUMES))]
    assert.ok(consumed.length >= 5, `expected panel.js to consume several globals, found ${consumed.length}`)

    for (const name of consumed) {
      const provider = providerOf.get(name)
      assert.ok(provider,
        `panel.js reads globalThis.${name}, but no file in the manifest's isolated list assigns it — ` +
        'a module was split out of panel.js and never declared, so the panel dies on first render')
      assert.ok(provider.index < panelIndex,
        `${provider.file} provides ${name} but is listed after panel.js`)
    }
  })

  // Not an ordering rule but the same class of mistake: a module that exists, is unit-tested, and is
  // simply never loaded. Every sibling in this directory is either declared or is a test/vendor file.
  test('no non-test module in this directory is left undeclared', () => {
    const declared = new Set(manifest.content_scripts.flatMap((cs) => cs.js))
    declared.add('sw.js') // declared as the service worker instead
    // Scripts the worker pulls in with importScripts are declared there, not in content_scripts.
    for (const m of read('sw.js').matchAll(/importScripts\(\s*'([^']+)'\s*\)/g)) declared.add(m[1])
    const orphans = fs.readdirSync(__dirname).filter((f) => (
      f.endsWith('.js') && !f.endsWith('.test.js') && !declared.has(f)
    ))
    assert.deepEqual(orphans, [],
      `these modules are never loaded by the extension: ${orphans.join(', ')}`)
  })

  test('the version is bumped past the build that had no pending tag', () => {
    // The manifest version is how you tell which build a browser actually loaded — the profile caches
    // an unpacked extension for its whole life, so "I changed it and nothing happened" is routine.
    const [major, minor] = manifest.version.split('.').map(Number)
    assert.ok(major > 0 || minor >= 10, `unexpected version ${manifest.version}`)
  })

  test('the recording scripts are registered in the isolated world, before panel.js', () => {
    // panel.js reads DEV_CHAT_RECORD, DEV_CHAT_RECORD_UI and DEV_CHAT_SELECTORS off the shared global at
    // module scope, so a file listed after it would be undefined when the panel wires its buttons.
    const order = isolated.js
    for (const file of ['selectors.js', 'record-ui.js', 'record.js']) {
      assert.ok(order.includes(file), `manifest does not load ${file} — the feature is dead in the browser`)
      assert.ok(
        order.indexOf(file) < order.indexOf('panel.js'),
        `${file} must load before panel.js`
      )
    }
  })

  test('Plan 10: the variable and rule renderers load before panel.js', () => {
    const isolated = manifest.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js
    for (const file of ['variable-ui.js', 'checkpoint-ui.js']) {
      assert.ok(isolated.includes(file), `${file} is not registered`)
      assert.ok(isolated.indexOf(file) < isolated.indexOf('panel.js'), `${file} must load before panel.js`)
    }
  })

  test('Plan 11: list-detect.js loads after selectors.js and before panel.js, and the version is 0.34.0 (Plan 21)', () => {
    const isolated = manifest.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js
    assert.ok(isolated.includes('list-detect.js'), 'list-detect.js is not registered')
    assert.ok(isolated.indexOf('selectors.js') < isolated.indexOf('list-detect.js'), 'list-detect.js reuses selectors.js')
    assert.ok(isolated.indexOf('list-detect.js') < isolated.indexOf('panel.js'), 'list-detect.js must load before panel.js')
    assert.equal(manifest.version, '0.34.0')
  })

  test('Plan 18: input-ui.js loads after list-detect.js, record-ui.js and checkpoint-ui.js, and before panel.js', () => {
    const isolated = manifest.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js
    assert.ok(isolated.includes('input-ui.js'), 'input-ui.js is not registered')
    for (const before of ['list-detect.js', 'record-ui.js', 'checkpoint-ui.js']) {
      assert.ok(isolated.indexOf(before) < isolated.indexOf('input-ui.js'), `input-ui.js uses ${before}`)
    }
    assert.ok(isolated.indexOf('input-ui.js') < isolated.indexOf('panel.js'), 'input-ui.js must load before panel.js')
  })

  test('Plan 19: rows-text.js loads after input-ui.js and before record.js and panel.js', () => {
    const isolated = manifest.content_scripts.find((entry) => !entry.world && entry.js.includes('panel.js')).js
    assert.ok(isolated.includes('rows-text.js'), 'rows-text.js is not registered')
    assert.ok(isolated.indexOf('input-ui.js') < isolated.indexOf('rows-text.js'))
    assert.ok(isolated.indexOf('rows-text.js') < isolated.indexOf('record.js'))
    assert.ok(isolated.indexOf('rows-text.js') < isolated.indexOf('panel.js'))
  })

  test('every registered content script exists on disk', () => {
    // A typo here fails silently in Chrome: the extension loads, the file does not, and the panel throws
    // a ReferenceError nobody sees.
    for (const entry of manifest.content_scripts) {
      for (const file of entry.js) {
        assert.ok(fs.existsSync(path.join(__dirname, file)), `manifest lists a missing file: ${file}`)
      }
    }
  })
})

// plain() is how every page-side poster makes a page-owned value safe to postMessage. Whatever file
// posts one must load after it, in the same world — MAIN and isolated cannot see each other's globals.
describe('the shared serialiser', () => {
  test('plain.js loads before every file that posts page-owned values, in that file\'s entry', () => {
    for (const consumer of ['runtime.js', 'probe.js', 'router.js']) {
      const entry = manifest.content_scripts.find((cs) => cs.js.includes(consumer))
      const at = entry.js.indexOf('plain.js')
      assert.ok(at !== -1 && at < entry.js.indexOf(consumer), `plain.js must load before ${consumer} in its entry`)
    }
  })

  test("the worker's recorder recovery injects what runtime.js needs, in load order", () => {
    const listed = read('sw.js').match(/files:\s*\[([^\]]*)\]/)
    assert.ok(listed, 'could not find the inject-runtime files list in sw.js')
    const files = listed[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
    assert.deepEqual(files, ['session-config.js', 'plain.js', 'runtime.js'])
  })
})

// Both worlds read the session's page values, and neither can see the other's globals — so the file
// that sets them leads both entries.
describe('session config', () => {
  test('session-config.js is first in the MAIN document_start entry and in the isolated entry', () => {
    const start = manifest.content_scripts.find((cs) => cs.world === 'MAIN' && cs.run_at === 'document_start')
    assert.equal(start.js[0], 'session-config.js')
    assert.equal(isolated.js[0], 'session-config.js')
  })
})

// Session replay (Plan 14): the recorder runs in the page's own world, so rrweb's prototype wrappers are the
// page's, and only in the top frame. Each file needs the one before it.
describe('the screen recorder', () => {
  test('the replay entry is MAIN world at document_start, rrweb before replay-rules before replay-record, and never in iframes', () => {
    const entry = manifest.content_scripts.find((cs) => cs.js.includes('replay-record.js'))
    assert.ok(entry, 'replay-record.js is not registered')
    assert.equal(entry.world, 'MAIN')
    assert.equal(entry.run_at, 'document_start')
    assert.equal(entry.all_frames, false)
    assert.deepEqual(entry.js, ['session-config.js', 'vendor/rrweb-record.min.js', 'replay-rules.js', 'replay-record.js'])
  })

  // Chrome injects a file once per frame and run_at, in the first entry's world (probe, Plan 14 Task 4):
  // listed in a MAIN and an isolated entry at the same run_at, the second world never gets it. plain.js
  // already is (document_idle: probe.js's MAIN entry and the isolated one), so the isolated world has no
  // DEV_CHAT_PLAIN and router.js falls back to raw values — a known bug in the Backlog, pinned here so a
  // new collision fails.
  test('no file is listed in a MAIN and an isolated entry with the same run_at (Chrome injects it once, in the first)', () => {
    const seen = new Map()
    const collisions = []
    for (const cs of manifest.content_scripts) {
      for (const file of cs.js) {
        const key = `${cs.run_at}|${file}`
        const world = cs.world || 'ISOLATED'
        if (!seen.has(key)) seen.set(key, world)
        else if (seen.get(key) !== world) collisions.push(`${file} at ${cs.run_at}`)
      }
    }
    assert.deepEqual(collisions, ['plain.js at document_idle'])
  })
})

test('replay-link.js loads before panel.js', () => {
  assert.ok(isolated.js.includes('replay-link.js'), 'replay-link.js is not registered')
  assert.ok(isolated.js.indexOf('replay-link.js') < isolated.js.indexOf('panel.js'))
})
