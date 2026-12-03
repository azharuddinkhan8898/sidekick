// Fixture zips for the player's Vitest tests (Plan 15 Task 2), built into fixtures/.generated/ by
// src/test/global-setup.js (fixtures/make.cjs, which also builds the bridge's session fixture).
import fs from 'node:fs'
import path from 'node:path'

const PLAYER = path.resolve(import.meta.dirname, '..', '..')
const bytes = (file) => new Uint8Array(fs.readFileSync(file))

export const fixture = (name) => bytes(path.join(PLAYER, 'fixtures', '.generated', name))
export const sessionZip = () => fixture('session.zip')

// Spec §9: a copy of a parsed export whose replay starts `ms` before the manifest's startedAt, the way
// replay-store's readWindow starts at the last full copy before a run: a meta + full-snapshot pair at
// startedAt - ms in front of the events.
export function withLeadIn(exp, ms) {
  const events = exp.replay.events
  const at = exp.manifest.startedAt - ms
  const meta = { ...events.find((e) => e.type === 4), timestamp: at }
  const full = { ...events.find((e) => e.type === 2), timestamp: at }
  return { ...exp, manifest: { ...exp.manifest, problems: [...exp.manifest.problems] }, replay: { ...exp.replay, events: [meta, full, ...events], firstTs: at } }
}
