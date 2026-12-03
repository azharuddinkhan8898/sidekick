#!/usr/bin/env node
// plugins/sidekick/hooks/stop-hook.js
// A Claude Code PreToolUse hook. Fires once before every tool call in every Claude Code session
// where the plugin is enabled — not just ones started from the sidekick panel — and gives the panel's Stop
// button its only real teeth: it cannot reach into a tool call already running, so it blocks the
// next one instead. See bridge/state.js#consumeStop for the read-and-clear semantics that keep a
// stop from outliving the single tool call it was meant for.
//
// Because this hook runs unconditionally and can genuinely block work, its failure mode has to be
// the opposite of activity-hook.js's: that one may never fail loud, this one may never fail *closed*.
// No bridge running, a slow reply, a malformed response — every one of those must ALLOW the tool
// call. The only way this hook blocks anything is a clean 200 with `{ stop: true }`.
'use strict'
const http = require('http')

// Both spellings, inline: a relative require here would load plugin code on every tool call (see
// activity-hook.test.js). bridge/env.js is the same rule for everything that isn't a hook.
const PORT = Number(process.env.SIDEKICK_PORT || process.env.DEV_CHAT_PORT || 4599)
const HARD_TIMEOUT_MS = 300 // this one is on the critical path of every tool call — kept tight

const ALLOW = 0
const BLOCK = 2

function finish(code, reason) {
  if (code === BLOCK && reason) process.stderr.write(`${reason}\n`)
  process.exit(code)
}

// Claude Code writes the payload and closes stdin at once. Never wait longer than this for it: this
// hook is on the critical path of every tool call. Without a payload the check goes out with no cwd,
// which the bridge treats as this project's (the old behaviour).
const STDIN_WAIT_MS = 100
const STDIN_LIMIT = 1024 * 1024

function check(cwd) {
  const req = http.request({
    host: '127.0.0.1',
    port: PORT,
    // The bridge answers stop:false for a cwd outside its project (spec §4.5): another project's Claude
    // session must not be stopped by this panel's Stop button.
    path: `/api/turn/stop-check${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`,
    method: 'GET'
  }, (res) => {
    let body = ''
    res.on('data', (chunk) => { body += chunk })
    res.on('end', () => {
      // Any non-200, any body that is not JSON, any shape without `stop === true` — all of them allow.
      // Only an explicit, well-formed "yes" ever blocks.
      try {
        if (res.statusCode === 200 && JSON.parse(body).stop === true) {
          return finish(BLOCK,
            'Stop requested in the sidekick panel — halt this turn now. Do not run further tools; ' +
            "reply (sidekick reply --text) to tell the user you stopped, then wait for their next message.")
        }
      } catch {
        // Malformed body reads the same as "no" — see the file header.
      }
      finish(ALLOW)
    })
  })
  // Every one of these is the bridge simply not being up right now, which is the normal case for most
  // Claude Code sessions — never worth blocking a tool call over.
  req.on('error', () => finish(ALLOW))
  req.setTimeout(HARD_TIMEOUT_MS, () => { req.destroy(); finish(ALLOW) })
  req.end()
}

let raw = ''
let started = false
const go = () => {
  if (started) return
  started = true
  let cwd = ''
  try {
    cwd = String(JSON.parse(raw).cwd || '')
  } catch {
    // No payload, or a cut-off one: check without a cwd.
  }
  check(cwd)
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  raw += chunk
  if (raw.length > STDIN_LIMIT) { process.stdin.destroy(); go() }
})
process.stdin.on('end', go)
process.stdin.on('error', go)
setTimeout(go, STDIN_WAIT_MS)
