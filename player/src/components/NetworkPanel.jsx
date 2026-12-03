import { useMemo, useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { CallDetail } from './CallDetail'
import { CopyForAIButton } from './CopyForAIButton'
import { useFollow } from './useFollow'
import { fmtBytes } from '@/export/format'

const COLUMNS = ['Name', 'Status', 'Type', 'Size', 'Time', 'Waterfall']

// Chrome's Network columns (spec §8.3); a click seeks to the call and opens it.
export function NetworkPanel({ exp, rows, problems, range, ts, seekCount, onSeek }) {
  const [text, setText] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [selected, setSelected] = useState(null)
  const shown = useMemo(() => {
    const needle = text.trim().toLowerCase()
    return rows.filter((r) => (!errorsOnly || r.isError) && (!needle || r.url.toLowerCase().includes(needle)))
  }, [rows, text, errorsOnly])
  const listRef = useRef(null)
  const { currentId } = useFollow({ rows: shown, ts, listRef, seekCount })
  const span = Math.max(1, range.endTs - range.startTs)
  const open = rows.find((r) => r.id === selected) || null
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b px-3 py-1.5 text-xs">
        <Input aria-label="Filter network" placeholder="Filter" value={text} onChange={(e) => setText(e.target.value)} className="h-8 max-w-64" />
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} />
          errors only
        </label>
      </div>
      <div className="flex min-h-0 flex-1">
        <div ref={listRef} data-testid="network-list" className="min-h-0 min-w-0 flex-1 overflow-auto">
          <table className="w-full table-fixed text-xs">
            <thead className="sticky top-0 bg-background text-left">
              <tr className="border-b">
                {COLUMNS.map((c) => <th key={c} scope="col" className={cn('px-2 py-1 font-medium', c === 'Name' ? 'w-[34%]' : c === 'Waterfall' ? 'w-[22%]' : '')}>{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const problem = problems.get(`call:${r.id}`)
                return (
                  <tr
                    key={r.id}
                    data-row-id={r.id}
                    data-problem={problem || undefined}
                    aria-current={currentId === r.id ? 'true' : undefined}
                    onClick={() => { setSelected(r.id); onSeek(r.ts) }}
                    className={cn('cursor-pointer border-b', r.isError && 'text-destructive', problem && 'bg-destructive/10', currentId === r.id && 'bg-accent', selected === r.id && 'outline outline-1 outline-ring')}
                  >
                    <td className="truncate px-2 py-1" title={r.url}>
                      <span className="flex items-center gap-1">
                        <span className="min-w-0 flex-1 truncate">{r.name}</span>
                        {problem ? <span onClick={(e) => e.stopPropagation()}><CopyForAIButton exp={exp} problemId={problem} /></span> : null}
                      </span>
                    </td>
                    <td className="px-2 py-1" title={r.error || ''}>{r.statusLabel}</td>
                    <td className="px-2 py-1">{r.type}</td>
                    <td className="px-2 py-1">{fmtBytes(r.size)}</td>
                    <td className="px-2 py-1">{`${Math.round(r.timeMs)} ms`}</td>
                    <td className="px-2 py-1">
                      <div className="relative h-2">
                        <div
                          className={cn('absolute top-0 h-2 min-w-px rounded-sm', r.isError ? 'bg-problem' : 'bg-action')}
                          style={{ left: `${((r.ts - range.startTs) / span) * 100}%`, width: `${(r.timeMs / span) * 100}%` }}
                        />
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {open ? <CallDetail row={open} onClose={() => setSelected(null)} /> : null}
      </div>
    </div>
  )
}
