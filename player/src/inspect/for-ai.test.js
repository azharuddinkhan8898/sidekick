import { describe, expect, test } from 'vitest'
import { MAX_HTML_CHARS, elementMarkdown } from './for-ai'
import { BOX_PROPS } from './tree'

const T = 1792490400000
const exp = {
  manifest: { title: 'Add todo', kind: 'run', origin: 'http://local.test:3000', startedAt: T, endedAt: T + 10000 },
  replay: {
    firstTs: T, lastTs: T + 9000,
    events: [
      { type: 4, timestamp: T, data: { href: 'http://local.test:3000/en/app/overview', width: 800, height: 600 } },
      { type: 4, timestamp: T + 5000, data: { href: 'http://local.test:3000/en/app/todos/1/edit', width: 800, height: 600 } }
    ]
  }
}

function element(html) {
  const doc = document.implementation.createHTMLDocument('replay')
  doc.body.innerHTML = html
  const el = doc.body.firstElementChild
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320.4, height: 47.6 })
  return el
}

describe('for-ai', () => {
  test('elementMarkdown: title, offset, page URL from the last Meta at or before ts, selector, size, box, and the HTML', () => {
    const el = element('<h1 id="t" style="color:red">Overview</h1>')
    const text = elementMarkdown({ exp, ts: T + 6000, el, win: window })
    expect(text).toContain('Add todo')
    expect(text).toContain('00:06')
    expect(text).toContain('http://local.test:3000/en/app/todos/1/edit')
    expect(text).toContain('`#t`')
    expect(text).toContain('320 × 48')
    for (const prop of BOX_PROPS) expect(text).toContain(`${prop}:`)
    expect(text).toContain('<h1 id="t" style="color:red">Overview</h1>')
    expect(elementMarkdown({ exp, ts: T + 1000, el, win: window })).toContain('/en/app/overview')
    expect(elementMarkdown({ exp: { ...exp, replay: { ...exp.replay, events: [] } }, ts: T, el, win: window })).toContain('http://local.test:3000')
  })

  test('elementMarkdown: outerHTML over 4096 chars is trimmed with "… [trimmed]"', () => {
    const el = element(`<div id="big">${'x'.repeat(10000)}</div>`)
    const text = elementMarkdown({ exp, ts: T, el, win: window })
    expect(MAX_HTML_CHARS).toBe(4096)
    expect(text).toContain(`${el.outerHTML.slice(0, 4096)}… [trimmed]`)
    expect(text).not.toContain('x'.repeat(4200))
  })

  test('elementMarkdown: the page URL loses its query and fragment (a sign-in redirect leaves an id_token there)', () => {
    const el = element('<h1 id="t">Overview</h1>')
    const leaky = { ...exp, replay: { ...exp.replay, events: [{ type: 4, timestamp: T, data: { href: 'https://app.test/en/app/overview?acr_values=loa2pm#id_token=eyJabc.def.ghi', width: 800, height: 600 } }] } }
    const text = elementMarkdown({ exp: leaky, ts: T + 10, el, win: window })
    expect(text).toContain('- Page: https://app.test/en/app/overview\n')
    expect(text).not.toContain('id_token')
    expect(text).not.toContain('acr_values')
  })
})
