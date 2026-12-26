/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { decodeBase64Url, encodeBase64Url } from '@shared/base64url'
import { z, type ZodType } from 'zod'
import { McpToolError } from './access'

/** Largest serialized size (in characters) of one list page, so a single call cannot flood a model's context. */
export const pageBudget = 50_000

/** Largest slice of a long text one call returns, under {@link pageBudget} with headroom for JSON escaping and the other fields. */
export const chunkSize = 40_000

/** Optional `limit` input: 1 to 200, 50 when omitted. */
export const limitSchema = z.number().int().min(1).max(200).default(50).describe('Items per page, 1 to 200')

/** Optional `cursor` input: the `nextCursor` of the previous page. */
export const cursorSchema = z.string().optional().describe('The nextCursor of the previous page, to get the next one')

/**
 * Cuts a page short once its JSON size passes `budget`. The first item is always kept so a page is never empty
 * because one row is large.
 */
export const pageByBudget = <T>(items: T[], budget = pageBudget): { items: T[]; truncated: boolean } => {
  const kept: T[] = []
  let size = 0
  for (const item of items) {
    size += JSON.stringify(item).length
    if (kept.length > 0 && size > budget) {
      return { items: kept, truncated: true }
    }
    kept.push(item)
  }
  return { items: kept, truncated: false }
}

/** Packs any JSON value into an opaque cursor string. */
export const encodeCursor = (value: unknown): string => encodeBase64Url(JSON.stringify(value))

/** Unpacks a cursor made by {@link encodeCursor}; anything malformed or of the wrong shape is a tool error. */
export const decodeCursor = <T>(cursor: string, schema: ZodType<T>): T => {
  try {
    return schema.parse(JSON.parse(decodeBase64Url(cursor) ?? ''))
  } catch {
    throw new McpToolError('Invalid cursor')
  }
}

/**
 * Builds a page from source rows: maps them, applies the size budget, and issues a cursor for the last row kept when
 * more rows exist, either past the fetched window (`hasMore`) or past the budget.
 */
export const toPage = <Row, Item>(
  rows: Row[],
  hasMore: boolean,
  toItem: (row: Row) => Item,
  cursorOf: (lastRow: Row) => unknown,
): { items: Item[]; nextCursor?: string } => {
  const { items, truncated } = pageByBudget(rows.map(toItem))
  const last = rows[items.length - 1]
  return (hasMore || truncated) && last ? { items, nextCursor: encodeCursor(cursorOf(last)) } : { items }
}

const afterIdCursorSchema = z.object({ afterId: z.string() })

/**
 * In-memory keyset page over rows already loaded, ordered by id. Returns one extra-row signal through `hasMore`.
 */
export const pageById = <T extends { id: string }>(
  rows: readonly T[],
  { limit, cursor }: { limit: number; cursor?: string },
): { rows: T[]; hasMore: boolean } => {
  const afterId = cursor === undefined ? undefined : decodeCursor(cursor, afterIdCursorSchema).afterId
  const ordered = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const remaining = afterId === undefined ? ordered : ordered.filter((row) => row.id > afterId)
  return { rows: remaining.slice(0, limit), hasMore: remaining.length > limit }
}

/** Page over loaded rows, with an `{ afterId }` cursor. */
export const pagedById = <Row extends { id: string }, Item>(
  rows: readonly Row[],
  input: { limit: number; cursor?: string },
  toItem: (row: Row) => Item,
) => {
  const page = pageById(rows, input)
  return toPage(page.rows, page.hasMore, toItem, (last) => ({ afterId: last.id }))
}

/** Reads the `afterId` out of a cursor, for the SQL-keyset readers. */
export const decodeAfterId = (cursor: string | undefined): string | undefined =>
  cursor === undefined ? undefined : decodeCursor(cursor, afterIdCursorSchema).afterId

/** Slice end that never splits a surrogate pair. */
const sliceEnd = (text: string, start: number, size: number): number => {
  const end = Math.min(start + size, text.length)
  const code = text.charCodeAt(end - 1)
  return end < text.length && code >= 0xd800 && code <= 0xdbff ? end - 1 : end
}

/** The first `size` characters of `text`, without splitting a surrogate pair. */
export const truncateText = (text: string, size: number): { text: string; truncated: boolean } =>
  text.length <= size ? { text, truncated: false } : { text: text.slice(0, sliceEnd(text, 0, size)), truncated: true }

/** One slice of a long text starting at `offset`; `nextOffset` is set while more remains. */
export const chunkText = (text: string, offset = 0, size = chunkSize) => {
  const end = sliceEnd(text, offset, size)
  return {
    text: text.slice(offset, end),
    offset,
    ...(end < text.length ? { nextOffset: end } : {}),
    totalLength: text.length,
  }
}
