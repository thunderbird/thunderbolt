/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { orgSecret, ssoProvider } from '@/db/schema'
import { envelopePrefixFor, getCurrentKeyId, openSecret, sealSecret } from '@/lib/secret-box'
import { getSafeLogMessage } from '@/middleware/error-handling'
import { and, asc, gt, isNotNull, sql } from 'drizzle-orm'

type SweepLogger = { info: (context: Record<string, unknown>, message: string) => void }

type StoredRow = { id: string; value: string }

/** One sealed column: how to page through the rows not under the current key, and how to rewrite one. */
type SealedColumn = {
  name: string
  /** Rows after `afterId` whose raw stored value does not start with `prefix`, in id order. */
  select: (afterId: string, prefix: string) => Promise<StoredRow[]>
  /** Replaces `old` with `sealed` only if the row still holds `old`; true when it did. */
  swap: (row: StoredRow, sealed: string) => Promise<boolean>
}

const batchSize = 200

/*
 * The raw `sql` fragments below bypass the column codec on purpose: the sweep compares and writes the
 * stored text itself.
 */
const sealedColumns = (db: QueryableDatabase): SealedColumn[] => [
  {
    name: 'org_secret.value',
    select: (afterId, prefix) =>
      db
        .select({ id: orgSecret.id, value: sql<string>`${orgSecret.value}` })
        .from(orgSecret)
        .where(and(gt(orgSecret.id, afterId), sql`not starts_with(${orgSecret.value}, ${prefix})`))
        .orderBy(asc(orgSecret.id))
        .limit(batchSize),
    swap: async ({ id, value }, sealed) => {
      const updated = await db
        .update(orgSecret)
        .set({ value: sql`${sealed}` })
        .where(and(sql`${orgSecret.id} = ${id}`, sql`${orgSecret.value} = ${value}`))
        .returning()
      return updated.length > 0
    },
  },
  {
    name: 'sso_provider.oidc_config',
    select: (afterId, prefix) =>
      db
        .select({ id: ssoProvider.id, value: sql<string>`${ssoProvider.oidcConfig}` })
        .from(ssoProvider)
        .where(
          and(
            gt(ssoProvider.id, afterId),
            isNotNull(ssoProvider.oidcConfig),
            sql`not starts_with(${ssoProvider.oidcConfig}, ${prefix})`,
          ),
        )
        .orderBy(asc(ssoProvider.id))
        .limit(batchSize),
    swap: async ({ id, value }, sealed) => {
      const updated = await db
        .update(ssoProvider)
        .set({ oidcConfig: sql`${sealed}` })
        .where(and(sql`${ssoProvider.id} = ${id}`, sql`${ssoProvider.oidcConfig} = ${value}`))
        .returning()
      return updated.length > 0
    },
  },
]

const open = (column: SealedColumn, { id, value }: StoredRow) => {
  try {
    return openSecret(value)
  } catch (error) {
    throw new Error(`Cannot open ${column.name} row ${id}: ${(error as Error).message}`, { cause: error })
  }
}

/** `column.swap`, failing without the query parameters: they include the stored secret. */
const swap = async (column: SealedColumn, row: StoredRow, sealed: string) => {
  try {
    return await column.swap(row, sealed)
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- the cause carries the parameters
    throw new Error(`Cannot update ${column.name} row ${row.id}: ${getSafeLogMessage(error)}`)
  }
}

/** Reseals every row of `column` not under the current key; returns how many it rewrote. */
const resealColumn = async (column: SealedColumn, prefix: string) => {
  let resealed = 0
  let afterId = ''
  while (true) {
    const rows = await column.select(afterId, prefix)
    for (const row of rows) {
      const plaintext = open(column, row)
      // A row changed since the select is skipped and picked up by the next run.
      if (await swap(column, row, sealSecret(plaintext))) {
        resealed++
      }
    }
    if (rows.length < batchSize) {
      return resealed
    }
    afterId = rows[rows.length - 1].id
  }
}

/**
 * Seals plaintext rows and re-encrypts rows sealed under an older key, for `org_secret.value` and
 * `sso_provider.oidc_config`: the backfill when sealing is introduced and the rotation step after a
 * key change. Idempotent, and safe across instances because each write only replaces the value it
 * read. Throws, naming the column, row id and key id, on a value under a key that is not in the keyring, so
 * boot refuses to start rather than dropping a key that still has values.
 */
export const reencryptStoredSecrets = async (db: QueryableDatabase, log: SweepLogger) => {
  const kid = getCurrentKeyId()
  const prefix = envelopePrefixFor(kid)
  const counts: Record<string, number> = {}
  for (const column of sealedColumns(db)) {
    counts[column.name] = await resealColumn(column, prefix)
  }
  log.info({ kid, counts }, 'secrets_reencrypted')
}
