// plugins/sidekick/cli/investigate/command.test.js
'use strict'
// Nothing here should reach a bridge; pin the port away from a real one anyway.
process.env.SIDEKICK_PORT = String(4600 + (process.pid % 90))
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const har = require('../../bridge/har')
const { buildBundle } = require('../../bridge/bundle')
const { buildZip } = require('../../bridge/zip')
const { investigateCommand } = require('./command')

const T = Date.UTC(2026, 9, 21, 9, 0, 0)

function exportZip({ shot = false } = {}) {
  const steps = [
    { n: 1, verb: 'click', target: { text: 'Add todo' }, status: 'ok', startedAt: T + 1000, actedAt: T + 1100, endedAt: T + 1500 },
    { n: 5, verb: 'click', target: { text: 'Go' }, status: 'failed', reason: 'no element matched "Go"', screenshot: '/nowhere/run_x/05.png', startedAt: T + 3000, actedAt: T + 3100, endedAt: T + 3500 }
  ]
  const actions = har.actionsFromRun(steps)
  return buildBundle({
    kind: 'run', name: 'run_x', title: 'Add todo', env: 'local', user: 'test.user', startedAt: T, endedAt: T + 5000, version: '0.36.0',
    har: har.toHar([], { actions }), steps,
    console: { entries: [{ id: 'k1', at: T + 1200, level: 'exception', text: 'boom' }] },
    extra: [
      { name: 'run/artifact.json', data: JSON.stringify({ runId: 'run_x', steps }) },
      ...(shot ? [{ name: 'run/05.png', data: Buffer.from('\x89PNG fake') }] : [])
    ]
  }).buffer
}

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-investigate-'))
  const lines = { out: [], err: [] }
  const io = {
    out: (m) => lines.out.push(m),
    err: (m) => lines.err.push(m),
    request: () => { throw new Error('the zip path needs no bridge') },
    shotsDir: path.join(dir, 'shots')
  }
  const write = (name, data) => { const file = path.join(dir, name); fs.writeFileSync(file, data); return file }
  return { dir, io, lines, write }
}

test('prints the index and exits 0, with no bridge', async () => {
  const { io, lines, write } = harness()
  const zip = write('run_x.zip', exportZip())
  assert.equal(await investigateCommand({}, [zip], io), 0)
  const text = lines.out.join('\n')
  assert.match(text, /^Run: Add todo · local · test.user/)
  assert.match(text, new RegExp(`Next: sidekick investigate ${zip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --problem p`))
  assert.deepEqual(lines.err, [])
})

test('--problem p1 prints that problem', async () => {
  const { io, lines, write } = harness()
  const zip = write('run_x.zip', exportZip())
  assert.equal(await investigateCommand({ problem: 'p1' }, [zip], io), 0)
  assert.match(lines.out.join('\n'), /^p1 · /)
})

test('a path with a space is quoted in the hints', async () => {
  const { io, lines, write } = harness()
  const zip = write('my run.zip', exportZip())
  assert.equal(await investigateCommand({}, [zip], io), 0)
  assert.ok(lines.out.join('\n').includes(`Next: sidekick investigate '${zip}' --problem`))
})

test('Review Focus 1: what isn\'t a Sidekick export is refused in one line, exit 1, no stack', async (t) => {
  const { io, lines, write, dir } = harness()
  const whole = exportZip()
  const cases = {
    'a missing path': path.join(dir, 'nope.zip'),
    'a zip with no manifest.json': write('old.recording.zip', buildZip([{ name: 'recording.json', data: '{}' }])),
    'a truncated zip': write('half.zip', whole.subarray(0, Math.floor(whole.length / 2))),
    'a .json file': write('recording.json', '{"steps":[]}'),
    'a folder': dir
  }
  for (const [name, file] of Object.entries(cases)) {
    await t.test(name, async () => {
      lines.out.length = 0
      lines.err.length = 0
      assert.equal(await investigateCommand({}, [file], io), 1)
      assert.equal(lines.err.length, 1, lines.err.join('\n'))
      assert.match(lines.err[0], /^\[sidekick\] /)
      assert.doesNotMatch(lines.err[0], /\n|\bat .*:\d+/)
      assert.deepEqual(lines.out, [])
    })
  }
  // Plan 20 (ruling 19): a zip of recording.json is a recording file, and says so.
  assert.match((await (async () => { lines.err.length = 0; await investigateCommand({}, [cases['a zip with no manifest.json']], io); return lines.err[0] })()), /old\.recording\.zip: This is a recording, not an export/)
})

test('no zip and no --run says what it takes', async () => {
  const { io, lines } = harness()
  assert.equal(await investigateCommand({}, [], io), 1)
  assert.deepEqual(lines.err, ['[sidekick] investigate takes a zip path or --run <id>'])
})

test('a wrong id exits 1 with InvestigateError\'s line', async () => {
  const { io, lines, write } = harness()
  const zip = write('run_x.zip', exportZip())
  assert.equal(await investigateCommand({ problem: 'p99' }, [zip], io), 1)
  assert.deepEqual(lines.err, ['[sidekick] no problem p99 — this export has p1–p2'])
})

test('a failed step\'s screenshot from a colleague\'s zip is extracted', async () => {
  const { io, lines, write } = harness()
  const zip = write('run_x.zip', exportZip({ shot: true }))
  assert.equal(await investigateCommand({ problem: 'p2' }, [zip], io), 0)
  const file = path.join(io.shotsDir, 'run_x-05.png')
  assert.ok(lines.out.join('\n').includes(`screenshot: ${file} — Read it, it is a PNG`), lines.out.join('\n'))
  assert.equal(fs.readFileSync(file).toString(), '\x89PNG fake')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(io.shotsDir).mode & 0o777, 0o700)
})

test('flags map to views: --console k1, --console --level, --timeline, --problems, --warnings', async () => {
  const { io, lines, write } = harness()
  const zip = write('run_x.zip', exportZip())
  const run = async (flags) => { lines.out.length = 0; assert.equal(await investigateCommand(flags, [zip], io), 0, JSON.stringify(flags)); return lines.out.join('\n') }
  assert.match(await run({ console: 'k1' }), /^k1 · .* · exception · boom\n\nboom\n/)
  assert.match(await run({ console: true, level: 'error' }), /^k1 · /)
  assert.match(await run({ timeline: true }), /1 · click "Add todo"/)
  assert.match(await run({ problems: true }), /^Problems \(2\):/)
  assert.match(await run({ warnings: true }), /^No dev warnings\./)
})

// Task 5: a local run, built by the bridge in memory.
test('--run asks the bridge with replay=0 and renders', async () => {
  const { io, lines } = harness()
  const seen = []
  io.ensureBridge = async () => { seen.push('ensure') }
  io.request = async (pathname, opts) => {
    seen.push(pathname)
    assert.ok(opts.timeoutMs >= 60000)
    return { status: 200, body: { ok: true, filename: 'run_x.zip', base64: exportZip({ shot: true }).toString('base64') } }
  }
  assert.equal(await investigateCommand({ run: 'run_x' }, [], io), 0)
  assert.deepEqual(seen, ['ensure', '/api/run/download?runId=run_x&replay=0'])
  const text = lines.out.join('\n')
  assert.match(text.split('\n').pop(), /^Next: sidekick investigate --run run_x --problem p/)
  lines.out.length = 0
  assert.equal(await investigateCommand({ run: 'run_x', problem: 'p2' }, [], io), 0)
  assert.ok(lines.out.join('\n').includes(`screenshot: ${path.join(io.shotsDir, 'run_x-05.png')} — Read it, it is a PNG`))
})

test('--run: the bridge\'s reason is printed', async () => {
  for (const [status, reason] of [[409, 'this run is still going — investigate it when it ends'], [404, 'no such run']]) {
    const { io, lines } = harness()
    io.ensureBridge = async () => {}
    io.request = async () => ({ status, body: { ok: false, reason } })
    assert.equal(await investigateCommand({ run: 'run_x' }, [], io), 1)
    assert.deepEqual(lines.err, [`[sidekick] ${reason}`])
  }
})

test('--run with no id says what it takes', async () => {
  const { io, lines } = harness()
  io.ensureBridge = async () => { throw new Error('no bridge for a usage error') }
  assert.equal(await investigateCommand({ run: true }, [], io), 1)
  assert.deepEqual(lines.err, ['[sidekick] --run takes a run id (run_…)'])
})

test('an extracted screenshot never leaves the shots folder, whatever the run id', async () => {
  const { io } = harness()
  io.ensureBridge = async () => {}
  io.request = async () => ({ status: 200, body: { ok: true, filename: 'x.zip', base64: exportZip({ shot: true }).toString('base64') } })
  assert.equal(await investigateCommand({ run: '../../evil', problem: 'p2' }, [], io), 0)
  assert.deepEqual(fs.readdirSync(io.shotsDir), ['.._.._evil-05.png'])
})

// Final review fixes (Plan 16a).
test('final I1: a zip whose manifest.json is another tool\'s (a Chrome extension) is refused', async () => {
  const { io, lines, write } = harness()
  const zip = write('chrome-ext.zip', buildZip([{ name: 'manifest.json', data: '{"manifest_version":3,"name":"x","version":"1.0"}' }, { name: 'sw.js', data: '' }]))
  assert.equal(await investigateCommand({}, [zip], io), 1)
  assert.deepEqual(lines.err, ['[sidekick] chrome-ext.zip is not a Sidekick export (its manifest.json is another tool\'s)'])
  assert.deepEqual(lines.out, [])
})

test('final I1: an export whose files are malformed is one [sidekick] line, not a TypeError', async () => {
  const { io, lines, write } = harness()
  const manifest = { format: 1, kind: 'run', title: 'x', startedAt: T, endedAt: T + 1, problems: [{ id: 'p1', kind: 'call', at: T, action: 0, title: 'GET / → 500', ref: { file: 'network.har', id: 'c1' } }], gaps: [] }
  const zip = write('bad.zip', buildZip([
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    { name: 'network.har', data: JSON.stringify({ log: { entries: [{ _sidekick: { id: 'c1', action: 0 } }] } }) }
  ]))
  assert.equal(await investigateCommand({ problem: 'p1' }, [zip], io), 1)
  assert.equal(lines.err.length, 1)
  assert.match(lines.err[0], /^\[sidekick\] bad\.zip could not be read: /)
})

test('final I2: a zip\'s screenshot path is never trusted — only its own entry', async () => {
  const { io, lines, write } = harness()
  const steps = [{ n: 1, verb: 'click', target: { text: 'Go' }, status: 'failed', reason: 'x', screenshot: '/etc/hosts', startedAt: T, endedAt: T + 1 }]
  const bundle = (extra) => buildBundle({
    kind: 'run', name: 'run_y', title: 't', startedAt: T, endedAt: T + 5, har: har.toHar([], { actions: har.actionsFromRun(steps) }), steps,
    extra: [{ name: 'run/artifact.json', data: JSON.stringify({ runId: 'run_y', steps }) }, ...extra]
  }).buffer
  assert.equal(await investigateCommand({ problem: 'p1' }, [write('run_y.zip', bundle([]))], io), 0)
  assert.ok(!lines.out.join('\n').includes('/etc/hosts'), lines.out.join('\n'))
  lines.out.length = 0
  assert.equal(await investigateCommand({ problem: 'p1' }, [write('run_y.zip', bundle([{ name: 'run/hosts', data: Buffer.from('png') }]))], io), 0)
  assert.ok(lines.out.join('\n').includes(`screenshot: ${path.join(io.shotsDir, 'run_y-hosts')} — Read it, it is a PNG`), lines.out.join('\n'))
})

// Plan 21 ruling 7: a folder run, as a zip or by its batch id.
test.describe('a folder run (Plan 21)', () => {
  const { folderRunZip } = require('../../bridge/fixtures/folder-run')

  test('a folder-run zip prints its index; --test 2 --problem p1 reads that test\'s problem', async () => {
    const { io, lines, write } = harness()
    const zip = write('f.zip', (await folderRunZip()).buffer)
    assert.equal(await investigateCommand({}, [zip], io), 0)
    const index = lines.out.join('\n')
    assert.match(index, /^Folder run: Add todo regression/)
    assert.match(index, new RegExp(`Next: sidekick investigate ${zip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --test 2$`))
    lines.out.length = 0
    assert.equal(await investigateCommand({ test: '2', problem: 'p1' }, [zip], io), 0, lines.err.join('\n'))
    const problem = lines.out.join('\n')
    assert.match(problem, /crypto\.randomUUID is not a function/)
    assert.match(problem, /Next: sidekick investigate \S+ --test 2 /)
  })

  test('refusals: a view without --test on a folder run; --test on a plain export; --test with no value', async () => {
    const { io, lines, write } = harness()
    const zip = write('f.zip', (await folderRunZip()).buffer)
    assert.equal(await investigateCommand({ problem: 'p1' }, [zip], io), 1)
    assert.equal(lines.err.pop(), '[sidekick] --test reads one test of a folder run: add --test <k>')
    const plain = write('run_x.zip', exportZip())
    assert.equal(await investigateCommand({ test: '2' }, [plain], io), 1)
    assert.equal(lines.err.pop(), '[sidekick] --test reads a folder run: a folder-run zip or --run batch_…')
    assert.equal(await investigateCommand({ test: true }, [zip], io), 1)
    assert.equal(lines.err.pop(), '[sidekick] --test takes a test number (2)')
  })

  test('--run batch_1 reads the bridge\'s manifest; --test 2 then reads that test\'s run; a 409 is one line', async () => {
    const { io, lines } = harness()
    const fixture = await folderRunZip()
    const asked = []
    io.ensureBridge = async () => {}
    io.request = async (url, opts) => {
      asked.push(url)
      if (url.startsWith('/api/folder-run?')) return { status: 200, body: { ok: true, manifest: fixture.manifest } }
      if (url.startsWith('/api/run/download?')) return { status: 200, body: { ok: true, filename: 'run_2.zip', base64: fixture.runZip('run_2').toString('base64') } }
      throw new Error(`unexpected ${url} ${JSON.stringify(opts)}`)
    }
    assert.equal(await investigateCommand({ run: 'batch_1' }, [], io), 0, lines.err.join('\n'))
    assert.deepEqual(asked, ['/api/folder-run?batchId=batch_1'])
    assert.match(lines.out.join('\n'), /Next: sidekick investigate --run batch_1 --test 2$/)
    lines.out.length = 0
    asked.length = 0
    assert.equal(await investigateCommand({ run: 'batch_1', test: '2' }, [], io), 0, lines.err.join('\n'))
    assert.deepEqual(asked, ['/api/folder-run?batchId=batch_1', '/api/run/download?runId=run_2&replay=0'])
    assert.match(lines.out[0], /^Run: Add todo · Work tab/)
    assert.match(lines.out.join('\n'), /Next: sidekick investigate --run batch_1 --test 2 --problem p2$/)
    io.request = async () => ({ status: 409, body: { ok: false, reason: 'this folder run is still going — try again when it ends' } })
    assert.equal(await investigateCommand({ run: 'batch_1' }, [], io), 1)
    assert.equal(lines.err.pop(), '[sidekick] this folder run is still going — try again when it ends')
  })
})
