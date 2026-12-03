import { useState } from 'react'
import { Pause, Play, SquareMousePointer } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { fmtOffset } from '@/export/format'

const HATCH = 'repeating-linear-gradient(45deg, var(--muted-foreground) 0 2px, transparent 2px 6px)'

// Play/pause, the time, the track with its marks, speed and skip idle (spec §8.3). Dragging the track moves
// the label and the playhead only; the seek happens on release (ruling 13).
export function Timeline({ range, marks, ts, playing, onPlay, onPause, onSeek, onSpeed, onSkipIdle, canInspect = false, inspecting = false, onInspect = () => {} }) {
  const [drag, setDrag] = useState(null)
  const [speed, setSpeed] = useState('1')
  const [skipIdle, setSkipIdle] = useState(false)
  const span = Math.max(1, range.endTs - range.startTs)
  const pct = (t) => `${Math.min(100, Math.max(0, ((t - range.startTs) / span) * 100))}%`
  const shown = drag !== null ? drag : ts
  const tsAt = (el, clientX) => {
    const box = el.getBoundingClientRect()
    const f = box.width > 0 ? Math.min(1, Math.max(0, (clientX - box.left) / box.width)) : 0
    return Math.round(range.startTs + f * span)
  }
  const mark = (key, at, className, title, style) => (
    <button
      key={key}
      type="button"
      data-mark={key}
      title={title}
      aria-label={title}
      className={`absolute top-0 h-full -translate-x-1/2 ${className}`}
      style={{ left: pct(at), ...style }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.currentTarget.blur(); onSeek(at) }}
    />
  )
  return (
    <div data-testid="timeline" data-playhead-ts={ts} className="flex items-center gap-3 border-t px-4 py-2 text-sm">
      {canInspect ? (
        <Button
          size="icon-sm"
          variant={inspecting ? 'secondary' : 'ghost'}
          aria-label="Inspect element"
          aria-pressed={inspecting}
          title="Inspect element (Esc to stop)"
          onClick={(e) => { e.currentTarget.blur(); onInspect() }}
        >
          <SquareMousePointer />
        </Button>
      ) : null}
      <Button size="icon-sm" variant="ghost" aria-label={playing ? 'Pause' : 'Play'} onClick={playing ? onPause : onPlay}>
        {playing ? <Pause /> : <Play />}
      </Button>
      <span data-testid="time-label" className="font-mono text-xs tabular-nums">{`${fmtOffset(shown - range.startTs)} / ${fmtOffset(span)}`}</span>
      <div
        data-testid="track"
        className="relative h-6 min-w-0 flex-1 cursor-pointer rounded bg-muted"
        onPointerDown={(e) => { e.currentTarget.setPointerCapture?.(e.pointerId); setDrag(tsAt(e.currentTarget, e.clientX)) }}
        onPointerMove={(e) => { if (drag !== null) setDrag(tsAt(e.currentTarget, e.clientX)) }}
        onPointerUp={(e) => { if (drag !== null) { const at = tsAt(e.currentTarget, e.clientX); setDrag(null); onSeek(at) } }}
        onPointerCancel={() => setDrag(null)}
      >
        {marks.gaps.map((g, i) => (
          <button
            key={`gap:${i}`}
            type="button"
            data-mark={`gap:${i}`}
            title={`not recorded: ${g.reason}`}
            aria-label={`not recorded: ${g.reason}`}
            className="absolute top-0 h-full opacity-40"
            style={{ left: pct(g.from), width: `calc(${pct(g.to)} - ${pct(g.from)})`, background: HATCH }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.currentTarget.blur(); onSeek(g.from) }}
          />
        ))}
        {marks.actions.map((a) => mark(`action:${a.n}`, a.ts, 'w-0.5 bg-action', `${a.n} · ${a.label}`))}
        {marks.problems.map((p) => mark(`problem:${p.id}`, p.ts, 'w-1 bg-problem', `${p.id} · ${p.title}`))}
        <div className="pointer-events-none absolute -top-1 h-8 w-0.5 -translate-x-1/2 bg-foreground" style={{ left: pct(shown) }} />
      </div>
      <span className="hidden text-xs text-muted-foreground lg:inline">blue = actions, red = problems, hatched = gaps</span>
      <ToggleGroup type="single" size="sm" variant="outline" value={speed} onValueChange={(v) => { if (v) { setSpeed(v); onSpeed(Number(v)) } }}>
        <ToggleGroupItem value="1">1×</ToggleGroupItem>
        <ToggleGroupItem value="2">2×</ToggleGroupItem>
        <ToggleGroupItem value="4">4×</ToggleGroupItem>
      </ToggleGroup>
      <label className="flex items-center gap-1 text-xs">
        <input type="checkbox" checked={skipIdle} onChange={(e) => { setSkipIdle(e.target.checked); onSkipIdle(e.target.checked) }} />
        skip idle
      </label>
    </div>
  )
}
