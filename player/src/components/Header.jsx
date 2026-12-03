import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ProblemsMenu } from './ProblemsMenu'
import { downloadBytes } from '@/lib/download'
import { fmtClock, fmtDuration } from '@/export/format'

const KIND = { run: 'Run', recording: 'Recording', session: 'Session' }
const OUTCOME_STYLE = { passed: 'bg-green-600 text-white', failed: 'bg-destructive text-white' }

// Plan 21 ruling 12: ‹ n of N · recording ▾ › in place of the kind and title, for a test of a folder run.
function Switcher({ switcher }) {
  const { n, of, recording, recordingRow, recordingRows } = switcher
  return (
    <span className="flex items-center gap-1">
      <Button size="icon-xs" variant="outline" data-testid="switcher-prev" aria-label="Previous test" disabled={!switcher.onPrev} onClick={switcher.onPrev}>‹</Button>
      <Button size="sm" variant="ghost" data-testid="switcher-title" title="All the tests in this folder run" onClick={switcher.onList}>
        {`${n} of ${of} · ${recording}${Number(recordingRows) > 1 ? ` · row ${recordingRow}` : ''} ▾`}
      </Button>
      <Button size="icon-xs" variant="outline" data-testid="switcher-next" aria-label="Next test" disabled={!switcher.onNext} onClick={switcher.onNext}>›</Button>
    </span>
  )
}

// kind · status · env · user · time · duration, then Download HAR and Open another (spec §8.3).
export function Header({ exp, startTs, onSeek, onOpenAnother, switcher = null }) {
  const m = exp.manifest
  const duration = Number.isFinite(m.durationMs) ? m.durationMs : m.endedAt - m.startedAt
  const started = new Date(m.startedAt)
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2 text-sm">
      {switcher ? <Switcher switcher={switcher} /> : (
        <>
          <Badge variant="outline">{KIND[m.kind] || 'Export'}</Badge>
          <span className="font-medium">{m.title || 'untitled'}</span>
        </>
      )}
      {exp.outcome ? <Badge className={OUTCOME_STYLE[exp.outcome] || ''} variant="secondary">{exp.outcome}</Badge> : null}
      <ProblemsMenu exp={exp} startTs={startTs} onSeek={onSeek} />
      <span className="text-muted-foreground" title={m.origin || ''}>{m.env || 'unknown env'}</span>
      {m.user ? <span className="text-muted-foreground">{m.user}</span> : null}
      {Number.isFinite(m.startedAt) ? (
        <span className="text-muted-foreground" title={started.toISOString()}>
          {started.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, {fmtClock(m.startedAt)}
        </span>
      ) : <span className="text-muted-foreground">unknown time</span>}
      <span className="text-muted-foreground">{fmtDuration(duration)}</span>
      {m.app ? (
        <span className="font-mono text-xs text-muted-foreground">
          {`${m.app.branch} @ ${String(m.app.commit).slice(0, 9)}${m.app.dirty ? ' (uncommitted changes)' : ''}`}
        </span>
      ) : null}
      <span className="ml-auto flex gap-2">
        <Button size="sm" variant="outline" disabled={!exp.harBytes} onClick={() => downloadBytes(exp.harBytes, `${exp.name}.har`)}>
          Download HAR
        </Button>
        <Button size="sm" variant="outline" onClick={onOpenAnother}>Open another</Button>
      </span>
    </header>
  )
}
