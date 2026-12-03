import { useMemo, useRef } from 'react'
import { cn } from '@/lib/utils'
import { CopyForAIButton } from './CopyForAIButton'
import { useFollow } from './useFollow'
import { sideListOf } from '@/export/model'
import { fmtOffset } from '@/export/format'

const STATUS_STYLE = { pass: 'bg-green-600 text-white', fail: 'bg-destructive text-white', na: 'bg-muted text-muted-foreground', skipped: 'bg-muted text-muted-foreground' }
const STATUS_TEXT = { na: 'n/a' }

// Steps & checkpoints (run), Steps (recording) or What you did (session), spec §8.3. A click seeks to the
// step's action time.
export function SideList({ exp, problems, startTs, ts, seekCount, onSeek }) {
  const list = useMemo(() => sideListOf(exp), [exp])
  const timed = useMemo(() => list.items.filter((i) => i.ts !== null).map((i) => ({ id: i.key, ts: i.ts })).sort((a, b) => a.ts - b.ts), [list])
  const listRef = useRef(null)
  const { currentId } = useFollow({ rows: timed, ts, listRef, seekCount })
  return (
    <div className="flex h-full flex-col">
      <h2 className="border-b px-3 py-2 text-sm font-medium">{list.title}</h2>
      <ol ref={listRef} className="min-h-0 flex-1 overflow-auto text-sm">
        {list.items.map((item) => {
          const problem = problems.get(item.key)
          return (
            <li
              key={item.key}
              data-row-id={item.key}
              data-problem={problem || undefined}
              aria-current={currentId === item.key ? 'true' : undefined}
              className={cn('border-b px-3 py-1.5', problem && 'bg-destructive/10', currentId === item.key && 'bg-accent')}
            >
              <div className="flex items-start gap-2">
                {item.ts !== null ? (
                  <button type="button" data-seek className="min-w-0 flex-1 text-left" onClick={(e) => { e.currentTarget.blur(); onSeek(item.ts) }}>
                    <Label item={item} startTs={startTs} />
                  </button>
                ) : (
                  <div className="min-w-0 flex-1 text-muted-foreground"><Label item={item} startTs={startTs} /></div>
                )}
                {item.status ? (
                  <span className={cn('rounded px-1.5 text-xs', STATUS_STYLE[item.status] || 'bg-muted')}>{STATUS_TEXT[item.status] || item.status}</span>
                ) : null}
              </div>
              {item.reason ? <p className="mt-1 text-xs text-destructive">{item.reason}</p> : null}
              {problem ? <div className="mt-1"><CopyForAIButton exp={exp} problemId={problem} /></div> : null}
            </li>
          )
        })}
      </ol>
    </div>
  )
}

function Label({ item, startTs }) {
  return (
    <span className="flex gap-2">
      <span className="text-muted-foreground tabular-nums">{item.n}</span>
      <span className="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
      {item.ts !== null ? <span className="font-mono text-xs text-muted-foreground">{fmtOffset(item.ts - startTs)}</span> : null}
    </span>
  )
}
