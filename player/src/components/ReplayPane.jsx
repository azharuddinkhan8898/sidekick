import { useEffect, useRef } from 'react'
import { fitScale } from '@/playback/fit'
import { InspectLayer } from './InspectLayer'

// The replayed page, scaled to fit, with ruling 8's notes over it. rrweb's Replayer mounts into `rootRef`.
// The last fit goes to `fitRef` for the inspect layer (Plan 15b): { scale, left, top, width, height }.
export function ReplayPane({ exp, rootRef, replayer, replayError, gap, fitRef, inspect }) {
  const paneRef = useRef(null)

  useEffect(() => {
    const pane = paneRef.current
    const wrapper = replayer && replayer.wrapper
    if (!pane || !wrapper) return undefined
    let view = { width: 0, height: 0 }
    const fit = () => {
      const iframe = replayer.iframe
      const width = view.width || (iframe && Number(iframe.width)) || 0
      const height = view.height || (iframe && Number(iframe.height)) || 0
      const scale = fitScale(pane.clientWidth, pane.clientHeight, width, height)
      const left = Math.max(0, (pane.clientWidth - width * scale) / 2)
      const top = Math.max(0, (pane.clientHeight - height * scale) / 2)
      wrapper.style.transformOrigin = 'top left'
      wrapper.style.transform = `scale(${scale})`
      wrapper.style.position = 'absolute'
      wrapper.style.left = `${left}px`
      wrapper.style.top = `${top}px`
      if (fitRef) fitRef.current = { scale, left, top, width, height }
    }
    replayer.on('resize', (dims) => { if (dims) view = dims; fit() })
    const observer = new ResizeObserver(fit)
    observer.observe(pane)
    fit()
    return () => observer.disconnect()
  }, [replayer, fitRef])

  const note = replayError || (!exp.replay ? exp.replayNote : '')
  return (
    <div ref={paneRef} data-testid="replay" className="relative min-w-0 flex-1 overflow-hidden bg-muted">
      {exp.missingSheets.length ? (
        <div className="absolute inset-x-0 top-0 z-10 bg-amber-100 px-3 py-1 text-xs text-amber-900">
          {`${exp.missingSheets.length} stylesheet(s) missing from this export, so the page may look unstyled.`}
        </div>
      ) : null}
      <div ref={rootRef} className="absolute inset-0" />
      {replayer && inspect ? <InspectLayer replayer={replayer} fitRef={fitRef} {...inspect} /> : null}
      {note ? (
        <div className="absolute inset-0 flex items-center justify-center p-8 text-center text-sm text-muted-foreground">{note}</div>
      ) : gap ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/70">
          <span data-testid="replay-note" className="rounded-md border bg-background px-3 py-2 text-sm">{`Not recorded here: ${gap.reason}.`}</span>
        </div>
      ) : null}
    </div>
  )
}
