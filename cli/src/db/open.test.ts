/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatThreadsTable } from '../../../shared/sync/tables.ts'
import { openLocalDatabase } from './open.ts'
import { sharedTestHome } from './test-home.ts'

const vendoredSqlite = join(import.meta.dir, '../../vendor/libsqlite3.dylib')
const missingVendoredSqlite = process.platform === 'darwin' && !existsSync(vendoredSqlite)

afterAll(async () => {
  await rm(sharedTestHome, { recursive: true, force: true })
})

describe.skipIf(missingVendoredSqlite)('openLocalDatabase', () => {
  it('rejects and then lets the process exit when a native library cannot load', async () => {
    const home = await mkdtemp(join(tmpdir(), 'thunderbolt-open-failure-'))
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'open-failure-probe.ts'), home], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const killer = setTimeout(() => child.kill(), 8000)
    try {
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      expect(out.trim()).toBe('rejected')
      expect(code).toBe(0)
    } finally {
      clearTimeout(killer)
      await rm(home, { recursive: true, force: true })
    }
  }, 10000)

  it('opens, round-trips a row through drizzle and closes', async () => {
    const local = await openLocalDatabase({ home: sharedTestHome })
    try {
      await local.db.insert(chatThreadsTable).values({ id: 't1', title: 'hello' })
      const rows = await local.db.select().from(chatThreadsTable)
      expect(rows.map((row) => row.id)).toEqual(['t1'])
      expect(local.path).toBe(join(sharedTestHome, 'db', 'thunderbolt.db'))
    } finally {
      await local.db.delete(chatThreadsTable)
      await local.close()
    }
  })
})
