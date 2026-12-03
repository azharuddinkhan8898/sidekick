import { describe, expect, test } from 'vitest'
import { restoreSheets, splitRules } from './sheets'
import { parseExport } from './load'
import { unzip } from './unzip'
import { fixture } from '../test/fixtures'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const ref = (h) => `@sheet:${h}`
const sheets = new Map([[A, '.a{color:red}'], [B, '.b{color:blue}']])
const el = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, tagName, attributes, id, childNodes })
const mutation = (data) => ({ type: 3, timestamp: 2, data: { source: 0, adds: [], removes: [], attributes: [], texts: [], ...data } })

describe('sheets', () => {
  test('sheets: a full snapshot\'s _cssText gets its text back', () => {
    const events = [{ type: 2, timestamp: 1, data: { node: { type: 0, id: 1, childNodes: [el(2, 'style', { _cssText: ref(A) })] } } }]
    restoreSheets(events, sheets)
    expect(events[0].data.node.childNodes[0].attributes._cssText).toBe('.a{color:red}')
  })

  test('sheets: a mutation\'s added tree gets its text back', () => {
    const events = [mutation({ adds: [{ parentId: 1, node: el(3, 'div', {}, [el(4, 'style', { _cssText: ref(B) })]) }] })]
    restoreSheets(events, sheets)
    expect(events[0].data.adds[0].node.childNodes[0].attributes._cssText).toBe('.b{color:blue}')
  })

  test('sheets: a mutation\'s attribute change gets its text back', () => {
    const events = [mutation({ attributes: [{ id: 5, attributes: { _cssText: ref(A) } }] })]
    restoreSheets(events, sheets)
    expect(events[0].data.attributes[0].attributes._cssText).toBe('.a{color:red}')
  })

  test('sheets: an added text node and a texts[] change (a CSS hot update) get their text back', () => {
    const events = [mutation({ adds: [{ parentId: 4, node: { type: 3, id: 6, textContent: ref(B), isStyle: true } }], texts: [{ id: 7, value: ref(A) }] })]
    restoreSheets(events, sheets)
    expect(events[0].data.adds[0].node.textContent).toBe('.b{color:blue}')
    expect(events[0].data.texts[0].value).toBe('.a{color:red}')
  })

  test('sheets: an adopted sheet\'s _sheet becomes its rules, split at top-level rules', () => {
    const text = '.a{color:red}\n@media (min-width: 1px) {\n  .b{color:blue}\n}'
    const events = [{ type: 3, timestamp: 3, data: { source: 15, id: 1, styleIds: [1], styles: [{ styleId: 1, rules: [], _sheet: A }] } }]
    restoreSheets(events, new Map([[A, text]]))
    expect(events[0].data.styles[0]).toEqual({ styleId: 1, rules: [{ rule: '.a{color:red}' }, { rule: '@media (min-width: 1px) {\n  .b{color:blue}\n}' }] })
  })

  test("sheets: a missing hash restores to '' and is listed once, however many times it's referenced", () => {
    const missing = 'c'.repeat(32)
    const events = [
      { type: 2, timestamp: 1, data: { node: { type: 0, id: 1, childNodes: [el(2, 'style', { _cssText: ref(missing) })] } } },
      mutation({ texts: [{ id: 2, value: ref(missing) }] })
    ]
    const { missingSheets } = restoreSheets(events, sheets)
    expect(missingSheets).toEqual([missing])
    expect(events[0].data.node.childNodes[0].attributes._cssText).toBe('')
    expect(events[1].data.texts[0].value).toBe('')
  })

  test('sheets: a 40 MB sheet referenced by 20 checkouts is one string', () => {
    const big = '.x{}'.repeat(10 * 1024 * 1024)
    const events = Array.from({ length: 20 }, (_, i) => ({ type: 2, timestamp: i, data: { node: { type: 0, id: 1, childNodes: [el(2, 'style', { _cssText: ref(A) })] } } }))
    restoreSheets(events, new Map([[A, big]]))
    const first = events[0].data.node.childNodes[0].attributes._cssText
    expect(first.length).toBe(big.length)
    expect(events.every((e) => e.data.node.childNodes[0].attributes._cssText === first)).toBe(true)
  })

  test('sheets: "@sheet:" inside a longer value, or with a 31-character hash, is left alone', () => {
    const longer = `x ${ref(A)}`
    const short = `@sheet:${'a'.repeat(31)}`
    const events = [mutation({ texts: [{ id: 1, value: longer }, { id: 2, value: short }] })]
    const { missingSheets } = restoreSheets(events, sheets)
    expect(events[0].data.texts.map((t) => t.value)).toEqual([longer, short])
    expect(missingSheets).toEqual([])
  })
})

describe('splitRules', () => {
  test("splitRules: '.a{color:red}\\n@media (min-width: 1px) {\\n  .b{color:blue}\\n}' → two rules", () => {
    expect(splitRules('.a{color:red}\n@media (min-width: 1px) {\n  .b{color:blue}\n}'))
      .toEqual(['.a{color:red}', '@media (min-width: 1px) {\n  .b{color:blue}\n}'])
  })

  test("splitRules: braces inside comments and quoted strings don't split ('.a::after{content:\"}\"}' stays one rule)", () => {
    expect(splitRules('.a::after{content:"}"}\n/* } { */.b{x:\'{\'}')).toEqual(['.a::after{content:"}"}', "/* } { */.b{x:'{'}"])
  })

  test('splitRules: a statement at-rule ending in ";" is its own rule', () => {
    expect(splitRules('@import url(x.css);\n.a{b:c}')).toEqual(['@import url(x.css);', '.a{b:c}'])
  })
})

describe('load with sheets', () => {
  test('load: the run fixture\'s adopted sheet comes back as two rules, and missingSheets is empty', () => {
    const exp = parseExport(unzip(fixture('run.zip')), 'run')
    const adopted = exp.replay.events.find((e) => e.type === 3 && e.data.source === 15)
    expect(adopted.data.styles[0].rules.map((r) => r.rule)).toEqual(['.a{color:red}', '@media (min-width: 1px) {\n  .b{color:blue}\n}'])
    expect(exp.missingSheets).toEqual([])
    expect(JSON.stringify(exp.replay.events)).not.toMatch(/@sheet:/)
  })

  test('restoreSheets applies rewrite to inline _cssText and inline adopted rules, never to a @sheet slot\'s restored text or a text node', () => {
    const rewrite = (t) => `R(${t})`
    const events = [
      { type: 2, timestamp: 1, data: { node: { type: 0, id: 1, childNodes: [
        el(2, 'style', { _cssText: ref(A) }),
        el(3, 'style', { _cssText: '.inline{}' }),
        { type: 3, id: 4, textContent: 'url(x)' }
      ] } } },
      { type: 3, timestamp: 2, data: { source: 15, id: 1, styles: [{ styleId: 1, rules: [{ rule: '.ad{}' }] }, { styleId: 2, rules: [], _sheet: B }] } }
    ]
    restoreSheets(events, sheets, { rewrite })
    const [restored, inline, textNode] = events[0].data.node.childNodes
    expect(restored.attributes._cssText).toBe('.a{color:red}')
    expect(inline.attributes._cssText).toBe('R(.inline{})')
    expect(textNode.textContent).toBe('url(x)')
    expect(events[1].data.styles[0].rules).toEqual([{ rule: 'R(.ad{})' }])
    expect(events[1].data.styles[1].rules).toEqual([{ rule: '.b{color:blue}' }])
  })
})
