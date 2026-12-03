// Builds the fixture zips (fixtures/make.cjs) into fixtures/.generated/ once, before any Vitest file runs.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export default async function setup() {
  await require('../../fixtures/make.cjs').writeFixtures()
}
