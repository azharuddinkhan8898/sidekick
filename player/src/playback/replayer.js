// rrweb's Replayer, set up the way the player needs it (Plan 15 Task 8). It draws blocked and other sites'
// frames as labelled boxes; the page's CSP (scripts/csp.mjs) keeps the replay frame off the network.
import { Replayer } from '@rrweb/replay'
import { BLOCKED_STYLE_RULES } from '@/export/blocked'
import { primeCssCache } from './css-cache'

// `sheets` are the export's stylesheets, primed into the Replayer's CSS cache before its first rebuild (which
// rrweb runs in a timeout after construction).
export function makeRrwebReplayer(events, root, sheets = []) {
  const replayer = new Replayer(events, {
    root,
    insertStyleRules: BLOCKED_STYLE_RULES,
    showWarning: false,
    mouseTail: false,
    triggerFocus: false,
    speed: 1,
    skipInactive: false
  })
  primeCssCache(replayer, sheets)
  return replayer
}
