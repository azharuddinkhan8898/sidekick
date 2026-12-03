import { describe, expect, test } from 'vitest'
import { adaptQuickly, primeCssCache } from './css-cache'
import { parseExport } from '../export/load'
import { unzip } from '../export/unzip'
import { fixture } from '../test/fixtures'

describe('css cache', () => {
  test('adaptQuickly: device-width/height media features become width/height, as rrweb\'s media plugin does; the rest is untouched', () => {
    const css = '@media (max-device-width: 600px) { .a:hover { color: red } }\n@media (min-device-height: 1px) {}'
    expect(adaptQuickly(css)).toBe('@media (max-width: 600px) { .a:hover { color: red } }\n@media (min-height: 1px) {}')
  })

  test('primeCssCache: each restored sheet is in the Replayer\'s cache under its own text, so rrweb never runs postcss on it', () => {
    const replayer = { cache: { stylesWithHoverClass: new Map() } }
    primeCssCache(replayer, ['.a{}', '@media (min-device-width: 1px) {}'])
    expect([...replayer.cache.stylesWithHoverClass]).toEqual([['.a{}', '.a{}'], ['@media (min-device-width: 1px) {}', '@media (min-width: 1px) {}']])
  })

  test('primeCssCache: a split <style> (two or more text nodes) is primed under the key rrweb adapts, its text without the /* rr_split */ markers (review M1)', () => {
    const replayer = { cache: { stylesWithHoverClass: new Map() } }
    primeCssCache(replayer, ['.a{}/* rr_split */.b{}'])
    expect(replayer.cache.stylesWithHoverClass.get('.a{}.b{}')).toBe('.a{}.b{}')
  })

  test('primeCssCache: a Replayer without the cache is left alone', () => {
    expect(() => primeCssCache({}, ['.a{}'])).not.toThrow()
  })

  test('load: replay.sheets holds each restored stylesheet\'s text once', () => {
    const exp = parseExport(unzip(fixture('run.zip')), 'run')
    expect(exp.replay.sheets).toHaveLength(3)
    expect(exp.replay.sheets).toContain('.hot{color:green}')
  })
})
