import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Player } from './Player'
import { needsReveal } from './ElementsPanel'
import { parseExport } from '../export/load'
import { unzip } from '../export/unzip'
import { elementMarkdown } from '../inspect/for-ai'
import { fixture, sessionZip } from '../test/fixtures'
import { fakeReplayer } from '../test/fake-replayer'

const T = 1792490400000
const open = (bytes, name) => parseExport(unzip(bytes), name)
const playhead = () => Number(screen.getByTestId('timeline').getAttribute('data-playhead-ts'))
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top })
const storage = { getItem: () => null, setItem: () => {} }

// A Replayer stand-in with a replayed document, rrweb's mirror over it, and the point → element answer.
function inspectable() {
  const doc = document.implementation.createHTMLDocument('replay')
  doc.body.innerHTML = '<main id="m"><h1 id="t" style="font-size:24px">Overview</h1><div id="blk" data-sk-blocked="not recorded"></div></main>'
  const ids = new Map()
  const nodes = new Map()
  let n = 1
  for (const node of [doc, ...doc.querySelectorAll('*')]) { ids.set(node, n); nodes.set(n, node); n++ }
  const mirror = { getId: (node) => (ids.has(node) ? ids.get(node) : -1), getNode: (id) => nodes.get(id) || null }
  doc.getElementById('t').getBoundingClientRect = () => rect(10, 20, 320, 48)
  doc.getElementById('m').getBoundingClientRect = () => rect(0, 0, 800, 200)
  doc.getElementById('blk').getBoundingClientRect = () => rect(0, 100, 300, 60)
  let hit = doc.getElementById('t')
  doc.elementsFromPoint = () => (hit ? [hit, doc.body, doc.documentElement] : [])
  const made = []
  const make = vi.fn(() => {
    const r = fakeReplayer()
    r.iframe = { contentDocument: doc, width: '1280', height: '720' }
    r.wrapper = document.createElement('div')
    r.getMirror = () => mirror
    made.push(r)
    return r
  })
  return { make, doc, nodes, ids, setHit: (el) => { hit = el } }
}

function show(exp = open(sessionZip(), 'session')) {
  const r = inspectable()
  render(<Player exp={exp} onOpenAnother={() => {}} makeReplayer={r.make} storage={storage} />)
  return { ...r, exp }
}

const inspectButton = () => screen.queryByRole('button', { name: 'Inspect element' })
const layer = () => screen.getByTestId('inspect-layer')
async function hover(x = 50, y = 40) {
  fireEvent.pointerMove(layer(), { clientX: x, clientY: y })
  await waitFor(() => expect(screen.queryByTestId('inspect-label')).toBeTruthy())
}

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.resolve()) }, configurable: true })
})
afterEach(() => { vi.restoreAllMocks() })

describe('inspect', () => {
  test('the Inspect button is left of Play, pressed while on, hidden without a replay; turning it on pauses', async () => {
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    const timeline = screen.getByTestId('timeline')
    const buttons = within(timeline).getAllByRole('button').map((b) => b.getAttribute('aria-label'))
    expect(buttons.indexOf('Inspect element')).toBe(buttons.indexOf('Play') - 1)
    expect(inspectButton().getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy())
    fireEvent.click(inspectButton())
    expect(inspectButton().getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy())
    screen.getByRole('button', { name: 'Play' }) // paused
  })

  test('without a replay there is no Inspect button and no Elements tab', () => {
    show(open(fixture('no-replay.zip'), 'no-replay'))
    expect(inspectButton()).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Elements' })).toBeNull()
  })

  test('hovering the layer shows "h1#t" and a highlight box; clicking selects it, switches to the Elements tab and shows its selector "#t", its size and its Box list', async () => {
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    expect(screen.getByTestId('inspect-label').textContent).toContain('h1#t')
    const box = screen.getByTestId('inspect-hover')
    expect([box.style.left, box.style.top, box.style.width, box.style.height]).toEqual(['10px', '20px', '320px', '48px'])
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Elements' }).getAttribute('aria-selected')).toBe('true'))
    expect(screen.getByTestId('el-selector').textContent).toBe('#t')
    expect(screen.getByTestId('el-size').textContent).toBe('320 × 48')
    expect(screen.getByTestId('el-box').textContent).toContain('font-size: 24px')
    expect(screen.queryByTestId('inspect-selected')).toBeNull()
  })

  test('a pick, Esc, the button, and Play each turn inspect off; the selection stays', async () => {
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    const on = async () => { fireEvent.click(inspectButton()); await waitFor(() => expect(inspectButton().getAttribute('aria-pressed')).toBe('true')) }
    const isOff = () => waitFor(() => expect(inspectButton().getAttribute('aria-pressed')).toBe('false'))
    await on()
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#t'))
    await isOff()
    expect(layer().style.pointerEvents).toBe('none')
    expect(screen.queryByTestId('inspect-hover')).toBeNull()
    await on()
    fireEvent.keyDown(window, { key: 'Escape' })
    await isOff()
    await on()
    fireEvent.click(inspectButton())
    await isOff()
    await on()
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await isOff()
    expect(screen.getByTestId('el-selector').textContent).toBe('#t')
    expect(layer().style.pointerEvents).toBe('none')
  })

  test('after a seek, the selection is re-resolved by mirror id; when getNode returns null, the tab reads "That element isn\'t on the page at this time."', async () => {
    const { make, doc, nodes, ids } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#t'))
    // A rebuild replaces the node: the same id now names a fresh h1.
    const fresh = doc.createElement('h1')
    fresh.id = 't2'
    fresh.textContent = 'Rebuilt'
    fresh.getBoundingClientRect = () => rect(0, 0, 100, 10)
    const old = doc.getElementById('t')
    const id = ids.get(old)
    old.replaceWith(fresh)
    nodes.set(id, fresh)
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="action:2"]'))
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#t2'))
    nodes.delete(id)
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="action:3"]'))
    await waitFor(() => expect(screen.getByText("That element isn't on the page at this time.")).toBeTruthy())
    expect(screen.queryByTestId('el-selector')).toBeNull()
  })

  test('while a gap\'s note is showing, hovering picks nothing', async () => {
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="gap:0"]'))
    await waitFor(() => expect(playhead()).toBe(T + 4000))
    fireEvent.click(inspectButton())
    fireEvent.pointerMove(layer(), { clientX: 50, clientY: 40 })
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByTestId('inspect-label')).toBeNull()
  })

  test('a picked blocked box (data-sk-blocked) reads "not recorded (blocked)" in the details', async () => {
    const { make, doc, setHit } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    setHit(doc.getElementById('blk'))
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByText('not recorded (blocked)')).toBeTruthy())
  })

  test('hovering a tree row highlights that element; clicking a row selects it; the tree starts with the selected element\'s ancestors expanded', async () => {
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    const tree = await screen.findByRole('tree')
    const rows = within(tree).getAllByRole('treeitem')
    const labels = rows.map((r) => r.getAttribute('data-label'))
    for (const want of ['html', 'body', 'main#m', 'h1#t']) expect(labels).toContain(want)
    const selected = rows.find((r) => r.getAttribute('aria-selected') === 'true')
    expect(selected.getAttribute('data-label')).toBe('h1#t')
    const main = rows.find((r) => r.getAttribute('data-label') === 'main#m')
    fireEvent.mouseEnter(main)
    await waitFor(() => expect(screen.getByTestId('inspect-hover').style.width).toBe('800px'))
    fireEvent.mouseLeave(main)
    await waitFor(() => expect(screen.queryByTestId('inspect-hover')).toBeNull())
    fireEvent.click(main)
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#m'))
  })

  test('while playing, the Elements tab reads "Updates when paused." and keeps its last view', async () => {
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#t'))
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(screen.getByText('Updates when paused.')).toBeTruthy())
    expect(screen.getByTestId('el-selector').textContent).toBe('#t')
  })

  test('Copy for AI on the Elements tab writes elementMarkdown\'s text to the clipboard', async () => {
    const { make, doc, exp } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    const panel = await screen.findByTestId('elements')
    fireEvent.click(within(panel).getByRole('button', { name: 'Copy for AI' }))
    const want = elementMarkdown({ exp, ts: playhead(), el: doc.getElementById('t'), win: window })
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(want))
  })

  // The user's feedback (2026-10-21): the tree is always there and follows the recording.
  const openElements = async () => {
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Elements' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Elements' }))
    return screen.findByRole('tree')
  }

  test('before any pick, the Elements tab shows the replayed DOM with <html> and <body> open, and says how to pick', async () => {
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    const tree = await openElements()
    const labels = within(tree).getAllByRole('treeitem').map((r) => r.getAttribute('data-label'))
    expect(labels).toEqual(expect.arrayContaining(['html', 'head', 'body', 'main#m']))
    expect(labels).not.toContain('h1#t') // main is closed
    expect(within(tree).queryAllByRole('treeitem', { selected: true })).toHaveLength(0)
    expect(screen.getByText('Pick an element with Inspect (left of play), or click one in the tree.')).toBeTruthy()
    fireEvent.click(within(tree).getAllByRole('treeitem').find((r) => r.getAttribute('data-label') === 'main#m'))
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#m'))
  })

  test('the tree follows the recording: a change shows after a seek, not while playing until the pause', async () => {
    const { make, doc } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    await openElements()
    const labels = () => screen.getAllByRole('treeitem').map((r) => r.getAttribute('data-label'))
    const add = (id) => { const n = doc.createElement('aside'); n.id = id; doc.body.appendChild(n) }
    add('one')
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="action:2"]'))
    await waitFor(() => expect(labels()).toContain('aside#one'))
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(screen.getByText('Updates when paused.')).toBeTruthy())
    add('two')
    await new Promise((r) => setTimeout(r, 300))
    expect(labels()).not.toContain('aside#two')
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(labels()).toContain('aside#two'))
  })

  test('a pick that is gone keeps the tree and says so beside it', async () => {
    const { make, nodes, ids, doc } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#t'))
    nodes.delete(ids.get(doc.getElementById('t')))
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="action:2"]'))
    await waitFor(() => expect(screen.getByText("That element isn't on the page at this time.")).toBeTruthy())
    expect(screen.getByRole('tree')).toBeTruthy()
  })

  // Final review I1: after an F5, rrweb's ids restart, so the same id can name an unrelated node.
  test('after a seek, an id that now names a different element (another tag or place) reads "That element isn\'t on the page at this time."', async () => {
    const { make, doc, nodes, ids } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByTestId('el-selector').textContent).toBe('#t'))
    const id = ids.get(doc.getElementById('t'))
    const other = doc.createElement('section')
    other.getBoundingClientRect = () => rect(0, 0, 10, 10)
    doc.body.appendChild(other)
    nodes.set(id, other)
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="action:2"]'))
    await waitFor(() => expect(screen.getByText("That element isn't on the page at this time.")).toBeTruthy())
    // The same tag under another parent is another element too.
    const stray = doc.createElement('h1')
    stray.id = 't'
    stray.getBoundingClientRect = () => rect(0, 0, 10, 10)
    doc.body.appendChild(stray)
    nodes.set(id, stray)
    fireEvent.click(screen.getByTestId('timeline').querySelector('[data-mark="action:3"]'))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByText("That element isn't on the page at this time.")).toBeTruthy()
  })

  // Final review I2: while playing, the tab shows what it read when paused, never the live (or detached) node.
  test('while playing, the details are the paused snapshot: a style change or removal under playback doesn\'t show, and computed styles aren\'t re-read', async () => {
    const { make, doc } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await waitFor(() => expect(screen.getByTestId('el-box').textContent).toContain('font-size: 24px'))
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    await waitFor(() => expect(screen.getByText('Updates when paused.')).toBeTruthy())
    const h1 = doc.getElementById('t')
    h1.style.fontSize = '40px'
    const spy = vi.spyOn(window, 'getComputedStyle')
    await new Promise((r) => setTimeout(r, 350))
    h1.remove()
    await new Promise((r) => setTimeout(r, 250))
    expect(screen.getByTestId('el-box').textContent).toContain('font-size: 24px')
    expect(screen.getByTestId('el-box').textContent).not.toContain('40px')
    expect(screen.getByTestId('el-selector').textContent).toBe('#t')
    expect(spy).not.toHaveBeenCalled()
  })

  // The user's feedback (2026-10-21): no box marks the selection; the tree shows it, scrolled into view.
  test('a pick draws no box for the selection and scrolls its row into view in the tree', async () => {
    const reveal = vi.spyOn(Element.prototype, 'scrollIntoView')
    const { make } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await screen.findByRole('tree')
    expect(screen.queryByTestId('inspect-selected')).toBeNull()
    const row = screen.getAllByRole('treeitem').find((r) => r.getAttribute('aria-selected') === 'true')
    await waitFor(() => expect(reveal.mock.contexts).toContain(row))
    expect(reveal.mock.calls[reveal.mock.contexts.indexOf(row)][0]).toEqual({ block: 'center' })
  })

  test('a tree row shows every attribute as its own name and value, highlighted as HTML', async () => {
    const { make, doc } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    const h1 = doc.getElementById('t')
    for (const [k, v] of [['class', 'a b'], ['data-x', '1'], ['role', 'heading'], ['aria-level', '1'], ['title', 'T']]) h1.setAttribute(k, v)
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    await screen.findByRole('tree')
    const row = screen.getAllByRole('treeitem').find((r) => r.getAttribute('aria-selected') === 'true')
    expect([...row.querySelectorAll('[data-syn="tag"]')].map((n) => n.textContent)).toEqual(['h1'])
    const names = [...row.querySelectorAll('[data-syn="attr"]')].map((n) => n.textContent)
    expect(names).toEqual(['id', 'style', 'class', 'data-x', 'role', 'aria-level', 'title'])
    expect([...row.querySelectorAll('[data-syn="value"]')].map((n) => n.textContent)).toContain('"a b"')
    expect(row.textContent).toContain('<h1 id="t"')
    expect(row.textContent).not.toContain('…')
  })

  test('the details list attributes as name / value pairs and CSS as property / value, highlighted', async () => {
    const { make, doc } = show()
    await waitFor(() => expect(make).toHaveBeenCalled())
    doc.getElementById('t').setAttribute('class', 'text-base leading-7 px-5')
    fireEvent.click(inspectButton())
    await hover()
    fireEvent.click(layer(), { clientX: 50, clientY: 40 })
    const attrs = await screen.findByTestId('el-attrs')
    const pairs = [...attrs.querySelectorAll('[data-attr]')].map((r) => [r.querySelector('[data-syn="attr"]').textContent, r.querySelector('[data-syn="value"]').textContent])
    expect(pairs).toEqual([['id', 't'], ['style', 'font-size:24px'], ['class', 'text-base leading-7 px-5']])
    const box = screen.getByTestId('el-box')
    const font = [...box.querySelectorAll('li')].find((li) => li.querySelector('[data-syn="prop"]').textContent === 'font-size')
    expect(font.querySelector('[data-syn="css-value"]').textContent).toBe('24px')
    expect(box.textContent).toContain('font-size: 24px')
  })

  test('needsReveal: a row inside the tree\'s visible box stays put; one above, below, or in an unmeasured box is revealed', () => {
    const box = { top: 100, bottom: 300, height: 200 }
    expect(needsReveal({ top: 120, bottom: 136 }, box)).toBe(false)
    expect(needsReveal({ top: 90, bottom: 106 }, box)).toBe(true)
    expect(needsReveal({ top: 290, bottom: 306 }, box)).toBe(true)
    expect(needsReveal({ top: 0, bottom: 0 }, { top: 0, bottom: 0, height: 0 })).toBe(true)
  })
})
