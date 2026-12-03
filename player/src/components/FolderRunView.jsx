import { useEffect, useState } from 'react'
import { Player } from './Player'
import { TestList } from './TestList'
import { ExportBoundary } from './ExportBoundary'
import { ExportError } from '@/export/unzip'

const openable = (t) => t.outcome !== 'not-run'

// Plan 21 ruling 12: a folder run — its list first, then one test at a time in a fresh Player (`key`), with
// ‹ › stepping over the tests that ran. Each test's export is released when it closes.
export function FolderRunView({ run, makeReplayer, onOpenAnother }) {
  const [current, setCurrent] = useState(null)
  const [listOpen, setListOpen] = useState(true)
  const [errors, setErrors] = useState({})
  useEffect(() => () => { if (current && current.exp.release) current.exp.release() }, [current])

  const pick = (n) => {
    let exp
    try {
      exp = run.loadTest(n)
    } catch (err) {
      const sentence = err instanceof ExportError ? err.message : "This test couldn't be opened."
      setErrors((e) => ({ ...e, [n]: `Test ${n} can't be opened: ${sentence}` }))
      setListOpen(true)
      return
    }
    setErrors((e) => { const { [n]: _gone, ...rest } = e; return rest })
    setCurrent({ n, exp })
    setListOpen(false)
  }

  const tests = run.tests.filter(openable)
  const at = current ? tests.findIndex((t) => t.n === current.n) : -1
  const prev = at > 0 ? tests[at - 1] : null
  const next = at >= 0 && at < tests.length - 1 ? tests[at + 1] : null
  const list = (
    <TestList
      run={run} open={listOpen} dismissible={Boolean(current)} errors={errors}
      onPick={pick} onClose={() => setListOpen(false)} onOpenAnother={onOpenAnother}
    />
  )
  if (!current) return list
  const f = current.exp.folderRun
  const switcher = {
    n: f.n, of: f.of, recording: f.recording, recordingRow: f.recordingRow, recordingRows: f.recordingRows,
    onPrev: prev ? () => pick(prev.n) : null,
    onNext: next ? () => pick(next.n) : null,
    onList: () => setListOpen(true)
  }
  return (
    <>
      <ExportBoundary key={current.n} onError={(sentence) => { setErrors((e) => ({ ...e, [current.n]: `Test ${current.n} can't be opened: ${sentence}` })); setCurrent(null); setListOpen(true) }}>
        <Player key={current.n} exp={current.exp} makeReplayer={makeReplayer} onOpenAnother={onOpenAnother} switcher={switcher} />
      </ExportBoundary>
      {list}
    </>
  )
}
