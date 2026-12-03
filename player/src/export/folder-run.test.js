// Plan 21 ruling 12: a folder-run zip opens on its manifest, and each test is unpacked when it is opened.
import { describe, expect, test } from 'vitest'
import { FOLDER_RUN_FORMAT, listNames, openFolderRun, testFiles, MAX_FOLDER_RUN_ENTRIES } from './folder-run'
import { parseExport } from './load'
import { ExportError, unzip } from './unzip'
import { fixture } from '../test/fixtures'

const FOLDER = fixture('folder-run.zip')
const RUN = fixture('run.zip')

describe('folder run', () => {
  test('openFolderRun: the manifest and its three tests — passed with a replay, failed without, not run', () => {
    expect(FOLDER_RUN_FORMAT).toBe(2)
    const run = openFolderRun(FOLDER, 'folder-run')
    expect(run.kind).toBe('folder-run')
    expect(run.name).toBe('folder-run')
    expect(run.manifest.kind).toBe('folder-run')
    expect(run.manifest.title).toBe('Add todo regression')
    expect(run.tests.map((t) => [t.n, t.outcome])).toEqual([[1, 'passed'], [2, 'failed'], [3, 'not-run']])
  })

  test('loadTest(1) is run.zip\'s export, marked with the folder run it came from', () => {
    const run = openFolderRun(FOLDER, 'folder-run')
    const exp = run.loadTest(1)
    const alone = parseExport(unzip(RUN), 'run')
    expect(exp.replay.events).toEqual(alone.replay.events)
    expect(exp.manifest.title).toBe(alone.manifest.title)
    expect(exp.folderRun).toEqual({ name: 'Add todo regression', batchId: 'batch_fixture', n: 1, of: 3, recording: 'Add todo', recordingRow: 1, recordingRows: 1 })
    exp.release()
  })

  test('loadTest(2) has no screen recording and says so; loadTest(3) was not run', () => {
    const run = openFolderRun(FOLDER, 'folder-run')
    const two = run.loadTest(2)
    expect(two.replay).toBeNull()
    expect(two.replayNote).toMatch(/^No screen recording in this export: /)
    expect(() => run.loadTest(3)).toThrow(ExportError)
    expect(() => run.loadTest(3)).toThrow('Test 3 was not run.')
  })

  test('testFiles: a test\'s own files plus its stylesheets from shared/', () => {
    const run = openFolderRun(FOLDER, 'folder-run')
    const files = unzip(FOLDER, { maxEntries: MAX_FOLDER_RUN_ENTRIES })
    const one = testFiles(files, run.tests[0].dir)
    const sheets = [...one.keys()].filter((k) => /^replay\/sheets\/[0-9a-f]{32}\.css$/.test(k))
    expect(sheets).toHaveLength(3)
    for (const name of sheets) expect(files.has(`shared/${name}`)).toBe(true)
    expect(one.has('manifest.json')).toBe(true)
    expect(() => testFiles(files, '../x/')).toThrow('a test folder is tests/<name>/')
  })

  test('listNames lists every entry and inflates nothing; a filter that keeps nothing gives an empty map', () => {
    const names = listNames(FOLDER)
    expect(names[0]).toBe('manifest.json')
    expect(names).toContain('summary.md')
    expect(names.some((n) => n.startsWith('shared/replay/sheets/'))).toBe(true)
    expect(names.some((n) => n.startsWith('tests/02-'))).toBe(true)
    expect(unzip(FOLDER, { maxEntries: MAX_FOLDER_RUN_ENTRIES, filter: () => false }).size).toBe(0)
  })
})
