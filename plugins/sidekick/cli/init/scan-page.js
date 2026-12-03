// plugins/sidekick/cli/init/scan-page.js
// The scan's page half (spec §6.4): analytics layers, server globals, the test id attribute, catalogue probes,
// the app's own contexts, providerless stores, where exported specs go, the repo's code style, and how login
// works. Reads only through ctx (scan-app.js), so it sees the same files and the same app.
'use strict'
const path = require('path')
const { isTestFile, lineOf, json, depsOf, stripJsonComments, SOURCE_EXT } = require('./scan-files')

const posix = path.posix
// dependency → catalogue probe (probes/catalogue/<name>.js)
const CATALOGUE = [['react-redux', 'redux'], ['@tanstack/react-query', 'tanstack-query'], ['react-router-dom', 'react-router'],
  ['react-router', 'react-router'], ['next', 'next-router'], ['next-intl', 'next-intl']]
const SKIP_GLOBAL = /^__(REACT_DEVTOOLS|REDUX_DEVTOOLS|webpack|VUE)/
const PRETTIER_FILES = ['.prettierrc', '.prettierrc.json', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', '.prettierrc.yaml',
  '.prettierrc.yml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs']
const SSO_DEPS = ['next-auth', '@auth/core', 'passport-saml', '@node-saml/passport-saml', 'saml2-js']
const MAX_CONTEXTS = 10

// The first choice that has a value: an explicit setting beats a tool's default.
const first = (...choices) => choices.find((c) => c && c.value !== undefined)

// An npm package name, so a shared Prettier config's path stays inside node_modules.
const SHARED_CONFIG = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/
// A shared config's main file, from the app's node_modules or the root's; '' when it isn't installed.
function readShared(name, dirs, read) {
  for (const d of dirs) {
    const base = posix.join(d || '.', 'node_modules', name)
    const meta = json(read(`${base}/package.json`) || '')
    if (!meta) continue
    const main = posix.normalize(posix.join(base, typeof meta.main === 'string' && meta.main ? meta.main : 'index.js'))
    if (!main.startsWith(`${base}/`)) return ''
    return read(main) || read(`${main}.js`) || read(`${main}/index.js`) || ''
  }
  return ''
}

function styleOf({ files, read, app, root, deps }) {
  const pkg = app.pkg || {}
  const both = (names) => [app.dir, ''].flatMap((d) => names.map((n) => (d ? `${d}/${n}` : n)))
  const pFile = both(PRETTIER_FILES).find((f) => files.includes(f))
  const pText = (pFile && read(pFile)) || ''
  const pObj = [pkg.prettier, root.prettier].find((p) => p && typeof p === 'object') || null
  // A shared config named by package (`module.exports = require('@acme/prettier-config')`, a .prettierrc that
  // is just its name, or package.json's "prettier": "<name>") lives in node_modules, which the walk skips: its
  // main file is read by path. The repo's own keys still win, so they are matched first.
  const sharedName = [pkg.prettier, root.prettier].find((p) => typeof p === 'string' && SHARED_CONFIG.test(p)) ||
    (pText.match(new RegExp(`(?:require\\(\\s*|^\\s*)['"](${SHARED_CONFIG.source.slice(1, -1)})['"]`)) || [])[1] || null
  const sharedText = sharedName ? readShared(sharedName, [app.dir, ''], read) : ''
  const at = { prettier: pFile || 'package.json "prettier"', shared: `${pFile || 'package.json "prettier"'} → ${sharedName}`, biome: null, standard: 'standard (a dependency)', prettierDefault: "Prettier's default", sidekick: "Sidekick's default" }
  const pVal = (key, re) => {
    if (pObj && pObj[key] !== undefined) return { value: String(pObj[key]), evidence: at.prettier }
    const own = pText.match(re)
    if (own) return { value: own[1], evidence: at.prettier }
    const shared = sharedText.match(re)
    return shared ? { value: shared[1], evidence: at.shared } : null
  }
  const rootDeps = depsOf(root)
  const prettier = Boolean(pFile || pObj || sharedName || deps.prettier || rootDeps.prettier)
  const bFile = both(['biome.json', 'biome.jsonc']).find((f) => files.includes(f))
  const biome = bFile ? json(stripJsonComments(read(bFile) || '')) || {} : null
  const bjs = (biome && biome.javascript && biome.javascript.formatter) || {}
  const bfmt = (biome && biome.formatter) || {}
  const standard = deps.standard || rootDeps.standard
  const single = pVal('singleQuote', /singleQuote['"]?\s*:\s*(true|false)/)
  const semi = pVal('semi', /\bsemi['"]?\s*:\s*(true|false)/)
  const tabs = pVal('useTabs', /useTabs['"]?\s*:\s*(true|false)/)
  const width = pVal('tabWidth', /tabWidth['"]?\s*:\s*(\d)/)
  const comma = pVal('trailingComma', /trailingComma['"]?\s*:\s*['"](none|es5|all)['"]/)
  at.biome = bFile
  // Biome formats with its own defaults when biome.json sets nothing: double quotes, tabs, semicolons.
  at.biomeDefault = `${bFile} (Biome's default)`
  const quote = first(
    single && { value: single.value === 'true' ? 'single' : 'double', evidence: single.evidence },
    bjs.quoteStyle && { value: bjs.quoteStyle === 'single' ? 'single' : 'double', evidence: at.biome },
    biome && { value: 'double', evidence: at.biomeDefault },
    standard && { value: 'single', evidence: at.standard },
    prettier && { value: 'double', evidence: at.prettierDefault },
    { value: 'single', evidence: at.sidekick })
  const semicolons = first(
    semi && { value: semi.value === 'true', evidence: semi.evidence },
    bjs.semicolons && { value: bjs.semicolons !== 'asNeeded', evidence: at.biome },
    biome && { value: true, evidence: at.biomeDefault },
    standard && { value: false, evidence: at.standard },
    prettier && { value: true, evidence: at.prettierDefault },
    { value: false, evidence: at.sidekick })
  const indent = first(
    tabs && tabs.value === 'true' && { value: 'tab', evidence: tabs.evidence },
    width && { value: Number(width.value), evidence: width.evidence },
    bfmt.indentStyle === 'tab' && { value: 'tab', evidence: at.biome },
    bfmt.indentWidth && { value: Number(bfmt.indentWidth), evidence: at.biome },
    biome && { value: bfmt.indentStyle === 'space' ? 2 : 'tab', evidence: at.biomeDefault },
    { value: 2, evidence: standard ? at.standard : at.sidekick })
  const trailing = first(
    comma && { value: comma.value === 'none' ? 'none' : 'all', evidence: comma.evidence },
    biome && { value: bjs.trailingCommas === 'none' ? 'none' : 'all', evidence: at.biome },
    standard && { value: 'none', evidence: at.standard },
    prettier && { value: 'all', evidence: at.prettierDefault },
    { value: 'none', evidence: at.sidekick })
  return {
    value: { quote: quote.value, indent: indent.value, semi: semicolons.value, trailingComma: trailing.value },
    evidence: { quote: quote.evidence, indent: indent.evidence, semi: semicolons.evidence, trailingComma: trailing.evidence }
  }
}

function detectPage(ctx) {
  const { files, read, app, deps, inApp, versionOf, framework, frameworkValue, pwConfigs, candidates } = ctx
  const findings = []
  const notes = []
  const add = (f) => findings.push(f)
  const sources = files.filter((f) => (inApp(f) || posix.dirname(f) === '.' || f.startsWith('public/')) && SOURCE_EXT.test(f) && !isTestFile(f))
  const grep = (pattern) => {
    const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
    const hits = []
    for (const f of sources) {
      const t = read(f)
      if (t == null) continue
      for (const m of t.matchAll(re)) hits.push({ file: f, match: m, line: lineOf(t, m.index) })
    }
    return hits
  }
  const where = (hit) => `${hit.file}:${hit.line}`

  // Playwright configs plus the files they import one level down (a project may keep testDir in a shared base config).
  const resolveImport = (from, spec) => {
    const base = posix.normalize(posix.join(posix.dirname(from), spec))
    return ['', '.ts', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'].map((x) => base + x).find((c) => files.includes(c)) || null
  }
  const withImports = (f) => [f, ...[...((read(f) || '').matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]/g))].map((m) => resolveImport(f, m[1])).filter(Boolean)]
  const pwFiles = [...new Set(pwConfigs.flatMap(withImports))]

  // ---- page data ----------------------------------------------------------------------------------
  const layers = []
  // GTM's `l` parameter names its layer (the loader URL's `l=`, or the snippet's fourth argument); dataLayer
  // is only its default. A loader with no name anywhere is the default one.
  const gtmNamed = new Map()
  for (const hit of grep(/googletagmanager\.com\/gtm\.js\?[^'"`\s]*[?&]l=([A-Za-z_$][\w$]*)|\(\s*window\s*,\s*document\s*,\s*['"]script['"]\s*,\s*['"]([A-Za-z_$][\w$]*)['"]/)) {
    const name = hit.match[1] || hit.match[2]
    if (!gtmNamed.has(name)) gtmNamed.set(name, hit)
  }
  const plain = grep(/\bwindow\.dataLayer\b|\bdataLayer\.push\(/)
  const loader = gtmNamed.size ? [] : grep(/googletagmanager\.com\/gtm\.js/)
  if (plain.length || loader.length) layers.push({ name: 'dataLayer', evidence: where(plain[0] || loader[0]) })
  for (const [name, hit] of gtmNamed) if (!layers.some((l) => l.name === name)) layers.push({ name, evidence: where(hit) })
  const adobe = grep(/\badobeDataLayer\b/)
  if (adobe.length && !layers.some((l) => l.name === 'adobeDataLayer')) layers.push({ name: 'adobeDataLayer', evidence: where(adobe[0]) })
  if (layers.length) add({ field: 'dataLayers', value: layers.map((l) => l.name), confidence: 'found', evidence: layers.map((l) => l.evidence).join(', ') })
  const objectLayers = [grep(/\butag_data\b/).length && 'Tealium utag_data', (deps['@segment/analytics-next'] || grep(/\banalytics\.(track|page)\(/).length) && 'Segment analytics'].filter(Boolean)
  if (objectLayers.length) notes.push({ about: 'dataLayers', text: `not proposed: ${objectLayers.join(' and ')} — an object, not an array of events` })

  const globals = new Map()
  for (const hit of grep(/\bwindow(?:\.(__[A-Za-z0-9_$]+)|\[\s*['"](__[A-Za-z0-9_$]+)['"]\s*\])\s*=(?!=)/)) {
    const name = hit.match[1] || hit.match[2]
    if (!SKIP_GLOBAL.test(name) && !globals.has(name)) globals.set(name, where(hit))
  }
  if (framework === 'next' && frameworkValue && frameworkValue.router === 'pages') globals.set('__NEXT_DATA__', 'Next.js Pages Router')
  if (framework === 'remix') globals.set('__remixContext', 'Remix')
  if (globals.size) add({ field: 'serverGlobals', value: [...globals.keys()], confidence: 'found', evidence: [...globals.values()].join(', ') })

  let testId = null
  for (const f of pwFiles) {
    const t = read(f) || ''
    const m = t.match(/testIdAttribute\s*:\s*['"]([A-Za-z][\w-]*)['"]/)
    if (m) { testId = { value: m[1], confidence: 'found', evidence: `${f}:${lineOf(t, m.index)}` }; break }
  }
  if (!testId) {
    const counts = ['data-testid', 'data-test', 'data-cy', 'data-qa'].map((a) => [a, grep(new RegExp(`['"\\s]${a}['"]?\\s*[=:]`)).length])
    const best = counts.sort((x, y) => y[1] - x[1])[0]
    if (best[1]) testId = { value: best[0], confidence: 'guess', evidence: `${best[1]} uses in source` }
  }
  if (testId && testId.value !== 'data-testid') add({ field: 'testIdAttribute', ...testId })

  // ---- probes -------------------------------------------------------------------------------------
  const probes = []
  for (const [dep, name] of CATALOGUE) {
    if (!deps[dep] || probes.some((p) => p.name === name)) continue
    const major = Number(String(versionOf(dep).version || '').split('.')[0])
    if (name === 'react-router' && major && major < 5) {
      notes.push({ about: 'probes', text: `${dep} ${versionOf(dep).version} predates sidekick:react-router (5 and 6)` })
      continue
    }
    probes.push({ name, evidence: `${app.file} (${dep})` })
  }
  if (probes.length) add({ field: 'probes', value: probes.map((p) => `sidekick:${p.name}`), confidence: 'found', evidence: probes.map((p) => p.evidence).join(', ') })

  const contexts = []
  for (const hit of grep(/(?:const|let|var)\s+([A-Z][\w$]*)\s*=\s*(?:React\.)?createContext\s*[(<]/)) {
    const name = hit.match[1]
    const used = new RegExp(`\\b${name}\\b`)
    const users = sources.filter((f) => f !== hit.file && used.test(read(f) || '')).length
    contexts.push({ name, evidence: where(hit), files: users })
  }
  contexts.sort((a, b) => b.files - a.files || (a.name < b.name ? -1 : 1))
  const providerlessStores = ['zustand', 'jotai', 'valtio'].filter((d) => deps[d])
  if (deps['react-i18next'] && !grep(/\bI18nextProvider\b/).length) providerlessStores.push('react-i18next (no I18nextProvider)')

  // ---- export -------------------------------------------------------------------------------------
  let exportDir = null
  for (const cfg of pwConfigs) {
    for (const f of withImports(cfg)) {
      const t = read(f) || ''
      const m = t.match(/testDir\s*:\s*['"`]([^'"`]+)['"`]/)
      if (m) { exportDir = { value: posix.normalize(posix.join(posix.dirname(f), m[1])).replace(/\/+$/, ''), confidence: 'found', evidence: `${f}:${lineOf(t, m.index)}` }; break }
    }
    if (exportDir) break
  }
  if (!exportDir && pwConfigs.length && posix.dirname(pwConfigs[0]) !== '.') {
    exportDir = { value: posix.dirname(pwConfigs[0]), confidence: 'guess', evidence: `${pwConfigs[0]} (Playwright's default testDir is the config's folder)` }
  }
  if (exportDir && exportDir.value !== '.' && !exportDir.value.startsWith('..')) add({ field: 'export.dir', ...exportDir })
  const pwDirs = [...new Set(pwConfigs.map((f) => posix.dirname(f)))]
  const exportTemplates = files.filter((f) => pwDirs.some((d) => (d === '.' ? !f.includes('/') : f.startsWith(`${d}/`))) &&
    SOURCE_EXT.test(f) && !isTestFile(f) && (/(^|\/)fixtures?\.[mc]?[jt]s$/.test(f) || /\b(test|base)\.extend\s*[(<]/.test(read(f) || ''))).slice(0, 10)

  const style = styleOf(ctx)
  add({ field: 'style', value: style.value, confidence: 'found', evidence: Object.entries(style.evidence).map(([k, v]) => `${k}: ${v}`).join('; ') })
  add({ field: 'export.quote', value: style.value.quote, confidence: 'found', evidence: style.evidence.quote })

  // ---- auth ---------------------------------------------------------------------------------------
  const headerSignals = []
  for (const f of pwFiles) {
    const t = read(f) || ''
    const m = t.match(/extraHTTPHeaders[\s\S]{0,400}?\b(authorization|x-id-token|bearer)\b/i)
    if (m) headerSignals.push(`${f}:${lineOf(t, m.index)}`)
  }
  for (const f of files) if (/(^|\/)[^/]*(mint|token)[^/]*\.(m?[jt]s|sh)$/i.test(f) && !isTestFile(f) && !/(^|\/)src\//.test(f)) headerSignals.push(f)
  const sso = SSO_DEPS.find((d) => deps[d]) || (candidates.find((c) => c.identityProvider) || {}).origin
  if (files.includes('.sidekick/auth.js')) {
    add({ field: 'envs.local.auth', value: './auth.js', confidence: 'found', evidence: '.sidekick/auth.js' })
  } else if (headerSignals.length) {
    add({
      field: 'envs.local.auth', value: null, confidence: 'guess', needsAnswer: 'How does someone log in to this app locally?',
      options: ['by hand in the window (the browser profile keeps the cookies)', 'an auth adapter that mints request headers (.sidekick/auth.js, which you write)'],
      evidence: headerSignals.slice(0, 3).join(', ')
    })
  } else {
    add({
      field: 'envs.local.auth', value: null, confidence: sso ? 'found' : 'guess', evidence: sso || undefined,
      note: sso ? 'single sign-on: log in by hand once; the browser profile keeps the cookies' : 'no header-token login found: log in by hand'
    })
  }

  return { findings, notes, alsoFound: { contexts: contexts.slice(0, MAX_CONTEXTS), providerlessStores, exportTemplates }, style: style.value }
}

module.exports = { detectPage, styleOf, CATALOGUE }
