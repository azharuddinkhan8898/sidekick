import { useEffect, useState } from 'react'

// The controller's time and state, re-read on every tick, seek and state change.
export function usePlayback(controller) {
  const [state, setState] = useState({ ts: controller ? controller.getTs() : 0, playing: false, seeks: 0 })
  useEffect(() => {
    if (!controller) return undefined
    const update = (event) => setState((prev) => ({
      ts: controller.getTs(),
      playing: controller.isPlaying(),
      seeks: prev.seeks + (event && event.type === 'seek' ? 1 : 0)
    }))
    update()
    return controller.subscribe(update)
  }, [controller])
  return state
}
