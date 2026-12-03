// plugins/sidekick/bridge/font-capture.js
// The fonts the page loads, kept launcher-side for the screen recording (Plan 15b rulings 1–3). A replay can't
// fetch them later: staging answers a fetch without the session with its login redirect (302), and a local
// export's localhost URLs mean nothing on another machine. So each font is posted once to the bridge's replay
// store as the browser loads it, and every export with a replay carries them.
//
// The launcher attaches after the first page load, and a font served from memory cache after an F5 fires no
// `response`: on attach and on every `load`, the page's resource timing names the fonts it has, and any not yet
// seen is fetched through the context's own request (its cookies, so staging works).
'use strict'
const { MAX_FONT_BYTES } = require('./replay-store')

const FONT_EXT = /\.(woff2|woff|ttf|otf|eot)$/i
const TYPE_OF_EXT = {
  woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject'
}

function parsed(url) {
  try {
    const u = new URL(String(url))
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

function isFontUrl(url) {
  const u = parsed(url)
  return Boolean(u && FONT_EXT.test(u.pathname))
}

const keyOf = (url) => String(url).split('#')[0]

function typeOf(url, header) {
  const type = String(header || '').split(';')[0].trim()
  if (type) return type
  const m = FONT_EXT.exec((parsed(url) || { pathname: '' }).pathname)
  return m ? TYPE_OF_EXT[m[1].toLowerCase()] : 'application/octet-stream'
}

function createFontCapture({ post, maxFontBytes = MAX_FONT_BYTES, log = () => {} } = {}) {
  const seen = new Set()
  const pending = new Set()

  const track = (job) => {
    const p = job.catch((err) => log(`[sidekick] a font was not kept (${err && err.message})`))
    pending.add(p)
    p.finally(() => pending.delete(p))
  }

  // Marked seen before its body is read, so a refused or failed font is never tried again.
  const claim = (url) => {
    if (!parsed(url)) return null
    const key = keyOf(url)
    if (seen.has(key)) return null
    seen.add(key)
    return key
  }

  const send = async (url, contentType, body) => {
    if (!body || !body.length || body.length > maxFontBytes) return
    await post({ url, contentType, base64: Buffer.from(body).toString('base64') })
  }

  function onResponse(response) {
    const request = response.request()
    if (request.resourceType() !== 'font') return
    const status = response.status()
    if (status < 200 || status > 299) return
    const key = claim(response.url())
    if (!key) return
    track((async () => send(key, typeOf(key, response.headers()['content-type']), await response.body()))())
  }

  async function backfill(page) {
    const names = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name))
    const request = page.context().request
    for (const name of names || []) {
      if (!isFontUrl(name)) continue
      const key = claim(name)
      if (!key) continue
      track((async () => {
        const res = await request.get(key, { failOnStatusCode: false, maxRedirects: 0 })
        const status = res.status()
        if (status < 200 || status > 299) return
        await send(key, typeOf(key, res.headers()['content-type']), await res.body())
      })())
    }
  }

  return {
    attach(page) {
      if (!page || typeof page.on !== 'function') return
      // Bookkeeping only: a throw here must never reach Playwright's emitter.
      page.on('response', (response) => { try { onResponse(response) } catch { /* see above */ } })
      const fill = () => { try { track(backfill(page)) } catch { /* see above */ } }
      page.on('load', fill)
      fill()
    },
    // The posts in flight, each settled (for tests and a clean exit).
    async settle() {
      while (pending.size) await Promise.all([...pending])
    },
    urls: () => [...seen]
  }
}

module.exports = { createFontCapture, isFontUrl }
