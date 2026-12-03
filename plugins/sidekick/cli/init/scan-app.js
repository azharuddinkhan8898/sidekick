// plugins/sidekick/cli/init/scan-app.js
// The scan's launch half (spec §6.4): which app, its framework, how it starts, where it opens, the other
// origins it uses, and other envs. Returns findings, notes, and `ctx`: what scan-page.js and the proposal
// build on. A finding is { field, value, confidence: 'found' | 'guess', evidence?, needsAnswer?, options?, note? }.
'use strict'
const path = require('path')
const { envEntries, readAbsolute, isTestFile, lineOf, json, depsOf, ENV_FILE, SOURCE_EXT } = require('./scan-files')

const posix = path.posix
const FRAMEWORKS = [['next', 'next'], ['razzle', 'razzle'], ['@remix-run/react', 'remix'], ['gatsby', 'gatsby'],
  ['vite', 'vite'], ['react-scripts', 'react-scripts'], ['webpack', 'webpack']]
const DEFAULT_PORT = { next: 3000, razzle: 3000, remix: 3000, gatsby: 8000, vite: 5173, 'react-scripts': 3000, webpack: 8080 }
const TIMEOUT_MS = { razzle: 180000, webpack: 180000, 'react-scripts': 180000, gatsby: 180000, vite: 60000, next: 60000, remix: 60000 }
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0'])
const IDP = /(^|[.-])(auth|login|sso|idp|okta|auth0|accounts|signin)([.-]|$)/i
const URL_KEY = /(SITE|APP|BASE|PUBLIC|NEXTAUTH|FRONTEND|WEB)_?URL$/i
const LOCAL_ENV_FILES = ['.env.development.local', '.env.local', '.env.development', '.env']
const OTHER_ENV_SKIP = /^(development|local|test|e2e|unit|example|sample|template|ci)$/
const PLAYWRIGHT_CONFIG = /(^|\/)[^/]*(playwright[^/]*config|config[^/]*playwright)[^/]*\.[mc]?[jt]s$/i
const LOCKFILES = [['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['package-lock.json', 'npm']]

const joinRel = (dir, rel) => (dir ? `${dir}/${rel}` : rel)
const frameworkOf = (pkg) => {
  const deps = depsOf(pkg)
  const hit = FRAMEWORKS.find(([dep]) => deps[dep])
  return hit ? hit[1] : null
}
const depOf = (framework) => FRAMEWORKS.find(([, name]) => name === framework)[0]
const prettify = (name) => String(name).replace(/^@[^/]+\//, '').split(/[-_.\s]+/).filter(Boolean)
  .map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')

// The script that starts the app for development: `dev`, then `start:dev`, then a `start` that is not a
// production server; several other candidates → the first, with the rest as options.
function devScript(pkg) {
  const scripts = (pkg && pkg.scripts) || {}
  for (const name of ['dev', 'start:dev']) if (scripts[name]) return { name, confidence: 'found' }
  if (scripts.start && !/\bnode\s+\S*(build|dist)\b|\bnext start\b|\bserve\b/.test(scripts.start)) return { name: 'start', confidence: 'guess' }
  const plausible = Object.keys(scripts).filter((n) => /(^|:)(dev|start|serve)(:|$)/.test(n) && !/build|prod|test|e2e|storybook/.test(n))
  if (plausible.length === 1) return { name: plausible[0], confidence: 'guess' }
  if (plausible.length > 1) return { name: plausible[0], confidence: 'guess', options: plausible }
  return null
}
const rank = (a) => (a.framework ? 2 : 0) + (a.script && a.script.confidence === 'found' ? 1 : 0)

function detectApp({ projectRoot, files, read, fsImpl, wantedApp }) {
  const findings = []
  const notes = []
  const add = (f) => findings.push(f)
  const evidence = (file, needle) => {
    const t = read(file)
    const i = t == null ? -1 : t.indexOf(needle)
    return i < 0 ? file : `${file}:${lineOf(t, i)}`
  }

  // ---- which app ---------------------------------------------------------------------------------
  const apps = files.filter((f) => posix.basename(f) === 'package.json')
    .map((file) => ({ file, dir: posix.dirname(file) === '.' ? '' : posix.dirname(file), pkg: json(read(file)) }))
    .filter((a) => a.pkg && (depsOf(a.pkg).react || depsOf(a.pkg).next))
    .map((a) => ({ ...a, framework: frameworkOf(a.pkg), script: devScript(a.pkg) }))
    .sort((x, y) => rank(y) - rank(x) || x.dir.split('/').length - y.dir.split('/').length || (x.dir < y.dir ? -1 : 1))
  const label = (a) => a.dir || '.'
  let app
  if (wantedApp !== undefined) {
    const dir = String(wantedApp).replace(/^\.\/?|\/+$/g, '')
    app = apps.find((a) => a.dir === dir)
    if (!app) throw new Error(`[sidekick] --app ${wantedApp}: no React app there — React apps: ${apps.map(label).join(', ') || 'none'}`)
    add({ field: 'app', value: label(app), confidence: 'found', evidence: app.file })
  } else if (apps.length === 1) {
    app = apps[0]
    add({ field: 'app', value: label(app), confidence: 'found', evidence: app.file })
  } else if (apps.length > 1) {
    app = apps[0]
    add({ field: 'app', value: label(app), confidence: 'guess', needsAnswer: 'Which app should Sidekick open?', options: apps.map(label), evidence: apps.map((a) => a.file).join(', ') })
  } else {
    const rootPkg = json(read('package.json')) || {}
    app = { file: 'package.json', dir: '', pkg: rootPkg, framework: null, script: devScript(rootPkg) }
    notes.push({ about: 'framework', text: 'no React here: picks will carry no component, source or hooks' })
  }

  const root = json(read('package.json')) || {}
  const pkg = app.pkg || {}
  const deps = depsOf(pkg)
  const inApp = (f) => !app.dir || f.startsWith(`${app.dir}/`)
  const versionOf = (name) => {
    for (const dir of [app.dir, '']) {
      const v = (json(readAbsolute(path.join(projectRoot, dir, 'node_modules', name, 'package.json'), { fsImpl })) || {}).version
      if (v) return { version: v, installed: true }
    }
    return { version: deps[name] ? String(deps[name]).replace(/^[^\d]*/, '') : null, installed: false }
  }
  const framework = app.framework
  const script = app.script
  const scriptText = script ? String(pkg.scripts[script.name]) : ''

  // ---- framework and name -------------------------------------------------------------------------
  let frameworkValue = null
  if (framework) {
    const fw = versionOf(depOf(framework))
    frameworkValue = { name: framework, version: fw.version, react: versionOf('react').version }
    if (framework === 'next') {
      const major = Number(String(fw.version || '').split('.')[0])
      const rel = (f) => (app.dir ? f.slice(app.dir.length + 1) : f)
      const appDirFiles = files.filter((f) => inApp(f) && /^(src\/)?app\/(.+\/)?(page|layout)\.[jt]sx?$/.test(rel(f)))
      const pagesFiles = files.filter((f) => inApp(f) && /^(src\/)?pages\//.test(rel(f)))
      frameworkValue.turbopack = /--turbo(pack)?\b/.test(scriptText) || (major >= 16 && !/--webpack\b/.test(scriptText))
      frameworkValue.router = appDirFiles.length ? 'app' : pagesFiles.length ? 'pages' : null
    }
    add({ field: 'framework', value: frameworkValue, confidence: fw.installed ? 'found' : 'guess', evidence: evidence(app.file, `"${depOf(framework)}"`) })
  }
  const rawName = pkg.name || root.name || posix.basename(projectRoot)
  add({ field: 'name', value: prettify(rawName), confidence: 'guess', evidence: pkg.name ? evidence(app.file, '"name"') : undefined })

  // ---- how it starts ------------------------------------------------------------------------------
  const lock = (dir) => LOCKFILES.find(([f]) => files.includes(joinRel(dir, f)))
  const pm = (lock(app.dir) || lock('') || [null, 'npm'])[1]
  if (script) {
    const quoteDir = (d) => (/^[\w./-]+$/.test(d) ? d : `'${d.replace(/'/g, "'\\''")}'`)
    const head = []
    if (files.includes('.nvmrc')) head.push('nvm use')
    if (app.dir) head.push(`cd ${quoteDir(app.dir)}`)
    if (app.dir && files.includes(joinRel(app.dir, '.nvmrc')) && !files.includes('.nvmrc')) head.push('nvm use')
    const command = (name) => [...head, `${pm} run ${name}`].join(' && ')
    const f = { field: 'envs.local.devServer.command', value: command(script.name), confidence: script.confidence, evidence: evidence(app.file, `"${script.name}"`) }
    if (script.options) Object.assign(f, { needsAnswer: 'Which script starts the app for development?', options: script.options.map(command) })
    add(f)
  }

  // ---- where it opens -----------------------------------------------------------------------------
  const envFiles = files.filter((f) => ENV_FILE.test(f) && ['.', app.dir || '.'].includes(posix.dirname(f)))
  const envOf = (file) => envEntries(read(file)).map((e) => ({ ...e, file }))
  const localEnv = LOCAL_ENV_FILES.flatMap((n) => [joinRel(app.dir, n), n]).filter((f, i, all) => all.indexOf(f) === i && envFiles.includes(f)).flatMap(envOf)

  let port = null
  const flag = scriptText.match(/(?:^|\s)(?:-p|--port)[\s=](\d{2,5})\b|\bPORT=(\d{2,5})\b/)
  if (flag) port = { value: Number(flag[1] || flag[2]), confidence: 'found', evidence: evidence(app.file, `"${script.name}"`) }
  if (!port) {
    const e = localEnv.find((x) => x.kind === 'port' && /^PORT$/i.test(x.key))
    if (e) port = { value: e.value, confidence: 'found', evidence: `${e.file}:${e.line}` }
  }
  const viteFile = files.find((f) => inApp(f) && /(^|\/)vite\.config\.[mc]?[jt]s$/.test(f))
  const viteText = (viteFile && read(viteFile)) || ''
  if (!port) {
    const m = viteText.match(/server\s*:\s*\{[^}]*?\bport\s*:\s*(\d{2,5})/s)
    if (m) port = { value: Number(m[1]), confidence: 'found', evidence: `${viteFile}:${lineOf(viteText, m.index)}` }
  }
  if (!port) port = { value: DEFAULT_PORT[framework] || 3000, confidence: 'guess', evidence: framework ? `${framework}'s default port` : undefined }
  const https = /--experimental-https\b/.test(scriptText) || /server\s*:\s*\{[^}]*?\bhttps\s*:\s*(true|\{)/s.test(viteText) || /plugin-basic-ssl/.test(viteText)

  let host = null
  const envHost = localEnv.find((x) => x.kind === 'host' && /^HOST(NAME)?$/i.test(x.key))
  if (envHost) host = { value: envHost.value, confidence: 'found', evidence: `${envHost.file}:${envHost.line}` }
  if (!host) {
    // A dev config naming the app's own URL under a custom host (http://local.example.com:3000).
    const counts = new Map()
    const re = new RegExp(`https?://([A-Za-z0-9.-]+):${port.value}\\b`, 'g')
    for (const f of files) {
      if (!inApp(f) || !SOURCE_EXT.test(f) || isTestFile(f) || !/develop|local/i.test(f)) continue
      const t = read(f) || ''
      for (const m of t.matchAll(re)) {
        if (LOCAL_HOSTS.has(m[1])) continue
        const c = counts.get(m[1]) || { n: 0, evidence: `${f}:${lineOf(t, m.index)}` }
        c.n += 1
        counts.set(m[1], c)
      }
    }
    const best = [...counts.entries()].sort((a, b) => b[1].n - a[1].n)[0]
    if (best) host = { value: best[0], confidence: 'guess', evidence: best[1].evidence }
  }
  if (!host) host = { value: 'localhost', confidence: 'default' }

  // A next-intl app with a [locale] segment and the default `localePrefix: 'always'` opens under its locale.
  let locale = null
  if (files.some((f) => inApp(f) && f.includes('/[locale]/'))) {
    for (const f of files) {
      if (!inApp(f) || !/(^|\/)(src\/)?i18n\/routing\.[jt]s$|(^|\/)(src\/)?i18n\.[jt]s$/.test(f)) continue
      const t = read(f) || ''
      const m = t.match(/defaultLocale\s*:\s*['"]([A-Za-z]{2}(?:-[A-Za-z]{2})?)['"]/)
      if (m && !/localePrefix\s*:\s*['"](never|as-needed)['"]/.test(t)) { locale = { value: m[1], evidence: `${f}:${lineOf(t, m.index)}` }; break }
    }
  }
  const url = `${https ? 'https' : 'http'}://${host.value}:${port.value}${locale ? `/${locale.value}` : '/'}`
  const appOrigin = new URL(url).origin
  add({
    field: 'envs.local.url', value: url,
    confidence: port.confidence === 'found' && host.confidence !== 'guess' ? 'found' : 'guess',
    evidence: [host.evidence, port.evidence, locale && locale.evidence].filter(Boolean).join(', ') || undefined
  })
  if (!LOCAL_HOSTS.has(host.value)) add({ field: 'envs.local.hostsCheck', value: true, confidence: host.confidence, evidence: host.evidence })
  if (script) add({ field: 'envs.local.devServer.timeoutMs', value: TIMEOUT_MS[framework] || 180000, confidence: 'guess', evidence: framework ? `${framework}'s first build` : undefined })

  // ---- other origins ------------------------------------------------------------------------------
  const assets = []
  if (framework === 'razzle') assets.push({ value: `http://localhost:${port.value + 1}`, evidence: "Razzle's dev server serves the bundle on PORT + 1" })
  for (const f of files) {
    if (!inApp(f) || !/(^|\/)webpack[\w.-]*config[\w.-]*\.[mc]?[jt]s$/.test(f)) continue
    const t = read(f) || ''
    const m = t.match(/devServer\s*:\s*\{[^}]*?\bport\s*:\s*(\d{2,5})/s)
    if (m && Number(m[1]) !== port.value) assets.push({ value: `http://localhost:${m[1]}`, evidence: `${f}:${lineOf(t, m.index)}` })
  }
  for (const e of localEnv) if (e.kind === 'origin' && /PUBLIC_PATH|ASSET_PREFIX|ASSETS?_URL|CDN/i.test(e.key)) assets.push({ value: e.value, evidence: `${e.file}:${e.line}` })
  const assetOrigins = [...new Set(assets.map((a) => a.value))]
  if (assetOrigins.length) add({ field: 'envs.local.assetOrigins', value: assetOrigins, confidence: framework === 'razzle' ? 'found' : 'guess', evidence: assets.map((a) => a.evidence).join(', ') })

  const otherEnvs = {}
  for (const f of envFiles) {
    const m = posix.basename(f).match(/^\.env\.([\w-]+)$/)
    if (!m || OTHER_ENV_SKIP.test(m[1])) continue
    const e = envOf(f).find((x) => x.kind === 'origin' && URL_KEY.test(x.key) && !IDP.test(new URL(x.value).hostname))
    if (e && e.value !== appOrigin && !otherEnvs[m[1]]) otherEnvs[m[1]] = { url: `${e.value}/`, evidence: `${f}:${e.line}` }
  }
  const pwConfigs = files.filter((f) => PLAYWRIGHT_CONFIG.test(f) && !isTestFile(f))
  for (const f of pwConfigs) {
    const t = read(f) || ''
    for (const m of t.matchAll(/baseURL\s*:\s*['"`](https?:\/\/[^'"`$]+)['"`]/g)) {
      let u
      try { u = new URL(m[1]) } catch { continue }
      if (LOCAL_HOSTS.has(u.hostname) || u.origin === appOrigin) continue
      const name = (u.hostname.match(/staging|preview|qa|uat|dev|test/i) || ['e2e'])[0].toLowerCase()
      if (!otherEnvs[name]) otherEnvs[name] = { url: `${u.origin}/`, evidence: `${f}:${lineOf(t, m.index)}` }
    }
  }
  for (const [name, e] of Object.entries(otherEnvs)) add({ field: `envs.${name}.url`, value: e.url, confidence: 'guess', evidence: e.evidence })

  const used = new Set([appOrigin, ...assetOrigins, ...Object.values(otherEnvs).map((e) => new URL(e.url).origin)])
  const candidates = []
  for (const f of envFiles) {
    for (const e of envOf(f)) {
      if (e.kind !== 'origin' || used.has(e.value) || candidates.some((c) => c.origin === e.value)) continue
      candidates.push({ origin: e.value, identityProvider: IDP.test(new URL(e.value).hostname), evidence: `${f}:${e.line}` })
    }
  }
  if (candidates.length) add({ field: 'envs.local.extraOrigins', value: candidates, confidence: 'guess', note: 'candidates only, never proposed: origins found in .env files' })

  return {
    findings,
    notes,
    ctx: {
      projectRoot, files, read, app, root, deps, inApp, versionOf, framework, frameworkValue, url, appOrigin,
      assetOrigins, otherEnvs, candidates, envFiles, envOf, pwConfigs
    }
  }
}

module.exports = { detectApp, devScript, prettify, PLAYWRIGHT_CONFIG, IDP }
