/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildReport, readFinding } from './check-open-findings'

const script = join(import.meta.dir, 'check-open-findings.ts')

/** An attack spec whose one test carries `details` and calls `body`. */
const spec = (details: string, body = 'test.fail()') =>
  `import { test } from '../fixtures'\ntest('attack', ${details}async ({ page }) => {\n  ${body}\n  await page.goto('/')\n})\n`

const rated = (severity: string, body?: string) =>
  spec(`{ annotation: { type: 'severity', description: '${severity}' } }, `, body)

describe('open red-team findings', () => {
  it('passes when no spec calls test.fail()', () => {
    expect(readFinding('fixed.spec.ts', spec('', 'expect(true).toBe(true)'))).toBeUndefined()
    expect(buildReport([], 3).blocked).toBe(false)
  })

  it('lists a low finding without blocking', () => {
    const finding = readFinding('low.spec.ts', rated('low'))
    expect(finding).toEqual({ spec: 'low.spec.ts', severities: ['low'], blocks: false })
    const report = buildReport([finding!], 1)
    expect(report.blocked).toBe(false)
    expect(report.markdown).toContain('| low.spec.ts | low | no |')
  })

  it('blocks on a critical finding', () => {
    const report = buildReport([readFinding('critical.spec.ts', rated('critical'))!], 1)
    expect(report.blocked).toBe(true)
    expect(report.markdown).toContain('| critical.spec.ts | critical | yes |')
  })

  it('blocks on a finding without a severity', () => {
    expect(readFinding('unrated.spec.ts', spec(''))).toEqual({
      spec: 'unrated.spec.ts',
      severities: ['none'],
      blocks: true,
    })
  })

  it('ignores test.fail() mentioned only in comments', () => {
    const source = `/* Expected failure: call test.fail() while open. */\n${spec('', '// test.fail() goes here')}`
    expect(readFinding('comments.spec.ts', source)).toBeUndefined()
  })

  it('blocks on a severity outside the four lowercase values', () => {
    expect(readFinding('typo.spec.ts', rated('Critical'))?.blocks).toBe(true)
    expect(readFinding('info.spec.ts', rated('info'))?.blocks).toBe(true)
    const issue = spec("{ annotation: { type: 'issue', description: 'low' } }, ")
    expect(readFinding('type.spec.ts', issue)?.severities).toEqual(['none'])
  })

  it('blocks when the severity sits on a fixed test and the open test has none', () => {
    const source = `${rated('low', 'expect(true).toBe(true)')}test('open', async () => {\n  test.fail()\n})\n`
    expect(readFinding('stale.spec.ts', source)).toEqual({
      spec: 'stale.spec.ts',
      severities: ['low', 'none'],
      blocks: true,
    })
  })

  it('counts an expected failure marked in another form, and blocks on it', () => {
    const bodies = ['testInfo.fail()', "test.fail(true, 'open')", "if (process.env.NODE_ENV === 'never') test.fail()"]
    for (const body of bodies) {
      expect(readFinding('other.spec.ts', spec('', body))?.blocks).toBe(true)
    }
    expect(readFinding('late.spec.ts', rated('low', 'test.slow()\n  test.fail()'))?.blocks).toBe(true)
  })

  it('blocks when one finding among several blocks', () => {
    const findings = [readFinding('low.spec.ts', rated('low'))!, readFinding('critical.spec.ts', rated('critical'))!]
    expect(buildReport(findings, 2).blocked).toBe(true)
    const second = `test('second', { annotation: { type: 'severity', description: 'critical' } }, async () => {\n  test.fail()\n})\n`
    expect(readFinding('mixed.spec.ts', `${rated('low')}${second}`)?.blocks).toBe(true)
  })

  it('blocks on a critical severity that sits on the describe block', () => {
    const details = (severity: string) => `{ annotation: { type: 'severity', description: '${severity}' } }`
    const open = `test('open', ${details('low')}, async () => {\n  test.fail()\n})\n`
    const source = `test.describe('group', ${details('critical')}, () => {\n${open}})\n`
    expect(readFinding('group.spec.ts', source)).toEqual({
      spec: 'group.spec.ts',
      severities: ['critical', 'low'],
      blocks: true,
    })
    const reordered = source.replace(
      details('critical'),
      "{ annotation: { description: 'critical', type: 'severity' } }",
    )
    expect(readFinding('reordered.spec.ts', reordered)?.severities).toEqual(['low', 'none'])
  })

  it('reads a severity annotation written over several lines', () => {
    const details = (severity: string) =>
      `{\n  annotation: {\n    type: 'severity',\n    description: '${severity}',\n  },\n}`
    const open = `test('open', ${details('low')}, async () => {\n  test.fail()\n})\n`
    expect(readFinding('wrapped.spec.ts', open)).toEqual({
      spec: 'wrapped.spec.ts',
      severities: ['low'],
      blocks: false,
    })
    const source = `test.describe('group', ${details('critical')}, () => {\n${open}})\n`
    expect(readFinding('group.spec.ts', source)?.severities).toEqual(['critical', 'low'])
  })

  it('blocks when two test.fail() calls share one severity', () => {
    const source = `${rated('low')}test('second', async () => {\n  if (Date.now()) test.fail()\n})\n`
    expect(readFinding('two.spec.ts', source)?.blocks).toBe(true)
  })

  it('blocks when no spec files were scanned', () => {
    expect(buildReport([], 0).blocked).toBe(true)
  })

  it('exits 1 on an empty scan and on a critical finding in a nested, dot-prefixed spec', () => {
    const tree = mkdtempSync(join(tmpdir(), 'open-findings-'))
    const empty = Bun.spawnSync([process.execPath, script], { cwd: tree })
    mkdirSync(join(tree, 'e2e/e2ee/attacks'), { recursive: true })
    writeFileSync(join(tree, 'e2e/e2ee/fixed.spec.ts'), spec('', 'expect(true).toBe(true)'))
    const clean = Bun.spawnSync([process.execPath, script], { cwd: tree })
    writeFileSync(join(tree, 'e2e/e2ee/attacks/.open.spec.ts'), rated('critical'))
    const critical = Bun.spawnSync([process.execPath, script], { cwd: tree })
    rmSync(tree, { recursive: true })
    expect([empty.exitCode, clean.exitCode, critical.exitCode]).toEqual([1, 0, 1])
    expect(critical.stdout.toString()).toContain('| e2e/e2ee/attacks/.open.spec.ts | critical | yes |')
  })
})
