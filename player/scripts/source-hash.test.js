import { describe, expect, test } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const { sourceHash } = createRequire(import.meta.url)('./source-hash.cjs')
const TOP = ['player.html', 'vite.config.js', 'components.json', 'jsconfig.json', 'package-lock.json', 'scripts/csp.mjs', 'scripts/source-hash.cjs']

function tree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-hash-'))
  for (const rel of [...TOP, 'src/main.jsx', 'src/components/A.jsx']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), rel)
  }
  return dir
}

describe('source hash', () => {
  test('source hash: a dotfile under src/ (a Finder .DS_Store) doesn\'t change the stamp (review I4)', () => {
    const dir = tree()
    const before = sourceHash(dir)
    fs.writeFileSync(path.join(dir, 'src', '.DS_Store'), 'finder')
    fs.mkdirSync(path.join(dir, 'src', '.cache'))
    fs.writeFileSync(path.join(dir, 'src', '.cache', 'x'), 'y')
    expect(sourceHash(dir)).toBe(before)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('source hash: a change to a source file changes the stamp', () => {
    const dir = tree()
    const before = sourceHash(dir)
    fs.writeFileSync(path.join(dir, 'src', 'components', 'A.jsx'), 'changed')
    expect(sourceHash(dir)).not.toBe(before)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
