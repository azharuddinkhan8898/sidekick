// player/scripts/csp.mjs
// After `vite build`: the Content-Security-Policy that keeps the player and the page it replays off the
// network (spec §8.5, ruling 4), the referrer rule, and the source stamp (ruling 5). Invoked as
// `node scripts/csp.mjs <built.html> [copy-to.html]`: rewrites the first in place and copies it to the second.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { sourceHash } = require('./source-hash.cjs')

export const POLICY_REST = "style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; " +
  "connect-src 'none'; frame-src 'self' blob: data:; base-uri 'none'; form-action 'none'; object-src 'none'"

const OURS = /<meta (?:http-equiv="Content-Security-Policy"|name="referrer"|name="sidekick-player-source")[^>]*>/g

export function addCsp(html, stamp) {
  const clean = html.replace(OURS, '')
  const hashes = [...clean.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
    .filter((m) => !/\bsrc=/.test(m[0].slice(0, m[0].indexOf('>'))))
    .map((m) => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`)
  const policy = `default-src 'none'; script-src ${hashes.join(' ') || "'none'"}; ${POLICY_REST}`
  const metas = `<meta http-equiv="Content-Security-Policy" content="${policy}">` +
    '<meta name="referrer" content="no-referrer">' +
    `<meta name="sidekick-player-source" content="${stamp}">`
  return clean.replace(/<head>/, `<head>${metas}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [built, copyTo] = process.argv.slice(2)
  const playerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const html = addCsp(fs.readFileSync(built, 'utf8'), sourceHash(playerDir))
  fs.writeFileSync(built, html)
  if (copyTo) {
    fs.mkdirSync(path.dirname(copyTo), { recursive: true })
    fs.writeFileSync(copyTo, html)
  }
}
