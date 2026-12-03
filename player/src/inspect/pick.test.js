import { describe, expect, test } from 'vitest'
import { elementAt, isBlocked, labelOf, rectOf, selectorOf } from './pick'

function page(html) {
  const doc = document.implementation.createHTMLDocument('replay')
  doc.body.innerHTML = html
  return doc
}
const rect = (left, top, width = 10, height = 10) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top })

describe('pick', () => {
  test('elementAt: the first of elementsFromPoint (an in-page overlay with pointer-events: none is already left out by it)', () => {
    const doc = page('<div id="overlay" style="pointer-events:none"></div><button id="b">Go</button>')
    const asked = []
    doc.elementsFromPoint = (x, y) => { asked.push([x, y]); return [doc.getElementById('b'), doc.body, doc.documentElement] }
    expect(elementAt(doc, 5, 6)).toBe(doc.getElementById('b'))
    expect(asked).toEqual([[5, 6]])
    doc.elementsFromPoint = () => []
    expect(elementAt(doc, 5, 6)).toBeNull()
    expect(elementAt({}, 5, 6)).toBeNull()
  })

  test('elementAt: descends into an open shadow root and into a same-origin iframe with the iframe\'s offset subtracted; a blocked box is returned as itself', () => {
    const doc = page('<x-card id="host"></x-card><iframe id="f"></iframe><div id="blk" data-sk-blocked="not recorded"></div>')
    const host = doc.getElementById('host')
    const root = host.attachShadow({ mode: 'open' })
    root.innerHTML = '<span id="inner">hi</span>'
    root.elementsFromPoint = () => [root.getElementById('inner'), host]
    const frameEl = doc.getElementById('f')
    const inner = page('<p id="deep">deep</p>')
    const askedInner = []
    inner.elementsFromPoint = (x, y) => { askedInner.push([x, y]); return [inner.getElementById('deep')] }
    Object.defineProperty(frameEl, 'contentDocument', { value: inner })
    frameEl.getBoundingClientRect = () => rect(100, 50, 300, 200)
    const hit = { host, f: frameEl, blk: doc.getElementById('blk') }
    let at = 'host'
    doc.elementsFromPoint = () => [hit[at], doc.body]
    expect(elementAt(doc, 1, 1).id).toBe('inner')
    at = 'f'
    expect(elementAt(doc, 130, 70).id).toBe('deep')
    expect(askedInner).toEqual([[30, 20]])
    at = 'blk'
    const blocked = elementAt(doc, 1, 1)
    expect(blocked.id).toBe('blk')
    expect(isBlocked(blocked)).toBe(true)
    expect(isBlocked(doc.body)).toBe(false)
  })

  test('rectOf: an element in a nested frame is placed in the replay document by its frame\'s offset', () => {
    const doc = page('<iframe id="f"></iframe>')
    const frameEl = doc.getElementById('f')
    frameEl.getBoundingClientRect = () => rect(100, 50, 300, 200)
    const inner = page('<p id="deep">deep</p>')
    Object.defineProperty(inner, 'defaultView', { value: { frameElement: frameEl } })
    const deep = inner.getElementById('deep')
    deep.getBoundingClientRect = () => rect(10, 5, 40, 20)
    expect(rectOf(deep, doc)).toEqual({ left: 110, top: 55, width: 40, height: 20 })
    const top = doc.body
    top.getBoundingClientRect = () => rect(0, 0, 800, 600)
    expect(rectOf(top, doc)).toEqual({ left: 0, top: 0, width: 800, height: 600 })
  })

  test('labelOf: tag#id.class, at most three classes then …', () => {
    const doc = page('<div id="a" class="x y z w"></div><h1>t</h1><span class="  one  "></span>')
    expect(labelOf(doc.getElementById('a'))).toBe('div#a.x.y.z…')
    expect(labelOf(doc.querySelector('h1'))).toBe('h1')
    expect(labelOf(doc.querySelector('span'))).toBe('span.one')
  })

  test('labelOf ignores the classes rrweb adds: ":hover" under its replayed mouse, "rrweb-paused" on <html> while paused', () => {
    const doc = page('<h1 class=":hover"></h1><p class="a :hover b"></p>')
    expect(labelOf(doc.querySelector('h1'))).toBe('h1')
    expect(labelOf(doc.querySelector('p'))).toBe('p.a.b')
    doc.documentElement.className = 'rrweb-paused'
    expect(labelOf(doc.documentElement)).toBe('html')
  })

  test('selectorOf: data-testid wins; a unique id next; else a nth-of-type path from the nearest anchored ancestor; a duplicate id isn\'t used', () => {
    const doc = page(`
      <main id="m"><section><p>a</p><p id="dup">b</p><p id="dup">c</p></section></main>
      <div data-testid="card" id="c1"><span>x</span></div>
      <ul><li>1</li><li>2</li></ul>`)
    expect(selectorOf(doc.querySelector('[data-testid="card"]'))).toBe('[data-testid="card"]')
    expect(selectorOf(doc.getElementById('m'))).toBe('#m')
    expect(selectorOf(doc.querySelectorAll('#dup')[1])).toBe('#m > section:nth-of-type(1) > p:nth-of-type(3)')
    expect(selectorOf(doc.querySelector('[data-testid="card"] span'))).toBe('[data-testid="card"] > span:nth-of-type(1)')
    expect(selectorOf(doc.querySelectorAll('li')[1])).toBe('body > ul:nth-of-type(1) > li:nth-of-type(2)')
    for (const el of [doc.querySelectorAll('#dup')[1], doc.querySelectorAll('li')[1]]) expect(doc.querySelector(selectorOf(el))).toBe(el)
  })
})
