// plugins/sidekick/bridge/env.js
// One place that knows both spellings. SIDEKICK_* is the name; DEV_CHAT_* is still read, so shells
// and scripts that set the old names keep working. Deliberately tiny: the hooks require it on every
// tool call.
'use strict'

function env(name, source = process.env) {
  const value = source[`SIDEKICK_${name}`]
  return value !== undefined && value !== '' ? value : source[`DEV_CHAT_${name}`]
}

module.exports = { env }
