import { describe, expect, test } from 'vitest'
import { BOX_PROPS, ancestorsOf, boxOf, childrenOf, computedOf } from './tree'

function page(html) {
  const doc = document.implementation.createHTMLDocument('replay')
  doc.body.innerHTML = html
  return doc
}

describe('tree', () => {
  test('childrenOf: elements and non-blank text in order, then the open shadow root, then a same-origin frame\'s document', () => {
    const doc = page('<div id="a">\n  <b>x</b>  text  <i></i>\n</div><iframe id="f"></iframe>')
    const a = doc.getElementById('a')
    const root = a.attachShadow({ mode: 'open' })
    expect(childrenOf(a).map((n) => n.nodeName)).toEqual(['B', '#text', 'I', '#document-fragment'])
    expect(childrenOf(a)[3]).toBe(root)
    const inner = page('<p>deep</p>')
    Object.defineProperty(doc.getElementById('f'), 'contentDocument', { value: inner })
    expect(childrenOf(doc.getElementById('f'))).toEqual([inner])
    expect(childrenOf(inner).map((n) => n.nodeName)).toEqual(['HTML'])
    expect(childrenOf(doc).map((n) => n.nodeName)).toEqual(['HTML'])
  })

  test('ancestorsOf: from the replay document down to the parent, crossing a shadow root and a frame', () => {
    const doc = page('<div id="host"></div><iframe id="f"></iframe>')
    const host = doc.getElementById('host')
    const root = host.attachShadow({ mode: 'open' })
    root.innerHTML = '<span id="s"><em>x</em></span>'
    const em = root.querySelector('em')
    expect(ancestorsOf(em, doc).map((n) => n.nodeName)).toEqual(['#document', 'HTML', 'BODY', 'DIV', '#document-fragment', 'SPAN'])
    const frameEl = doc.getElementById('f')
    const inner = page('<p id="deep">deep</p>')
    Object.defineProperty(inner, 'defaultView', { value: { frameElement: frameEl } })
    expect(ancestorsOf(inner.getElementById('deep'), doc).map((n) => n.nodeName)).toEqual(['#document', 'HTML', 'BODY', 'IFRAME', '#document', 'HTML', 'BODY'])
  })

  test('boxOf returns BOX_PROPS in order; computedOf is sorted and filters by name or value', () => {
    const doc = page('<div id="a" style="display:flex;color:red;z-index:3"></div>')
    const a = doc.getElementById('a')
    const win = doc.defaultView || window
    const box = boxOf(window, a)
    expect(box.map(([p]) => p)).toEqual(BOX_PROPS)
    expect(Object.fromEntries(box).display).toBe('flex')
    expect(BOX_PROPS).toEqual(['display', 'position', 'width', 'height', 'margin', 'padding', 'border-width', 'font-family', 'font-size', 'font-weight', 'color', 'background-color', 'z-index'])
    const all = computedOf(window, a)
    expect(all.map(([p]) => p)).toEqual([...all.map(([p]) => p)].sort())
    expect(computedOf(window, a, 'Z-IND')).toEqual([['z-index', '3']])
    expect(computedOf(window, a, 'flex').some(([p, v]) => p === 'display' && v === 'flex')).toBe(true)
    expect(win).toBeTruthy()
  })
})
