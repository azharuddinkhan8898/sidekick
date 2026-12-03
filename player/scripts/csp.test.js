import { describe, expect, test } from 'vitest'
import { createHash } from 'node:crypto'
import { addCsp, POLICY_REST } from './csp.mjs'

const PAGE = '<html><head><title>x</title></head><body><script type="module">console.log(1)</script></body></html>'
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('base64')
const metas = (html, attr) => html.match(new RegExp(`<meta ${attr}[^>]*>`, 'g')) || []

describe('csp', () => {
  test('csp: adds one CSP meta first in <head>, with a sha256 for each inline script, and the rest of ruling 4\'s policy verbatim', () => {
    const out = addCsp(PAGE, 'abc')
    expect(out.indexOf('<head><meta http-equiv="Content-Security-Policy"')).toBeGreaterThan(-1)
    const content = out.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)[1]
    expect(content).toBe(
      `default-src 'none'; script-src 'sha256-${sha('console.log(1)')}'; style-src 'unsafe-inline'; img-src data: blob:; ` +
      "font-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'self' blob: data:; base-uri 'none'; " +
      "form-action 'none'; object-src 'none'"
    )
    expect(POLICY_REST.startsWith("style-src 'unsafe-inline'")).toBe(true)
  })

  test('csp: adds the referrer meta and the source stamp; running twice doesn\'t duplicate them', () => {
    const once = addCsp(PAGE, 'abc')
    const twice = addCsp(once, 'def')
    expect(metas(twice, 'http-equiv="Content-Security-Policy"')).toHaveLength(1)
    expect(metas(twice, 'name="referrer"')).toEqual(['<meta name="referrer" content="no-referrer">'])
    expect(metas(twice, 'name="sidekick-player-source"')).toEqual(['<meta name="sidekick-player-source" content="def">'])
  })
})
