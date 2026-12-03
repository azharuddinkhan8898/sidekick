// The shapes the player reads (Plan 15). The zip's files are Plan 14's export layout (bridge/bundle.js);
// LoadedExport is what parseExport makes of one.

/**
 * @typedef {object} Manifest
 * @property {number} format
 * @property {'run' | 'recording' | 'session'} kind
 * @property {string} title
 * @property {string} env
 * @property {string} origin
 * @property {string} user
 * @property {number} startedAt
 * @property {number} endedAt
 * @property {number | null} durationMs
 * @property {string} sidekick
 * @property {{ branch: string, commit: string, dirty: boolean } | null} app
 * @property {{ included: boolean, reason?: string, events: number, sheets: number, startedAt?: number, fonts?: number }} replay
 * @property {{ id: string, kind: string, at: number, action: number, title: string, ref: { file: string, id: string | number } }[]} problems
 * @property {number} [problemsDropped]
 * @property {{ from: number, to: number, reason: string, doc?: string }[]} gaps
 */

/**
 * @typedef {object} LoadedExport
 * @property {string} name the zip's file name without .zip
 * @property {Manifest} manifest
 * @property {{ events: object[], firstTs: number, lastTs: number, sheets: string[] } | null} replay events with stylesheets restored and blocked nodes labelled; `sheets` is each restored stylesheet's text
 * @property {string} replayNote why `replay` is null (ruling 8), else ''
 * @property {string[]} missingSheets
 * @property {object | null} har network.har, parsed
 * @property {Uint8Array | null} harBytes network.har, as it is in the zip
 * @property {object[]} console console.json's entries
 * @property {object[]} actions actions.json's actions
 * @property {object[] | null} steps run/artifact.json's steps (a run)
 * @property {string | null} outcome run/artifact.json's outcome (a run)
 * @property {object | null} context
 * @property {string} summary summary.md, '' when missing
 * @property {string[]} notes a sentence per file that couldn't be read
 * @property {number} fonts how many font URLs the export carries (Plan 15b), 0 for none
 * @property {() => void} release revokes the fonts' blob: URLs; safe to call twice
 */

export {}
