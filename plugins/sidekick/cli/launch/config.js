// plugins/sidekick/cli/launch/config.js
// The project describes itself in .sidekick/config.js; this turns that (or a bare --url) into one
// session object every later step reads. Validation happens here, before anything starts.
'use strict'
const fs = require('fs')
const path = require('path')
const { isInside } = require('../../bridge/project-root')
const { childKeys, didYouMean } = require('../init/schema')
const { PLUGIN_ROOT } = require('../../bridge/version')
// Sidekick's own probes (spec §6.7, D9): `probes: ['sidekick:redux']` is <plugin>/probes/catalogue/redux.js.
// Only `<name>.js` with a lowercase name counts, so the folder's tests and fixtures are never probes.
const CATALOGUE_DIR = path.join(PLUGIN_ROOT, 'probes', 'catalogue')
const CATALOGUE_FILE = /^([a-z][a-z0-9-]*)\.js$/

function catalogueNames(dir = CATALOGUE_DIR, readdir = fs.readdirSync) {
  let files
  try {
    files = readdir(dir)
  } catch {
    return []
  }
  return files.map((f) => (String(f).match(CATALOGUE_FILE) || [])[1]).filter(Boolean).sort()
}

const CONFIG_REL = path.join('.sidekick', 'config.js')
const DEFAULT_DEV_SERVER_TIMEOUT_MS = 180000
// Page-side values (spec §5.2): a project sets its own data layers, server globals and test id attribute
// in its config; these are the defaults for a project that says nothing.
const DEFAULT_PAGE = { dataLayers: ['dataLayer'], serverGlobals: [], testIdAttribute: 'data-testid' }
// Window global names, and an attribute name that is safe inside `[attr="…"]` unescaped — no `.` or `:`.
const GLOBAL_NAME = /^[A-Za-z_$][\w$]*$/
const ATTR_NAME = /^[A-Za-z][\w-]*$/

function loadConfig(projectRoot, { exists = fs.existsSync, requireImpl = require } = {}) {
  const file = path.join(projectRoot, CONFIG_REL)
  if (!exists(file)) return { file: null, config: {} }
  let config
  try {
    config = requireImpl(file)
  } catch (e) {
    throw new Error(`[sidekick] ${CONFIG_REL} failed to load: ${e.message}`)
  }
  if (!config || typeof config !== 'object') throw new Error(`[sidekick] ${CONFIG_REL} must export an object`)
  return { file, config }
}

const fail = (msg) => { throw new Error(`[sidekick] ${CONFIG_REL}: ${msg}`) }

function httpOrigin(value, field) {
  let u
  try { u = new URL(String(value)) } catch { fail(`${field} must be an http(s) URL`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail(`${field} must be an http(s) URL`)
  return u.origin
}

function originList(value, field) {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail(`${field} must be an array of origins`)
  return value.map((v, i) => httpOrigin(v, `${field}[${i}]`))
}

const unique = (list) => [...new Set(list)]

// Relative to .sidekick/, like every path in the config. `quote` is the default template's string style.
function exportOf(config, configFile, projectRoot) {
  const exp = config.export || {}
  if (exp.dir !== undefined && typeof exp.dir !== 'string') fail('export.dir must be a path')
  if (exp.dir && (path.isAbsolute(exp.dir) || !isInside(path.resolve(projectRoot, exp.dir), projectRoot))) {
    fail('export.dir must be a relative path inside the project')
  }
  if (exp.template !== undefined && (typeof exp.template !== 'string' || !exp.template)) fail('export.template must be a path')
  if (exp.quote !== undefined && exp.quote !== 'single' && exp.quote !== 'double') fail("export.quote must be 'single' or 'double'")
  const base = path.dirname(configFile || path.join(projectRoot, CONFIG_REL))
  return {
    // No folder named: the spec is downloaded, never written into a guessed one.
    dir: exp.dir || null,
    ...(exp.template ? { template: path.resolve(base, exp.template) } : {}),
    quote: exp.quote || 'single'
  }
}

function globalNames(value, field, fallback) {
  if (value === undefined) return fallback.slice()
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && GLOBAL_NAME.test(v))) {
    fail(`${field} must be an array of window global names`)
  }
  return unique(value)
}

function pageOf(config) {
  const testIdAttribute = config.testIdAttribute === undefined ? DEFAULT_PAGE.testIdAttribute : config.testIdAttribute
  if (typeof testIdAttribute !== 'string' || !ATTR_NAME.test(testIdAttribute)) fail('testIdAttribute must be an attribute name')
  return {
    dataLayers: globalNames(config.dataLayers, 'dataLayers', DEFAULT_PAGE.dataLayers),
    serverGlobals: globalNames(config.serverGlobals, 'serverGlobals', DEFAULT_PAGE.serverGlobals),
    testIdAttribute
  }
}

// Spec §5.2: additive only, so the shape is two lists and nothing that could switch a core rule off.
function redactOf(config) {
  const r = config.redact
  if (r === undefined) return { dropKeys: [], maskKeys: [] }
  if (!r || typeof r !== 'object' || Array.isArray(r)) fail('redact must be { dropKeys, maskKeys }')
  const extra = Object.keys(r).filter((k) => k !== 'dropKeys' && k !== 'maskKeys')
  if (extra.length) fail(`redact only takes dropKeys and maskKeys (got ${extra.join(', ')}) — the core rules cannot be weakened`)
  const list = (field) => {
    const v = r[field]
    if (v === undefined) return []
    if (!Array.isArray(v) || !v.every((k) => typeof k === 'string' && k.trim())) fail(`redact.${field} must be an array of key names`)
    return unique(v)
  }
  return { dropKeys: list('dropKeys'), maskKeys: list('maskKeys') }
}

// Session replay (replay spec §4, §5.5): on unless `enabled: false`; the selectors join the recorder's own
// mask and block rules, never replace them. A brace would let a selector end rrweb's and start a rule.
function replayOf(config) {
  const r = config.replay
  if (r === undefined) return { enabled: true, mask: [], block: [] }
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some((k) => !['enabled', 'mask', 'block'].includes(k))) {
    fail('replay must be { enabled, mask, block }')
  }
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') fail('replay.enabled must be true or false')
  const list = (field) => {
    const v = r[field]
    if (v === undefined) return []
    if (!Array.isArray(v) || !v.every((sel) => typeof sel === 'string' && sel.trim() && !/[{}]/.test(sel))) fail(`replay.${field} must be an array of CSS selectors`)
    return unique(v)
  }
  return { enabled: r.enabled !== false, mask: list('mask'), block: list('block') }
}

// Plan 18 ruling 12: extra words that make a run ask first, on top of the payment words. Plain strings,
// 1–60 characters, at most 50, none repeating another once case and spacing are ignored.
const MAX_CONFIRM_WORDS = 50
const MAX_CONFIRM_WORD = 60
const normaliseWord = (w) => String(w).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
function confirmWordsOf(config) {
  const words = config.confirmWords
  if (words === undefined) return []
  if (!Array.isArray(words) || !words.every((w) => typeof w === 'string')) fail('confirmWords must be a list of words')
  if (words.length > MAX_CONFIRM_WORDS) fail(`confirmWords: at most ${MAX_CONFIRM_WORDS} words`)
  const seen = new Map()
  for (const word of words) {
    const key = normaliseWord(word)
    if (!key || word.length > MAX_CONFIRM_WORD) fail(`confirmWords: each word is 1 to ${MAX_CONFIRM_WORD} characters`)
    if (seen.has(key)) fail(`confirmWords: "${word}" repeats "${seen.get(key)}"`)
    seen.set(key, word)
  }
  return words.slice()
}

// Relative to .sidekick/, like every path in the config; `sidekick:<name>` is the plugin's catalogue.
function probesOf(config, configFile, projectRoot, catalogueDir) {
  if (config.probes === undefined) return []
  if (!Array.isArray(config.probes) || !config.probes.every((p) => typeof p === 'string' && p)) fail('probes must be an array of paths')
  const base = path.dirname(configFile || path.join(projectRoot, CONFIG_REL))
  return config.probes.map((p) => {
    if (!p.startsWith('sidekick:')) return path.resolve(base, p)
    const name = p.slice('sidekick:'.length)
    const names = catalogueNames(catalogueDir)
    if (!names.includes(name)) fail(`probes: no catalogue probe "${p}" — one of: ${names.map((n) => `sidekick:${n}`).join(', ') || 'none'}`)
    return path.join(catalogueDir, `${name}.js`)
  })
}

// Spec §6.9 (D6): a key the schema does not list is a mistake, never a no-op. Every env is checked, not just
// the one launched: the file is wrong whichever env is opened. `redact` keeps its own check (redactOf).
function unknownKeysIn(obj, parent, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
  const allowed = childKeys(parent)
  const at = (key) => (label ? `${label}.${key}` : key)
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue
    const near = didYouMean(key, allowed)
    fail(`unknown field ${at(key)}${near ? ` — did you mean ${at(near)}?` : ''}`)
  }
}

function checkKeys(config) {
  unknownKeysIn(config, '', '')
  const envs = config.envs
  if (envs && typeof envs === 'object' && !Array.isArray(envs)) {
    for (const [name, env] of Object.entries(envs)) {
      unknownKeysIn(env, 'envs.*', `envs.${name}`)
      if (env && typeof env === 'object') unknownKeysIn(env.devServer, 'envs.*.devServer', `envs.${name}.devServer`)
    }
  }
  unknownKeysIn(config.export, 'export', 'export')
}

function resolveSession({ projectRoot, config = {}, configFile = null, envName, url, catalogueDir = CATALOGUE_DIR }) {
  checkKeys(config)
  const name = typeof config.name === 'string' && config.name ? config.name : path.basename(projectRoot)
  const page = pageOf(config)
  const redact = redactOf(config)
  const replay = replayOf(config)
  const confirmWords = confirmWordsOf(config)
  const probes = probesOf(config, configFile, projectRoot, catalogueDir)
  if (url) {
    const origin = httpOrigin(url, '--url')
    return {
      projectRoot, name, envName: '--url', url: String(url), origins: [origin], assetOrigins: [], authOrigins: [],
      devServer: null, auth: null, hostsCheck: false, export: exportOf(config, configFile, projectRoot), probes, page, redact, replay, confirmWords
    }
  }
  const wanted = envName || config.defaultEnv
  if (!wanted) {
    throw new Error(configFile
      ? `[sidekick] no env given and ${CONFIG_REL} has no defaultEnv — pass an env name or --url <url>`
      : `[sidekick] this project has no ${CONFIG_REL} — pass --url <url> to open a page, or run /sidekick:init in Claude Code to set this repo up`)
  }
  const envs = config.envs || {}
  const env = envs[wanted]
  if (!env) fail(`no env "${wanted}" — envs: ${Object.keys(envs).join(', ') || 'none'}`)
  const field = (f) => `envs.${wanted}.${f}`
  if (env.url === undefined) fail(`${field('url')} is required`)
  const origin = httpOrigin(env.url, field('url'))

  let devServer = null
  if (env.devServer !== undefined) {
    const d = env.devServer || {}
    if (typeof d.command !== 'string' || !d.command) fail(`${field('devServer.command')} is required`)
    if (d.readyUrl !== undefined) httpOrigin(d.readyUrl, field('devServer.readyUrl'))
    if (d.timeoutMs !== undefined && !(Number.isInteger(d.timeoutMs) && d.timeoutMs > 0)) fail(`${field('devServer.timeoutMs')} must be a positive integer`)
    devServer = { command: d.command, readyUrl: d.readyUrl || String(env.url), timeoutMs: d.timeoutMs || DEFAULT_DEV_SERVER_TIMEOUT_MS }
  }
  if (env.auth !== undefined && typeof env.auth !== 'string') fail(`${field('auth')} must be a path`)
  if (env.hostsCheck !== undefined && typeof env.hostsCheck !== 'boolean') fail(`${field('hostsCheck')} must be true or false`)

  return {
    projectRoot,
    name,
    envName: wanted,
    url: String(env.url),
    origins: unique([origin, ...originList(env.extraOrigins, field('extraOrigins'))]),
    assetOrigins: unique(originList(env.assetOrigins, field('assetOrigins'))),
    authOrigins: env.authOrigins === undefined ? [origin] : unique(originList(env.authOrigins, field('authOrigins'))),
    devServer,
    auth: env.auth ? path.resolve(path.dirname(configFile || path.join(projectRoot, CONFIG_REL)), env.auth) : null,
    hostsCheck: env.hostsCheck === true,
    export: exportOf(config, configFile, projectRoot),
    probes,
    page,
    redact,
    replay,
    confirmWords
  }
}

// What init writes must launch, whichever env is opened: every env resolves, and defaultEnv names one.
function validateConfig(config, { projectRoot, configFile = null, catalogueDir = CATALOGUE_DIR } = {}) {
  checkKeys(config)
  const names = Object.keys((config && config.envs) || {})
  if (!names.length) fail('envs needs at least one env')
  if (config.defaultEnv !== undefined && !names.includes(config.defaultEnv)) fail(`defaultEnv "${config.defaultEnv}" is not one of envs: ${names.join(', ')}`)
  return names.map((envName) => resolveSession({ projectRoot, config, configFile, envName, catalogueDir }))
}

module.exports = { loadConfig, resolveSession, validateConfig, checkKeys, catalogueNames, CATALOGUE_DIR, CONFIG_REL, DEFAULT_PAGE }
