import { describe, expect, test } from 'vitest'
import { strToU8 } from 'fflate'
import { readFonts, rewriteFontUrls } from './fonts'

const BASE = 'http://local.test:3000'
const byUrl = new Map([
  ['https://a.test/static/a.woff2', 'blob:a'],
  ['https://a.test/static/q.woff2?v=2', 'blob:q'],
  ['https://a.test/static/e.eot?', 'blob:e'],
  ['http://local.test:3000/static/media/r.woff', 'blob:r']
])

describe('fonts', () => {
  test('rewriteFontUrls: every reference form of ruling 7', () => {
    const cases = [
      ['src:url("https://a.test/static/a.woff2")', 'src:url("blob:a")'],
      ["src:url('https://a.test/static/a.woff2')", 'src:url("blob:a")'],
      ['src:url(https://a.test/static/a.woff2)', 'src:url("blob:a")'],
      ['src:url( "https://a.test/static/a.woff2#frag" )', 'src:url("blob:a")'],
      ['src:url("https://a.test/static/e.eot?#iefix") format("embedded-opentype")', 'src:url("blob:e") format("embedded-opentype")'],
      ['src:url(https://a.test/static/q.woff2?v=2)', 'src:url("blob:q")'],
      ['src:url(https://a.test/static/q.woff2)', 'src:url(https://a.test/static/q.woff2)'],
      ['src:url(/static/media/r.woff)', 'src:url("blob:r")'],
      ['src:url("https://other.test/x.woff2")', 'src:url("https://other.test/x.woff2")'],
      ['background:url(data:image/png;base64,AAAA)', 'background:url(data:image/png;base64,AAAA)'],
      ['a{} @font-face{src:url(https://a.test/static/a.woff2),url(/static/media/r.woff)}', 'a{} @font-face{src:url("blob:a"),url("blob:r")}']
    ]
    for (const [css, want] of cases) expect(rewriteFontUrls(css, byUrl, BASE), css).toBe(want)
  })

  test('rewriteFontUrls: no fonts → the very same string; a missing base leaves relative references alone', () => {
    const css = 'src:url(/static/media/r.woff)'
    expect(rewriteFontUrls(css, new Map(), BASE)).toBe(css)
    expect(rewriteFontUrls(css, byUrl, '')).toBe(css)
  })

  test('readFonts: one blob URL per file, shared by URLs that share it; a fonts.json entry whose file is missing is skipped; no fonts.json → empty', () => {
    const files = new Map([
      ['replay/fonts/aa.woff2', strToU8('A')],
      ['replay/fonts.json', strToU8(JSON.stringify({ fonts: [
        { url: 'https://a.test/a.woff2', file: 'replay/fonts/aa.woff2', contentType: 'font/woff2' },
        { url: 'https://cdn.test/a.woff2', file: 'replay/fonts/aa.woff2', contentType: 'font/woff2' },
        { url: 'https://a.test/gone.woff2', file: 'replay/fonts/gone.woff2', contentType: 'font/woff2' }
      ] }))]
    ])
    const made = []
    const fonts = readFonts(files, (bytes, type) => { made.push([new TextDecoder().decode(bytes), type]); return `blob:${made.length}` })
    expect(made).toEqual([['A', 'font/woff2']])
    expect([...fonts.byUrl]).toEqual([['https://a.test/a.woff2', 'blob:1'], ['https://cdn.test/a.woff2', 'blob:1']])
    expect(fonts.made).toEqual(['blob:1'])
    expect(readFonts(new Map(), () => 'x')).toEqual({ byUrl: new Map(), made: [] })
    expect(readFonts(new Map([['replay/fonts.json', strToU8('nope')]]), () => 'x')).toEqual({ byUrl: new Map(), made: [] })
  })
})
