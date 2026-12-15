/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The `search_tools` contract shared by the agent-core tool that produces it and
 * the app code that reads it back from chat history. Kept free of imports so the
 * chat entry bundle can read stored results without loading the Pi harness.
 */

export const toolSearchToolName = 'search_tools'

/** What `search_tools` reports in its result `details`. */
export type ToolSearchDetails = {
  readonly loaded: string[]
}

/**
 * The tool names a `search_tools` result loaded, read from its `details`.
 * Accepts anything because the result may come from stored chat history.
 *
 * @param details - a `search_tools` result's details, or a stored tool output's `details`
 */
export const loadedToolNamesFromSearch = (details: unknown): string[] => {
  const loaded = (details as { loaded?: unknown } | null | undefined)?.loaded
  return Array.isArray(loaded) ? loaded.filter((name): name is string => typeof name === 'string') : []
}
