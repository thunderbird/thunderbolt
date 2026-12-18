/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { adminPageMaxSize } from '@shared/admin-api'
import { isRealDateTime } from '@shared/timestamp-bounds'
import { type AnyColumn, sql } from 'drizzle-orm'
import { t } from 'elysia'
import { z } from 'zod'

/** `limit` and `cursor`, for every paged admin list. */
export const pageQuery = {
  limit: t.Optional(t.Integer({ minimum: 1, maximum: adminPageMaxSize })),
  cursor: t.Optional(t.String({ maxLength: 1024 })),
}

/** A page boundary: the sort key of the page's last row, so pages stay stable while rows arrive. */
export const encodeCursor = (parts: string[]) => Buffer.from(JSON.stringify(parts)).toString('base64url')

// Postgres text cannot hold a NUL, so a part with one would fail in the query instead of here.
const cursorParts = z.array(z.string().refine((part) => !part.includes('\0')))

/** The parts `encodeCursor` packed, or null when the cursor isn't one of ours or a part holds a NUL. */
export const decodeCursor = (cursor: string, length: number): string[] | null => {
  // Buffer skips characters outside the alphabet, so a cursor with a stray suffix would still decode.
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return null
  }
  try {
    const parts = cursorParts.length(length).safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString()))
    return parts.success ? parts.data : null
  } catch {
    return null
  }
}

export type Page<T> = { items: T[]; nextCursor: string | null }

/** Trim the one extra row a query fetched to tell whether another page follows. */
export const toPage = <T>(rows: T[], limit: number, cursorOf: (row: T) => string[]): Page<T> => {
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(cursorOf(last)) : null }
}

/**
 * A timestamp column as Postgres text, to the microsecond. Postgres keeps microseconds and a JS
 * `Date` only milliseconds, so a cursor built from a `Date` would skip rows written within the same
 * millisecond as a page's last row.
 */
export const exactTimestamp = (column: AnyColumn) => sql<string>`${column}::text`

const exactTimestampPattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/

/** Whether `at` is `exactTimestamp` text naming a real date and time. */
export const isExactTimestamp = (at: string) =>
  exactTimestampPattern.test(at) && isRealDateTime(at.slice(0, 10), at.slice(11, 19))

/** The `[exactTimestamp, id]` a newest-first cursor packs, or null when the cursor isn't one of ours. */
export const decodeTimestampCursor = (cursor: string): [string, string] | null => {
  const [at, id] = decodeCursor(cursor, 2) ?? []
  return at && id && isExactTimestamp(at) ? [at, id] : null
}

/** Rows after a newest-first cursor: strictly before it in `(timestamp, id)` order. */
export const beforeTimestampCursor = (timestamp: AnyColumn, id: AnyColumn, [at, cursorId]: [string, string]) =>
  sql`(${timestamp}, ${id}) < (${at}::timestamp, ${cursorId})`

/**
 * `exactTimestamp` for a `timestamptz` column: the instant in UTC. Its plain text would carry the session's
 * offset, which `decodeTimestampCursor` refuses and which changes with the session's time zone.
 */
export const exactUtcTimestamp = (column: AnyColumn) =>
  sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')`

/** `beforeTimestampCursor` for a `timestamptz` column, the cursor read as UTC as `exactUtcTimestamp` wrote it. */
export const beforeUtcTimestampCursor = (timestamp: AnyColumn, id: AnyColumn, [at, cursorId]: [string, string]) =>
  sql`(${timestamp}, ${id}) < (${at}::timestamp at time zone 'UTC', ${cursorId})`
