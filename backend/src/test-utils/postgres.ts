/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { db as DbType } from '@/db/client'
import * as schema from '@/db/schema'
import { ensureImplicitOrganization } from '@/identity/organization'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { resolve } from 'path'
import postgres from 'postgres'

/**
 * A real Postgres server for suites PGlite can't stand in for: PGlite runs one query at a time,
 * so it never shows what concurrent transactions do. Unset locally unless you start one; CI sets
 * it. Suites that need it skip without it: `describe.skipIf(!postgresTestUrl)`.
 */
export const postgresTestUrl = process.env.TEST_POSTGRES_URL

/**
 * A fresh, migrated database on `TEST_POSTGRES_URL`. Workers share its rows but each has
 * a separate connection pool. `close()` closes every pool and drops the database.
 */
export const createPostgresTestDb = async (workerCount = 1) => {
  if (!postgresTestUrl) {
    throw new Error('TEST_POSTGRES_URL is not set')
  }
  const name = `test_${crypto.randomUUID().replaceAll('-', '')}`
  const admin = postgres(postgresTestUrl, { max: 1, onnotice: () => {} })
  await admin.unsafe(`create database "${name}"`)
  const url = new URL(postgresTestUrl)
  url.pathname = `/${name}`
  const clients = Array.from({ length: workerCount }, () => postgres(url.toString(), { onnotice: () => {} }))
  const workers = clients.map((client) => drizzle({ client, schema }))
  const [db] = workers
  await migrate(db, {
    migrationsFolder: resolve(import.meta.dir, '../../drizzle'),
  })
  await ensureImplicitOrganization(db)
  return {
    db: db as typeof DbType,
    workers,
    close: async () => {
      try {
        await Promise.all(clients.map((client) => client.end()))
        await admin.unsafe(`drop database "${name}" with (force)`)
      } finally {
        await admin.end()
      }
    },
  }
}

/** Resolve once `count` backends of the test database are blocked on a lock. */
export const waitForLockWaiters = async (db: typeof DbType, count: number) => {
  for (let attempt = 0; attempt < 500; attempt++) {
    // postgres.js returns the rows themselves.
    const [{ waiting }] = (await db.execute(
      sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )) as unknown as { waiting: number }[]
    if (waiting >= count) {
      return
    }
    await Bun.sleep(10)
  }
  throw new Error(`Fewer than ${count} backends ever waited on a lock`)
}

/**
 * Run `change` in a transaction that stays open, holding the rows it wrote, until `release()`.
 * `locked` resolves once `change` is done, and rejects if `change` throws or nothing releases the
 * transaction within `timeoutMs`, so a race test fails instead of hanging the suite.
 */
export const holdInTransaction = (
  db: typeof DbType,
  change: (tx: typeof DbType) => Promise<unknown>,
  { timeoutMs = 5_000 } = {},
) => {
  const { promise: locked, resolve: lock, reject: failLock } = Promise.withResolvers<void>()
  const { promise: held, resolve: release, reject: abandon } = Promise.withResolvers<void>()
  const timer = setTimeout(
    () => abandon(new Error(`The held transaction was never released in ${timeoutMs}ms`)),
    timeoutMs,
  )
  const done = db
    .transaction(async (tx) => {
      await change(tx as unknown as typeof DbType)
      lock()
      await held
    })
    .catch((error: unknown) => {
      failLock(error)
      throw error
    })
    .finally(() => clearTimeout(timer))
  return { locked, release, done }
}
