// plugins/sidekick/bridge/source-resolve.test.js
'use strict'
const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { resolveElementSources, relativeToProject } = require('./source-resolve')
const { clearMapCache } = require('./sourcemap')
const fs = require('fs')
const path = require('path')

beforeEach(clearMapCache)

const ROOT = '/work/app'
const exists = (p) => ['/work/app/app/src/components/Board/TodoCard.js', '/work/app/src/App.jsx'].includes(p)
const el = (source) => ({ tag: 'div', react: { available: true, stack: ['X'], source } })

test('_debugSource under the project becomes project-relative', async () => {
  const [out] = await resolveElementSources([el({ file: '/work/app/app/src/components/Board/TodoCard.js', line: 42, via: 'debugSource' })], { projectRoot: ROOT, exists })
  assert.deepEqual(out.react.source, { file: 'app/src/components/Board/TodoCard.js', line: 42, via: 'debugSource' })
})

test('a path built elsewhere is matched by its longest suffix that exists here, else kept as given', () => {
  assert.equal(relativeToProject('/build/app/src/components/Board/TodoCard.js', { projectRoot: ROOT, exists }), 'app/src/components/Board/TodoCard.js')
  assert.equal(relativeToProject('/build/x/Nowhere.js', { projectRoot: ROOT, exists }), '/build/x/Nowhere.js')
  assert.equal(relativeToProject('src/App.jsx', { projectRoot: ROOT, exists }), 'src/App.jsx')
})

test('an older panel (no via) is treated as _debugSource', async () => {
  const [out] = await resolveElementSources([el({ file: '/work/app/src/App.jsx', line: 3 })], { projectRoot: ROOT, exists })
  assert.equal(out.react.source.file, 'src/App.jsx')
})

test('a _debugStack frame is mapped to the project file', async () => {
  const mapFrameImpl = async (url, line, col) => (url === 'http://localhost:5173/src/App.jsx?t=1' && line === 14 && col === 7 ? { file: 'src/App.jsx', line: 9 } : null)
  const [out] = await resolveElementSources([el({ file: 'http://localhost:5173/src/App.jsx?t=1', line: 14, col: 7, via: 'debugStack' })], { projectRoot: ROOT, exists, mapFrameImpl })
  assert.deepEqual(out.react.source, { file: 'src/App.jsx', line: 9, via: 'debugStack' })
})

test('an unmapped frame keeps its URL, marked unmapped', async () => {
  const [out] = await resolveElementSources([el({ file: 'http://x.test/b.js', line: 1, col: 2, via: 'debugStack' })], { projectRoot: ROOT, exists, mapFrameImpl: async () => null })
  assert.deepEqual(out.react.source, { file: 'http://x.test/b.js', line: 1, col: 2, via: 'debugStack', mapped: false })
})

test("a frame that maps into node_modules is React's own: the element falls to names only", async () => {
  const [out] = await resolveElementSources([el({ file: 'http://localhost:3001/static/js/bundle.js', line: 1, col: 2, via: 'debugStack' })],
    { projectRoot: ROOT, exists, mapFrameImpl: async () => ({ file: 'node_modules/react/cjs/react-jsx-dev-runtime.development.js', line: 3 }) })
  assert.equal(out.react.source, null)
  assert.deepEqual(out.react.stack, ['X'])
})

test('mapping shares one budget: a hung map costs at most budgetMs, then the frame stays raw', async () => {
  const started = Date.now()
  const [out] = await resolveElementSources([el({ file: 'http://x.test/b.js', line: 1, col: 2, via: 'debugStack' })],
    { projectRoot: ROOT, exists, budgetMs: 50, mapFrameImpl: () => new Promise(() => {}) })
  assert.ok(Date.now() - started < 1000)
  assert.equal(out.react.source.mapped, false)
})

test('elements without React data pass through untouched', async () => {
  const plain = { tag: 'div' }
  assert.deepEqual(await resolveElementSources([plain], { projectRoot: ROOT, exists }), [plain])
})

test('.. segments are normalised before matching, so a suffix can never climb out of the project', () => {
  const exists = (p) => ['/work/app/src/A.js', '/work/secret.js'].includes(require('path').normalize(p))
  assert.equal(relativeToProject('/work/app/src/../src/A.js', { projectRoot: '/work/app', exists }), 'src/A.js')
  assert.equal(relativeToProject('/build/x/../../work/secret.js', { projectRoot: '/work/app', exists }), '/work/secret.js')
})

test('a webpack-internal source (eval devtools, Next.js dev) is relativised directly, line kept and marked', async () => {
  const exists = (p) => p === '/work/app/src/App.js'
  const [el] = await resolveElementSources(
    [{ tag: 'div', react: { source: { file: 'webpack-internal:///./src/App.js', line: 12, col: 5, via: 'debugStack' } } }],
    { projectRoot: '/work/app', exists, mapFrameImpl: async () => { throw new Error('a webpack-internal frame has no map to fetch') } }
  )
  assert.deepEqual(el.react.source, { file: 'src/App.js', line: 12, via: 'debugStack', mapped: 'path' })
})

// Spec §17.3: the server chunk map captured from ~/projects/todo-next (Next 16.2.9, Turbopack) on 2026-10-14 —
// `.next/dev/server/chunks/ssr/src_1l0-o3z._.js.map`, trimmed to its last two sections.
const NEXT_ROOT = '/Users/me/projects/todo-next'
const SERVER_CHUNK = `${NEXT_ROOT}/.next/dev/server/chunks/ssr/src_1l0-o3z._.js`
const SERVER_MAP = fs.readFileSync(path.join(__dirname, 'fixtures', 'turbopack-server-index.map.json'), 'utf8')
const nextExists = (p) => [`${NEXT_ROOT}/src/app/layout.tsx`, `${NEXT_ROOT}/src/app/setup/page.tsx`].includes(p)
// The disk, faked: which files exist to be read, and which reads were made. realpath is the identity: the
// fixture's paths are already real.
function disk(files) {
  const reads = []
  return {
    reads,
    readFile: async (p) => {
      reads.push(p)
      if (Object.prototype.hasOwnProperty.call(files, p)) return files[p]
      throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
    },
    realpath: (p) => p
  }
}
const serverEl = (file, line, col) => el({ file, line, col, via: 'debugStack', server: true })

test('a Turbopack Server Component frame maps through the chunk map beside it on disk', async () => {
  const d = disk({ [`${SERVER_CHUNK}.map`]: SERVER_MAP })
  const [out] = await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath: d.realpath })
  assert.deepEqual(out.react.source, { file: 'src/app/layout.tsx', line: 30, via: 'debugStack', server: true })
  assert.deepEqual(d.reads, [`${SERVER_CHUNK}.map`])
})

test('a webpack Server Component frame is path only, layer stripped, still marked', async () => {
  const [out] = await resolveElementSources([serverEl('webpack-internal:///(rsc)/./src/app/layout.tsx', 29, 94)], { projectRoot: NEXT_ROOT, exists: nextExists })
  assert.deepEqual(out.react.source, { file: 'src/app/layout.tsx', line: 29, via: 'debugStack', mapped: 'path', server: true })
})

test('a webpack Client Component frame loses its layer too', async () => {
  const [out] = await resolveElementSources(
    [el({ file: 'webpack-internal:///(app-pages-browser)/./src/app/setup/page.tsx', line: 25, col: 104, via: 'debugStack' })],
    { projectRoot: NEXT_ROOT, exists: nextExists })
  assert.deepEqual(out.react.source, { file: 'src/app/setup/page.tsx', line: 25, via: 'debugStack', mapped: 'path' })
})

test("a path-only frame inside node_modules is Next's own: the element falls to names only", async () => {
  const exists = (p) => p === '/w/node_modules/next/dist/client/components/layout-router.js'
  const [out] = await resolveElementSources(
    [el({ file: 'webpack-internal:///(app-pages-browser)/./node_modules/next/dist/client/components/layout-router.js', line: 1, col: 1, via: 'debugStack' })],
    { projectRoot: '/w', exists })
  assert.equal(out.react.source, null)
})

test('a server file frame outside the project is never read: the URL came from the page', async () => {
  for (const file of ['file:///etc/passwd', `file://${NEXT_ROOT}/../../../etc/passwd`]) {
    const d = disk({ '/etc/passwd.map': SERVER_MAP })
    const [out] = await resolveElementSources([serverEl(file, 1, 1)], { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath: d.realpath })
    assert.deepEqual(d.reads, [], file)
    assert.equal(out.react.source.mapped, false)
    assert.equal(out.react.source.server, true)
  }
})

test('a symlink inside the project that points out of it is refused before any read', async () => {
  const d = disk({ '/elsewhere/x.js.map': SERVER_MAP })
  const realpath = (p) => (p === `${NEXT_ROOT}/link.js` ? '/elsewhere/x.js' : p)
  const [out] = await resolveElementSources([serverEl(`file://${NEXT_ROOT}/link.js`, 145, 270)], { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath })
  assert.deepEqual(d.reads, [])
  assert.equal(out.react.source.mapped, false)
})

test('a server chunk with no map beside it keeps its frame, marked unmapped and Server Component', async () => {
  const d = disk({})
  const [out] = await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath: d.realpath })
  assert.deepEqual(out.react.source, { file: `file://${SERVER_CHUNK}`, line: 145, col: 270, via: 'debugStack', server: true, mapped: false })
})

test('a project path with a space: the file URL is decoded before the fence and the read', async () => {
  const map = JSON.stringify({ version: 3, sources: ['file:///work/my%20app/src/A.tsx'], mappings: 'AAAA' })
  const d = disk({ '/work/my app/.next/x.js.map': map })
  const [out] = await resolveElementSources([serverEl('file:///work/my%20app/.next/x.js', 1, 0)],
    { projectRoot: '/work/my app', exists: (p) => p === '/work/my app/src/A.tsx', readFile: d.readFile, realpath: d.realpath })
  assert.deepEqual(out.react.source, { file: 'src/A.tsx', line: 1, via: 'debugStack', server: true })
})

// Final review, Important: the chunk was fenced, its sibling .map was not — a .map symlinked out of the project
// was opened. Both reads go through the fence now.
test('a server chunk whose .map is a symlink pointing out of the project is refused before any read', async () => {
  const d = disk({ [`${SERVER_CHUNK}.map`]: SERVER_MAP, '/elsewhere/x.map': SERVER_MAP })
  const realpath = (p) => (p === `${SERVER_CHUNK}.map` ? '/elsewhere/x.map' : p)
  const [out] = await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath })
  assert.deepEqual(d.reads, [])
  assert.equal(out.react.source.mapped, false)
})

// Plan 6: a server map's relative sources are resolved against the map's own file. `.pathname` would keep the
// space as %20 and match nothing under the project.
test("a server map's relative sources resolve against the map's own file, in a project path with a space", async () => {
  const map = JSON.stringify({ version: 3, sources: ['../src/A.tsx'], mappings: 'AAAA' })
  const d = disk({ '/work/my app/.next/x.js.map': map })
  const [out] = await resolveElementSources([serverEl('file:///work/my%20app/.next/x.js', 1, 0)],
    { projectRoot: '/work/my app', exists: (p) => p === '/work/my app/src/A.tsx', readFile: d.readFile, realpath: d.realpath })
  assert.deepEqual(out.react.source, { file: 'src/A.tsx', line: 1, via: 'debugStack', server: true })
})

// Plan 5 review, Focus 5: the fence on a project path with a space. `..` out of it and a sibling that shares
// its prefix are both outside; neither chunk's map is read.
test('the fence holds on a project path with a space: .. out of it, and a sibling sharing its prefix', async () => {
  const map = JSON.stringify({ version: 3, sources: ['file:///work/other/x.tsx'], mappings: 'AAAA' })
  for (const file of ['file:///work/my%20app/../other/x.js', 'file:///work/my%20app2/x.js']) {
    const d = disk({ '/work/other/x.js.map': map, '/work/my app/../other/x.js.map': map, '/work/my app2/x.js.map': map })
    const [out] = await resolveElementSources([serverEl(file, 1, 0)],
      { projectRoot: '/work/my app', exists: () => true, readFile: d.readFile, realpath: d.realpath })
    assert.deepEqual(d.reads, [], file)
    assert.equal(out.react.source.mapped, false, file)
  }
})

// A relative source that climbs out of the project resolves to a path outside it; nothing outside is looked up.
test('a relative source that climbs out of the project is never looked for outside it', async () => {
  const map = JSON.stringify({ version: 3, sources: ['../../../etc/passwd'], mappings: 'AAAA' })
  const d = disk({ '/work/my app/.next/x.js.map': map })
  const asked = []
  const exists = (p) => { asked.push(p); return p === '/etc/passwd' }
  const [out] = await resolveElementSources([serverEl('file:///work/my%20app/.next/x.js', 1, 0)],
    { projectRoot: '/work/my app', exists, readFile: d.readFile, realpath: d.realpath })
  assert.equal(out.react.source.mapped, false)
  for (const p of asked) assert.ok(p.startsWith('/work/my app/'), `asked about ${p}`)
})

// Plan 6: a Server Component pick asks for the same server chunk map on every message. It is read once while
// the file is unchanged, and again once a rebuild changes it.
const statOf = (files) => (p) => {
  if (Object.prototype.hasOwnProperty.call(files, p)) return files[p]
  throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
}

test('a server chunk map is read once while unchanged, and again once its mtime or size changes', async () => {
  const d = disk({ [`${SERVER_CHUNK}.map`]: SERVER_MAP })
  const stats = { [`${SERVER_CHUNK}.map`]: { mtimeMs: 1, size: SERVER_MAP.length } }
  const opts = { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath: d.realpath, stat: statOf(stats) }
  const pick = async () => (await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], opts))[0].react.source
  const want = { file: 'src/app/layout.tsx', line: 30, via: 'debugStack', server: true }
  assert.deepEqual(await pick(), want)
  assert.deepEqual(await pick(), want)
  assert.equal(d.reads.length, 1)
  stats[`${SERVER_CHUNK}.map`] = { mtimeMs: 2, size: SERVER_MAP.length }
  assert.deepEqual(await pick(), want)
  assert.equal(d.reads.length, 2)
  stats[`${SERVER_CHUNK}.map`] = { mtimeMs: 2, size: SERVER_MAP.length + 1 }
  await pick()
  assert.equal(d.reads.length, 3)
})

test('a map that will not stat is read every time, never cached', async () => {
  const d = disk({ [`${SERVER_CHUNK}.map`]: SERVER_MAP })
  const opts = { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath: d.realpath, stat: statOf({}) }
  await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], opts)
  const [out] = await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], opts)
  assert.equal(out.react.source.file, 'src/app/layout.tsx')
  assert.equal(d.reads.length, 2)
})

// Review Focus 3: a map caught mid-write does not stick.
test('a map that does not parse is not cached: the next pick reads it again', async () => {
  const files = { [`${SERVER_CHUNK}.map`]: SERVER_MAP.slice(0, 40) }
  const d = disk(files)
  const opts = { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath: d.realpath,
    stat: statOf({ [`${SERVER_CHUNK}.map`]: { mtimeMs: 1, size: 1 } }) }
  const [first] = await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], opts)
  assert.equal(first.react.source.mapped, false)
  files[`${SERVER_CHUNK}.map`] = SERVER_MAP // written out; same stat on purpose
  const [second] = await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)], opts)
  assert.equal(second.react.source.file, 'src/app/layout.tsx')
  assert.equal(d.reads.length, 2)
})

// Review Focus 4: the fence runs before the cache. A map cached under its real path is not served once the
// chunk's .map resolves out of the project.
test('a cached map is never served past the fence', async () => {
  const d = disk({ [`${SERVER_CHUNK}.map`]: SERVER_MAP })
  const stat = statOf({ [`${SERVER_CHUNK}.map`]: { mtimeMs: 1, size: 1 }, '/elsewhere/x.map': { mtimeMs: 1, size: 1 } })
  await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)],
    { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath: d.realpath, stat })
  const realpath = (p) => (p === `${SERVER_CHUNK}.map` ? '/elsewhere/x.map' : p)
  const [out] = await resolveElementSources([serverEl(`file://${SERVER_CHUNK}`, 145, 270)],
    { projectRoot: NEXT_ROOT, exists: nextExists, readFile: d.readFile, realpath, stat })
  assert.equal(out.react.source.mapped, false)
  assert.equal(d.reads.length, 1)
})
