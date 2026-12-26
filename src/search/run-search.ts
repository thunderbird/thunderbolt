/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { sql, type SQL } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { unshippedBuiltInSkillSql } from '@/defaults/skills'
import { planSearchQuery, toLikePattern, type SearchQueryPlan } from './query-plan'
import { bm25Sql, bodyColumnIndex } from './search-sql'
import type { SearchEntityType } from './types'

/** Raw column shape returned by {@link buildSearchStatement}. */
export type SearchRow = {
  id: string
  entity_type: SearchEntityType
  parent_id: string | null
  title: string | null
  snippet: string
}

/** Excerpt from the body column, 15 tokens wide. */
const matchSnippetSql = `snippet(search_index, ${bodyColumnIndex}, '', '', '…', 15)`

/** Body characters kept before, and in total around, a substring hit. */
const snippetLead = 16
const snippetLength = 80

const snippetStart = `max(1, instr(body, ?) - ${snippetLead})`

/**
 * Snippet for the substring path. FTS5's `snippet()` requires a MATCH, so
 * centre a window on the first hit instead and mark either end that got cut
 * with the same `…` the MATCH path uses. The term is bound three times —
 * PowerSync binds positionally, so there is no named-parameter alternative.
 * A title-only hit yields `instr(body, …) = 0` and so an empty snippet, which
 * is correct: the title is already selected alongside it.
 *
 * Both guards test for a character the window does not reach: `substr` starting
 * at S covers S…S+length-1, so a tail exists at S+length, and the head is cut
 * once S moves past 1 (offset > lead + 1).
 */
const substringSnippetSql =
  `(CASE WHEN instr(body, ?) > ${snippetLead + 1} THEN '…' ELSE '' END) || ` +
  `substr(body, ${snippetStart}, ${snippetLength}) || ` +
  `(CASE WHEN length(body) >= ${snippetStart} + ${snippetLength} THEN '…' ELSE '' END)`

/**
 * One substring term against both indexed columns. `ESCAPE '\'` pairs with the
 * wildcard escaping {@link toLikePattern} applies.
 */
const likeClause = `(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')`

/** Options shared by the reactive hook and {@link runSearch}. */
export type SearchStatementOptions = {
  /** Entity types left out of the query itself, so they cannot use up its result limit. */
  excludeTypes?: readonly SearchEntityType[]
  /** When set, only these entity types are returned. */
  includeTypes?: readonly SearchEntityType[]
  limit?: number
  offset?: number
}

/** A ready-to-run statement and its positional bindings. */
export type SearchStatement = {
  sql: string
  parameters: (string | number)[]
}

/**
 * Builds the statement for a plan. Substring terms are ANDed onto the MATCH
 * (so `sao 天気` requires both), and a plan with no MATCH at all falls back to
 * `ORDER BY id DESC`: bm25 has nothing to score, and every indexed row's id is
 * a UUIDv7, which sorts lexicographically by creation time (see `uuidv7ToDate`
 * in `src/lib/utils.ts`) — so that is newest-first for free.
 */
export const buildSearchStatement = (
  plan: SearchQueryPlan,
  { excludeTypes = [], includeTypes, limit = 50, offset = 0 }: SearchStatementOptions = {},
): SearchStatement => {
  // Filtered in the query, not after it: the LIMIT below would otherwise let
  // hidden types fill every slot and starve the rows the caller can show.
  const excludeTypesSql =
    excludeTypes.length > 0 ? `entity_type NOT IN (${excludeTypes.map(() => '?').join(', ')})` : ''
  // An empty include list matches nothing, so it must not read as "no filter".
  const includeTypesSql = includeTypes
    ? includeTypes.length > 0
      ? `entity_type IN (${includeTypes.map(() => '?').join(', ')})`
      : '0'
    : ''
  // A built-in skill a newer build synced here is hidden everywhere, search included (see `selectListedSkillRows`).
  // The index keeps the row so the newer device's search is unaffected.
  const unshippedSkillSql = `NOT (entity_type = 'skill' AND ${unshippedBuiltInSkillSql()})`
  const typeFilterSql = [excludeTypesSql, includeTypesSql, unshippedSkillSql].filter(Boolean).join(' AND ')
  const likeSql = plan.substrings.map(() => likeClause).join(' AND ')
  const likeParameters = plan.substrings.flatMap((term) => {
    const pattern = toLikePattern(term)
    return [pattern, pattern]
  })

  // An empty plan lands in the MATCH branch: `useSearch` never runs it, but it
  // still has to produce syntactically valid SQL.
  if (plan.match !== null || plan.substrings.length === 0) {
    return {
      sql:
        `SELECT id, entity_type, parent_id, title, ${matchSnippetSql} AS snippet ` +
        `FROM search_index WHERE search_index MATCH ?${likeSql ? ` AND ${likeSql}` : ''}${typeFilterSql ? ` AND ${typeFilterSql}` : ''} ` +
        `ORDER BY ${bm25Sql}, id LIMIT ? OFFSET ?`,
      parameters: [plan.match ?? '', ...likeParameters, ...excludeTypes, ...(includeTypes ?? []), limit, offset],
    }
  }

  const [snippetTerm] = plan.substrings
  return {
    sql:
      `SELECT id, entity_type, parent_id, title, ${substringSnippetSql} AS snippet ` +
      `FROM search_index WHERE ${likeSql}${typeFilterSql ? ` AND ${typeFilterSql}` : ''} ` +
      `ORDER BY id DESC LIMIT ? OFFSET ?`,
    parameters: [
      snippetTerm,
      snippetTerm,
      snippetTerm,
      ...likeParameters,
      ...excludeTypes,
      ...(includeTypes ?? []),
      limit,
      offset,
    ],
  }
}

/** A search hit independent of routing, so non-UI callers need no router. */
export type SearchHit = {
  id: string
  type: SearchEntityType
  title: string
  snippet: string
  parentId: string | null
}

/** Maps one raw FTS row to a {@link SearchHit}. Titleless entities (messages) get an empty title. */
export const toSearchHit = (row: SearchRow): SearchHit => ({
  id: row.id,
  type: row.entity_type,
  title: row.title ?? '',
  snippet: row.snippet,
  parentId: row.parent_id,
})

/** Rebuilds a statement as a Drizzle `sql` with every `?` bound; the statement text holds no literal `?`. */
const toDrizzleSql = ({ sql: text, parameters }: SearchStatement): SQL => {
  const chunks = text.split('?')
  if (chunks.length !== parameters.length + 1) {
    throw new Error('Search statement placeholders do not match its parameters')
  }
  return sql.join(
    chunks.flatMap((chunk, index) =>
      index < parameters.length ? [sql.raw(chunk), sql`${parameters[index]}`] : [sql.raw(chunk)],
    ),
    sql``,
  )
}

/**
 * One-shot search over the unified index, for callers that are not React hooks.
 * Returns `[]` for a query that plans to nothing.
 */
export const runSearch = async (
  db: AnyDrizzleDatabase,
  query: string,
  options: Omit<SearchStatementOptions, 'excludeTypes'> = {},
): Promise<SearchHit[]> => {
  const plan = planSearchQuery(query)
  if (plan.match === null && plan.substrings.length === 0) {
    return []
  }
  // `db.values()` is the one raw read whose row shape the drivers agree on (see project-search-tool.ts).
  const rows = await db.values<[string, SearchEntityType, string | null, string | null, string]>(
    toDrizzleSql(buildSearchStatement(plan, options)),
  )
  return rows.map(([id, entity_type, parent_id, title, snippet]) =>
    toSearchHit({ id, entity_type, parent_id, title, snippet }),
  )
}
