import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { fmtClock, fmtDuration } from '@/export/format'

const OUTCOME_STYLE = { passed: 'bg-green-600 text-white', failed: 'bg-destructive text-white', aborted: 'bg-destructive text-white' }
const isFailed = (t) => t.outcome === 'failed' || t.outcome === 'aborted'

function when(ms) {
  if (!Number.isFinite(ms)) return 'unknown time'
  const d = new Date(ms)
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${fmtClock(ms).slice(0, 5)}`
}

function TestRow({ test, error, onPick }) {
  const notRun = test.outcome === 'not-run'
  const rows = Number(test.recordingRows) > 1
  const inputs = (test.inputs || []).map((i) => `${i.name} = ${i.value}`)
  return (
    <li>
      <button
        type="button"
        data-testid={`test-row-${test.n}`}
        data-tint={isFailed(test) ? 'failed' : notRun ? 'not-run' : ''}
        disabled={notRun}
        onClick={() => onPick(test.n)}
        className={`flex w-full items-start gap-3 rounded-md px-3 py-2 text-left text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 ${isFailed(test) ? 'bg-destructive/10' : ''}`}
      >
        <span className="w-6 shrink-0 text-right font-mono text-muted-foreground">{test.n}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{notRun ? test.why : test.recording}</span>
          {rows ? <span className="block truncate text-xs text-muted-foreground">{[`row ${test.recordingRow} of ${test.recordingRows}`, ...inputs].join(' · ')}</span> : null}
          {isFailed(test) && test.why ? <span className="block text-xs text-destructive">{test.why}</span> : null}
          {error ? <span className="block text-xs text-destructive" role="alert">{error}</span> : null}
        </span>
        {notRun ? null : <Badge className={OUTCOME_STYLE[test.outcome] || ''} variant="secondary">{test.outcome}</Badge>}
        {notRun ? null : <span className="shrink-0 text-xs text-muted-foreground">{fmtDuration(test.ms)}</span>}
      </button>
    </li>
  )
}

// Plan 21 ruling 12: the tests of a folder run, over the player. It can't be dismissed until a test is open.
export function TestList({ run, open, dismissible, errors, onPick, onClose, onOpenAnother }) {
  const m = run.manifest
  const t = m.totals || {}
  const keep = (e) => { if (!dismissible) e.preventDefault() }
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && dismissible) onClose() }}>
      <DialogContent data-testid="test-list" showCloseButton={dismissible} onEscapeKeyDown={keep} onInteractOutside={keep} className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{m.title || 'Folder run'}</DialogTitle>
          <DialogDescription>{`${t.tests} tests · ${when(m.startedAt)} · ${m.env || 'unknown env'} · ${m.user || 'unknown user'} · ${fmtDuration(m.durationMs)}`}</DialogDescription>
          <p className="text-sm">{`${t.passed} passed · ${t.failed} failed${t.notRun ? ` · ${t.notRun} not run` : ''}`}</p>
        </DialogHeader>
        <ol className="max-h-[60vh] overflow-y-auto">
          {run.tests.map((test) => <TestRow key={test.n} test={test} error={errors[test.n]} onPick={onPick} />)}
        </ol>
        {dismissible ? null : (
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={onOpenAnother}>Open another</Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
