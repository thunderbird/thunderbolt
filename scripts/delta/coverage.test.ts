/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { coverageMetric, executableLines, measureCoverage, parseLcov } from './coverage'
import { createRepo } from './repo-fixture'

test('lcov merges duplicate records and accepts paths relative to src, as Bun writes them, and absolute ones', () => {
  const lcov = [
    'TN:',
    'SF:lib/example.ts',
    'DA:1,0',
    'DA:2,1,checksum',
    'end_of_record',
    'SF:/repo/src/lib/example.ts',
    'DA:1,2',
    'DA:3,0',
    'end_of_record',
    'SF:/repo/src/other.ts',
    'DA:4,1',
    'end_of_record',
    'SF:../shared/value.ts',
    'DA:5,1',
    'end_of_record',
  ].join('\n')
  expect(parseLcov(lcov, '/repo').lines).toEqual(
    new Map([
      [
        'src/lib/example.ts',
        new Map([
          [1, true],
          [2, true],
          [3, false],
        ]),
      ],
      ['src/other.ts', new Map([[4, true]])],
      ['shared/value.ts', new Map([[5, true]])],
    ]),
  )
})

test('unloaded source excludes comments, type-only declarations and ambient declarations', async () => {
  const source = [
    'import type { Value } from "./other"',
    'type Local = { a: string }',
    'interface Config { field: Local }',
    'declare const ambient: Config',
    '// description',
    'export const value: Local = {',
    '  a: "value",',
    '}',
    'export const View = () => <p>Hello</p>',
  ].join('\n')
  expect(await executableLines('src/unloaded.tsx', source)).toEqual(new Set([6, 7, 9]))
})

test('changed coverage counts unreported executable lines as uncovered and ignores unreported types', async () => {
  const metric = await coverageMetric(
    new Map([
      ['src/loaded.ts', [1, 2, 3, 4, 5]],
      ['src/unloaded.ts', [1, 2]],
      ['src/types.ts', [1]],
    ]),
    {
      lines: new Map([
        [
          'src/loaded.ts',
          new Map([
            [1, true],
            [2, true],
            [3, true],
            [4, true],
          ]),
        ],
      ]),
      foreign: [],
    },
    (file) => (file.endsWith('types.ts') ? 'export type Id = string' : 'type Id = string\nexport const id = "new"'),
    81,
  )
  expect(metric).toMatchObject({ base: null, head: 80, delta: null, verdict: 'regressed' })
  expect(metric.note).toContain('4/5')
  expect(metric.note).toContain('src/unloaded.ts')
  expect(await coverageMetric(new Map(), { lines: new Map(), foreign: [] }, () => '', 80)).toMatchObject({
    head: null,
    verdict: 'unchanged',
    note: 'No changed executable lines.',
  })
})

test('a file with branch data but no line records is treated as absent from the report', async () => {
  const lcov = parseLcov('SF:src/a.ts\nBRDA:1,0,0,0\nend_of_record', '/repo')
  expect(lcov.lines.has('src/a.ts')).toBe(false)
  const metric = await coverageMetric(new Map([['src/a.ts', [1]]]), lcov, () => 'export const a = 1', 80)
  expect(metric).toMatchObject({ head: 0, verdict: 'regressed' })
  expect(metric.note).toContain('src/a.ts')
})

test('a report with line data outside this checkout is not measured, never regressed or credited', async () => {
  const changed = new Map([['src/value.ts', [1]]])
  const foreign = [
    'SF:/unrelated/node_modules/other/src/value.ts\nDA:1,1\nend_of_record',
    'SF:/tmp/other-checkout/src/value.ts\nDA:1,0\nend_of_record',
    'SF:C:\\checkout\\src\\value.ts\nDA:1,1\nend_of_record',
    'SF:../../elsewhere/value.ts\nDA:1,1\nend_of_record',
  ]
  for (const record of foreign) {
    const metric = await coverageMetric(changed, parseLcov(record, '/repo'), () => 'export const v = 1', 80)
    expect(metric).toMatchObject({ verdict: 'not_measured', head: null })
    expect(metric.note).toContain('not from this checkout')
  }
  const branchOnly = parseLcov('SF:/elsewhere/a.ts\nBRDA:1,0,0,0\nend_of_record', '/repo')
  expect(branchOnly.foreign).toEqual([])
})

test('a supplied report whose paths resolve to no file in this checkout is not measured', async () => {
  const repo = createRepo({ 'src/value.ts': 'export const v = 1\n' })
  try {
    repo.write({ 'src/value.ts': 'export const v = 1\nexport const w = 2\n' })
    const lcov = join(repo.dir, 'root-run.info')
    writeFileSync(lcov, 'SF:src/value.ts\nDA:1,1\nDA:2,1\nend_of_record\n')
    const metric = await measureCoverage(repo.dir, repo.base, 80, lcov)
    expect(metric.verdict).toBe('not_measured')
    expect(metric.note).toContain('src/src/value.ts')
    writeFileSync(lcov, 'SF:value.ts\nDA:1,1\nDA:2,1\nend_of_record\n')
    expect(await measureCoverage(repo.dir, repo.base, 80, lcov)).toMatchObject({ verdict: 'unchanged', head: 100 })
  } finally {
    repo.cleanup()
  }
})
