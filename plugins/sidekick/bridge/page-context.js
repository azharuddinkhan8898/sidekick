// plugins/sidekick/bridge/page-context.js
// A snapshot of the page for an export's context.json (replay spec §7.3, ruling 9): where it is, how big,
// and what runtime.js reads into a chat message — the analytics layer and the server-rendered globals.
// Never storage. It asks runtime.js through its own handshake from inside page.evaluate (MAIN world),
// and settles for the page fields alone when anything goes wrong.
'use strict'

async function pageContext(page, { timeoutMs = 2000, now = Date.now } = {}) {
  const takenAt = now()
  let url = ''
  try { url = page.url() } catch { /* a closed page */ }
  try {
    const got = await page.evaluate((waitMs) => new Promise((resolve) => {
      const base = { url: window.location.href, title: window.document.title, viewport: { width: window.innerWidth, height: window.innerHeight } }
      const token = `ctx${Date.now().toString(36)}${Math.random().toString(16).slice(2, 6)}`
      let done = false
      const finish = (runtime) => {
        if (done) return
        done = true
        window.removeEventListener('message', onMessage)
        resolve({ base, analytics: runtime ? runtime.analytics : undefined, serverData: runtime ? runtime.serverData : undefined })
      }
      const onMessage = (event) => {
        const data = event && event.data
        if (event.source !== window || !data || data.channel !== 'devchat' || data.type !== 'runtime-result' || data.token !== token) return
        finish(data.runtime || null)
      }
      window.addEventListener('message', onMessage)
      setTimeout(() => finish(null), waitMs)
      window.postMessage({ channel: 'devchat', type: 'runtime', token }, '*')
    }), timeoutMs)
    if (!got || !got.base) return { takenAt, page: { url, title: '', viewport: null } }
    return {
      takenAt,
      page: got.base,
      ...(got.analytics !== undefined ? { analytics: got.analytics } : {}),
      ...(got.serverData !== undefined ? { serverData: got.serverData } : {})
    }
  } catch {
    return { takenAt, page: { url, title: '', viewport: null } }
  }
}

module.exports = { pageContext }
