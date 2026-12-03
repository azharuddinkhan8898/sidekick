import { useEffect, useRef } from 'react'
import { toFramePoint, toPaneBox } from '@/inspect/geometry'
import { elementAt, labelOf, rectOf } from '@/inspect/pick'

const raf = (fn) => (typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame(fn) : window.setTimeout(fn, 16))
const unraf = (id) => (typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame(id) : window.clearTimeout(id))

// Over the replay (Plan 15b rulings 9–10): while `active` it takes the pointer, maps it through the fit
// scale and asks the replayed document what's there, at most once a frame. The hover box (from the picker or
// a tree row) is drawn here, in the player: nothing is ever written into the replayed document, which rrweb
// diffs on later mutations. The selection has no box: the Elements tree shows it.
export function InspectLayer({ replayer, fitRef, active, hoverEl, onHover, onPick }) {
  const ref = useRef(null)
  const pending = useRef(null)
  const frame = useRef(0)
  const docOf = () => (replayer && replayer.iframe ? replayer.iframe.contentDocument : null)

  useEffect(() => () => { if (frame.current) unraf(frame.current) }, [])
  useEffect(() => { if (!active && frame.current) { unraf(frame.current); frame.current = 0 } }, [active])

  const elementUnder = (clientX, clientY) => {
    const layer = ref.current
    const doc = docOf()
    if (!layer || !doc) return null
    const point = toFramePoint(clientX, clientY, layer.getBoundingClientRect(), fitRef.current)
    return point ? elementAt(doc, point.x, point.y) : null
  }

  const boxOf = (el) => {
    const doc = docOf()
    const fit = fitRef.current
    if (!el || el.isConnected === false || !doc || !fit) return null
    const rect = rectOf(el, doc)
    return { rect, box: toPaneBox(rect, fit) }
  }
  const hover = boxOf(hoverEl)
  const place = ({ box }) => ({ left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` })

  return (
    <div
      ref={ref}
      data-testid="inspect-layer"
      className="absolute inset-0 z-[5]"
      style={{ pointerEvents: active ? 'auto' : 'none', cursor: active ? 'crosshair' : undefined }}
      onPointerMove={(e) => {
        if (!active) return
        pending.current = { x: e.clientX, y: e.clientY }
        if (frame.current) return
        frame.current = raf(() => {
          frame.current = 0
          const at = pending.current
          if (at) onHover(elementUnder(at.x, at.y))
        })
      }}
      onPointerLeave={() => { if (active) onHover(null) }}
      onClick={(e) => {
        if (!active) return
        const el = elementUnder(e.clientX, e.clientY)
        if (el) onPick(el)
      }}
    >
      {hover ? (
        <>
          <div data-testid="inspect-hover" className="pointer-events-none absolute border border-action bg-action/20" style={place(hover)} />
          <span
            data-testid="inspect-label"
            className="pointer-events-none absolute -translate-y-full whitespace-nowrap rounded bg-foreground px-1.5 py-0.5 font-mono text-[11px] text-background"
            style={{ left: `${hover.box.left}px`, top: `${Math.max(16, hover.box.top)}px` }}
          >
            {`${labelOf(hoverEl)} · ${Math.round(hover.rect.width)} × ${Math.round(hover.rect.height)}`}
          </span>
        </>
      ) : null}
    </div>
  )
}
