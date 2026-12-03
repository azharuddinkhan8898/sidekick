import { useEffect, useMemo, useRef, useState } from 'react'
import { Header } from './Header'
import { ReplayPane } from './ReplayPane'
import { Timeline } from './Timeline'
import { SideList } from './SideList'
import { BottomTabs } from './BottomTabs'
import { ElementsPanel } from './ElementsPanel'
import { Splitter } from './Splitter'
import { usePaneSizes } from './usePaneSizes'
import { BOTTOM_DEFAULT_FRACTION, SIDE_DEFAULT_PX } from '@/lib/layout'
import { createController } from '@/playback/controller'
import { usePlayback } from '@/playback/usePlayback'
import { marksOf, problemIndex, rangeOf } from '@/export/model'
import { tagPathOf } from '@/inspect/pick'

const SEEK_STEP_MS = 5000
const TEXT_FIELD = 'input, textarea, select, [contenteditable="true"]'

// One opened export: layout A (spec §8.3).
export function Player({ exp, onOpenAnother, makeReplayer, storage, switcher = null }) {
  const panes = usePaneSizes({ storage })
  const range = useMemo(() => rangeOf(exp), [exp])
  const marks = useMemo(() => marksOf(exp, range), [exp, range])
  const problems = useMemo(() => problemIndex(exp.manifest), [exp])
  const rootRef = useRef(null)
  const fitRef = useRef(null)
  const [playback, setPlayback] = useState({ controller: null, replayer: null, error: '' })
  // Plan 15b rulings 9–11: Inspect. A pick is kept by rrweb's mirror id (and the node, for one with none),
  // re-resolved after each seek and pause.
  const [inspect, setInspect] = useState({ on: false, hoverEl: null, picked: false, selectedId: null, selectedEl: null, place: '' })
  const [tab, setTab] = useState('console')
  const [domVersion, setDomVersion] = useState(0)

  useEffect(() => {
    let replayer = null
    let error = ''
    if (exp.replay) {
      try {
        replayer = makeReplayer(exp.replay.events, rootRef.current, exp.replay.sheets)
      } catch (err) {
        error = `The screen recording couldn't be played: ${(err && err.message) || err}.`
      }
    }
    const controller = createController({
      replayer, range, firstTs: replayer ? exp.replay.firstTs : null, lastTs: replayer ? exp.replay.lastTs : null, gaps: exp.manifest.gaps
    })
    setPlayback({ controller, replayer, error })
    return () => controller.destroy()
  }, [exp, range, makeReplayer])

  const { controller } = playback
  const { ts, playing, seeks } = usePlayback(controller)
  const stopInspect = () => setInspect((s) => (s.on || s.hoverEl ? { ...s, on: false, hoverEl: null } : s))

  useEffect(() => { if (!playing) setDomVersion((v) => v + 1) }, [seeks, playing])

  useEffect(() => {
    if (!controller) return undefined
    const onKey = (e) => {
      const target = e.target instanceof Element ? e.target : null
      if (target && target.closest(TEXT_FIELD)) return
      if (e.key === ' ' || e.code === 'Space') {
        if (target && target.closest('button, [role="radio"], [role="checkbox"]')) return
        e.preventDefault()
        if (controller.isPlaying()) controller.pause()
        else { stopInspect(); controller.play() }
      } else if (e.key === 'Escape') {
        stopInspect()
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        // Tabs and the speed toggle use the arrows to move between their own items.
        if (target && target.closest('[role="tab"], [role="radio"], [role="slider"], [role="menuitem"]')) return
        e.preventDefault()
        controller.seek(controller.getTs() + (e.key === 'ArrowRight' ? SEEK_STEP_MS : -SEEK_STEP_MS))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [controller])

  const seek = (at) => controller && controller.seek(at)
  const gap = controller && exp.replay ? controller.gapAt(ts) : null
  const { replayer } = playback
  const mirror = replayer && typeof replayer.getMirror === 'function' ? replayer.getMirror() : null
  const selectedEl = useMemo(() => {
    if (!inspect.picked) return null
    const node = inspect.selectedId !== null && mirror ? mirror.getNode(inspect.selectedId) : inspect.selectedEl
    // After an F5 the same id can name another node: only one in the same place is the pick.
    return node && node.isConnected !== false && tagPathOf(node) === inspect.place ? node : null
    // domVersion: the replayed DOM changed under the same id (a seek, a pause).
  }, [inspect.picked, inspect.selectedId, inspect.selectedEl, mirror, domVersion])
  const select = (el) => {
    const id = mirror ? mirror.getId(el) : -1
    // A pick ends the picker, as DevTools' does: picking another element is another click on Inspect.
    setInspect((s) => ({ ...s, on: false, hoverEl: null, picked: true, selectedId: id >= 0 ? id : null, selectedEl: el, place: tagPathOf(el) }))
    setTab('elements')
  }
  const hoverOn = (el) => setInspect((s) => (s.hoverEl === el ? s : { ...s, hoverEl: el }))
  const toggleInspect = () => {
    if (inspect.on) { stopInspect(); return }
    if (controller) controller.pause()
    setInspect((s) => ({ ...s, on: true }))
  }

  return (
    <div className="flex h-full flex-col">
      <Header exp={exp} startTs={range.startTs} onSeek={seek} onOpenAnother={onOpenAnother} switcher={switcher} />
      {exp.notes.length ? <div className="border-b bg-amber-50 px-4 py-1 text-xs text-amber-900">{exp.notes.join(' ')}</div> : null}
      <div className="flex min-h-0 flex-1">
        <ReplayPane
          exp={exp}
          rootRef={rootRef}
          replayer={playback.replayer}
          replayError={playback.error}
          gap={gap}
          fitRef={fitRef}
          inspect={{ active: inspect.on && !gap, hoverEl: inspect.hoverEl, onHover: hoverOn, onPick: select }}
        />
        <Splitter
          orientation="vertical"
          label="Resize the side list"
          testId="split-side"
          onDragStart={panes.startSide}
          onDrag={panes.dragSide}
          onDragEnd={panes.commit}
          onReset={panes.resetSide}
        />
        <aside data-testid="side" className="shrink-0 border-l" style={{ width: `${panes.side ?? SIDE_DEFAULT_PX}px` }}>
          <SideList exp={exp} problems={problems} startTs={range.startTs} ts={ts} seekCount={seeks} onSeek={seek} />
        </aside>
      </div>
      <Timeline
        range={range}
        marks={marks}
        ts={ts}
        playing={playing}
        onPlay={() => { stopInspect(); if (controller) controller.play() }}
        onPause={() => controller && controller.pause()}
        onSeek={seek}
        onSpeed={(n) => controller && controller.setSpeed(n)}
        onSkipIdle={(on) => controller && controller.setSkipIdle(on)}
        canInspect={Boolean(replayer)}
        inspecting={inspect.on}
        onInspect={toggleInspect}
      />
      <Splitter
        orientation="horizontal"
        label="Resize the bottom tabs"
        testId="split-bottom"
        onDragStart={panes.startBottom}
        onDrag={panes.dragBottom}
        onDragEnd={panes.commit}
        onReset={panes.resetBottom}
      />
      <section
        data-testid="bottom"
        className="min-h-40 shrink-0 border-t"
        style={{ height: panes.bottom === null ? `${BOTTOM_DEFAULT_FRACTION * 100}%` : `${panes.bottom}px` }}
      >
        <BottomTabs
          exp={exp}
          problems={problems}
          range={range}
          ts={ts}
          seekCount={seeks}
          onSeek={seek}
          tab={tab}
          onTab={setTab}
          elements={replayer ? (
            <ElementsPanel
              exp={exp}
              replayer={replayer}
              ts={ts}
              playing={playing}
              picked={inspect.picked}
              el={selectedEl}
              version={domVersion}
              onSelect={select}
              onHover={hoverOn}
            />
          ) : null}
        />
      </section>
    </div>
  )
}
