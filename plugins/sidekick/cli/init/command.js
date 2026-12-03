// plugins/sidekick/cli/init/command.js
// `sidekick init …` (spec §6.2): the deterministic half of setting a repo up; /sidekick:init does the rest.
// No subcommand needs a bridge or starts one. Writes are new files only, except --update (inserted blocks)
// and --eject (one probe entry switched).
'use strict'
const fs = require('fs')
const path = require('path')
const { resolveProjectRoot } = require('../../bridge/project-root')
const { loadConfig, validateConfig, CONFIG_REL, CATALOGUE_DIR, catalogueNames } = require('../launch/config')
const { FIELDS, SECTIONS } = require('./schema')
const { render } = require('./render')
const { update } = require('./update')
const { formatDiff } = require('./diff')
const { scan, formatScan } = require('./scan')
const { renderSkeleton } = require('../../probes/skeleton')

const STATS = [
  'usage: sidekick init <flag>   — in Claude Code, run /sidekick:init: it uses these for you',
  '  --scan [--json] [--app <folder>]     what init finds in this repo; writes nothing',
  '  --write <answers.json> [--dry-run]   write .sidekick/config.js (new files only)',
  '  --update [--dry-run]                 add the fields a config init wrote lacks, commented out; prints the diff',
  '  --suggest <answers.json> [--dry-run] for a hand-written config: write config.suggested.js beside it; prints the diff',
  '  --fields                             every field, what it does and its default; the catalogue probes',
  "  --eject <name>                       copy 'sidekick:<name>' into .sidekick/probes/ and point probes at the copy",
  '  --skeleton <name> --keys <a,b>       a probe (and its test) for one of the app\'s own contexts'
].join('\n')

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
// Ruling 9: answers win; objects merge; arrays and values replace.
function merge(base, over) {
  const out = { ...base }
  for (const [k, v] of Object.entries(over || {})) out[k] = isPlain(v) && isPlain(base && base[k]) ? merge(base[k], v) : v
  return out
}

function readAnswers(file) {
  if (typeof file !== 'string') throw new Error('[sidekick] --write and --suggest need an answers file: sidekick init --write <answers.json>')
  let a
  try {
    a = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'))
  } catch (e) {
    throw new Error(`[sidekick] cannot read ${file}: ${e.message}`)
  }
  if (!isPlain(a) || !isPlain(a.config)) throw new Error(`[sidekick] ${file} must be { "config": {…}, "style": {…} }`)
  return { config: a.config, style: a.style || {} }
}

const freshRequire = (file) => {
  delete require.cache[require.resolve(file)]
  return require(file)
}

function formatFields(catalogue) {
  const lines = ['Every field .sidekick/config.js takes. Paths are relative to .sidekick/ unless a field says otherwise.']
  for (const section of SECTIONS) {
    lines.push('', `${section}:`)
    for (const f of FIELDS.filter((x) => x.section === section)) {
      lines.push(`  ${f.path}  (${f.type}; default: ${f.default})`)
      for (const c of f.comment) lines.push(`      ${c}`)
    }
  }
  lines.push('', `catalogue probes: ${catalogue.map((n) => `'sidekick:${n}'`).join(', ') || 'none'}`)
  return lines.join('\n')
}

function eject(name, { root, configFile, catalogueDir, out }) {
  if (typeof name !== 'string') throw new Error('[sidekick] --eject needs a name: sidekick init --eject <name> (`sidekick init --fields` lists them)')
  const names = catalogueNames(catalogueDir)
  if (!names.includes(name)) throw new Error(`[sidekick] no catalogue probe "${name}" — one of: ${names.join(', ') || 'none'}`)
  const target = path.join(root, '.sidekick', 'probes', `${name}.js`)
  if (fs.existsSync(target)) throw new Error(`[sidekick] .sidekick/probes/${name}.js already exists — not overwritten`)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(path.join(catalogueDir, `${name}.js`), target, fs.constants.COPYFILE_EXCL)
  out(`[sidekick] copied sidekick:${name} to .sidekick/probes/${name}.js`)
  if (!fs.existsSync(configFile)) {
    out(`[sidekick] no ${CONFIG_REL}: list './probes/${name}.js' under probes yourself`)
    return 0
  }
  const text = fs.readFileSync(configFile, 'utf8')
  const refs = [`'sidekick:${name}'`, `"sidekick:${name}"`]
  const count = refs.reduce((n, r) => n + text.split(r).length - 1, 0)
  if (count !== 1) {
    out(`[sidekick] ${CONFIG_REL} names sidekick:${name} ${count} times — switch it to './probes/${name}.js' by hand`)
    return 0
  }
  const ref = refs.find((r) => text.includes(r))
  fs.writeFileSync(configFile, text.replace(ref, `${ref[0]}./probes/${name}.js${ref[0]}`))
  out(`[sidekick] ${CONFIG_REL}: probes now lists ./probes/${name}.js`)
  return 0
}

function skeleton(name, keys, { root, out }) {
  const { probe, test } = renderSkeleton({ name: String(name), matchKeys: typeof keys === 'string' ? keys.split(',').map((k) => k.trim()).filter(Boolean) : [] })
  const dir = path.join(root, '.sidekick', 'probes')
  fs.mkdirSync(dir, { recursive: true })
  for (const [file, text] of [[`${name}.js`, probe], [`${name}.test.js`, test]]) {
    if (fs.existsSync(path.join(dir, file))) throw new Error(`[sidekick] .sidekick/probes/${file} already exists — not overwritten`)
    fs.writeFileSync(path.join(dir, file), text, { flag: 'wx' })
  }
  out(`[sidekick] wrote .sidekick/probes/${name}.js and ${name}.test.js — add './probes/${name}.js' to probes, then: node --test .sidekick/probes/${name}.test.js`)
  return 0
}

async function initCommand(flags, positional, io = {}) {
  const out = io.out || ((m) => process.stdout.write(`${m}\n`))
  const root = io.projectRoot || resolveProjectRoot()
  const catalogueDir = io.catalogueDir || CATALOGUE_DIR
  const configFile = path.join(root, CONFIG_REL)
  const dry = flags['dry-run'] === true

  if (flags.scan) {
    const result = scan({ projectRoot: root, app: typeof flags.app === 'string' ? flags.app : undefined })
    out(flags.json ? JSON.stringify(result, null, 2) : formatScan(result))
    return 0
  }
  if (flags.fields) {
    out(formatFields(catalogueNames(catalogueDir)))
    return 0
  }
  if (flags.write !== undefined) {
    if (fs.existsSync(configFile)) {
      throw new Error(`[sidekick] ${CONFIG_REL} already exists — \`sidekick init --update\` adds what it lacks (if init wrote it); \`sidekick init --suggest <answers.json>\` writes config.suggested.js beside it`)
    }
    const { config, style } = readAnswers(flags.write)
    validateConfig(config, { projectRoot: root, configFile, catalogueDir })
    const text = render(config, { style })
    if (dry) {
      out(`would write ${CONFIG_REL}`)
      out('')
      out(text)
      return 0
    }
    fs.mkdirSync(path.dirname(configFile), { recursive: true })
    fs.writeFileSync(configFile, text, { flag: 'wx' })
    out(`[sidekick] wrote ${CONFIG_REL}`)
    return 0
  }
  if (flags.update) {
    if (!fs.existsSync(configFile)) throw new Error(`[sidekick] no ${CONFIG_REL} yet — run /sidekick:init`)
    const before = fs.readFileSync(configFile, 'utf8')
    const { config } = loadConfig(root, { requireImpl: freshRequire })
    const result = update(before, { config })
    for (const obj of result.skipped) {
      out(`[sidekick] ⚠ ${obj} is written on one line (no \`${obj.slice(obj.lastIndexOf('.') + 1)}: {\` line of its own), so the comments for its fields can't go in — \`sidekick init --fields\` lists them`)
    }
    if (!result.inserted.length) {
      out(result.skipped.length ? '[sidekick] nothing else to add.' : '[sidekick] nothing to add: every field this Sidekick knows has its block.')
      return 0
    }
    out(formatDiff(before, result.text, { from: CONFIG_REL, to: `${CONFIG_REL} (updated)` }))
    if (!dry) {
      fs.writeFileSync(configFile, result.text)
      out(`[sidekick] added ${result.inserted.length} field(s), commented out: ${result.inserted.join(', ')}`)
    }
    return 0
  }
  if (flags.suggest !== undefined) {
    if (!fs.existsSync(configFile)) throw new Error(`[sidekick] no ${CONFIG_REL} to suggest against — use --write`)
    const current = fs.readFileSync(configFile, 'utf8')
    const { config: loaded } = loadConfig(root, { requireImpl: freshRequire })
    const { config, style } = readAnswers(flags.suggest)
    const merged = merge(loaded, config)
    validateConfig(merged, { projectRoot: root, configFile, catalogueDir })
    const text = render(merged, { style })
    out(formatDiff(current, text, { from: CONFIG_REL, to: '.sidekick/config.suggested.js' }) || '(no difference)')
    if (!dry) {
      fs.writeFileSync(path.join(root, '.sidekick', 'config.suggested.js'), text)
      out(`[sidekick] wrote .sidekick/config.suggested.js; ${CONFIG_REL} is untouched. To adopt init's format, rename it over config.js.`)
    }
    return 0
  }
  if (flags.eject !== undefined) return eject(flags.eject, { root, configFile, catalogueDir, out })
  if (flags.skeleton !== undefined) return skeleton(flags.skeleton, flags.keys, { root, out })
  out(STATS)
  return 0
}

module.exports = { initCommand, merge, formatFields, STATS }
