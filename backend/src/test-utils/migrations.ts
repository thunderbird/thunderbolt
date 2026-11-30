/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import * as schema from '@/db/schema'
import { PGlite } from '@electric-sql/pglite'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js'
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator'
import { cp, mkdtemp, readFile, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import postgres from 'postgres'
import { postgresTestUrl } from './postgres'

/*
 * Helpers for upgrade suites: an empty database migrated step by step, as a deployment upgrading
 * from an older release sees it.
 */

export const migrationsFolder = resolve(import.meta.dir, '../../drizzle')

/** A temporary copy of the migrations that stops at `tag`, as the older release shipped them. The caller removes it. */
export const migrationsUpTo = async (tag: string) => {
  const folder = await mkdtemp(join(tmpdir(), 'migrations-'))
  await cp(migrationsFolder, folder, { recursive: true })
  const journalPath = join(folder, 'meta', '_journal.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { tag: string }[] }
  const last = journal.entries.findIndex((entry) => entry.tag === tag)
  if (last === -1) {
    throw new Error(`No migration ${tag}`)
  }
  journal.entries = journal.entries.slice(0, last + 1)
  await writeFile(journalPath, JSON.stringify(journal))
  return folder
}

export type FreshDatabase = {
  db: typeof DbType
  migrate: (folder: string) => Promise<void>
  close: () => Promise<void>
}

/** An empty in-process PGlite database with no migrations applied. */
const openPglite = async (): Promise<FreshDatabase> => {
  const client = new PGlite()
  const db = drizzlePglite({ client, schema })
  return {
    db: db as unknown as typeof DbType,
    migrate: (folder) => migratePglite(db, { migrationsFolder: folder }),
    close: () => client.close(),
  }
}

/** An empty database created on `TEST_POSTGRES_URL`; `close()` drops it. */
const openPostgres = async (): Promise<FreshDatabase> => {
  const name = `test_${crypto.randomUUID().replaceAll('-', '')}`
  const admin = postgres(postgresTestUrl!, { max: 1, onnotice: () => {} })
  await admin.unsafe(`create database "${name}"`)
  const url = new URL(postgresTestUrl!)
  url.pathname = `/${name}`
  const client = postgres(url.toString(), { onnotice: () => {} })
  const db = drizzlePostgres({ client, schema })
  return {
    db: db as unknown as typeof DbType,
    migrate: (folder) => migratePostgres(db, { migrationsFolder: folder }),
    close: async () => {
      await client.end()
      await admin.unsafe(`drop database "${name}" with (force)`)
      await admin.end()
    },
  }
}

/** PGlite always, Postgres when `TEST_POSTGRES_URL` is set; for `describe.each`. */
export const upgradeTestDatabases = [
  { name: 'PGlite', skip: false, open: openPglite },
  { name: 'Postgres', skip: !postgresTestUrl, open: openPostgres },
]
