import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Player } from './Player'
import { parseExport } from '../export/load'
import { unzip } from '../export/unzip'
import { fixture, sessionZip } from '../test/fixtures'
import { replayerFactory } from '../test/fake-replayer'

const T = 1792490400000
const open = (bytes, name) => parseExport(unzip(bytes), name)
const playhead = () => Number(screen.getByTestId('timeline').getAttribute('data-playhead-ts'))
const row = (id) => document.querySelector(`[data-row-id="${id}"]`)
let factory

function show(exp) {
  factory = replayerFactory()
  render(<Player exp={exp} onOpenAnother={() => {}} makeReplayer={factory.make} />)
}
const tab = (name) => fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 })

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.resolve()) }, configurable: true })
})
afterEach(() => vi.restoreAllMocks())

describe('lists', () => {
  test('lists: the run\'s side list shows step 4 "fail" with its reason, red, with Copy for AI; step 5 "skipped" isn\'t clickable; clicking step 2 seeks to its actedAt', async () => {
    show(open(fixture('run.zip'), 'run'))
    const side = within(screen.getByTestId('side'))
    expect(side.getByText('Steps & checkpoints')).toBeTruthy()
    const step4 = row('step:4')
    expect(within(step4).getByText('fail')).toBeTruthy()
    expect(step4.textContent).toContain('expected "Todo added" but the page shows "Something went wrong"')
    expect(step4.getAttribute('data-problem')).toBe('p3')
    expect(within(step4).getByRole('button', { name: 'Copy for AI' })).toBeTruthy()
    expect(within(row('step:5')).getByText('skipped')).toBeTruthy()
    expect(row('step:5').querySelector('button[data-seek]')).toBeNull()
    fireEvent.click(row('step:2').querySelector('button[data-seek]'))
    await waitFor(() => expect(playhead()).toBe(T + 2900))
  })

  test('lists: the session\'s side list is titled "What you did"', () => {
    show(open(sessionZip(), 'session'))
    expect(within(screen.getByTestId('side')).getByText('What you did')).toBeTruthy()
  })

  test('lists: tabs read "Console 2", "Network 2", "Context"', () => {
    show(open(sessionZip(), 'session'))
    expect(screen.getByRole('tab', { name: 'Console 2' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Network 2' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Context' })).toBeTruthy()
  })
})

describe('console', () => {
  test('console: level toggles (Errors, Warnings, Info, Debug) and the text filter', () => {
    const exp = open(sessionZip(), 'session')
    exp.console.push({ id: 'k3', at: T + 3000, level: 'debug', text: 'debug line' }, { id: 'k4', at: T + 3100, level: 'log', text: 'info line' })
    show(exp)
    expect(['k1', 'k2', 'k3', 'k4'].map((id) => Boolean(row(id)))).toEqual([true, true, true, true])
    fireEvent.click(screen.getByRole('button', { name: 'Warnings' }))
    fireEvent.click(screen.getByRole('button', { name: 'Debug' }))
    expect(['k1', 'k2', 'k3', 'k4'].map((id) => Boolean(row(id)))).toEqual([true, false, false, true])
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter console' }), { target: { value: 'info' } })
    expect(['k1', 'k2', 'k3', 'k4'].map((id) => Boolean(row(id)))).toEqual([false, false, false, true])
  })

  test('console: an exception row shows its stack with "src/todos/AddTodo.js:42:7"; args render as a tree', () => {
    const exp = open(fixture('run.zip'), 'run')
    exp.console[0].args = [{ boards: [1, 2] }]
    show(exp)
    expect(row('k2').textContent).toContain('at onSubmit (src/todos/AddTodo.js:42:7)')
    expect(within(row('k1')).getByRole('button', { name: /boards/ })).toBeTruthy()
  })

  test('console: a row that is a problem is red and has its own Copy for AI', () => {
    show(open(sessionZip(), 'session'))
    expect(row('k1').getAttribute('data-problem')).toBe('p2')
    expect(within(row('k1')).getByRole('button', { name: 'Copy for AI' })).toBeTruthy()
    expect(row('k2').getAttribute('data-problem')).toBeNull()
  })
})

describe('network', () => {
  test('network: columns Name, Status, Type, Size, Time, Waterfall; "errors only" leaves c2; the text filter matches the URL', () => {
    show(open(sessionZip(), 'session'))
    tab('Network 2')
    for (const name of ['Name', 'Status', 'Type', 'Size', 'Time', 'Waterfall']) expect(screen.getByRole('columnheader', { name })).toBeTruthy()
    expect([Boolean(row('c1')), Boolean(row('c2'))]).toEqual([true, true])
    fireEvent.click(screen.getByRole('checkbox', { name: 'errors only' }))
    expect([Boolean(row('c1')), Boolean(row('c2'))]).toEqual([false, true])
    fireEvent.click(screen.getByRole('checkbox', { name: 'errors only' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter network' }), { target: { value: 'stats' } })
    expect([Boolean(row('c1')), Boolean(row('c2'))]).toEqual([true, false])
  })

  test('network: clicking c2 opens Headers / Payload / Response / Timing; Payload is pretty-printed and keeps "[dropped]"; Response notes a truncated body; Timing names the route\'s timing', () => {
    const exp = open(fixture('run.zip'), 'run')
    const c2 = exp.har.log.entries.find((e) => e._sidekick.id === 'c2')
    c2._sidekick.truncated = true
    c2._sidekick.timing = 'route'
    show(exp)
    tab('Network 2')
    fireEvent.click(row('c2'))
    const detail = within(screen.getByTestId('call-detail'))
    expect(detail.getAllByText('content-type')).toHaveLength(2)
    expect(detail.getByText('http://local.test:3000/api/todos/create')).toBeTruthy()
    fireEvent.mouseDown(detail.getByRole('tab', { name: 'Payload' }), { button: 0 })
    expect(detail.getByText((_, el) => el.tagName === 'PRE' && el.textContent === '{\n  "boardId": "TODO-1001",\n  "cardNumber": "[dropped]"\n}')).toBeTruthy()
    fireEvent.mouseDown(detail.getByRole('tab', { name: 'Response' }), { button: 0 })
    expect(detail.getByText('The body was cut short when it was captured.')).toBeTruthy()
    expect(detail.getByText((_, el) => el.tagName === 'PRE' && el.textContent.includes('"todo service unavailable"'))).toBeTruthy()
    fireEvent.mouseDown(detail.getByRole('tab', { name: 'Timing' }), { button: 0 })
    expect(detail.getByText(/Timed by Sidekick's auth route/)).toBeTruthy()
  })

  test('network: a call that is a problem is red and has its own Copy for AI', () => {
    show(open(sessionZip(), 'session'))
    tab('Network 2')
    expect(row('c2').getAttribute('data-problem')).toBe('p1')
    expect(within(row('c2')).getByRole('button', { name: 'Copy for AI' })).toBeTruthy()
  })
})

describe('context', () => {
  test('context: context.json as a collapsible tree; appDataLayer opens on click', () => {
    show(open(sessionZip(), 'session'))
    tab('Context')
    const panel = within(screen.getByTestId('context'))
    expect(panel.queryByRole('button', { name: /^appDataLayer/ })).toBeNull()
    fireEvent.click(panel.getByRole('button', { name: /^analytics/ }))
    const layer = panel.getByRole('button', { name: /^appDataLayer/ })
    expect(layer.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(layer)
    expect(layer.getAttribute('aria-expanded')).toBe('true')
    expect(panel.getByRole('button', { name: /^0/ })).toBeTruthy()
  })
})

describe('follow', () => {
  test('follow: as ts passes T + 2050 the network row c2 becomes aria-current and is scrolled into view; after a wheel on the list it isn\'t scrolled again until the next seek', async () => {
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView')
    show(open(sessionZip(), 'session'))
    tab('Network 2')
    await waitFor(() => expect(factory.last()).toBeTruthy())
    const replayer = factory.last()
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    replayer.current = 2100
    await waitFor(() => expect(row('c2').getAttribute('aria-current')).toBe('true'))
    expect(scrolled.mock.contexts.some((el) => el === row('c2'))).toBe(true)
    fireEvent.wheel(screen.getByTestId('network-list'))
    scrolled.mockClear()
    replayer.current = 500
    await waitFor(() => expect(row('c1').getAttribute('aria-current')).toBe('true'))
    const list = screen.getByTestId('network-list')
    expect(scrolled.mock.contexts.filter((el) => list.contains(el))).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    await waitFor(() => expect(row('c2').getAttribute('aria-current')).toBe('true'))
    expect(scrolled.mock.contexts.some((el) => el === row('c2'))).toBe(true)
  })
})
