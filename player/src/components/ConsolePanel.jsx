import { useMemo, useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import { CopyForAIButton } from './CopyForAIButton'
import { JsonTree } from './JsonTree'
import { useFollow } from './useFollow'
import { fmtOffset } from '@/export/format'

const GROUPS = [['error', 'Errors'], ['warning', 'Warnings'], ['info', 'Info'], ['debug', 'Debug']]
const LEVEL_STYLE = { error: 'text-destructive', warning: 'text-amber-600' }

// Every console line (spec §8.3): level and text filters; an error's stack, mapped to project files when
// the export mapped it.
export function ConsolePanel({ exp, rows, problems, startTs, ts, seekCount, onSeek }) {
  const [groups, setGroups] = useState(GROUPS.map(([g]) => g))
  const [text, setText] = useState('')
  const shown = useMemo(() => {
    const needle = text.trim().toLowerCase()
    return rows.filter((r) => groups.includes(r.group) && (!needle || `${r.text}\n${r.stack}`.toLowerCase().includes(needle)))
  }, [rows, groups, text])
  const listRef = useRef(null)
  const { currentId } = useFollow({ rows: shown, ts, listRef, seekCount })
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-1.5">
        <ToggleGroup type="multiple" size="sm" variant="outline" value={groups} onValueChange={setGroups}>
          {GROUPS.map(([g, label]) => <ToggleGroupItem key={g} value={g}>{label}</ToggleGroupItem>)}
        </ToggleGroup>
        <Input aria-label="Filter console" placeholder="Filter" value={text} onChange={(e) => setText(e.target.value)} className="h-8 max-w-64" />
      </div>
      <ol ref={listRef} data-testid="console-list" className="min-h-0 flex-1 overflow-auto font-mono text-xs">
        {shown.map((r) => {
          const problem = problems.get(`console:${r.id}`)
          return (
            <li
              key={r.id}
              data-row-id={r.id}
              data-problem={problem || undefined}
              aria-current={currentId === r.id ? 'true' : undefined}
              onClick={() => onSeek(r.ts)}
              className={cn('cursor-pointer border-b px-3 py-1', problem && 'bg-destructive/10', currentId === r.id && 'bg-accent')}
            >
              <div className="flex gap-2">
                <span className="text-muted-foreground">{fmtOffset(r.ts - startTs)}</span>
                <span className={cn('w-16 shrink-0', LEVEL_STYLE[r.group])}>{r.level}</span>
                <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{r.text}</span>
                {r.location ? <span className="shrink-0 text-muted-foreground">{`${r.location.url.split('/').pop()}:${r.location.line}`}</span> : null}
                {problem ? <span onClick={(e) => e.stopPropagation()}><CopyForAIButton exp={exp} problemId={problem} /></span> : null}
              </div>
              {r.stack ? <pre className="mt-1 whitespace-pre-wrap text-muted-foreground">{r.stack}</pre> : null}
              {Array.isArray(r.args) && r.args.some((a) => a !== null && typeof a === 'object') ? (
                <div className="mt-1" onClick={(e) => e.stopPropagation()}>
                  {r.args.filter((a) => a !== null && typeof a === 'object').map((a, i) => <JsonTree key={i} value={a} />)}
                </div>
              ) : null}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
