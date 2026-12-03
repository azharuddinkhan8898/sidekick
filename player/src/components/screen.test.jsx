import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Player } from './Player'
import { App } from '../App'
import { ExportBoundary } from './ExportBoundary'
import { parseExport } from '../export/load'
import { unzip } from '../export/unzip'
import { zipSync } from 'fflate'
import { problemMarkdown } from '../export/copy-for-ai'
import { fmtClock, fmtOffset } from '../export/format'
import { fixture, sessionZip, withLeadIn } from '../test/fixtures'
import { replayerFactory } from '../test/fake-replayer'

const T = 1792490400000
const open = (bytes, name) => parseExport(unzip(bytes), name)
const playhead = () => Number(screen.getByTestId('timeline').getAttribute('data-playhead-ts'))
let factory

function show(exp) {
  factory = replayerFactory()
  const onOpenAnother = vi.fn()
  render(<Player exp={exp} onOpenAnother={onOpenAnother} makeReplayer={factory.make} />)
  return { onOpenAnother }
}

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.resolve()) }, configurable: true })
})
afterEach(() => { vi.restoreAllMocks() })

describe('screen', () => {
  test('screen: a run shows "Run", "failed", env, user, local start time, duration and the app\'s branch @ commit', () => {
    show(open(fixture('run.zip'), 'run_fixture_0001'))
    const header = within(screen.getByRole('banner'))
    expect(header.getByText('Run')).toBeTruthy()
    expect(header.getByText('failed')).toBeTruthy()
    expect(header.getByText('Add todo')).toBeTruthy()
    expect(header.getByText(/local/)).toBeTruthy()
    expect(header.getByText(/test.user@example\.com/)).toBeTruthy()
    expect(header.getByText(new RegExp(fmtClock(T)))).toBeTruthy()
    expect(header.getByText(/7 s/)).toBeTruthy()
    expect(header.getByText(/feature\/x @ abc1234/)).toBeTruthy()
    // Plan 21 (F14): a single export's header has no folder-run switcher.
    expect(screen.queryByTestId('switcher-title')).toBeNull()
  })

  test('screen: a session shows "2 problems"; the Problems popover lists p1 and p2 with Go to and Copy for AI; Go to on p1 sets data-playhead-ts to 1792490402050', async () => {
    show(open(sessionZip(), 'session'))
    fireEvent.click(screen.getByRole('button', { name: /2 problems/ }))
    const list = await screen.findByRole('dialog')
    const items = within(list).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual([expect.stringContaining('POST /api/todos/create → 500'), expect.stringContaining('Add todo failed: 500')])
    expect(within(items[0]).getByRole('button', { name: 'Copy for AI' })).toBeTruthy()
    fireEvent.click(within(items[0]).getByRole('button', { name: 'Go to' }))
    await waitFor(() => expect(playhead()).toBe(T + 2050))
  })

  test('screen: Copy for AI writes problemMarkdown(exp, \'p1\') to the clipboard; a rejected write opens a dialog with the text', async () => {
    const exp = open(sessionZip(), 'session')
    show(exp)
    fireEvent.click(screen.getByRole('button', { name: /2 problems/ }))
    const items = within(await screen.findByRole('dialog')).getAllByRole('listitem')
    fireEvent.click(within(items[0]).getByRole('button', { name: 'Copy for AI' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(problemMarkdown(exp, 'p1')))
    navigator.clipboard.writeText.mockImplementationOnce(() => Promise.reject(new Error('denied')))
    fireEvent.click(within(items[1]).getByRole('button', { name: 'Copy for AI' }))
    const box = await screen.findByRole('textbox', { name: 'Copy for AI' })
    expect(box.value).toBe(problemMarkdown(exp, 'p2'))
  })

  test('screen: Download HAR makes a Blob of type application/octet-stream named {exp.name}.har (session.har for session.zip) with network.har\'s bytes', async () => {
    const exp = open(sessionZip(), 'session')
    let blob = null
    URL.createObjectURL = vi.fn((b) => { blob = b; return 'blob:har' })
    URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function capture() { capture.anchor = this })
    show(exp)
    fireEvent.click(screen.getByRole('button', { name: 'Download HAR' }))
    expect(blob.type).toBe('application/octet-stream')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(exp.harBytes)
    const anchor = click.mock.contexts[0]
    expect(anchor.download).toBe('session.har')
    expect(anchor.href).toBe('blob:har')
  })

  test('screen: the timeline has 3 action marks, 2 problem marks and 1 gap; clicking the gap mark seeks into it and the replay note reads "Not recorded here: missed batches."', async () => {
    show(open(sessionZip(), 'session'))
    const timeline = screen.getByTestId('timeline')
    expect(timeline.querySelectorAll('[data-mark^="action:"]')).toHaveLength(3)
    expect(timeline.querySelectorAll('[data-mark^="problem:"]')).toHaveLength(2)
    expect(timeline.querySelectorAll('[data-mark^="gap:"]')).toHaveLength(1)
    fireEvent.click(timeline.querySelector('[data-mark="gap:0"]'))
    await waitFor(() => expect(playhead()).toBe(T + 4000))
    expect(screen.getByTestId('replay-note').textContent).toBe('Not recorded here: missed batches.')
  })

  test('screen: a run with a 60 s lead-in opens at its start — 0:00 of 0:07 — and rrweb is paused 60 s into its events (spec §9)', async () => {
    show(withLeadIn(open(fixture('run.zip'), 'run_fixture_0001'), 60000))
    await waitFor(() => expect(factory.last()).toBeTruthy())
    expect(screen.getByTestId('time-label').textContent).toBe(`${fmtOffset(0)} / ${fmtOffset(7000)}`)
    const pauses = factory.last().calls.filter((c) => c[0] === 'pause')
    expect(pauses[pauses.length - 1]).toEqual(['pause', 60000])
  })

  test('screen: dragging the scrubber moves the time label but seeks only on pointer-up', async () => {
    show(open(sessionZip(), 'session'))
    const track = screen.getByTestId('track')
    track.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 20, right: 1000, bottom: 20, x: 0, y: 0 })
    await waitFor(() => expect(factory.last()).toBeTruthy())
    const replayer = factory.last()
    const before = replayer.calls.length
    fireEvent.pointerDown(track, { clientX: 500, pointerId: 1, button: 0 })
    fireEvent.pointerMove(track, { clientX: 600, pointerId: 1 })
    expect(screen.getByTestId('time-label').textContent).toBe(`${fmtOffset(6000)} / ${fmtOffset(10000)}`)
    expect(replayer.calls.length).toBe(before)
    fireEvent.pointerUp(track, { clientX: 600, pointerId: 1 })
    await waitFor(() => expect(playhead()).toBe(T + 6000))
    expect(replayer.calls.slice(before)).toEqual([['pause', 6000]])
  })

  test("screen: Space plays and pauses; → seeks 5 s; neither fires from a text field", async () => {
    show(open(sessionZip(), 'session'))
    await waitFor(() => expect(factory.last()).toBeTruthy())
    fireEvent.keyDown(window, { key: ' ', code: 'Space' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy())
    fireEvent.keyDown(window, { key: ' ', code: 'Space' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy())
    const at = playhead()
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    await waitFor(() => expect(playhead()).toBe(Math.min(at + 5000, T + 10000)))
    const input = document.createElement('input')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: 'ArrowRight' })
    fireEvent.keyDown(input, { key: ' ', code: 'Space' })
    expect(playhead()).toBe(Math.min(at + 5000, T + 10000))
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy()
    input.remove()
  })

  test('screen: Space after clicking a timeline mark or a step plays — focus doesn\'t stay on what was clicked (review M2)', async () => {
    show(open(sessionZip(), 'session'))
    await waitFor(() => expect(factory.last()).toBeTruthy())
    const mark = screen.getByTestId('timeline').querySelector('[data-mark="action:2"]')
    mark.focus()
    fireEvent.click(mark)
    fireEvent.keyDown(document.activeElement, { key: ' ', code: 'Space' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    const step = document.querySelector('[data-row-id="step:3"] button[data-seek]')
    step.focus()
    fireEvent.click(step)
    fireEvent.keyDown(document.activeElement, { key: ' ', code: 'Space' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy())
  })

  test('screen: ←/→ on a tab or the speed toggle move focus there and don\'t seek (review M2)', async () => {
    show(open(sessionZip(), 'session'))
    await waitFor(() => expect(factory.last()).toBeTruthy())
    const at = playhead()
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Console 2' }), { key: 'ArrowRight' })
    fireEvent.keyDown(screen.getByRole('radio', { name: '2×' }), { key: 'ArrowRight' })
    expect(playhead()).toBe(at)
  })

  test('screen: a manifest with no startedAt still renders, with an unknown time (review M6)', () => {
    const exp = open(sessionZip(), 'session')
    delete exp.manifest.startedAt
    show(exp)
    expect(within(screen.getByRole('banner')).getByText('unknown time')).toBeTruthy()
  })

  test('screen: speed 1×/2×/4× and skip idle reach the controller', async () => {
    show(open(sessionZip(), 'session'))
    await waitFor(() => expect(factory.last()).toBeTruthy())
    fireEvent.click(screen.getByRole('radio', { name: '4×' }))
    expect(factory.last().calls).toContainEqual(['setConfig', { speed: 4 }])
    fireEvent.click(screen.getByRole('checkbox', { name: 'skip idle' }))
    expect(factory.last().calls).toContainEqual(['setConfig', { skipInactive: true }])
  })

  test('screen: no-replay fixture → the replay area shows the sentence and the timeline still seeks', async () => {
    show(open(fixture('no-replay.zip'), 'no-replay'))
    expect(screen.getByTestId('replay').textContent).toContain('No screen recording in this export: saved before screen recording.')
    expect(factory.make).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="problem:p1"]'))
    await waitFor(() => expect(playhead()).toBe(T + 3100))
  })

  test('screen: missing sheets → the banner with the count', () => {
    const exp = open(sessionZip(), 'session')
    exp.missingSheets = ['a'.repeat(32), 'b'.repeat(32)]
    show(exp)
    expect(screen.getByText('2 stylesheet(s) missing from this export, so the page may look unstyled.')).toBeTruthy()
  })

  test('screen: the side list and the bottom start at their defaults and take a stored layout', () => {
    factory = replayerFactory()
    const empty = { getItem: () => null, setItem: () => {} }
    const { unmount } = render(<Player exp={open(sessionZip(), 'session')} onOpenAnother={() => {}} makeReplayer={factory.make} storage={empty} />)
    expect(screen.getByTestId('side').style.width).toBe('320px')
    expect(screen.getByTestId('bottom').style.height).toBe('38%')
    unmount()
    const stored = { getItem: () => '{"side":400,"bottom":300}', setItem: () => {} }
    render(<Player exp={open(sessionZip(), 'session')} onOpenAnother={() => {}} makeReplayer={factory.make} storage={stored} />)
    expect(screen.getByTestId('side').style.width).toBe('400px')
    expect(screen.getByTestId('bottom').style.height).toBe('300px')
  })

  test('screen: dragging the side splitter left by 80 px widens the list by 80 px and stores it; dragging the bottom one up by 50 px grows it; double-click resets', () => {
    factory = replayerFactory()
    const saved = {}
    const storage = { getItem: () => null, setItem: (k, v) => { saved[k] = v } }
    render(<Player exp={open(sessionZip(), 'session')} onOpenAnother={() => {}} makeReplayer={factory.make} storage={storage} />)
    const side = screen.getByTestId('split-side')
    expect(side.getAttribute('role')).toBe('separator')
    expect(side.hasAttribute('tabindex')).toBe(false)
    fireEvent.pointerDown(side, { clientX: 1000, pointerId: 1, button: 0 })
    fireEvent.pointerMove(side, { clientX: 920, pointerId: 1 })
    fireEvent.pointerUp(side, { clientX: 920, pointerId: 1 })
    expect(screen.getByTestId('side').style.width).toBe('400px')
    expect(JSON.parse(saved['sidekick-player:layout'])).toEqual({ side: 400, bottom: null })
    const bottom = screen.getByTestId('split-bottom')
    const start = Math.round(window.innerHeight * 0.38)
    fireEvent.pointerDown(bottom, { clientY: 500, pointerId: 2, button: 0 })
    fireEvent.pointerMove(bottom, { clientY: 450, pointerId: 2 })
    fireEvent.pointerUp(bottom, { clientY: 450, pointerId: 2 })
    expect(screen.getByTestId('bottom').style.height).toBe(`${start + 50}px`)
    fireEvent.doubleClick(side)
    expect(screen.getByTestId('side').style.width).toBe('320px')
    fireEvent.doubleClick(bottom)
    expect(screen.getByTestId('bottom').style.height).toBe('38%')
  })

  test('screen: a stored layout from a bigger window is clamped to this one, and again when the window shrinks', () => {
    factory = replayerFactory()
    const stored = { getItem: () => '{"side":5000,"bottom":5000}', setItem: () => {} }
    render(<Player exp={open(sessionZip(), 'session')} onOpenAnother={() => {}} makeReplayer={factory.make} storage={stored} />)
    expect(screen.getByTestId('side').style.width).toBe(`${Math.round(window.innerWidth * 0.6)}px`)
    expect(screen.getByTestId('bottom').style.height).toBe(`${Math.round(window.innerHeight * 0.7)}px`)
    const [w, h] = [window.innerWidth, window.innerHeight]
    try {
      act(() => {
        window.innerWidth = 800
        window.innerHeight = 600
        window.dispatchEvent(new Event('resize'))
      })
      expect(screen.getByTestId('side').style.width).toBe('480px')
      expect(screen.getByTestId('bottom').style.height).toBe('420px')
    } finally {
      window.innerWidth = w
      window.innerHeight = h
    }
  })

  test('screen: the legend reads "blue = actions, red = problems, hatched = gaps"', () => {
    show(open(sessionZip(), 'session'))
    expect(screen.getByText('blue = actions, red = problems, hatched = gaps')).toBeTruthy()
  })
})

describe('boundary', () => {
  test('boundary: a render error in the player hands its message to onError instead of blanking the page (review M6)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onError = vi.fn()
    const Boom = () => { throw new Error('boom') }
    render(<ExportBoundary onError={onError}><Boom /></ExportBoundary>)
    expect(onError).toHaveBeenCalledWith("This export couldn't be shown: boom.")
  })
})

describe('app', () => {
  const file = (bytes, name) => new File([bytes], name)
  const choose = (f) => fireEvent.change(screen.getByTestId('file-input'), { target: { files: [f] } })

  test('app: a bad file shows its sentence under the drop zone; the next good file opens; Open another returns to the drop zone and destroys the Replayer', async () => {
    factory = replayerFactory()
    render(<App makeReplayer={factory.make} />)
    choose(file(new TextEncoder().encode('nope'), 'x.zip'))
    expect((await screen.findByRole('alert')).textContent).toBe("This file isn't a zip, so it can't be a Sidekick export.")
    choose(file(sessionZip(), 'session.zip'))
    await screen.findByRole('banner')
    await waitFor(() => expect(factory.last()).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Open another' }))
    await screen.findByText('Drop a Sidekick export (.zip) here, or choose a file. Nothing is uploaded.')
    expect(factory.last().calls.at(-1)).toEqual(['destroy'])
  })

  // Plan 15b ruling 7: the export's font blob: URLs are revoked when it closes.
  test('app: Open another revokes the export\'s font URLs', async () => {
    const files = Object.fromEntries(unzip(sessionZip()))
    files['replay/fonts/f.woff2'] = new TextEncoder().encode('font')
    files['replay/fonts.json'] = new TextEncoder().encode(JSON.stringify({ fonts: [{ url: 'https://app.test/f.woff2', file: 'replay/fonts/f.woff2', contentType: 'font/woff2' }] }))
    URL.createObjectURL = vi.fn(() => 'blob:font-1')
    URL.revokeObjectURL = vi.fn()
    factory = replayerFactory()
    render(<App makeReplayer={factory.make} />)
    choose(file(zipSync(files), 'session.zip'))
    await screen.findByRole('banner')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    // Only this export's URL counts: an earlier test's Download HAR revokes its own on a timer.
    const fontRevokes = () => URL.revokeObjectURL.mock.calls.filter(([u]) => u === 'blob:font-1').length
    expect(fontRevokes()).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Open another' }))
    await screen.findByText('Drop a Sidekick export (.zip) here, or choose a file. Nothing is uploaded.')
    expect(fontRevokes()).toBe(1)
  })

  test('app: ?src=https://example.test/x.zip shows the drop zone and calls no fetch', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    window.history.pushState({}, '', '/?src=https%3A%2F%2Fexample.test%2Fx.zip')
    render(<App makeReplayer={replayerFactory().make} />)
    expect(screen.getByText('Drop a Sidekick export (.zip) here, or choose a file. Nothing is uploaded.')).toBeTruthy()
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(fetchSpy).not.toHaveBeenCalled()
    window.history.pushState({}, '', '/')
    vi.unstubAllGlobals()
  })

  test('app: the run fixture opens at its first event (after the 1 s leading gap); clicking the gap\'s mark shows "Not recorded here: before the recording."', async () => {
    factory = replayerFactory()
    render(<App makeReplayer={factory.make} />)
    choose(file(fixture('run.zip'), 'run_fixture_0001.zip'))
    await screen.findByRole('banner')
    await waitFor(() => expect(playhead()).toBe(T + 1000))
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="gap:0"]'))
    await waitFor(() => expect(playhead()).toBe(T))
    expect(screen.getByTestId('replay-note').textContent).toBe('Not recorded here: before the recording.')
  })
})
