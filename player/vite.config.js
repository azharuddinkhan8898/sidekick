// player/vite.config.js
// One HTML file (vite-plugin-singlefile): dist/player.html, which `npm run build` stamps with its CSP and
// copies into the plugin as vendor/player.html (scripts/csp.mjs).
import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  build: {
    emptyOutDir: true,
    rollupOptions: { input: 'player.html' }
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{js,jsx}', 'scripts/**/*.test.js'],
    setupFiles: ['src/test/setup.js'],
    globalSetup: ['src/test/global-setup.js']
  }
})
