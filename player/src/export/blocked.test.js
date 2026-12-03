import { describe, expect, test } from 'vitest'
import { BLOCKED_STYLE_RULES, labelBlocked } from './blocked'

const el = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, tagName, attributes, id, childNodes })
const tree = (...children) => ({ type: 2, timestamp: 1, data: { node: { type: 0, id: 1, childNodes: children } } })

describe('blocked', () => {
  test('blocked: a 300 × 40 blocked iframe becomes a div with data-sk-blocked "not recorded"; a 0 × 0 one is unchanged; a cross-origin iframe (rr_src) gets "another site\'s frame, not recorded" — in a full snapshot', () => {
    const events = [tree(
      el(2, 'iframe', { class: 'payment-frame', rr_width: '300px', rr_height: '40px' }),
      el(3, 'div', { rr_width: '0px', rr_height: '0px' }),
      el(4, 'iframe', { rr_src: 'https://chat.example.test/' })
    )]
    labelBlocked(events)
    const [blocked, host, foreign] = events[0].data.node.childNodes
    expect(blocked).toMatchObject({ tagName: 'div', attributes: { class: 'payment-frame', rr_width: '300px', rr_height: '40px', 'data-sk-blocked': 'not recorded' } })
    expect(host).toEqual(el(3, 'div', { rr_width: '0px', rr_height: '0px' }))
    expect(foreign).toMatchObject({ tagName: 'div', attributes: { 'data-sk-blocked': "another site's frame, not recorded" } })
  })

  test("blocked: the same in a mutation's added tree", () => {
    const events = [{ type: 3, timestamp: 2, data: { source: 0, adds: [{ parentId: 1, node: el(5, 'section', {}, [el(6, 'iframe', { rr_width: '10px', rr_height: '10px' })]) }], removes: [], attributes: [], texts: [] } }]
    labelBlocked(events)
    expect(events[0].data.adds[0].node.childNodes[0]).toMatchObject({ tagName: 'div', attributes: { 'data-sk-blocked': 'not recorded' } })
  })

  test('blocked: the style rules label [data-sk-blocked] with its text', () => {
    expect(BLOCKED_STYLE_RULES.join('\n')).toMatch(/\[data-sk-blocked\]::after\s*\{[^}]*content:\s*attr\(data-sk-blocked\)/)
  })
})
