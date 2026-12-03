// plugins/sidekick/bridge/export-replay-roundtrip.test.js
//
// The invariant that makes export trustworthy: **the spec must use the selector the replay resolved.**
//
// Replay and export are separate code paths in separate processes — one resolves a candidate against a
// live page, the other writes a string into a .test.ts file. If they disagree, a run that passes exports
// as a spec that fails, and the failure looks like a bug in the app rather than in this tool. That is
// the worst outcome this feature has, because it discredits the whole handoff.
//
// So: run a recording against a fake page, take the candidates the executor actually used, feed them
// back as `lastRun.usedCandidates`, export, and assert every emitted locator is the one that ran.
'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert')
const exec = require('./replay-exec')
const planner = require('./replay')
const exporter = require('./export')
// These tests predate session origins; they describe the app session they were written against.
require('./session-origins').configure({ origins: ['http://local.todoapp.test:3000'], assetOrigins: ['http://localhost:3001'] })

const noSleep = async () => {}

function fakePage(counts) {
  const locator = (key) => ({
    key,
    count: async () => (counts[key] === undefined ? 0 : counts[key]),
    click: async () => {},
    fill: async () => {},
    selectOption: async () => {},
    check: async () => {},
    uncheck: async () => {},
    press: async () => {},
    innerText: async () => 'text',
    isVisible: async () => true,
    isEnabled: async () => true,
    boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 40 }),
    screenshot: async () => Buffer.from('png'),
    waitFor: async () => {},
    getByText: (text) => locator(`${key} >> text:${text}`)
  })
  return {
    url: () => 'http://local.todoapp.test:3000/en',
    locator,
    getByRole: (role, opts) => locator(`role:${role}:${(opts || {}).name}`),
    getByText: (text) => locator(`text:${text}`),
    goto: async () => {},
    screenshot: async () => Buffer.from('png'),
    evaluate: async () => ({})
  }
}

describe('export cannot disagree with replay', () => {
  // Every step is deliberately given several candidates, with the *best-ranked one unavailable on the
  // page* — so the executor has to fall through and the naive exporter (top-ranked) would emit
  // something that never ran.
  const recording = {
    id: 'r_1',
    name: 'round trip',
    slug: 'round-trip',
    startUrl: 'http://local.todoapp.test:3000/en/app/todos',
    steps: [
      {
        n: 1,
        verb: 'click',
        target: {
          candidates: [
            { kind: 'testid', css: '[data-testid="gone"]', unique: true },
            { kind: 'id', css: '#present', unique: true },
            { kind: 'path', css: 'div > button', unique: true }
          ]
        }
      },
      {
        n: 2,
        verb: 'fill',
        field: 'reminder',
        value: 'SAVE10',
        target: {
          candidates: [
            { kind: 'testid', css: '[data-testid="also-gone"]', unique: true },
            { kind: 'role', role: 'textbox', name: 'New todo' }
          ]
        }
      },
      {
        n: 3,
        verb: 'checkpoint',
        label: 'total',
        asserts: [{ kind: 'containsText', value: 'text' }],
        target: {
          candidates: [
            { kind: 'testid', css: '[data-testid="missing"]', unique: true },
            { kind: 'text', text: 'Total' }
          ]
        }
      }
    ],
    lastRun: null
  }

  // What the page actually contains: never the top-ranked candidate.
  const counts = {
    '[data-testid="gone"]': 0,
    '#present': 1,
    'div > button': 1,
    '[data-testid="also-gone"]': 0,
    'role:textbox:New todo': 1,
    '[data-testid="missing"]': 0,
    'body >> text:Total': 1
  }

  test('every emitted locator is the candidate the executor resolved', async () => {
    const program = planner.buildProgram(recording)
    const result = await exec.runProgram({
      page: fakePage(counts), program, sleep: noSleep, now: () => 0, timeoutMs: 0,
      shotPath: () => '/tmp/x.png', writeFile: () => {}
    })
    assert.equal(result.outcome, 'passed', `the fake run should pass: ${JSON.stringify(result.steps)}`)

    const usedCandidates = {}
    for (const step of result.steps) usedCandidates[step.n] = step.usedCandidate
    const spec = exporter.exportRecording({ ...recording, lastRun: { runId: 'run_1', usedCandidates } })

    for (const step of result.steps) {
      const expected = exporter.locatorExpr(step.usedCandidate)
      assert.ok(
        spec.content.includes(expected),
        `step ${step.n} resolved ${JSON.stringify(step.usedCandidate)} but the spec does not contain ${expected}`
      )
    }
  })

  test('and the selectors that did not resolve are absent from the spec', async () => {
    const program = planner.buildProgram(recording)
    const result = await exec.runProgram({
      page: fakePage(counts), program, sleep: noSleep, now: () => 0, timeoutMs: 0,
      shotPath: () => '/tmp/x.png', writeFile: () => {}
    })
    const usedCandidates = {}
    for (const step of result.steps) usedCandidates[step.n] = step.usedCandidate
    const spec = exporter.exportRecording({ ...recording, lastRun: { runId: 'run_1', usedCandidates } })

    for (const dead of ['[data-testid="gone"]', '[data-testid="also-gone"]', '[data-testid="missing"]']) {
      assert.ok(!spec.content.includes(dead), `the spec emitted ${dead}, which never resolved during the run`)
    }
  })

  test('with no previous run, the export falls back to precedence and says nothing false', () => {
    // The honest degradation: without evidence, the top-ranked candidate is the best available guess.
    const spec = exporter.exportRecording(recording)
    assert.ok(spec.content.includes(`page.locator('[data-testid="gone"]')`))
  })

  test('a recording with a capture and a rule checkpoint still runs, and its element subject reports what resolved', async () => {
    const withRule = {
      ...recording,
      steps: [
        ...recording.steps,
        { n: 4, verb: 'capture', name: 'total', source: { kind: 'page', target: { candidates: [{ kind: 'testid', css: '[data-testid="missing"]', unique: true }, { kind: 'text', text: 'Total' }] } } },
        { n: 5, verb: 'checkpoint', label: 'rule', note: '', screenshot: 'none', severity: 'blocking',
          then: [{ subject: { kind: 'element', target: { candidates: [{ kind: 'testid', css: '[data-testid="gone"]', unique: true }, { kind: 'id', css: '#present', unique: true }] } }, kind: 'visible' },
            { subject: { kind: 'var', name: 'total' }, kind: 'equals', value: 'text' }] }
      ]
    }
    const result = await exec.runProgram({
      page: fakePage(counts), program: planner.buildProgram(withRule), sleep: noSleep, now: () => 0, timeoutMs: 0,
      shotPath: () => '/tmp/x.png', writeFile: () => {}
    })
    assert.equal(result.outcome, 'passed', JSON.stringify(result.steps))
    assert.deepEqual(result.steps[3].usedCandidate, { kind: 'text', text: 'Total' })
    assert.deepEqual(result.steps[4].usedCandidates, { 'then.0': { kind: 'id', css: '#present', unique: true } })
  })

  test('the assertion vocabularies match: everything the executor can evaluate, the exporter can emit', () => {
    // Both read bridge/asserts.js, and each has its own switch. This is the seam where a new kind gets
    // added to one and forgotten in the other.
    const assertVocab = require('./asserts')
    for (const kind of Object.keys(assertVocab.KINDS)) {
      assert.ok(exporter.expectExpr({ kind, value: 'x' }, 'loc'), `exporter cannot emit "${kind}"`)
    }
  })
})
