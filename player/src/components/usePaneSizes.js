import { useEffect, useRef, useState } from 'react'
import { BOTTOM_DEFAULT_FRACTION, SIDE_DEFAULT_PX, clampBottom, clampSide, readLayout, writeLayout } from '@/lib/layout'

const safeStorage = () => {
  try { return window.localStorage } catch { return undefined }
}

// The side list's width and the bottom's height in px, already clamped; `null` = the default (the bottom's is
// a share of the window, so it stays CSS). Dragging the side splitter left widens the side; the bottom one up
// grows the bottom. A drag's sizes are stored at its end.
export function usePaneSizes({ storage = safeStorage() } = {}) {
  const [stored, setStored] = useState(() => readLayout(storage))
  const [view, setView] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  const startRef = useRef(0)
  const latest = useRef(stored)
  latest.current = stored

  useEffect(() => {
    const onResize = () => setView({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const side = stored.side === null ? null : clampSide(stored.side, view.width)
  const bottom = stored.bottom === null ? null : clampBottom(stored.bottom, view.height)
  const update = (next) => { latest.current = next; setStored(next) }
  const save = (next) => { update(next); writeLayout(storage, next) }

  return {
    side,
    bottom,
    startSide: () => { startRef.current = side === null ? SIDE_DEFAULT_PX : side },
    dragSide: (dx) => update({ ...latest.current, side: clampSide(startRef.current - dx, view.width) }),
    startBottom: () => { startRef.current = bottom === null ? Math.round(view.height * BOTTOM_DEFAULT_FRACTION) : bottom },
    dragBottom: (dy) => update({ ...latest.current, bottom: clampBottom(startRef.current - dy, view.height) }),
    commit: () => writeLayout(storage, latest.current),
    resetSide: () => save({ ...latest.current, side: null }),
    resetBottom: () => save({ ...latest.current, bottom: null })
  }
}
