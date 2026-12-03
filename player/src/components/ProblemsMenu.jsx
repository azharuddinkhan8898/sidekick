import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { CopyForAIButton } from './CopyForAIButton'
import { fmtOffset } from '@/export/format'

// Problems are the way in (spec G5, ruling 16): every problem in time order, each with Go to and Copy for AI.
export function ProblemsMenu({ exp, startTs, onSeek }) {
  const [open, setOpen] = useState(false)
  const problems = exp.manifest.problems
  if (!problems.length) return <span className="text-sm text-muted-foreground">No problems</span>
  const dropped = exp.manifest.problemsDropped
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="destructive">{problems.length === 1 ? '1 problem' : `${problems.length} problems`}</Button>
      </PopoverTrigger>
      {/* Focus doesn't go back to the trigger on close, so Space after Go to plays rather than reopening the list. */}
      <PopoverContent align="start" className="w-[32rem] p-0" onCloseAutoFocus={(e) => e.preventDefault()}>
        <ul className="max-h-96 divide-y overflow-auto">
          {problems.map((p) => (
            <li key={p.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="font-mono text-xs text-muted-foreground">{fmtOffset(p.at - startTs)}</span>
              <span className="min-w-0 flex-1 truncate" title={p.title}>{p.title}</span>
              <Button size="xs" variant="secondary" onClick={() => { onSeek(p.at); setOpen(false) }}>Go to</Button>
              <CopyForAIButton exp={exp} problemId={p.id} />
            </li>
          ))}
        </ul>
        {dropped ? <p className="border-t px-3 py-2 text-xs text-muted-foreground">and {dropped} more in summary.md</p> : null}
      </PopoverContent>
    </Popover>
  )
}
