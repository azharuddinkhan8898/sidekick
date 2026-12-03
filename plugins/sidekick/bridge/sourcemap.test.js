// plugins/sidekick/bridge/sourcemap.test.js
// The maps here are hand-built rather than generated: a fixture produced by webpack would be tens of
// thousands of segments and would tell you nothing about whether the decoder is right.
'use strict'
const { test, describe, beforeEach } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  decodeVlq, decodeMappings, originalPositionFor, cleanSource, mapStack, mapFrame, projectPathFor, clearMapCache,
  longestSuffixIn
} = require('./sourcemap')

describe('vlq decoding', () => {
  test('decodes a single segment', () => {
    // "AAAA" = [0,0,0,0]: generated col 0, source 0, original line 0, original col 0
    assert.deepEqual(decodeMappings('AAAA')[0], {
      generatedLine: 1, generatedColumn: 0, sourceIndex: 0, originalLine: 1
    })
  })

  test('accumulates deltas across segments and lines', () => {
    // "AAAA,CAAC;AACA" — second segment on line 1, then a new line
    const rows = decodeMappings('AAAA,CAAC;AACA')
    assert.equal(rows[1].generatedLine, 1)
    assert.equal(rows[1].generatedColumn, 1)
    assert.equal(rows[2].generatedLine, 2)
    assert.equal(rows[2].generatedColumn, 0, 'the column resets at every line, the rest does not')
  })

  test('the sign bit is the low bit, not a leading minus', () => {
    assert.deepEqual(decodeVlq('D'), [-1]) // D = 3 -> odd -> -(3>>1) = -1
    assert.deepEqual(decodeVlq('C'), [1])
  })

  test('a continuation bit carries into the next digit', () => {
    // "gB" = 32|0 then 1 -> (0) + (1 << 5) = 32 -> even -> 16
    assert.deepEqual(decodeVlq('gB'), [16])
  })

  test('junk stops the decode instead of producing nonsense', () => {
    assert.deepEqual(decodeVlq('A*A'), [0])
  })

  test('empty mappings decode to nothing rather than throwing', () => {
    assert.deepEqual(decodeMappings(''), [])
    assert.deepEqual(decodeMappings(null), [])
  })
})

describe('originalPositionFor', () => {
  test('picks the last mapping at or before the column', () => {
    // "QAQA" = [8,0,8,0]: generated column 8, original line 8 (0-based) -> 9
    // `webpack://app/…` — "app" is webpack's namespace, not a directory. See cleanSource.
    const map = { sources: ['webpack://app/src/Cart.jsx'], mappings: 'AAAA,QAQA' }
    assert.deepEqual(originalPositionFor(map, 1, 12), { source: 'src/Cart.jsx', line: 9 })
  })

  test('a column before the second mapping stays on the first', () => {
    // `webpack://app/…` — "app" is webpack's namespace, not a directory. See cleanSource.
    const map = { sources: ['webpack://app/src/Cart.jsx'], mappings: 'AAAA,QAQA' }
    assert.deepEqual(originalPositionFor(map, 1, 3), { source: 'src/Cart.jsx', line: 1 })
  })

  test('an unmapped line returns null rather than a wrong guess', () => {
    const map = { sources: ['webpack://app/src/Cart.jsx'], mappings: 'AAAA' }
    assert.equal(originalPositionFor(map, 99, 0), null)
  })
})

describe('cleanSource', () => {
  test('strips the webpack prefix so the result is a path Read can open', () => {
    assert.equal(cleanSource('webpack://app/src/Cart.jsx'), 'src/Cart.jsx')
    assert.equal(cleanSource('webpack:///app/src/Cart.jsx'), 'app/src/Cart.jsx')
    assert.equal(cleanSource('./app/src/Cart.jsx'), 'app/src/Cart.jsx')
    assert.equal(cleanSource(undefined), '')
  })

  test('strips webpack-internal, Vite /@fs and query strings too', () => {
    assert.equal(cleanSource('webpack-internal:///./src/A.jsx'), 'src/A.jsx')
    assert.equal(cleanSource('/@fs/Users/me/app/src/A.jsx'), '/Users/me/app/src/A.jsx')
    assert.equal(cleanSource('src/A.jsx?t=1712'), 'src/A.jsx')
  })

  test('file URLs become paths, percent-decoded; a Next.js webpack layer is stripped', () => {
    assert.equal(cleanSource('file:///Users/me/projects/todo-next/src/app/layout.tsx'), '/Users/me/projects/todo-next/src/app/layout.tsx')
    assert.equal(cleanSource('file:///work/my%20app/src/A.tsx'), '/work/my app/src/A.tsx')
    assert.equal(cleanSource('webpack-internal:///(app-pages-browser)/./src/app/setup/page.tsx'), 'src/app/setup/page.tsx')
    assert.equal(cleanSource('webpack-internal:///(rsc)/./src/app/layout.tsx?1'), 'src/app/layout.tsx')
  })
})

// A throwaway project tree, so "exists under projectRoot" is real rather than stubbed.
function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-map-'))
  for (const rel of files) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), '')
  }
  return fs.realpathSync(root)
}

const ORIGINS = ['http://localhost:3001', 'http://localhost:5173']
const respond = (routes) => async (url) => {
  const body = routes[url]
  return body === undefined ? { ok: false, text: async () => '' } : { ok: true, text: async () => body }
}

describe('mapStack', () => {
  beforeEach(clearMapCache)
  const RAZZLE_MAP = JSON.stringify({ sources: ['webpack://app/src/Cart.jsx'], mappings: 'AAAA,QAQA' })
  const FRAME = 'at PurchaseCart (http://localhost:3001/static/js/client.chunk.js:1:12)'

  test("webpack://app/src/… (an app in a subfolder) resolves one directory down, to the file that exists", async () => {
    const root = project(['app/src/Cart.jsx'])
    const out = await mapStack(FRAME, {
      origins: ORIGINS, projectRoot: root,
      fetchImpl: respond({ 'http://localhost:3001/static/js/client.chunk.js.map': RAZZLE_MAP })
    })
    assert.match(out, /\(app\/src\/Cart\.jsx:9\)/)
  })

  test('a source that exists nowhere under the project leaves the frame raw', async () => {
    const root = project(['app/src/Other.jsx'])
    const out = await mapStack(FRAME, {
      origins: ORIGINS, projectRoot: root,
      fetchImpl: respond({ 'http://localhost:3001/static/js/client.chunk.js.map': RAZZLE_MAP })
    })
    assert.equal(out, FRAME, 'a wrong file:line is worse than a bundle URL')
  })

  test('a frame on an origin that is not the session\'s is never fetched', async () => {
    let calls = 0
    const out = await mapStack('at x (https://cdn.example.com/lib.js:1:1)', { origins: ORIGINS, projectRoot: project([]), fetchImpl: async () => { calls += 1 } })
    assert.equal(calls, 0)
    assert.match(out, /cdn\.example\.com/)
  })

  test("Vite: no .map, an inline data: map in the script, ?t= stripped, /src/… resolved", async () => {
    const root = project(['src/App.jsx'])
    const map = Buffer.from(JSON.stringify({ sources: ['/src/App.jsx'], mappings: 'AAAA,QAQA' })).toString('base64')
    const out = await mapStack('at App (http://localhost:5173/src/App.jsx?t=171:1:12)', {
      origins: ORIGINS, projectRoot: root,
      fetchImpl: respond({ 'http://localhost:5173/src/App.jsx?t=171': `export default 1\n//# sourceMappingURL=data:application/json;base64,${map}\n` })
    })
    assert.match(out, /\(src\/App\.jsx:9\)/)
  })

  test('a relative sourceMappingURL is resolved against the script, and sourceRoot joins the source', async () => {
    const root = project(['web/src/Pay.jsx'])
    const map = JSON.stringify({ sourceRoot: 'webpack:///web', sources: ['src/Pay.jsx'], mappings: 'AAAA,QAQA' })
    const out = await mapStack('at Pay (http://localhost:3001/js/main.js:1:12)', {
      origins: ORIGINS, projectRoot: root,
      fetchImpl: respond({ 'http://localhost:3001/js/main.js': 'x\n//# sourceMappingURL=maps/main.js.map', 'http://localhost:3001/js/maps/main.js.map': map })
    })
    assert.match(out, /\(web\/src\/Pay\.jsx:9\)/)
  })

  test('/@fs/<absolute path inside the project> becomes project-relative', async () => {
    const root = project(['packages/ui/Button.jsx'])
    const map = JSON.stringify({ sources: [`/@fs${root}/packages/ui/Button.jsx`], mappings: 'AAAA,QAQA' })
    const out = await mapStack('at B (http://localhost:5173/x.js:1:12)', {
      origins: ORIGINS, projectRoot: root, fetchImpl: respond({ 'http://localhost:5173/x.js.map': map })
    })
    assert.match(out, /\(packages\/ui\/Button\.jsx:9\)/)
  })

  test("Vite's SPA fallback answers a missing .map with index.html (200): that is not a map — fall through to the script", async () => {
    const root = project(['src/App.jsx'])
    const map = Buffer.from(JSON.stringify({ sources: ['/src/App.jsx'], mappings: 'AAAA,QAQA' })).toString('base64')
    const fetchImpl = async (url) => {
      if (url.endsWith('.map')) return { ok: true, text: async () => '<!doctype html><html><body><div id="root"></div></body></html>' }
      if (url === 'http://localhost:5173/src/App.jsx?t=171') return { ok: true, text: async () => `export default 1\n//# sourceMappingURL=data:application/json;base64,${map}\n` }
      return { ok: false, text: async () => '' }
    }
    const out = await mapStack('at App (http://localhost:5173/src/App.jsx?t=171:1:12)', { origins: ORIGINS, projectRoot: root, fetchImpl })
    assert.match(out, /\(src\/App\.jsx:9\)/)
  })

  test('a .map that is JSON but not a source map (no mappings) is treated as missing too', async () => {
    const root = project(['src/App.jsx'])
    const map = JSON.stringify({ sources: ['/src/App.jsx'], mappings: 'AAAA,QAQA' })
    const out = await mapStack('at App (http://localhost:5173/src/App.jsx:1:12)', {
      origins: ORIGINS, projectRoot: root,
      fetchImpl: respond({ 'http://localhost:5173/src/App.jsx.map': '{"error":"not found"}', 'http://localhost:5173/src/App.jsx': 'x\n//# sourceMappingURL=App.jsx.real.map', 'http://localhost:5173/src/App.jsx.real.map': map })
    })
    assert.match(out, /\(src\/App\.jsx:9\)/)
  })

  test('a failed fetch is cached, so a forty-frame stack makes one request', async () => {
    let calls = 0
    const fetchImpl = async () => { calls += 1; throw new Error('server gone') }
    const stack = Array.from({ length: 40 }, (_, i) => `at f${i} (http://localhost:3001/static/js/client.chunk.js:1:${i})`).join('\n')
    await mapStack(stack, { origins: ORIGINS, projectRoot: project([]), fetchImpl })
    assert.equal(calls, 1)
  })

  test('no frames, or no stack, is survivable and makes no request', async () => {
    let calls = 0
    const opts = { origins: ORIGINS, projectRoot: project([]), fetchImpl: async () => { calls += 1 } }
    assert.match(await mapStack('at Object.<anonymous> (/app/src/server.js:12:3)', opts), /server\.js:12:3/)
    assert.equal(await mapStack(undefined, opts), '')
    assert.equal(calls, 0)
  })
})

describe('mapFrame and projectPathFor', () => {
  beforeEach(clearMapCache)
  test('mapFrame returns a project-relative file and an original line', async () => {
    const root = project(['app/src/Cart.jsx'])
    const pos = await mapFrame('http://localhost:3001/c.js', 1, 12, {
      origins: ORIGINS, projectRoot: root,
      fetchImpl: respond({ 'http://localhost:3001/c.js.map': JSON.stringify({ sources: ['webpack://app/src/Cart.jsx'], mappings: 'AAAA,QAQA' }) })
    })
    assert.deepEqual(pos, { file: 'app/src/Cart.jsx', line: 9 })
  })

  test('projectPathFor keeps only paths that exist under the project', () => {
    const root = project(['app/src/A.js'])
    assert.equal(projectPathFor('app/src/A.js', { projectRoot: root }), 'app/src/A.js')
    assert.equal(projectPathFor('src/A.js', { projectRoot: root }), path.join('app', 'src', 'A.js'))
    assert.equal(projectPathFor(path.join(root, 'app/src/A.js'), { projectRoot: root }), 'app/src/A.js')
    assert.equal(projectPathFor('/etc/passwd', { projectRoot: root }), null)
    assert.equal(projectPathFor('../outside.js', { projectRoot: root }), null)
    assert.equal(projectPathFor('src/A.js', { projectRoot: '' }), null)
  })
})

test('projectPathFor normalises .. and never returns a path outside the project', () => {
  const exists = (p) => ['/work/app/src/A.js', '/work/secret.js'].includes(path.normalize(p))
  const opts = { projectRoot: '/work/app', exists, topDirs: [] }
  assert.equal(projectPathFor('src/x/../A.js', opts), 'src/A.js')
  assert.equal(projectPathFor('src/../../secret.js', opts), null)
  assert.equal(projectPathFor('/work/app/src/../../secret.js', opts), null)
})

test("a script's sourceMappingURL on another origin is never fetched", async () => {
  clearMapCache()
  const fetched = []
  const fetchImpl = async (url) => {
    fetched.push(url)
    if (url === 'http://a.test/app.js.map') return { ok: false }
    if (url === 'http://a.test/app.js') return { ok: true, text: async () => 'x\n//# sourceMappingURL=https://evil.example/app.js.map' }
    return { ok: true, text: async () => '{"version":3,"sources":["src/A.js"],"mappings":"AAAA"}' }
  }
  const pos = await mapFrame('http://a.test/app.js', 1, 1, { fetchImpl, origins: ['http://a.test'], projectRoot: '/nowhere' })
  assert.equal(pos, null)
  assert.ok(!fetched.some((u) => u.startsWith('https://evil.example')), fetched.join(' '))
})

// Captured from ~/projects/todo-next (Next 16.2.9, Turbopack, `next dev` on :3310) on 2026-10-14, trimmed to
// two sections with sourcesContent dropped. Spec §17.3: never a shape written from memory.
const NEXT_ROOT = '/Users/me/projects/todo-next'
const CLIENT_CHUNK = 'http://localhost:3310/_next/static/chunks/src_0j_e141._.js'
const CLIENT_INDEX_MAP = fs.readFileSync(path.join(__dirname, 'fixtures', 'turbopack-client-index.map.json'), 'utf8')

describe('index maps from Turbopack (spec §17.2 item 2)', () => {
  beforeEach(clearMapCache)
  const exists = (p) => [`${NEXT_ROOT}/src/app/setup/page.tsx`, `${NEXT_ROOT}/src/components/theme-toggle.tsx`].includes(p)
  const opts = {
    origins: ['http://localhost:3310'], projectRoot: NEXT_ROOT, exists, topDirs: [],
    fetchImpl: respond({ [`${CLIENT_CHUNK}.map`]: CLIENT_INDEX_MAP })
  }

  test("the spike's Client Component frame maps through its section to the JSX line", async () => {
    assert.deepEqual(await mapFrame(CLIENT_CHUNK, 2318, 231, opts), { file: 'src/app/setup/page.tsx', line: 14 })
  })

  test('a position in an earlier section maps through that section, not the last one', async () => {
    assert.deepEqual(await mapFrame(CLIENT_CHUNK, 2190, 10, opts), { file: 'src/components/theme-toggle.tsx', line: 18 })
  })

  test('a position before the first section has no mapping', async () => {
    assert.equal(await mapFrame(CLIENT_CHUNK, 100, 1, opts), null)
  })

  test('a console stack on a Turbopack chunk is rewritten to the project file', async () => {
    assert.equal(await mapStack(`at SetupPage (${CLIENT_CHUNK}:2318:231)`, opts), 'at SetupPage (src/app/setup/page.tsx:14)')
  })

  test('a file URL built under another path falls back to the longest suffix that exists here', async () => {
    const moved = CLIENT_INDEX_MAP.split('file:///Users/me/projects/todo-next/').join('file:///build/elsewhere/')
    const pos = await mapFrame(CLIENT_CHUNK, 2318, 231, { ...opts, fetchImpl: respond({ [`${CLIENT_CHUNK}.map`]: moved }) })
    assert.deepEqual(pos, { file: 'src/app/setup/page.tsx', line: 14 })
  })
})

describe('index maps, by hand', () => {
  // 'AAAA,KAEA': generated column 0 → line 1, column 5 → line 3, both of src/A.js.
  const section = (line, column) => ({ offset: { line, column }, map: { version: 3, sources: ['src/A.js'], mappings: 'AAAA,KAEA' } })

  test("a section's column offset applies to its first line only", () => {
    const map = { version: 3, sections: [section(0, 10)] }
    assert.deepEqual(originalPositionFor(map, 1, 15), { source: 'src/A.js', line: 3 })
    assert.deepEqual(originalPositionFor(map, 1, 12), { source: 'src/A.js', line: 1 })
    assert.equal(originalPositionFor(map, 1, 5), null, 'before the section starts')
  })

  test("a position inside a url section has no mapping, never the previous section's", () => {
    const map = { version: 3, sections: [section(0, 0), { offset: { line: 5, column: 0 }, url: 'other.js.map' }] }
    assert.deepEqual(originalPositionFor(map, 1, 0), { source: 'src/A.js', line: 1 })
    assert.equal(originalPositionFor(map, 6, 0), null)
  })

  test('an index map with no usable section is not a map: the script is fetched for its sourceMappingURL', async () => {
    clearMapCache()
    const fetched = []
    const fetchImpl = async (url) => {
      fetched.push(url)
      if (url === 'http://a.test/app.js.map') return { ok: true, text: async () => JSON.stringify({ version: 3, sections: [] }) }
      return { ok: false, text: async () => '' }
    }
    assert.equal(await mapFrame('http://a.test/app.js', 1, 1, { fetchImpl, origins: ['http://a.test'], projectRoot: '/nowhere' }), null)
    assert.deepEqual(fetched, ['http://a.test/app.js.map', 'http://a.test/app.js'])
  })

  test('a file URL source in a project path with a space resolves', async () => {
    clearMapCache()
    const map = JSON.stringify({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { version: 3, sources: ['file:///work/my%20app/src/A.tsx'], mappings: 'AAAA' } }] })
    const pos = await mapFrame('http://a.test/c.js', 1, 0, {
      origins: ['http://a.test'], projectRoot: '/work/my app', exists: (p) => p === '/work/my app/src/A.tsx', topDirs: [],
      fetchImpl: respond({ 'http://a.test/c.js.map': map })
    })
    assert.deepEqual(pos, { file: 'src/A.tsx', line: 1 })
  })

  test('longestSuffixIn: the longest tail of a foreign path that exists under the project, else null', () => {
    const exists = (p) => p === '/work/app/src/A.js'
    assert.equal(longestSuffixIn('/build/x/src/A.js', { projectRoot: '/work/app', exists }), 'src/A.js')
    assert.equal(longestSuffixIn('/build/x/src/Nope.js', { projectRoot: '/work/app', exists }), null)
  })
})

// The per-line index (one full decode per frame can blow the 10s budget on a ~12MB map) must answer exactly what a full decode does, for every position, including state that
// carries across lines: source index and original line.
test('per-line lookup agrees with a full decode at every position', () => {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const vlq = (n) => {
    let v = n < 0 ? ((-n) << 1) | 1 : n << 1
    let out = ''
    do {
      let digit = v & 31
      v >>>= 5
      if (v > 0) digit |= 32
      out += B64[digit]
    } while (v > 0)
    return out
  }
  let seed = 7
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  const lines = []
  for (let l = 0; l < 40; l += 1) {
    const segs = []
    for (let k = 0; k < rand(6); k += 1) {
      segs.push(rand(4) === 0 ? vlq(1 + rand(9)) : [1 + rand(9), rand(3) - 1, rand(5) - 2, rand(7) - 3].map(vlq).join(''))
    }
    lines.push(segs.join(','))
  }
  const map = { version: 3, sources: ['a.js', 'b.js', 'c.js', 'd.js'], mappings: lines.join(';') }
  const rows = decodeMappings(map.mappings)
  for (let line = 0; line <= 42; line += 1) {
    for (let column = 0; column < 60; column += 3) {
      let best = null
      for (const row of rows) {
        if (row.generatedLine !== line || row.generatedColumn > column) continue
        if (!best || row.generatedColumn > best.generatedColumn) best = row
      }
      const expected = best ? { source: cleanSource(map.sources[best.sourceIndex]), line: best.originalLine } : null
      assert.deepEqual(originalPositionFor(map, line, column), expected, `line ${line} column ${column}`)
    }
  }
})
