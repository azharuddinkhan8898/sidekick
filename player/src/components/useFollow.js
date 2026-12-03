import { useEffect, useRef, useState } from 'react'
import { currentIndex } from '@/export/model'

const SAMPLE_MS = 250 // the current row is re-derived at most 4 times a second while playing (ruling 14)

// The row nearest the playhead, kept in view while playing (spec §8.3 "Staying in step", ruling 14).
// Scrolling the list by hand stops the following; the next seek starts it again.
export function useFollow({ rows, ts, listRef, seekCount }) {
  const [sampled, setSampled] = useState(ts)
  const [following, setFollowing] = useState(true)
  const lastSample = useRef(0)
  const ours = useRef(false)

  useEffect(() => {
    const now = Date.now()
    const wait = SAMPLE_MS - (now - lastSample.current)
    if (wait <= 0) {
      lastSample.current = now
      setSampled(ts)
      return undefined
    }
    const timer = setTimeout(() => { lastSample.current = Date.now(); setSampled(ts) }, wait)
    return () => clearTimeout(timer)
  }, [ts])

  useEffect(() => {
    lastSample.current = Date.now()
    setSampled(ts)
    setFollowing(true)
  }, [seekCount]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = listRef.current
    if (!el) return undefined
    const stop = () => setFollowing(false)
    const onScroll = () => { if (!ours.current) stop() }
    el.addEventListener('wheel', stop, { passive: true })
    el.addEventListener('touchmove', stop, { passive: true })
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('wheel', stop)
      el.removeEventListener('touchmove', stop)
      el.removeEventListener('scroll', onScroll)
    }
  }, [listRef])

  const i = currentIndex(rows, sampled)
  const currentId = i >= 0 ? rows[i].id : null

  useEffect(() => {
    if (!following || currentId === null || !listRef.current) return
    const el = listRef.current.querySelector(`[data-row-id="${CSS.escape(String(currentId))}"]`)
    if (!el) return
    ours.current = true
    el.scrollIntoView({ block: 'nearest' })
    setTimeout(() => { ours.current = false }, 100)
  }, [currentId, following, listRef])

  return { currentId, following }
}
