import { describe, expect, test } from 'vitest'
import { problemMarkdown } from './copy-for-ai'
import { parseExport } from './load'
import { unzip } from './unzip'
import { sessionZip } from '../test/fixtures'

const session = () => parseExport(unzip(sessionZip()), 'session')
const lines = (md) => md.split('\n')

describe('copy for AI', () => {
  test('copy for AI: p1 → the summary\'s header block, the "### p1 · POST /api/todos/create → 500" section with both bodies, and "## Around it" with the "2 · Add todo" timeline block (its line and three nested lines) and nothing after it', () => {
    const md = problemMarkdown(session(), 'p1')
    expect(md.startsWith('# Session: Sidekick session\n')).toBe(true)
    expect(md).toContain('- Env: local (http://local.test:3000)')
    expect(md).not.toContain('## Problems')
    expect(md).toContain('### p1 · POST /api/todos/create → 500')
    expect(md).toContain('Request body:\n\n```json\n{"boardId":"TODO-1001"}\n```')
    expect(md).toContain('Response body:\n\n```json\n{"error":"todo service unavailable"}\n```')
    expect(md).not.toContain('### p2')
    const around = md.slice(md.indexOf('## Around it'))
    const block = lines(around).filter((l) => l.startsWith('- ') || l.startsWith('  - '))
    expect(block[0]).toMatch(/^- \d\d:\d\d:\d\d\.\d{3} 2 · Add todo$/)
    expect(block.slice(1)).toEqual(['  - POST /api/todos/create 500 210 ms', '  - error: Add todo failed: 500', '  - warning: retrying'])
    expect(block).toHaveLength(4)
    expect(around).not.toContain('3 · load')
    expect(md).not.toContain('## In this zip')
  })

  test('copy for AI: p2 stops at the next "## " heading', () => {
    const md = problemMarkdown(session(), 'p2')
    expect(md).toContain('### p2 · Add todo failed: 500')
    expect(md).toContain('```text\nAdd todo failed: 500\n```')
    expect(md).not.toContain('## Timeline')
    expect(md).not.toContain('### p1')
  })

  test('copy for AI: a problem whose section was cut from summary.md → the manifest fallback', () => {
    const exp = session()
    exp.summary = exp.summary.replace(/### p2 ·[\s\S]*?(?=\n## Timeline)/, '')
    const md = problemMarkdown(exp, 'p2')
    expect(md).toContain('### p2 · Add todo failed: 500')
    expect(md).toMatch(/\n\d\d:\d\d:\d\d\.\d{3} · after action 2 · Add todo\n/)
    expect(md).toContain('The details were cut from summary.md; see console.json and network.har.')
    expect(md).toContain('## Around it')
  })

  test('copy for AI: a repeat finds its group\'s section, by id or, past three ids, by its title (Plan 16a)', () => {
    const exp = session()
    const p1 = exp.manifest.problems.find((p) => p.id === 'p1')
    exp.manifest.problems.push({ ...p1, id: 'p8' }, { ...p1, id: 'p9' })
    exp.summary = exp.summary.replace('### p1 · ', '### p1, p8 ×2 · ')
    expect(problemMarkdown(exp, 'p8')).toContain('### p1, p8 ×2 · POST /api/todos/create → 500\n')
    exp.summary = exp.summary.replace('### p1, p8 ×2 · ', '### p1, p5, p8 … ×4 · ')
    const md = problemMarkdown(exp, 'p9')
    expect(md).toContain('### p1, p5, p8 … ×4 · POST /api/todos/create → 500\n')
    expect(md).toContain('Response body:')
    expect(md).not.toContain('were cut from summary.md')
  })

  test('copy for AI: a folded dev warning says so, not that it was cut (Plan 16a)', () => {
    const exp = session()
    exp.manifest.problems.push({ id: 'p9', kind: 'console', at: exp.manifest.problems[0].at, action: 2, title: 'Warning: Each child in a list should have a unique "key" prop.%s', ref: { file: 'console.json', id: 'k9' } })
    exp.summary = exp.summary.replace('\n## Timeline', '\n### Dev warnings (1 in 1 kind)\n\n- p9 · Warning: Each child in a list should have a unique "key" prop.%s\n\n## Timeline')
    const md = problemMarkdown(exp, 'p9')
    expect(md).toContain('### p9 · Warning: Each child in a list should have a unique "key" prop.%s')
    expect(md).toContain('A React dev warning, folded in summary.md; its stack is in console.json (k9).')
    expect(md).not.toContain('### Dev warnings')
    expect(md).not.toContain('were cut from summary.md')
  })

  test('copy for AI: a problem before the first action → the "- before the first action" block', () => {
    const exp = session()
    exp.manifest.problems[0].action = 0
    exp.summary = exp.summary.replace('## Timeline\n\n', '## Timeline\n\n- before the first action\n  - GET /early 404 3 ms\n')
    const around = problemMarkdown(exp, 'p1').split('## Around it')[1]
    expect(around.trim().split('\n')).toEqual(['- before the first action', '  - GET /early 404 3 ms'])
  })

  test('copy for AI: a "## " line inside a fenced body doesn\'t end the section', () => {
    const exp = session()
    exp.summary = exp.summary.replace('{"error":"todo service unavailable"}', '## not a heading')
    expect(problemMarkdown(exp, 'p1')).toContain('## not a heading\n```')
  })
})

// Plan 21 ruling 12: a test opened from a folder-run zip says so first.
describe('copy for AI in a folder run', () => {
  test('problemMarkdown starts with the folder-run line, then a blank line, then today\'s text', async () => {
    const { parseExport } = await import('./load')
    const { unzip } = await import('./unzip')
    const { fixture } = await import('../test/fixtures')
    const { folderLine } = await import('./copy-for-ai')
    const plain = parseExport(unzip(fixture('run.zip')), 'run')
    const id = plain.manifest.problems[0].id
    const today = problemMarkdown(plain, id)
    const exp = { ...plain, folderRun: { name: 'Add todo regression', batchId: 'batch_1', n: 2, of: 3, recording: 'Add todo', recordingRow: 1, recordingRows: 1 } }
    expect(folderLine(exp)).toBe('Folder run "Add todo regression" (batch_1) · test 2 of 3 · Add todo')
    expect(problemMarkdown(exp, id)).toBe(`Folder run "Add todo regression" (batch_1) · test 2 of 3 · Add todo\n\n${today}`)
    const rows = { ...exp, folderRun: { ...exp.folderRun, recordingRow: 2, recordingRows: 4 } }
    expect(folderLine(rows)).toBe('Folder run "Add todo regression" (batch_1) · test 2 of 3 · Add todo · row 2 of 4')
    expect(problemMarkdown(plain, id)).toBe(today)
  })
})
