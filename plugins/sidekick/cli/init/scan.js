// plugins/sidekick/cli/init/scan.js
// `sidekick init --scan` (spec §6.4): read-only detectors over a repo → findings, and a proposal (ruling 2):
// answers the skill edits and passes to `--write`. A finding is
//   { field, value, confidence: 'found' | 'guess', evidence?: 'file:line', needsAnswer?, options?, note? }
// 'found': the repo states it. 'guess': a default or a heuristic chose it. needsAnswer: the scan cannot
// choose; `value` holds the recommended answer, which is also `options[0]` where options are values.
'use strict'
const fs = require('fs')
const { walk, reader, isTestFile } = require('./scan-files')
const { detectApp } = require('./scan-app')
const { detectPage } = require('./scan-page')
const { markerOf } = require('./render')

function propose(findings, ctx, style, sidekickFiles) {
  const v = (field) => {
    const f = findings.find((x) => x.field === field)
    return f && f.value !== null ? f.value : undefined
  }
  const local = { url: v('envs.local.url') }
  if (v('envs.local.assetOrigins')) local.assetOrigins = v('envs.local.assetOrigins')
  if (v('envs.local.hostsCheck')) local.hostsCheck = true
  if (v('envs.local.devServer.command')) local.devServer = { command: v('envs.local.devServer.command'), timeoutMs: v('envs.local.devServer.timeoutMs') }
  if (v('envs.local.auth')) local.auth = v('envs.local.auth')
  const config = { name: v('name'), defaultEnv: 'local', envs: { local } }
  for (const [name, e] of Object.entries(ctx.otherEnvs)) config.envs[name] = { url: e.url }
  const own = sidekickFiles.filter((f) => /^\.sidekick\/probes\/[^/]+\.js$/.test(f) && !isTestFile(f)).map((f) => `./${f.slice('.sidekick/'.length)}`)
  const probes = [...(v('probes') || []), ...own]
  if (probes.length) config.probes = probes
  for (const key of ['dataLayers', 'serverGlobals', 'testIdAttribute']) if (v(key)) config[key] = v(key)
  const exp = {}
  if (v('export.dir')) exp.dir = v('export.dir')
  if (sidekickFiles.includes('.sidekick/export-template.js')) exp.template = './export-template.js'
  if (style.quote === 'double') exp.quote = 'double'
  if (Object.keys(exp).length) config.export = exp
  return { config, style }
}

function scan({ projectRoot, app, fsImpl = fs } = {}) {
  const { files, truncated } = walk(projectRoot, { fsImpl })
  const read = reader(projectRoot, { fsImpl })
  const launch = detectApp({ projectRoot, files, read, fsImpl, wantedApp: app })
  const page = detectPage(launch.ctx)
  const findings = [...launch.findings, ...page.findings]
  const notes = [...launch.notes, ...page.notes]
  if (truncated) notes.push({ about: 'scan', text: `stopped after ${files.length} files: findings may be incomplete` })
  const sidekickFiles = files.filter((f) => f.startsWith('.sidekick/'))
  const configText = sidekickFiles.includes('.sidekick/config.js') ? read('.sidekick/config.js') : null
  const marker = configText ? markerOf(configText) : null
  const existing = { state: configText == null ? 'none' : marker ? 'marked' : 'hand-written', ...(marker || {}), files: sidekickFiles }
  return {
    projectRoot, findings, notes, alsoFound: page.alsoFound, existing, style: page.style,
    proposal: propose(findings, launch.ctx, page.style, sidekickFiles)
  }
}

function formatScan(r) {
  const show = (v) => (v === null || v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v))
  const lines = []
  for (const f of r.findings) {
    lines.push(`${f.needsAnswer ? '?' : ' '} ${f.field}: ${show(f.value)}  (${f.confidence}${f.evidence ? `; ${f.evidence}` : ''})`)
    if (f.needsAnswer) lines.push(`    ${f.needsAnswer} ${f.options.map((o, i) => `${i ? '' : '[recommended] '}${o}`).join(' | ')}`)
    if (f.note) lines.push(`    ${f.note}`)
  }
  for (const n of r.notes) lines.push(`  note: ${n.text}`)
  if (r.alsoFound.contexts.length) lines.push(`  also found: ${r.alsoFound.contexts.slice(0, 5).map((c) => `${c.name} (${c.files} files)`).join(', ')}`)
  if (r.alsoFound.providerlessStores.length) lines.push(`  providerless stores: ${r.alsoFound.providerlessStores.join(', ')}`)
  if (r.alsoFound.exportTemplates.length) lines.push(`  test fixtures (a custom export template, on request): ${r.alsoFound.exportTemplates.join(', ')}`)
  lines.push(`  existing .sidekick/: ${r.existing.state}`)
  lines.push('', 'proposal (sidekick init --write takes it as answers):', JSON.stringify(r.proposal, null, 2))
  return lines.join('\n')
}

module.exports = { scan, formatScan, propose }
