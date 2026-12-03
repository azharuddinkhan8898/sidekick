// Plan 21 ruling 12: a folder-run zip opens on its test list; the switcher steps between tests.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { strToU8, zipSync } from 'fflate'
import { App } from '../App'
import { FolderRunView } from './FolderRunView'
import { openFolderRun, MAX_FOLDER_RUN_ENTRIES } from '../export/folder-run'
import { unzip } from '../export/unzip'
import { fmtClock } from '../export/format'
import { fixture } from '../test/fixtures'
import { replayerFactory } from '../test/fake-replayer'

const T = 1792490400000
const FOLDER = fixture('folder-run.zip')
const file = (bytes, name) => new File([bytes], name)
const choose = (f) => fireEvent.change(screen.getByTestId('file-input'), { target: { files: [f] } })
const escape = () => fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape', code: 'Escape' })
let factory

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.resolve()) }, configurable: true })
  factory = replayerFactory()
})
afterEach(() => { vi.restoreAllMocks() })

async function openFixture(bytes = FOLDER) {
  render(<App makeReplayer={factory.make} />)
  choose(file(bytes, 'folder-run.zip'))
  return screen.findByTestId('test-list')
}

describe('folder run', () => {
  test('the list shows first: the folder, when, env, user, duration, counts; a failed row tinted with its why; a not-run row disabled; Escape does not close it', async () => {
    const list = await openFixture()
    const box = within(list)
    expect(box.getByText('Add todo regression')).toBeTruthy()
    const day = new Date(T).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
    expect(box.getByText(`3 tests · ${day}, ${fmtClock(T).slice(0, 5)} · local · test.user@example.com · 15 s`)).toBeTruthy()
    expect(box.getByText('1 passed · 1 failed · 1 not run')).toBeTruthy()
    const two = screen.getByTestId('test-row-2')
    expect(two.getAttribute('data-tint')).toBe('failed')
    expect(two.textContent).toContain('step 2: "Continue" — not found')
    expect(screen.getByTestId('test-row-3').disabled).toBe(true)
    escape()
    expect(screen.getByTestId('test-list')).toBeTruthy()
  })

  test('picking test 1 opens it with the switcher; › goes to test 2 (no recording), where › is disabled', async () => {
    await openFixture()
    fireEvent.click(screen.getByTestId('test-row-1'))
    await screen.findByRole('banner')
    expect(screen.queryByTestId('test-list')).toBeNull()
    expect(screen.getByTestId('switcher-title').textContent).toBe('1 of 3 · Add todo ▾')
    expect(screen.getByTestId('switcher-prev').disabled).toBe(true)
    fireEvent.click(screen.getByTestId('switcher-next'))
    await waitFor(() => expect(screen.getByTestId('switcher-title').textContent).toBe('2 of 3 · Overview loads ▾'))
    expect(screen.getByText(/No screen recording in this export/)).toBeTruthy()
    expect(screen.getByTestId('switcher-next').disabled).toBe(true)
    expect(screen.getByTestId('switcher-prev').disabled).toBe(false)
  })

  test('the switcher\'s title reopens the list, which Escape now closes', async () => {
    await openFixture()
    fireEvent.click(screen.getByTestId('test-row-1'))
    await screen.findByRole('banner')
    fireEvent.click(screen.getByTestId('switcher-title'))
    await screen.findByTestId('test-list')
    escape()
    await waitFor(() => expect(screen.queryByTestId('test-list')).toBeNull())
  })

  test('1 → 2 → 1: a fresh Player each time, and test 1\'s export is released once when it closes', async () => {
    const run = openFolderRun(FOLDER, 'folder-run')
    const released = []
    const loadTest = run.loadTest
    run.loadTest = (n) => {
      const exp = loadTest(n)
      const release = exp.release
      exp.release = () => { released.push(n); release() }
      return exp
    }
    render(<FolderRunView run={run} makeReplayer={factory.make} onOpenAnother={() => {}} />)
    fireEvent.click(screen.getByTestId('test-row-1'))
    await screen.findByRole('banner')
    await waitFor(() => expect(factory.made).toHaveLength(1))
    fireEvent.click(screen.getByTestId('switcher-next'))
    await waitFor(() => expect(screen.getByTestId('switcher-title').textContent).toMatch(/^2 of 3/))
    expect(released).toEqual([1])
    fireEvent.click(screen.getByTestId('switcher-prev'))
    await waitFor(() => expect(screen.getByTestId('switcher-title').textContent).toMatch(/^1 of 3/))
    await waitFor(() => expect(factory.made).toHaveLength(2))
    expect(factory.made[0].calls.at(-1)).toEqual(['destroy'])
    expect(released).toEqual([1, 2])
  })

  test('a damaged test keeps the list open and says why on its row', async () => {
    const files = Object.fromEntries(unzip(FOLDER, { maxEntries: MAX_FOLDER_RUN_ENTRIES }))
    const dir = JSON.parse(new TextDecoder().decode(files['manifest.json'])).tests[0].dir
    files[`${dir}manifest.json`] = strToU8('{')
    await openFixture(zipSync(files))
    fireEvent.click(screen.getByTestId('test-row-1'))
    await waitFor(() => expect(screen.getByTestId('test-row-1').textContent)
      .toContain("Test 1 can't be opened: This export's manifest.json can't be read, so the export may be damaged."))
    expect(screen.getByTestId('test-list')).toBeTruthy()
  })

  test('Open another returns to the drop zone', async () => {
    await openFixture()
    fireEvent.click(screen.getByTestId('test-row-1'))
    await screen.findByRole('banner')
    fireEvent.click(screen.getByRole('button', { name: 'Open another' }))
    await screen.findByText('Drop a Sidekick export (.zip) here, or choose a file. Nothing is uploaded.')
  })
})
