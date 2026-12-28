/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'coverage-total-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// Prints FAKE_LOG the way `bun test` does, on stderr.
writeFileSync(join(dir, 'bun'), '#!/bin/sh\nprintf "%s\\n" "$FAKE_LOG" >&2\nexit "$FAKE_EXIT"\n', { mode: 0o755 })

const coverageTotal = (log: string, exitCode = 0) => {
  const { stdout, stderr } = Bun.spawnSync(['bash', join(import.meta.dir, 'coverage-total.sh')], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, FAKE_EXIT: String(exitCode) },
  })
  return { total: stdout.toString(), log: stderr.toString() }
}

const table = `File        | % Funcs | % Lines | Uncovered Line #s
All files   |   81.25 |   79.10 |
 src/app.ts |  100.00 |   90.00 | 12`

describe('coverage-total.sh', () => {
  it('prints only the total, and the test log on stderr', () => {
    const { total, log } = coverageTotal(table)
    expect(total).toBe('81.25\n')
    expect(log).toContain('src/app.ts')
  })

  it('reads the total from the table, not from a test with the same words in its name', () => {
    expect(coverageTotal(`(pass) uploads > All files are uploaded [12.34ms]\n${table}`).total).toBe('81.25\n')
  })

  it('still gives the total when a test failed', () => {
    expect(coverageTotal(table, 1).total).toBe('81.25\n')
  })

  it('gives N/A when a worker crashed, because the total misses its files', () => {
    expect(coverageTotal(`src/a.test.ts (worker crashed: SIGKILL)\n${table}`, 1).total).toBe('N/A\n')
  })

  it('gives N/A when there is no coverage table', () => {
    expect(coverageTotal('error: out of memory', 1).total).toBe('N/A\n')
  })
})
