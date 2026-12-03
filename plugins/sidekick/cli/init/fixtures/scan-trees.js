// Repos in miniature for the scan's tests (ruling 11): written into a temp dir by each test, never committed
// as trees. `sk-test-not-a-secret` is a stand-in secret: it must never appear in a scan's output.
'use strict'
const pkg = (o) => JSON.stringify(o)

module.exports = {
  // A Razzle app in a web/ subfolder: a dev config naming a custom host, Playwright under e2e/config
  // with testDir in an imported base config, header-token auth, standard plus a Prettier override.
  razzle: {
    'package.json': pkg({ name: 'todo-web', private: true, devDependencies: { prettier: '2.8.0' } }),
    '.prettierrc.js': "module.exports = { ...require('@acme/prettier-config'), trailingComma: 'none' }\n",
    'web/package.json': pkg({
      name: 'todo-web-app',
      scripts: { dev: 'razzle start', start: 'node build/server.js' },
      dependencies: { react: '17.0.2', 'react-router-dom': '5.3.4' },
      devDependencies: { razzle: '4.2.18', standard: '17.1.0' }
    }),
    'web/package-lock.json': '{}',
    'web/.env.development': 'FEATURE_FLAGS=abc\nAPI_SECRET=sk-test-not-a-secret\n',
    'web/src/config/development.js': "const backendUrl = 'http://local.todo.test:3000'\nconst other = 'http://local.todo.test:3000/todos'\n",
    'web/src/server.js': 'const html = `<script>window.__APP_DATA__ = ${JSON.stringify(data)}</script>`\n',
    'web/src/analytics.js': 'window.adobeDataLayer = window.adobeDataLayer || []\n',
    'web/src/contexts/TodosContext.js': "import React from 'react'\nexport const TodosContext = React.createContext({})\n",
    'web/src/a.js': "import { TodosContext } from './contexts/TodosContext'\nuseContext(TodosContext)\n",
    'web/src/b.js': 'useContext(TodosContext)\n',
    'web/src/a.test.js': 'window.__TEST_ONLY__ = 1\n',
    'e2e/config/playwright.config.ts': "import { baseConfig } from './base.config'\nexport default { ...baseConfig }\n",
    'e2e/config/base.config.ts': "export const baseConfig = { testDir: '../tests/', use: { extraHTTPHeaders: { authorization: process.env.TOKEN } } }\n",
    'e2e/tests/a.test.ts': '',
    'web/node_modules/razzle/package.json': pkg({ version: '4.2.18' }),
    'web/node_modules/react/package.json': pkg({ version: '17.0.2' }),
    'web/node_modules/react-router-dom/package.json': pkg({ version: '5.3.4' }),
    'node_modules/ignored/package.json': pkg({ name: 'ignored', dependencies: { react: '1.0.0' } }),
    'nested-clone/.git/HEAD': 'ref: refs/heads/main\n',
    'nested-clone/package.json': pkg({ name: 'clone', dependencies: { react: '17.0.2' } })
  },
  // GTM loaded under another layer name, as some server-rendered apps do: the loader's `l=` parameter
  // and the snippet's fourth argument both say appDataLayer, and the snippet's own text mentions dataLayer.
  gtmRenamed: {
    'package.json': pkg({ name: 'gtm-renamed', scripts: { dev: 'vite' }, dependencies: { react: '18.3.1' }, devDependencies: { vite: '5.4.0' } }),
    'src/server.js': [
      '<script async="" src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST123&l=appDataLayer"></script>',
      "<script>(function(w,d,s,l,i){w[l] = w[l] || [];w[l].push({'gtm.start':",
      "new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],",
      "j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=",
      "'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);",
      "})(window,document,'script','appDataLayer','GTM-TEST123');</script>",
      ''
    ].join('\n')
  },
  // A common shape: the Prettier config is a shared package's, required by name,
  // so the style is in node_modules (which the walk skips), not in the repo's own file.
  sharedPrettier: {
    'package.json': pkg({ name: 'shared-prettier', scripts: { dev: 'next dev' }, dependencies: { next: '14.2.35', react: '18.2.0' }, devDependencies: { prettier: '3.5.3', '@acme/prettier-config': '4.0.1' } }),
    '.prettierrc.js': "module.exports = require('@acme/prettier-config')\n",
    'node_modules/@acme/prettier-config/package.json': pkg({ name: '@acme/prettier-config', version: '4.0.1', main: 'index.js' }),
    'node_modules/@acme/prettier-config/index.js': "module.exports = {\n  printWidth: 100,\n  semi: false,\n  singleQuote: true,\n  trailingComma: 'none'\n}\n",
    'node_modules/next/package.json': pkg({ version: '14.2.35' }),
    'node_modules/react/package.json': pkg({ version: '18.2.0' }),
    'pages/index.js': 'export default function Home() { return null }\n'
  },
  // A biome.json that sets nothing: Biome formats with its own defaults (double quotes, tabs, semicolons,
  // trailing commas), not Prettier's or standard's.
  bareBiome: {
    'package.json': pkg({ name: 'bare-biome', scripts: { dev: 'vite' }, dependencies: { react: '18.3.1' }, devDependencies: { vite: '5.4.0', '@biomejs/biome': '1.9.4' } }),
    'biome.json': '{ "$schema": "https://biomejs.dev/schemas/1.9.4/schema.json" }\n',
    'src/main.jsx': 'export const App = () => null\n'
  },
  // A Next.js app's shape: Next 16 App Router under bun, next-intl with a [locale] segment, an IdP origin
  // in .env.local, a staging site URL, Playwright in its own folder, Biome.
  nextApp: {
    'package.json': pkg({ name: 'todo-next', scripts: { dev: 'bun --bun next dev -p 3001' }, dependencies: { next: '16.2.12', react: '19.2.8', 'next-intl': '^4.13.7' } }),
    'bun.lock': '',
    '.nvmrc': '24\n',
    '.env.local': 'NEXT_PUBLIC_AUTH_URL=https://auth-staging2.example.com/oauth2/authorize\nSESSION_SECRET=sk-test-not-a-secret\n',
    '.env.staging': 'NEXT_PUBLIC_SITE_URL=https://staging.example.com/en\n',
    'src/i18n/routing.ts': "export const routing = defineRouting({ locales: ['en', 'de'], defaultLocale: 'en' })\n",
    'src/app/[locale]/page.tsx': 'export default function Page () { return null }\n',
    'src/contexts/SessionContext.tsx': 'export const SessionContext = createContext<Session | null>(null)\n',
    'src/x.tsx': 'useContext(SessionContext)\n',
    'biome.json': pkg({ $schema: 'https://biomejs.dev/schemas/2.0.0/schema.json', formatter: { indentWidth: 2 }, javascript: { formatter: { quoteStyle: 'double', semicolons: 'always', trailingCommas: 'es5' } } }),
    'e2e/playwright.config.ts': "export default defineConfig({ testDir: './tests', use: { baseURL: 'http://localhost:3001', testIdAttribute: 'data-test' } })\n",
    'e2e/package.json': pkg({ name: 'e2e', devDependencies: { '@playwright/test': '1.58.2' } })
  },
  // A Vite SPA: port and https in vite.config, pnpm, GTM, TanStack Query, a zustand store, Playwright at the
  // root, Biome in JSONC with tabs.
  vite: {
    'package.json': pkg({ name: 'kit-demo', scripts: { dev: 'vite', build: 'vite build' }, dependencies: { react: '18.3.1', '@tanstack/react-query': '5.90.19', zustand: '4.5.0' }, devDependencies: { vite: '5.4.21', '@playwright/test': '1.50.0' } }),
    'pnpm-lock.yaml': '',
    'vite.config.ts': 'export default defineConfig({\n  server: { port: 5280, https: true }\n})\n',
    'playwright.config.ts': "export default defineConfig({ testDir: 'tests/e2e' })\n",
    'biome.jsonc': '{\n  // comments allowed\n  "formatter": { "indentStyle": "tab" },\n  "javascript": { "formatter": { "quoteStyle": "single", "semicolons": "asNeeded" } },\n}\n',
    'index.html': '<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-X"></script>\n',
    'src/store.ts': 'export const useStore = create(() => ({}))\n',
    'src/a.tsx': '<div data-test="x" data-test="y" data-testid="z" />\n'
  },
  // Two React apps under one lockfile: a Next Pages Router app and a CRA admin.
  monorepo: {
    'package.json': pkg({ name: 'mono', private: true, workspaces: ['apps/*'] }),
    'package-lock.json': '{}',
    'apps/web/package.json': pkg({ name: 'web', scripts: { dev: 'next dev' }, dependencies: { next: '14.2.35', react: '18.2.0' } }),
    'apps/web/pages/index.tsx': '',
    'apps/admin/package.json': pkg({ name: 'admin', scripts: { start: 'react-scripts start' }, dependencies: { react: '18.2.0', 'react-scripts': '5.0.1' } })
  },
  noReact: {
    'package.json': pkg({ name: 'svc', scripts: { dev: 'node server.js' }, dependencies: { express: '4.0.0' } })
  }
}
