/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useQuery } from '@powersync/tanstack-react-query'
import { planSearchQuery } from './query-plan'
import { searchEntities } from './registry'
import { buildSearchStatement, toSearchHit, type SearchRow } from './run-search'
import type { SearchResult, UseSearch } from './types'

/** Entity type → its registry config, for O(1) route lookup per hit. */
const configByType = new Map(searchEntities.map((cfg) => [cfg.type, cfg]))

/** Maps one raw FTS row to a display-ready, navigable {@link SearchResult}. */
const toResult = (row: SearchRow): SearchResult => {
  const { id, type, title, snippet, parentId } = toSearchHit(row)
  const config = configByType.get(type)
  if (!config) {
    throw new Error(`[search] No registry config for entity type '${type}'`)
  }
  // Titleless entities (messages) index an empty title, so the snippet is the
  // only text — leave title empty and let the row promote the snippet rather
  // than duplicating it onto both lines.
  return { id, entityType: type, title, snippet, to: config.route({ id, parentId }) }
}

/**
 * Reactive full-text search over the unified index. Returns no results for an
 * empty/whitespace query. Debouncing is the caller's concern — this tolerates
 * rapid calls but does not delay them.
 */
export const useSearch: UseSearch = (query, { excludeTypes = [] } = {}) => {
  const plan = planSearchQuery(query)
  const enabled = plan.match !== null || plan.substrings.length > 0
  const statement = buildSearchStatement(plan, { excludeTypes })
  const { data, isLoading } = useQuery<SearchRow>({
    queryKey: ['search', plan.match, plan.substrings, excludeTypes],
    query: statement.sql,
    parameters: statement.parameters,
    enabled,
    // Keep the prior results visible while the next query resolves so the list
    // updates in place instead of flickering empty on every keystroke.
    placeholderData: (previousData) => previousData,
  })

  if (!enabled) {
    return { results: [], isLoading: false }
  }
  return { results: (data ?? []).map(toResult), isLoading }
}
