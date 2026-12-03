import { describe, expect, test } from 'vitest'
import { callRowsOf, clipRows, consoleRowsOf, currentIndex, marksOf, problemIndex, rangeOf, sideListOf } from './model'
import { parseExport } from './load'
import { unzip } from './unzip'
import { fixture, sessionZip, withLeadIn } from '../test/fixtures'

const T = 1792490400000
const session = () => parseExport(unzip(sessionZip()), 'session')
const run = () => parseExport(unzip(fixture('run.zip')), 'run')
const recording = () => parseExport(unzip(fixture('recording.zip')), 'recording')
const noReplay = () => parseExport(unzip(fixture('no-replay.zip')), 'no-replay')

describe('model', () => {
  test('rangeOf: the session runs T…T+10000 and opens at T; the run opens at its first event, after the leading gap', () => {
    expect(rangeOf(session())).toEqual({ startTs: T, endTs: T + 10000, initialTs: T })
    expect(rangeOf(run())).toEqual({ startTs: T, endTs: T + 7000, initialTs: T + 1000 })
    expect(rangeOf(noReplay())).toEqual({ startTs: T, endTs: T + 7000, initialTs: T })
  })

  test('rangeOf: a run with a lead-in starts at startedAt and opens there (spec §9)', () => {
    expect(rangeOf(withLeadIn(run(), 60000))).toEqual({ startTs: T, endTs: T + 7000, initialTs: T })
  })

  test('rangeOf: the same for an old recording export; a session is unchanged', () => {
    expect(rangeOf(withLeadIn(recording(), 60000)).startTs).toBe(recording().manifest.startedAt)
    expect(rangeOf(withLeadIn(session(), 60000)).startTs).toBe(T - 60000)
  })

  test('clipRows drops rows before the start; marksOf drops actions and problems before it', () => {
    expect(clipRows([{ ts: T - 1 }, { ts: T }, { ts: T + 5 }], T)).toEqual([{ ts: T }, { ts: T + 5 }])
    const exp = withLeadIn(run(), 60000)
    exp.manifest.problems.push({ id: 'p9', at: T - 30000, title: 'before', kind: 'console' })
    exp.actions = [{ n: 0, actedAt: T - 20000, label: 'before' }, ...exp.actions]
    const marks = marksOf(exp, rangeOf(exp))
    expect(marks.problems.map((p) => p.id)).not.toContain('p9')
    expect(marks.actions.map((a) => a.n)).not.toContain(0)
  })

  test('marksOf: the session has 3 action marks, 2 problem marks and the missed-batches gap', () => {
    const exp = session()
    const marks = marksOf(exp, rangeOf(exp))
    expect(marks.actions.map((a) => [a.n, a.ts - T])).toEqual([[1, 0], [2, 2000], [3, 9000]])
    expect(marks.problems.map((p) => [p.id, p.ts - T, p.kind])).toEqual([['p1', 2050, 'call'], ['p2', 2300, 'console']])
    expect(marks.gaps).toEqual([{ from: T + 4000, to: T + 6000, reason: 'missed batches' }])
  })

  test('marksOf: a gap is clipped to the range, and one wholly outside it is dropped', () => {
    const exp = session()
    exp.manifest.gaps = [{ from: T - 5000, to: T + 1000, reason: 'before the recording' }, { from: T + 20000, to: T + 30000, reason: 'disk ceiling' }]
    expect(marksOf(exp, rangeOf(exp)).gaps).toEqual([{ from: T, to: T + 1000, reason: 'before the recording' }])
  })

  test('sideListOf: a run lists "Steps & checkpoints" with pass/fail, step 4\'s reason, and no time for the skipped step', () => {
    const list = sideListOf(run())
    expect(list.title).toBe('Steps & checkpoints')
    expect(list.items.map((i) => i.status)).toEqual(['pass', 'pass', 'pass', 'fail', 'skipped'])
    expect(list.items[3]).toMatchObject({ key: 'step:4', n: 4, label: 'Todo added', reason: 'expected "Todo added" but the page shows "Something went wrong"', ts: T + 6200 })
    expect(list.items[1].ts).toBe(T + 2900)
    expect(list.items[4].ts).toBeNull()
  })

  test('sideListOf: a recording is "Steps" with no status; a session is "What you did"', () => {
    const rec = sideListOf(recording())
    expect(rec.title).toBe('Steps')
    expect(rec.items.map((i) => i.status)).toEqual([null, null, null])
    const ses = sideListOf(session())
    expect(ses.title).toBe('What you did')
    expect(ses.items.map((i) => i.label)).toEqual(['load /en/app/overview', 'Add todo', 'load /en/app/todos/1/edit'])
  })

  test('sideListOf: a run with no artifact falls back to actions.json, keeping the statuses it has', () => {
    const exp = run()
    exp.steps = null
    const list = sideListOf(exp)
    expect(list.title).toBe('Steps & checkpoints')
    expect(list.items.map((i) => i.status)).toEqual(['pass', 'pass', 'pass', 'fail'])
  })

  test('callRowsOf: row c2 is POST create → 500, an error; c1 a 200', () => {
    const rows = callRowsOf(session().har)
    expect(rows.map((r) => r.id)).toEqual(['c1', 'c2'])
    expect(rows[1]).toMatchObject({ name: 'create', method: 'POST', status: 500, statusLabel: '500', isError: true, type: 'fetch', ts: T + 2050, timeMs: 210 })
    expect(rows[0]).toMatchObject({ name: 'stats', statusLabel: '200', isError: false, size: 10 })
  })

  test('callRowsOf: a status-0 entry with _error is "(failed)" with its error; a query stays in the name; the root path names the host', () => {
    const har = { log: { entries: [
      { startedDateTime: new Date(T).toISOString(), time: 5, request: { method: 'GET', url: 'http://h.test/api/x?id=7' }, response: { status: 0, content: {} }, _error: 'net::ERR_FAILED', _sidekick: { id: 'c9', truncated: true, timing: 'route' } },
      { startedDateTime: new Date(T + 1).toISOString(), time: 1, request: { method: 'GET', url: 'http://h.test/' }, response: { status: 200, content: { size: 2048 } }, _sidekick: { id: 'n1', bodySkipped: 'image' } }
    ] } }
    const [failed, root] = callRowsOf(har)
    expect(failed).toMatchObject({ name: 'x?id=7', statusLabel: '(failed)', isError: true, error: 'net::ERR_FAILED', truncated: true, timingSource: 'route' })
    expect(root).toMatchObject({ name: 'h.test', size: 2048, bodySkipped: 'image' })
  })

  test('consoleRowsOf: error, exception and assert are errors; warning; debug; the rest info', () => {
    const rows = consoleRowsOf([
      { id: 'k1', at: 1, level: 'error', text: 'a' }, { id: 'k2', at: 2, level: 'exception', text: 'b', stack: 's' },
      { id: 'k3', at: 3, level: 'assert', text: 'c' }, { id: 'k4', at: 4, level: 'warning', text: 'd' },
      { id: 'k5', at: 5, level: 'debug', text: 'e' }, { id: 'k6', at: 6, level: 'log', text: 'f', args: [1] }, { id: 'k7', at: 7, level: 'table', text: 'g' }
    ])
    expect(rows.map((r) => r.group)).toEqual(['error', 'error', 'error', 'warning', 'debug', 'info', 'info'])
    expect(rows[1]).toMatchObject({ id: 'k2', ts: 2, stack: 's' })
    expect(rows[5].args).toEqual([1])
  })

  test('problemIndex: maps call:c2 → p1 and console:k1 → p2 (session), and step:4 → p3 (run)', () => {
    const s = problemIndex(session().manifest)
    expect([s.get('call:c2'), s.get('console:k1')]).toEqual(['p1', 'p2'])
    expect(problemIndex(run().manifest).get('step:4')).toBe('p3')
  })

  test('currentIndex: the last row at or before ts; -1 before the first', () => {
    const rows = [{ ts: 10 }, { ts: 20 }, { ts: 20 }, { ts: 30 }]
    expect(currentIndex(rows, 5)).toBe(-1)
    expect(currentIndex(rows, 10)).toBe(0)
    expect(currentIndex(rows, 25)).toBe(2)
    expect(currentIndex(rows, 99)).toBe(3)
    expect(currentIndex([], 5)).toBe(-1)
  })
})
