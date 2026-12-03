// plugins/sidekick/verify/capture-probe-fixtures.js
// The shapes the catalogue probes recognise, captured from real installed libraries, never typed from memory.
// Each target renders the library's own provider with its project's own React
// (react-dom/server), reads the provider's value back through useContext, and records its shape. Next.js's
// App Router contexts render only inside Next, so they are recorded by displayName from the installed source;
// live-check-next checks their values.
//
//   node verify/capture-probe-fixtures.js            # writes probes/catalogue/fixtures/<library>-<version>.json
//   node verify/capture-probe-fixtures.js --check    # also runs each catalogue probe on the real values
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createRequire } = require('module')
const { pathToFileURL } = require('url')

const PROJECTS = path.join(os.homedir(), 'projects')
const OUT = path.join(__dirname, '..', 'probes', 'catalogue', 'fixtures')
const CATALOGUE = path.join(__dirname, '..', 'probes', 'catalogue')
const CHECK = process.argv.includes('--check')
const MAX_DEPTH = 5

const versionIn = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version

function methodsOf(v) {
  const names = new Set()
  for (let p = Object.getPrototypeOf(v); p && p !== Object.prototype && p !== Function.prototype; p = Object.getPrototypeOf(p)) {
    for (const k of Object.getOwnPropertyNames(p)) {
      const d = k === 'constructor' ? null : Object.getOwnPropertyDescriptor(p, k)
      if (d && typeof d.value === 'function') names.add(k)
    }
  }
  return [...names].sort()
}

// A cycle is a value that is its own ancestor. A value reached twice by different keys (TanStack Query's
// query.queryKey is query.options.queryKey) is shaped at both, as the library really holds it.
function shapeOf(v, depth = 0, ancestors = new Set()) {
  if (v === null) return { type: 'null' }
  if (v === undefined) return { type: 'undefined' }
  if (typeof v === 'function') return { type: 'function' }
  if (typeof v === 'symbol' || typeof v === 'bigint') return { type: typeof v, value: String(v) }
  if (typeof v !== 'object') return { type: typeof v, value: v }
  if (ancestors.has(v)) return { type: 'cycle' }
  ancestors.add(v)
  try {
    if (Array.isArray(v)) return { type: 'array', length: v.length, items: depth < MAX_DEPTH ? v.slice(0, 3).map((x) => shapeOf(x, depth + 1, ancestors)) : [] }
    const proto = Object.getPrototypeOf(v)
    const keys = Object.keys(v)
    return {
      type: 'object',
      class: (proto && proto.constructor && proto.constructor.name) || null,
      keys: depth < MAX_DEPTH
        ? Object.fromEntries(keys.map((k) => {
          let x
          try { x = v[k] } catch { return [k, { type: 'throws' }] }
          return [k, shapeOf(x, depth + 1, ancestors)]
        }))
        : keys,
      methods: methodsOf(v)
    }
  } finally {
    ancestors.delete(v)
  }
}

const captureWith = (React) => function Capture ({ contexts, sink }) {
  for (const [label, ctx] of Object.entries(contexts)) sink[label] = React.useContext(ctx)
  return null
}
const STATE = { boards: [{ id: 42 }], user: { name: 'Ada' } }

const TARGETS = [
  {
    library: 'react-redux', dir: path.join(PROJECTS, 'todo-next'), probe: 'redux',
    capture ({ req }) {
      const React = req('react')
      const { renderToString } = req('react-dom/server')
      const { Provider, ReactReduxContext } = req('react-redux')
      const store = req('redux').legacy_createStore((s = STATE) => s)
      const sink = {}
      renderToString(React.createElement(Provider, { store }, React.createElement(captureWith(React), { contexts: { contextValue: ReactReduxContext }, sink })))
      return { values: sink, real: { contextValues: [sink.contextValue], fiber: null } }
    }
  },
  {
    // react-redux 5 hands the store down through React's legacy context: no context value carries it, only
    // <Provider store>'s props, which the probe finds by walking fiber.return.
    library: 'react-redux', dir: path.join(PROJECTS, 'todo-legacy'), probe: 'redux',
    capture ({ req }) {
      const { Provider } = req('react-redux')
      const store = req('redux').legacy_createStore((s = STATE) => s)
      const fiber = { memoizedProps: { children: null }, return: { type: Provider, memoizedProps: { store }, return: null } }
      return { values: { providerProps: { store } }, extra: { provider: Provider.displayName || Provider.name }, real: { contextValues: [], fiber } }
    }
  },
  {
    library: '@tanstack/react-query', dir: path.join(PROJECTS, 'todo-login'), probe: 'tanstack-query',
    capture ({ req }) {
      const React = req('react')
      const { renderToString } = req('react-dom/server')
      const { QueryClient, QueryClientProvider, QueryClientContext } = req('@tanstack/react-query')
      const client = new QueryClient()
      client.setQueryData(['boards'], [{ id: 42 }])
      const sink = {}
      renderToString(React.createElement(QueryClientProvider, { client }, React.createElement(captureWith(React), { contexts: { contextValue: QueryClientContext }, sink })))
      return { values: { contextValue: sink.contextValue, query: client.getQueryCache().getAll()[0] }, real: { contextValues: [sink.contextValue] } }
    }
  },
  {
    library: 'react-router', dir: path.join(PROJECTS, 'todo-app'), probe: 'react-router',
    capture ({ req }) {
      const React = req('react')
      const { renderToString } = req('react-dom/server')
      const { StaticRouter, Route } = req('react-router-dom')
      // react-router-dom 5 re-exports the components but not the context; it lives in react-router (one copy).
      const { __RouterContext } = req('react-router')
      const Capture = captureWith(React)
      const route = {}
      const root = {}
      renderToString(React.createElement(StaticRouter, { location: '/boards/42' },
        React.createElement(Capture, { contexts: { router: __RouterContext }, sink: root }),
        React.createElement(Route, { path: '/boards/:id', render: () => React.createElement(Capture, { contexts: { route: __RouterContext }, sink: route }) })))
      return { values: { route: route.route, router: root.router }, real: { contextValues: [route.route, root.router] } }
    }
  },
  {
    library: 'react-router', dir: path.join(PROJECTS, 'ui-kit'), probe: 'react-router',
    capture ({ req }) {
      const React = req('react')
      const { renderToString } = req('react-dom/server')
      const rr = req('react-router')
      const sink = {}
      const contexts = { route: rr.UNSAFE_RouteContext, location: rr.UNSAFE_LocationContext, navigation: rr.UNSAFE_NavigationContext }
      renderToString(React.createElement(rr.MemoryRouter, { initialEntries: ['/boards/42'] },
        React.createElement(rr.Routes, null,
          React.createElement(rr.Route, { path: '/boards/:id', element: React.createElement(captureWith(React), { contexts, sink }) }))))
      return { values: sink, real: { contextValues: [sink.route, sink.location, sink.navigation] } }
    }
  },
  {
    // next-intl 4's provider is use-intl's IntlProvider, whose IntlContext is not exported. Its value is read
    // back by wrapping React.useContext before use-intl's ESM build binds React's named exports.
    library: 'use-intl', dir: path.join(PROJECTS, 'todo-chat'), probe: 'next-intl',
    async capture ({ req, dir }) {
      const React = req('react')
      const original = React.useContext
      const seen = []
      React.useContext = (ctx) => {
        const v = original(ctx)
        if (v && typeof v === 'object' && 'locale' in v && 'formatters' in v) seen.push(v)
        return v
      }
      try {
        const entry = path.join(dir, 'node_modules', 'use-intl', 'dist', 'esm', 'development', 'react.js')
        const { IntlProvider, useLocale } = await import(pathToFileURL(entry).href)
        const { renderToString } = req('react-dom/server')
        const Child = () => { useLocale(); return null }
        const messages = { Chat: { title: 'Chat', send: 'Send' }, Errors: { offline: 'Offline' } }
        renderToString(React.createElement(IntlProvider, { locale: 'en', timeZone: 'UTC', messages }, React.createElement(Child)))
      } finally {
        React.useContext = original
      }
      if (!seen.length) throw new Error('use-intl: no IntlContext value seen — did its ESM build bind React before the wrap?')
      const value = seen[seen.length - 1]
      return { values: { contextValue: value }, extra: { nextIntl: versionIn(dir, 'next-intl') }, real: { contextValues: [value] } }
    }
  }
]

const NEXTS = [path.join(PROJECTS, 'todo-login'), path.join(PROJECTS, 'todo-next')]
function nextContexts(dir) {
  const lib = path.join(dir, 'node_modules', 'next', 'dist', 'shared', 'lib')
  const names = new Set()
  for (const f of fs.readdirSync(lib).filter((n) => n.endsWith('.shared-runtime.js'))) {
    for (const m of fs.readFileSync(path.join(lib, f), 'utf8').matchAll(/\.displayName = ['"]([A-Za-z]+Context)['"]/g)) names.add(m[1])
  }
  return [...names].sort()
}

const today = () => new Date().toISOString().slice(0, 10)
const write = (name, fixture) => {
  const file = path.join(OUT, `${name}.json`)
  fs.writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`)
  process.stdout.write(`wrote ${path.relative(process.cwd(), file)}\n`)
}

async function main () {
  fs.mkdirSync(OUT, { recursive: true })
  let failed = 0
  for (const t of TARGETS) {
    const req = createRequire(path.join(t.dir, 'package.json'))
    const version = versionIn(t.dir, t.library)
    const got = await t.capture({ req, dir: t.dir })
    write(`${t.library.replace(/^@/, '').replace(/\//g, '-')}-${version}`, {
      library: t.library, version, react: versionIn(t.dir, 'react'), project: t.dir.replace(os.homedir(), '~'), capturedAt: today(),
      ...(got.extra || {}),
      values: Object.fromEntries(Object.entries(got.values).map(([k, v]) => [k, shapeOf(v)]))
    })
    if (CHECK) {
      const value = require(path.join(CATALOGUE, `${t.probe}.js`)).collect(got.real)
      if (value === undefined) failed += 1
      process.stdout.write(`  ${value === undefined ? 'FAIL' : 'ok  '} sidekick:${t.probe} on ${t.library} ${version}: ${JSON.stringify(value).slice(0, 160)}\n`)
    }
  }
  for (const dir of NEXTS) {
    const version = versionIn(dir, 'next')
    write(`next-${version}`, { library: 'next', version, project: dir.replace(os.homedir(), '~'), capturedAt: today(), contexts: nextContexts(dir) })
  }
  if (failed) process.exit(1)
}

if (require.main === module) main().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1) })

module.exports = { shapeOf }
