import { useRef } from 'react'

// A drag handle between two panes (Plan 15b ruling 8). Drag-only, the user's call: it isn't focusable and takes
// no keys. `onDrag` gets the distance from where the drag started; a double-click resets.
export function Splitter({ orientation, label, testId, onDragStart, onDrag, onDragEnd, onReset }) {
  const start = useRef(null)
  const vertical = orientation === 'vertical'
  const cursor = vertical ? 'col-resize' : 'row-resize'
  const at = (e) => (vertical ? e.clientX : e.clientY)
  const end = (e) => {
    if (start.current === null) return
    start.current = null
    e.currentTarget.releasePointerCapture?.(e.pointerId)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    onDragEnd()
  }
  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={label}
      data-testid={testId}
      className={`group relative z-20 shrink-0 ${vertical ? 'w-1 -mx-0.5 cursor-col-resize' : 'h-1 -my-0.5 cursor-row-resize'}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        start.current = at(e)
        e.currentTarget.setPointerCapture?.(e.pointerId)
        document.body.style.cursor = cursor
        document.body.style.userSelect = 'none'
        onDragStart()
      }}
      onPointerMove={(e) => { if (start.current !== null) onDrag(at(e) - start.current) }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={onReset}
    >
      <div className={`pointer-events-none absolute bg-border group-hover:bg-ring ${vertical ? 'inset-y-0 left-1/2 w-px' : 'inset-x-0 top-1/2 h-px'}`} />
    </div>
  )
}
