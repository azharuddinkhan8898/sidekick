// extension/markdown.js — turns the agent's Markdown into HTML that is safe to inject.
//
// Both libraries are vendored locally because MV3's CSP forbids remote scripts; there is no CDN
// option here. They load ahead of this file in the manifest's content_scripts list and attach
// themselves to the isolated world's global, which is why `marked` and `DOMPurify` are just there.
//
// Sanitising is not optional even though the HTML comes from our own agent: a reply can quote page
// content, a file, or a diff, and any of those can carry markup.
(() => {
  'use strict'

  const ALLOWED_TAGS = [
    'p', 'br', 'hr', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'li', 'a', 'span',
    'table', 'thead', 'tbody', 'tr', 'th', 'td'
  ]
  const ALLOWED_ATTR = ['href', 'title', 'start', 'colspan', 'rowspan', 'class']

  if (globalThis.DOMPurify && globalThis.DOMPurify.addHook) {
    // Anything the agent links to opens in a new tab, and never with a handle back to this one.
    globalThis.DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'A' && node.getAttribute('href')) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
      }
    })
  }

  globalThis.devChatRenderMarkdown = (markdown) => {
    const source = String(markdown == null ? '' : markdown)
    try {
      const html = globalThis.marked.parse(source, { gfm: true, breaks: true, headerIds: false, mangle: false })
      return globalThis.DOMPurify.sanitize(html, {
        ALLOWED_TAGS,
        ALLOWED_ATTR,
        ADD_ATTR: ['target', 'rel'],
        FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'img'],
        ALLOW_DATA_ATTR: false
      })
    } catch {
      // A parser crash must degrade to readable text, not an empty bubble.
      const escaped = source.replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      ))
      return `<pre>${escaped}</pre>`
    }
  }
})()
